use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

use anyhow::{Context, Result};
use jieba_rs::Jieba;
use parking_lot::Mutex;
use rusqlite::{params_from_iter, types::Value as SqlValue, Connection, TransactionBehavior};
use serde::Deserialize;
use tantivy::{
    collector::TopDocs,
    doc,
    query::{BooleanQuery, Occur, PhraseQuery, Query, QueryParser, TermQuery},
    schema::{
        Field, IndexRecordOption, Schema, TextFieldIndexing, TextOptions, Value, FAST, INDEXED,
        STORED, STRING,
    },
    tokenizer::{RemoveLongFilter, TextAnalyzer, Token, TokenStream, Tokenizer},
    Index, IndexReader, IndexWriter, ReloadPolicy, TantivyDocument, Term,
};

use crate::{
    domain::{MemoryWindow, MessageView, OwnerType, TopicKey},
    error::{ServiceError, ServiceResult},
    ingest::clean_search_text,
    storage::{Database, IngestCommit, SearchUpdate, HUB_ALLOWED_OWNER_SQL},
};

const JIEBA_TOKENIZER: &str = "vcp_jieba";

#[derive(Clone)]
struct JiebaTokenizer {
    jieba: Arc<Jieba>,
}

struct JiebaTokenStream {
    tokens: Vec<Token>,
    cursor: usize,
}

impl Tokenizer for JiebaTokenizer {
    type TokenStream<'a> = JiebaTokenStream;

    fn token_stream<'a>(&mut self, text: &'a str) -> Self::TokenStream<'a> {
        let mut tokens = Vec::new();
        let mut search_from = 0;
        for word in self.jieba.cut(text, false) {
            if word.trim().is_empty() {
                continue;
            }
            let relative = text[search_from..].find(word).unwrap_or(0);
            let start = search_from + relative;
            let end = start + word.len();
            tokens.push(Token {
                offset_from: start,
                offset_to: end,
                position: tokens.len(),
                text: word.to_lowercase(),
                position_length: 1,
            });
            search_from = end.min(text.len());
        }
        JiebaTokenStream { tokens, cursor: 0 }
    }
}

impl TokenStream for JiebaTokenStream {
    fn advance(&mut self) -> bool {
        if self.cursor >= self.tokens.len() {
            return false;
        }
        self.cursor += 1;
        true
    }

    fn token(&self) -> &Token {
        &self.tokens[self.cursor - 1]
    }

    fn token_mut(&mut self) -> &mut Token {
        &mut self.tokens[self.cursor - 1]
    }
}

#[derive(Debug, Clone)]
struct SearchFields {
    row_id: Field,
    topic_row_id: Field,
    owner_type: Field,
    owner_id: Field,
    topic_id: Field,
    speaker_name: Field,
    content: Field,
}

impl SearchFields {
    fn from_schema(schema: &Schema) -> Result<Self> {
        let field = |name| {
            schema
                .get_field(name)
                .with_context(|| format!("search schema is missing field {name}"))
        };
        let row_id = field("row_id")?;
        anyhow::ensure!(
            schema.get_field_entry(row_id).is_indexed(),
            "search schema row_id must be indexed"
        );
        Ok(Self {
            row_id,
            topic_row_id: field("topic_row_id")?,
            owner_type: field("owner_type")?,
            owner_id: field("owner_id")?,
            topic_id: field("topic_id")?,
            speaker_name: field("speaker_name")?,
            content: field("content")?,
        })
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchRequest {
    pub query: String,
    pub owner_type: OwnerType,
    pub owner_id: String,
    #[serde(default)]
    pub current_topic_id: Option<String>,
    #[serde(default)]
    pub exclude_current_topic: bool,
    #[serde(default = "default_window")]
    pub window_before: i64,
    #[serde(default = "default_window")]
    pub window_after: i64,
    #[serde(default = "default_candidate_limit")]
    pub candidate_limit: usize,
    #[serde(default = "default_result_limit")]
    pub result_limit: usize,
    #[serde(default = "default_max_chars")]
    pub max_chars: usize,
}

pub use vcp_hub_contract::{HubSearchCursor, HubSearchItem, HubSearchRequest, HubSearchResponse};

fn default_candidate_limit() -> usize {
    50
}

fn default_result_limit() -> usize {
    8
}

fn default_window() -> i64 {
    6
}

fn default_max_chars() -> usize {
    60_000
}

#[derive(Clone)]
pub struct SearchRuntime {
    directory: PathBuf,
    database: Database,
    index: Arc<OnceLock<SearchIndex>>,
    initialization: Arc<Mutex<()>>,
}

impl SearchRuntime {
    pub fn new(directory: PathBuf, database: Database) -> Self {
        Self {
            directory,
            database,
            index: Arc::new(OnceLock::new()),
            initialization: Arc::new(Mutex::new(())),
        }
    }

    pub fn ensure_initialized(&self) -> Result<&SearchIndex> {
        if let Some(index) = self.index.get() {
            return Ok(index);
        }

        let _guard = self.initialization.lock();
        if let Some(index) = self.index.get() {
            return Ok(index);
        }

        let index = match SearchIndex::open(&self.directory, self.database.clone()) {
            Ok(index) => index,
            Err(error) => {
                let isolated = self
                    .directory
                    .parent()
                    .unwrap_or_else(|| Path::new(""))
                    .join(format!(
                        "chat_search_index.corrupt.{}",
                        crate::storage::now_ms()
                    ));
                if self.directory.exists() {
                    fs::rename(&self.directory, &isolated).with_context(|| {
                        format!(
                            "failed to isolate unusable search index at {}",
                            isolated.display()
                        )
                    })?;
                }
                tracing::error!(
                    error = ?error,
                    isolated_path = %isolated.display(),
                    "isolated unusable search index; creating a replacement"
                );
                SearchIndex::open(&self.directory, self.database.clone())?
            }
        };
        self.index
            .set(index)
            .map_err(|_| anyhow::anyhow!("search index initialized concurrently"))?;
        tracing::info!(directory = %self.directory.display(), "search runtime initialized on demand");
        Ok(self.index.get().expect("search index was just initialized"))
    }

    pub fn apply_ingest_commit_if_initialized(&self, commit: &IngestCommit) -> Result<()> {
        self.index
            .get()
            .map(|index| index.apply_ingest_commit(commit))
            .transpose()
            .map(|_| ())
    }

    pub fn apply_ingest_commits_if_initialized(&self, commits: &[IngestCommit]) -> Result<()> {
        self.index
            .get()
            .map(|index| index.apply_ingest_commits(commits))
            .transpose()
            .map(|_| ())
    }

    pub fn reconcile_revisions_if_initialized(&self) -> Result<usize> {
        self.index
            .get()
            .map(SearchIndex::reconcile_revisions)
            .transpose()
            .map(|count| count.unwrap_or(0))
    }

    pub fn search_memories(&self, request: &MemorySearchRequest) -> Result<Vec<MemoryWindow>> {
        let index = self.ensure_initialized()?;
        index.reconcile_revisions()?;
        index.search_memories(request)
    }

    pub fn hub_search_candidate_row_ids(
        &self,
        terms: &[&str],
        owner_type: Option<OwnerType>,
        owner_id: Option<&str>,
        topic_id: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<Option<(Vec<i64>, bool)>> {
        let index = self.ensure_initialized()?;
        index.reconcile_revisions()?;
        index.hub_search_candidate_row_ids(terms, owner_type, owner_id, topic_id, limit, offset)
    }
}

#[derive(Clone)]
pub struct SearchIndex {
    index: Index,
    reader: IndexReader,
    writer: Arc<Mutex<IndexWriter>>,
    fields: SearchFields,
    database: Database,
    needs_full_rebuild: Arc<std::sync::atomic::AtomicBool>,
}

impl SearchIndex {
    pub fn open(directory: &Path, database: Database) -> Result<Self> {
        fs::create_dir_all(directory)
            .with_context(|| format!("failed to create index directory {}", directory.display()))?;

        let schema = build_schema();
        let index_existed = directory.join("meta.json").exists();
        let index = if index_existed {
            Index::open_in_dir(directory)
                .with_context(|| format!("failed to open index {}", directory.display()))?
        } else {
            Index::create_in_dir(directory, schema.clone())
                .with_context(|| format!("failed to create index {}", directory.display()))?
        };

        let tokenizer = TextAnalyzer::builder(JiebaTokenizer {
            jieba: Arc::new(Jieba::new()),
        })
        .filter(RemoveLongFilter::limit(256))
        .build();
        index.tokenizers().register(JIEBA_TOKENIZER, tokenizer);

        let fields = SearchFields::from_schema(&index.schema())?;
        let writer = index.writer(50_000_000)?;
        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::OnCommitWithDelay)
            .try_into()?;

        Ok(Self {
            index,
            reader,
            writer: Arc::new(Mutex::new(writer)),
            fields,
            database,
            needs_full_rebuild: Arc::new(std::sync::atomic::AtomicBool::new(!index_existed)),
        })
    }

    pub fn apply_ingest_commit(&self, commit: &IngestCommit) -> Result<()> {
        self.apply_ingest_commits(std::slice::from_ref(commit))
    }

    pub fn apply_ingest_commits(&self, commits: &[IngestCommit]) -> Result<()> {
        enum PendingUpdate {
            Delta {
                revision: i64,
                upserted: Vec<i64>,
                deleted: Vec<i64>,
            },
            RewriteTopic {
                revision: i64,
            },
        }

        let mut writer = self.writer.lock();
        let full_rebuild = self
            .needs_full_rebuild
            .load(std::sync::atomic::Ordering::Acquire);
        let mut pending = HashMap::<i64, PendingUpdate>::new();
        for commit in commits {
            if !full_rebuild
                && self
                    .database
                    .topic_revision_state(commit.topic_row_id)?
                    .is_some_and(|(_, indexed_revision)| indexed_revision >= commit.revision)
            {
                continue;
            }
            match &commit.search_update {
                SearchUpdate::None => {}
                SearchUpdate::Delta {
                    upserted_row_ids,
                    deleted_row_ids,
                } if !upserted_row_ids.is_empty() || !deleted_row_ids.is_empty() => {
                    pending
                        .entry(commit.topic_row_id)
                        .and_modify(|update| match update {
                            PendingUpdate::Delta {
                                revision,
                                upserted,
                                deleted,
                            } => {
                                *revision = (*revision).max(commit.revision);
                                upserted.extend(upserted_row_ids.iter().copied());
                                deleted.extend(deleted_row_ids.iter().copied());
                            }
                            PendingUpdate::RewriteTopic { revision } => {
                                *revision = (*revision).max(commit.revision);
                            }
                        })
                        .or_insert_with(|| PendingUpdate::Delta {
                            revision: commit.revision,
                            upserted: upserted_row_ids.clone(),
                            deleted: deleted_row_ids.clone(),
                        });
                }
                SearchUpdate::Delta { .. } => {}
                SearchUpdate::RewriteTopic => {
                    pending
                        .entry(commit.topic_row_id)
                        .and_modify(|update| {
                            let revision = match update {
                                PendingUpdate::Delta { revision, .. }
                                | PendingUpdate::RewriteTopic { revision } => {
                                    (*revision).max(commit.revision)
                                }
                            };
                            *update = PendingUpdate::RewriteTopic { revision };
                        })
                        .or_insert(PendingUpdate::RewriteTopic {
                            revision: commit.revision,
                        });
                }
            }
        }
        if pending.is_empty() {
            return Ok(());
        }
        if full_rebuild {
            self.reconcile_revisions_with_writer(&mut writer)?;
            return Ok(());
        }

        let mut updates = pending.into_iter().collect::<Vec<_>>();
        updates.sort_unstable_by_key(|(topic_row_id, _)| *topic_row_id);
        let upsert_row_ids = updates
            .iter()
            .flat_map(|(_, update)| match update {
                PendingUpdate::Delta { upserted, .. } => upserted.as_slice(),
                PendingUpdate::RewriteTopic { .. } => &[],
            })
            .copied()
            .collect::<Vec<_>>();
        let upsert_messages = self.database.messages_by_row_ids(&upsert_row_ids)?;

        let mut indexed = Vec::with_capacity(updates.len());
        for (topic_row_id, update) in &updates {
            let revision = match update {
                PendingUpdate::Delta {
                    revision,
                    upserted,
                    deleted,
                } => {
                    let mut touched: HashSet<i64> =
                        HashSet::with_capacity(upserted.len() + deleted.len());
                    for &row_id in deleted {
                        if touched.insert(row_id) {
                            writer.delete_term(Term::from_field_u64(
                                self.fields.row_id,
                                row_id as u64,
                            ));
                        }
                    }
                    let mut added: HashSet<i64> = HashSet::with_capacity(upserted.len());
                    for &row_id in upserted {
                        if !added.insert(row_id) {
                            continue;
                        }
                        if touched.insert(row_id) {
                            writer.delete_term(Term::from_field_u64(
                                self.fields.row_id,
                                row_id as u64,
                            ));
                        }
                        if let Some(message) = upsert_messages.get(&row_id) {
                            if let Err(error) = writer.add_document(self.message_document(message))
                            {
                                writer.rollback()?;
                                return Err(error.into());
                            }
                        }
                    }
                    *revision
                }
                PendingUpdate::RewriteTopic { .. } => {
                    writer.delete_term(Term::from_field_u64(
                        self.fields.topic_row_id,
                        *topic_row_id as u64,
                    ));
                    let (revision, messages) =
                        match self.database.topic_search_snapshot(*topic_row_id) {
                            Ok(snapshot) => snapshot,
                            Err(error) => {
                                writer.rollback()?;
                                return Err(error);
                            }
                        };
                    for message in messages {
                        if let Err(error) = writer.add_document(self.message_document(&message)) {
                            writer.rollback()?;
                            return Err(error.into());
                        }
                    }
                    revision
                }
            };
            indexed.push((*topic_row_id, revision));
        }
        if let Err(error) = writer.commit() {
            writer.rollback()?;
            return Err(error.into());
        }
        self.reader.reload()?;
        self.database.mark_topics_indexed(&indexed)?;
        Ok(())
    }

    fn rewrite_topics(
        &self,
        writer: &mut IndexWriter,
        topics: &[(i64, i64, bool)],
        clear_all: bool,
    ) -> Result<()> {
        if topics.is_empty() && !clear_all {
            return Ok(());
        }
        if clear_all {
            writer.delete_all_documents()?;
        }
        let mut indexed = Vec::with_capacity(topics.len());
        for &(topic_row_id, content_revision, is_deleted) in topics {
            if !clear_all {
                writer.delete_term(Term::from_field_u64(
                    self.fields.topic_row_id,
                    topic_row_id as u64,
                ));
            }
            if is_deleted {
                indexed.push((topic_row_id, content_revision));
                continue;
            }
            let (revision, messages) = match self.database.topic_search_snapshot(topic_row_id) {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    writer.rollback()?;
                    return Err(error);
                }
            };
            for message in messages {
                if let Err(error) = writer.add_document(self.message_document(&message)) {
                    writer.rollback()?;
                    return Err(error.into());
                }
            }
            indexed.push((topic_row_id, revision));
        }
        if let Err(error) = writer.commit() {
            writer.rollback()?;
            return Err(error.into());
        }
        self.reader.reload()?;
        self.database.mark_topics_indexed(&indexed)?;
        Ok(())
    }

    pub fn reconcile_revisions(&self) -> Result<usize> {
        // Lock-free ReadPool fast path: avoid taking the Tantivy writer lock when up to date.
        if !self
            .needs_full_rebuild
            .load(std::sync::atomic::Ordering::Acquire)
            && !self.database.has_topics_needing_index()?
        {
            return Ok(0);
        }
        let mut writer = self.writer.lock();
        self.reconcile_revisions_with_writer(&mut writer)
    }

    fn reconcile_revisions_with_writer(&self, writer: &mut IndexWriter) -> Result<usize> {
        let full_rebuild = self
            .needs_full_rebuild
            .swap(false, std::sync::atomic::Ordering::AcqRel);
        let pending: Vec<(i64, i64, bool)> = if full_rebuild {
            self.database
                .all_active_topic_revisions()?
                .into_iter()
                .map(|(topic_row_id, _, rev)| (topic_row_id, rev, false))
                .collect()
        } else {
            self.database
                .topics_needing_index()?
                .into_iter()
                .map(|(topic_row_id, _, rev, is_deleted)| (topic_row_id, rev, is_deleted))
                .collect()
        };
        let count = pending.len();
        if let Err(error) = self.rewrite_topics(writer, &pending, full_rebuild) {
            if full_rebuild {
                self.needs_full_rebuild
                    .store(true, std::sync::atomic::Ordering::Release);
            }
            return Err(error);
        }
        Ok(count)
    }

    pub fn search_memories(&self, request: &MemorySearchRequest) -> Result<Vec<MemoryWindow>> {
        let limit = request.candidate_limit.clamp(1, 500);
        let searcher = self.reader.searcher();
        let query = self.build_scoped_query(
            &request.query,
            request.owner_type,
            &request.owner_id,
            None,
            if request.exclude_current_topic {
                request.current_topic_id.as_deref()
            } else {
                None
            },
        )?;

        let docs = searcher.search(&query, &TopDocs::with_limit(limit))?;
        let mut scores = HashMap::with_capacity(docs.len());
        let mut row_ids = Vec::with_capacity(docs.len());
        for (score, address) in docs {
            let document: TantivyDocument = searcher.doc(address)?;
            if let Some(row_id) = document
                .get_first(self.fields.row_id)
                .and_then(|value| value.as_u64())
            {
                let row_id = row_id as i64;
                scores.insert(row_id, score);
                row_ids.push(row_id);
            }
        }

        let messages = self.database.messages_by_row_ids(&row_ids)?;
        let before = request.window_before.clamp(0, 100);
        let after = request.window_after.clamp(0, 100);

        #[derive(Clone)]
        struct Range {
            start: i64,
            end: i64,
            score: f32,
        }

        let mut grouped: HashMap<(i64, TopicKey), Vec<Range>> = HashMap::new();
        for row_id in row_ids {
            let (Some(message), Some(&score)) = (messages.get(&row_id), scores.get(&row_id)) else {
                continue;
            };
            let key = TopicKey {
                owner_type: message.owner_type,
                owner_id: message.owner_id.clone(),
                topic_id: message.topic_id.clone(),
            };
            grouped
                .entry((message.topic_row_id, key))
                .or_default()
                .push(Range {
                    start: (message.ordinal - before).max(0),
                    end: message.ordinal + after,
                    score,
                });
        }

        let mut windows = Vec::new();
        for ((topic_row_id, key), mut ranges) in grouped {
            ranges.sort_by_key(|range| range.start);
            let mut merged: Vec<Range> = Vec::new();
            for range in ranges {
                if let Some(last) = merged.last_mut() {
                    if range.start <= last.end + 1 {
                        last.end = last.end.max(range.end);
                        last.score = last.score.max(range.score);
                        continue;
                    }
                }
                merged.push(range);
            }

            let topic_name = self.database.topic_name(topic_row_id)?;
            for range in merged {
                let messages =
                    self.database
                        .context_messages(topic_row_id, range.start, range.end)?;
                if messages.is_empty() {
                    continue;
                }
                windows.push(MemoryWindow {
                    owner_type: key.owner_type,
                    owner_id: key.owner_id.clone(),
                    topic_id: key.topic_id.clone(),
                    topic_name: topic_name.clone(),
                    start_ordinal: range.start,
                    end_ordinal: range.end,
                    score: range.score,
                    messages,
                });
            }
        }

        windows.sort_by(|left, right| {
            right
                .score
                .partial_cmp(&left.score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });

        let mut total_chars = 0;
        let mut selected = Vec::new();
        for window in windows.into_iter().take(request.result_limit.clamp(1, 100)) {
            let chars: usize = window
                .messages
                .iter()
                .map(|message| message.content.chars().count())
                .sum();
            if !selected.is_empty() && total_chars + chars > request.max_chars {
                break;
            }
            total_chars += chars;
            selected.push(window);
        }
        Ok(selected)
    }

    fn message_document(&self, message: &MessageView) -> TantivyDocument {
        let cleaned = clean_search_text(&message.content);
        let mut document = doc!(
            self.fields.row_id => message.row_id as u64,
            self.fields.topic_row_id => message.topic_row_id as u64,
            self.fields.owner_type => message.owner_type.as_str(),
            self.fields.owner_id => message.owner_id.clone(),
            self.fields.topic_id => message.topic_id.clone(),
            self.fields.content => cleaned,
        );
        if let Some(speaker_name) = &message.speaker_name {
            document.add_text(self.fields.speaker_name, speaker_name);
        }
        document
    }

    fn build_scoped_query(
        &self,
        query_text: &str,
        owner_type: OwnerType,
        owner_id: &str,
        topic_id: Option<&str>,
        exclude_topic_id: Option<&str>,
    ) -> Result<Box<dyn Query>> {
        if query_text.trim().is_empty() {
            anyhow::bail!("search query cannot be empty");
        }
        let parser = QueryParser::for_index(
            &self.index,
            vec![self.fields.content, self.fields.speaker_name],
        );
        let content_query = parser
            .parse_query(&normalize_query_syntax(query_text))
            .context("invalid search query")?;

        let mut clauses: Vec<(Occur, Box<dyn Query>)> = vec![
            (Occur::Must, content_query),
            (
                Occur::Must,
                exact_term_query(self.fields.owner_type, owner_type.as_str()),
            ),
            (
                Occur::Must,
                exact_term_query(self.fields.owner_id, owner_id),
            ),
        ];
        if let Some(topic_id) = topic_id {
            clauses.push((
                Occur::Must,
                exact_term_query(self.fields.topic_id, topic_id),
            ));
        }
        if let Some(topic_id) = exclude_topic_id {
            clauses.push((
                Occur::MustNot,
                exact_term_query(self.fields.topic_id, topic_id),
            ));
        }
        Ok(Box::new(BooleanQuery::new(clauses)))
    }

    pub fn hub_search_candidate_row_ids(
        &self,
        terms: &[&str],
        owner_type: Option<OwnerType>,
        owner_id: Option<&str>,
        topic_id: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Result<Option<(Vec<i64>, bool)>> {
        let Some(query) = self.build_hub_tokenized_query(terms, owner_type, owner_id, topic_id)?
        else {
            return Ok(None);
        };
        let searcher = self.reader.searcher();
        let clamped_limit = limit.clamp(1, 1000);
        let docs = searcher.search(
            &query,
            &TopDocs::with_limit(clamped_limit).and_offset(offset),
        )?;
        let exhausted = docs.len() < clamped_limit;
        let mut row_ids = Vec::with_capacity(docs.len());
        for (_, address) in docs {
            let document: TantivyDocument = searcher.doc(address)?;
            if let Some(row_id) = document
                .get_first(self.fields.row_id)
                .and_then(|value| value.as_u64())
            {
                row_ids.push(row_id as i64);
            }
        }
        Ok(Some((row_ids, exhausted)))
    }

    fn build_hub_tokenized_query(
        &self,
        terms: &[&str],
        owner_type: Option<OwnerType>,
        owner_id: Option<&str>,
        topic_id: Option<&str>,
    ) -> Result<Option<Box<dyn Query>>> {
        let mut analyzer = self.index.tokenizer_for_field(self.fields.content)?;
        let mut clauses: Vec<(Occur, Box<dyn Query>)> = Vec::new();
        let mut has_term_clause = false;

        for term in terms {
            let mut stream = analyzer.token_stream(term);
            let mut tokens = Vec::new();
            while stream.advance() {
                tokens.push(stream.token().text.clone());
            }
            if tokens.is_empty() {
                continue;
            }
            has_term_clause = true;
            let field_clause: Box<dyn Query> = if tokens.len() == 1 {
                let token = &tokens[0];
                let content_q: Box<dyn Query> = Box::new(TermQuery::new(
                    Term::from_field_text(self.fields.content, token),
                    IndexRecordOption::WithFreqsAndPositions,
                ));
                let speaker_q: Box<dyn Query> = Box::new(TermQuery::new(
                    Term::from_field_text(self.fields.speaker_name, token),
                    IndexRecordOption::WithFreqsAndPositions,
                ));
                Box::new(BooleanQuery::new(vec![
                    (Occur::Should, content_q),
                    (Occur::Should, speaker_q),
                ]))
            } else {
                let content_terms = tokens
                    .iter()
                    .map(|token| Term::from_field_text(self.fields.content, token))
                    .collect::<Vec<_>>();
                let speaker_terms = tokens
                    .iter()
                    .map(|token| Term::from_field_text(self.fields.speaker_name, token))
                    .collect::<Vec<_>>();
                Box::new(BooleanQuery::new(vec![
                    (Occur::Should, Box::new(PhraseQuery::new(content_terms))),
                    (Occur::Should, Box::new(PhraseQuery::new(speaker_terms))),
                ]))
            };
            clauses.push((Occur::Must, field_clause));
        }

        if !has_term_clause {
            return Ok(None);
        }
        if let Some(owner_type) = owner_type {
            clauses.push((
                Occur::Must,
                exact_term_query(self.fields.owner_type, owner_type.as_str()),
            ));
        }
        if let Some(owner_id) = owner_id {
            clauses.push((
                Occur::Must,
                exact_term_query(self.fields.owner_id, owner_id),
            ));
        }
        if let Some(topic_id) = topic_id {
            clauses.push((
                Occur::Must,
                exact_term_query(self.fields.topic_id, topic_id),
            ));
        }
        Ok(Some(Box::new(BooleanQuery::new(clauses))))
    }
}

pub fn hub_search_messages(
    search: Option<&SearchRuntime>,
    connection: &mut Connection,
    request: &HubSearchRequest,
) -> ServiceResult<HubSearchResponse> {
    let trimmed = request.query.trim();
    if request.owner_id.is_some() && request.owner_type.is_none() {
        return Err(ServiceError::InvalidRequest(
            "search ownerId filter requires ownerType".to_string(),
        ));
    }
    if request.topic_id.is_some() && request.owner_id.is_none() {
        return Err(ServiceError::InvalidRequest(
            "search topic filter requires ownerId and ownerType".to_string(),
        ));
    }
    let sort_mode = request.sort.as_deref().unwrap_or("time");
    if sort_mode != "time" && sort_mode != "rank" {
        return Err(ServiceError::InvalidRequest(format!(
            "unsupported search sort mode: {sort_mode}"
        )));
    }
    if sort_mode == "rank" && request.cursor.is_some() {
        return Err(ServiceError::InvalidRequest(
            "cursor pagination is only supported in time sort mode".to_string(),
        ));
    }
    if trimmed.is_empty() {
        return Ok(HubSearchResponse {
            items: Vec::new(),
            total: Some(0),
            next_cursor: None,
        });
    }

    let limit = request.limit.unwrap_or(50).clamp(1, 200);
    let offset = request.offset.unwrap_or(0).min(1000);
    let start_time = request
        .time_range
        .as_ref()
        .and_then(|range| range.start)
        .or(request.start_time);
    let end_time = request
        .time_range
        .as_ref()
        .and_then(|range| range.end)
        .or(request.end_time);

    let all_terms: Vec<&str> = trimmed.split_whitespace().collect();
    let indexed_terms: Vec<&str> = all_terms
        .iter()
        .copied()
        .filter(|term| is_tantivy_indexed_term(term))
        .collect();
    let short_terms: Vec<&str> = all_terms
        .iter()
        .copied()
        .filter(|term| !is_tantivy_indexed_term(term))
        .collect();

    if sort_mode == "rank" && !indexed_terms.is_empty() {
        if let Some(runtime) = search {
            const MAX_TANTIVY_SCAN: usize = 8000;
            let needed = offset.saturating_add(limit);
            let target_matches = needed.saturating_add(1);
            let mut tantivy_offset = 0usize;
            let mut matched: Vec<HubSearchItem> = Vec::new();
            let mut seen_row_ids: HashSet<i64> = HashSet::new();
            let mut supported = true;

            while tantivy_offset < MAX_TANTIVY_SCAN {
                let batch_limit = if tantivy_offset == 0 {
                    needed.saturating_mul(5).clamp(100, 1000)
                } else {
                    1000
                }
                .min(MAX_TANTIVY_SCAN - tantivy_offset);
                let Some((row_ids, exhausted)) = runtime
                    .hub_search_candidate_row_ids(
                        &indexed_terms,
                        request.owner_type.map(OwnerType::from),
                        request.owner_id.as_deref(),
                        request.topic_id.as_deref(),
                        batch_limit,
                        tantivy_offset,
                    )
                    .map_err(ServiceError::internal)?
                else {
                    supported = false;
                    break;
                };
                if row_ids.is_empty() {
                    break;
                }
                tantivy_offset += row_ids.len();
                let fresh_row_ids: Vec<i64> = row_ids
                    .into_iter()
                    .filter(|id| seen_row_ids.insert(*id))
                    .collect();
                if !fresh_row_ids.is_empty() {
                    let mut batch_items = hydrate_hub_rank_candidates(
                        connection,
                        &fresh_row_ids,
                        &all_terms,
                        &short_terms,
                        request,
                        start_time,
                        end_time,
                    )
                    .map_err(ServiceError::internal)?;
                    matched.append(&mut batch_items);
                }
                if exhausted || matched.len() >= target_matches {
                    break;
                }
            }

            // If Tantivy returned hits, serve BM25 ranking; if 0 hits (e.g. mid-identifier
            // substring across Jieba token boundary), fall back to SQLite substring scan.
            if supported && (!matched.is_empty() || offset > 0) {
                let total = matched.len();
                let items = matched.into_iter().skip(offset).take(limit).collect();
                return Ok(HubSearchResponse {
                    items,
                    total: Some(total),
                    next_cursor: None,
                });
            }
        }
    }

    hub_search_sqlite_time(connection, &all_terms, request, start_time, end_time, limit)
        .map_err(ServiceError::internal)
}

#[inline]
fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{3040}'..='\u{30FF}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{AC00}'..='\u{D7AF}'
            | '\u{F900}'..='\u{FAFF}'
    )
}

#[inline]
fn is_tantivy_indexed_term(term: &str) -> bool {
    term.chars().count() >= 3 || term.chars().any(is_cjk_char)
}

#[allow(clippy::too_many_arguments)]
fn hydrate_hub_rank_candidates(
    connection: &mut Connection,
    row_ids: &[i64],
    all_terms: &[&str],
    short_terms: &[&str],
    request: &HubSearchRequest,
    start_time: Option<i64>,
    end_time: Option<i64>,
) -> Result<Vec<HubSearchItem>> {
    let tx = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
    let placeholders = std::iter::repeat_n("?", row_ids.len())
        .collect::<Vec<_>>()
        .join(",");
    let mut sql = format!(
        "SELECT m.row_id, m.msg_id, t.topic_id, m.role, m.speaker_name,
                m.timestamp AS ts,
                COALESCE(NULLIF(t.display_name, ''), t.topic_id) AS topic_title,
                t.owner_id, t.owner_type,
                substr(m.content, 1, 262144) AS content
         FROM messages m
         INNER JOIN topics t ON t.topic_row_id = m.topic_row_id
         INNER JOIN owners o ON o.owner_type = t.owner_type AND o.owner_id = t.owner_id
         WHERE m.row_id IN ({placeholders})
           AND m.deleted_at IS NULL
           AND m.hub_visible = 1
           AND t.deleted_at IS NULL
           AND o.deleted_at IS NULL
           AND t.is_sidechat = 0
           AND t.is_archived = 0
           AND {HUB_ALLOWED_OWNER_SQL}"
    );
    let mut bind_values: Vec<SqlValue> = row_ids.iter().copied().map(SqlValue::Integer).collect();
    for term in short_terms {
        sql.push_str(" AND instr(lower(m.content), lower(?)) > 0");
        bind_values.push(SqlValue::Text((*term).to_string()));
    }
    append_hub_search_filters(&mut sql, &mut bind_values, request, start_time, end_time);

    let mut by_row_id: HashMap<i64, HubSearchItem> = HashMap::new();
    {
        let mut statement = tx.prepare(&sql)?;
        let rows = statement.query_map(params_from_iter(bind_values.iter()), |row| {
            let row_id: i64 = row.get(0)?;
            let raw_owner_type: String = row.get(8)?;
            let raw_content: String = row.get(9)?;
            let cleaned = clean_search_text(&raw_content);
            Ok((
                row_id,
                HubSearchItem {
                    msg_id: row.get(1)?,
                    topic_id: row.get(2)?,
                    role: row.get(3)?,
                    speaker_name: row.get(4)?,
                    timestamp: row.get(5)?,
                    topic_title: row.get(6)?,
                    owner_id: row.get(7)?,
                    owner_type: if raw_owner_type == "group" {
                        vcp_hub_contract::HubOwnerType::Group
                    } else {
                        vcp_hub_contract::HubOwnerType::Agent
                    },
                    snippet: build_highlight_snippet(&cleaned, all_terms, 96),
                },
            ))
        })?;
        for row in rows {
            let (row_id, item) = row?;
            by_row_id.insert(row_id, item);
        }
    }
    tx.commit()?;

    let mut ordered = Vec::with_capacity(by_row_id.len());
    for row_id in row_ids {
        if let Some(item) = by_row_id.remove(row_id) {
            ordered.push(item);
        }
    }
    Ok(ordered)
}

fn hub_search_sqlite_time(
    connection: &mut Connection,
    all_terms: &[&str],
    request: &HubSearchRequest,
    start_time: Option<i64>,
    end_time: Option<i64>,
    limit: usize,
) -> Result<HubSearchResponse> {
    let tx = connection.transaction_with_behavior(TransactionBehavior::Deferred)?;
    let mut sql = format!(
        "SELECT m.msg_id, t.topic_id, m.role, m.speaker_name,
                m.timestamp AS ts,
                COALESCE(NULLIF(t.display_name, ''), t.topic_id) AS topic_title,
                t.owner_id, t.owner_type,
                substr(m.content, 1, 262144) AS content
         FROM messages m
         INNER JOIN topics t ON t.topic_row_id = m.topic_row_id
         INNER JOIN owners o ON o.owner_type = t.owner_type AND o.owner_id = t.owner_id
         WHERE m.deleted_at IS NULL
           AND m.hub_visible = 1
           AND t.deleted_at IS NULL
           AND o.deleted_at IS NULL
           AND t.is_sidechat = 0
           AND t.is_archived = 0
           AND {HUB_ALLOWED_OWNER_SQL}"
    );
    let mut bind_values: Vec<SqlValue> = Vec::new();
    for term in all_terms {
        sql.push_str(" AND instr(lower(m.content), lower(?)) > 0");
        bind_values.push(SqlValue::Text((*term).to_string()));
    }
    append_hub_search_filters(&mut sql, &mut bind_values, request, start_time, end_time);
    if let Some(cursor) = &request.cursor {
        sql.push_str(
            " AND m.timestamp <= ? AND (m.timestamp, t.owner_type, t.owner_id, t.topic_id, m.msg_id) < (?, ?, ?, ?, ?)",
        );
        bind_values.push(SqlValue::Integer(cursor.before_timestamp));
        bind_values.push(SqlValue::Integer(cursor.before_timestamp));
        bind_values.push(SqlValue::Text(cursor.before_owner_type.clone()));
        bind_values.push(SqlValue::Text(cursor.before_owner_id.clone()));
        bind_values.push(SqlValue::Text(cursor.before_topic_id.clone()));
        bind_values.push(SqlValue::Text(cursor.before_message_id.clone()));
    }
    sql.push_str(
        " ORDER BY m.timestamp DESC, t.owner_type DESC, t.owner_id DESC, t.topic_id DESC, m.msg_id DESC LIMIT ?",
    );
    bind_values.push(SqlValue::Integer((limit + 1) as i64));

    let mut items = {
        let mut statement = tx.prepare(&sql)?;
        let rows = statement.query_map(params_from_iter(bind_values.iter()), |row| {
            let raw_owner_type: String = row.get(7)?;
            let raw_content: String = row.get(8)?;
            let cleaned = clean_search_text(&raw_content);
            Ok(HubSearchItem {
                msg_id: row.get(0)?,
                topic_id: row.get(1)?,
                role: row.get(2)?,
                speaker_name: row.get(3)?,
                timestamp: row.get(4)?,
                topic_title: row.get(5)?,
                owner_id: row.get(6)?,
                owner_type: if raw_owner_type == "group" {
                    vcp_hub_contract::HubOwnerType::Group
                } else {
                    vcp_hub_contract::HubOwnerType::Agent
                },
                snippet: build_highlight_snippet(&cleaned, all_terms, 96),
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    tx.commit()?;

    let has_more = items.len() > limit;
    if has_more {
        items.truncate(limit);
    }
    let next_cursor = if has_more {
        items.last().map(|last| HubSearchCursor {
            before_timestamp: last.timestamp,
            before_owner_type: last.owner_type.as_str().to_string(),
            before_owner_id: last.owner_id.clone(),
            before_topic_id: last.topic_id.clone(),
            before_message_id: last.msg_id.clone(),
        })
    } else {
        None
    };

    Ok(HubSearchResponse {
        items,
        total: None,
        next_cursor,
    })
}

fn append_hub_search_filters(
    sql: &mut String,
    bind_values: &mut Vec<SqlValue>,
    request: &HubSearchRequest,
    start_time: Option<i64>,
    end_time: Option<i64>,
) {
    if let Some(owner_type) = request.owner_type {
        sql.push_str(" AND t.owner_type = ?");
        bind_values.push(SqlValue::Text(owner_type.as_str().to_string()));
    }
    if let Some(owner_id) = &request.owner_id {
        sql.push_str(" AND t.owner_id = ?");
        bind_values.push(SqlValue::Text(owner_id.clone()));
    }
    if let Some(topic_id) = &request.topic_id {
        sql.push_str(" AND t.topic_id = ?");
        bind_values.push(SqlValue::Text(topic_id.clone()));
    }
    if let Some(role) = &request.role {
        sql.push_str(" AND m.role = ?");
        bind_values.push(SqlValue::Text(role.clone()));
    }
    if let Some(speaker_agent_id) = &request.speaker_agent_id {
        sql.push_str(" AND m.speaker_agent_id = ?");
        bind_values.push(SqlValue::Text(speaker_agent_id.clone()));
    }
    if let Some(start) = start_time {
        sql.push_str(" AND m.timestamp >= ?");
        bind_values.push(SqlValue::Integer(start));
    }
    if let Some(end) = end_time {
        sql.push_str(" AND m.timestamp <= ?");
        bind_values.push(SqlValue::Integer(end));
    }
}

pub(crate) fn build_highlight_snippet(
    content: &str,
    terms: &[&str],
    window_chars: usize,
) -> String {
    let chars: Vec<char> = content.chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    let lower_chars: Vec<char> = chars.iter().map(|c| c.to_ascii_lowercase()).collect();
    let needles: Vec<Vec<char>> = terms
        .iter()
        .filter(|term| !term.is_empty())
        .map(|term| term.chars().map(|c| c.to_ascii_lowercase()).collect())
        .collect();

    let first_hit = needles
        .iter()
        .filter_map(|needle| find_char_subslice(&lower_chars, needle, 0))
        .min();

    let total_chars = chars.len();
    let (start_char, prefix_ellipsis) = match first_hit {
        Some(pos) => {
            let half = window_chars / 2;
            if pos > half {
                (pos - half, true)
            } else {
                (0, false)
            }
        }
        None => (0, false),
    };
    let end_char = (start_char + window_chars).min(total_chars);
    let suffix_ellipsis = end_char < total_chars;

    let window_orig = &chars[start_char..end_char];
    let window_lower = &lower_chars[start_char..end_char];

    let mut marks: Vec<(usize, usize)> = Vec::new();
    for needle in &needles {
        let mut from = 0;
        while let Some(pos) = find_char_subslice(window_lower, needle, from) {
            let end = pos + needle.len();
            marks.push((pos, end));
            from = end;
        }
    }
    marks.sort_unstable_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)));

    let mut out = String::with_capacity(content.len().min(512) + 64);
    if prefix_ellipsis {
        out.push('…');
    }
    let mut cursor = 0;
    for (start, end) in marks {
        if start < cursor {
            continue;
        }
        for &ch in &window_orig[cursor..start] {
            out.push(ch);
        }
        out.push_str("<mark>");
        for &ch in &window_orig[start..end] {
            out.push(ch);
        }
        out.push_str("</mark>");
        cursor = end;
    }
    for &ch in &window_orig[cursor..] {
        out.push(ch);
    }
    if suffix_ellipsis {
        out.push('…');
    }
    out
}

fn find_char_subslice(haystack: &[char], needle: &[char], from: usize) -> Option<usize> {
    if needle.is_empty() || from + needle.len() > haystack.len() {
        return None;
    }
    haystack[from..]
        .windows(needle.len())
        .position(|window| window == needle)
        .map(|offset| from + offset)
}

fn build_schema() -> Schema {
    let mut builder = Schema::builder();
    let text_indexing = TextFieldIndexing::default()
        .set_tokenizer(JIEBA_TOKENIZER)
        .set_index_option(IndexRecordOption::WithFreqsAndPositions);
    let text = TextOptions::default().set_indexing_options(text_indexing);

    builder.add_u64_field("row_id", INDEXED | FAST | STORED);
    builder.add_u64_field("topic_row_id", INDEXED);
    builder.add_text_field("owner_type", STRING);
    builder.add_text_field("owner_id", STRING);
    builder.add_text_field("topic_id", STRING);
    builder.add_text_field("speaker_name", text.clone());
    builder.add_text_field("content", text);
    builder.build()
}

fn exact_term_query(field: Field, value: &str) -> Box<dyn Query> {
    Box::new(TermQuery::new(
        Term::from_field_text(field, value),
        IndexRecordOption::Basic,
    ))
}

fn normalize_query_syntax(query: &str) -> String {
    query
        .split([',', '，'])
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| {
            if let Some(inner) = part.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
                let term = inner.split(':').next().unwrap_or_default().trim();
                return format!("-{term}");
            }
            if let Some(inner) = part.strip_prefix('{').and_then(|v| v.strip_suffix('}')) {
                let (terms, weight) = match inner.rsplit_once(':') {
                    Some((terms, weight)) if weight.trim().parse::<f32>().is_ok() => {
                        (terms, Some(weight.trim()))
                    }
                    _ => (inner, None),
                };
                let group = format!(
                    "({})",
                    terms
                        .split('|')
                        .map(str::trim)
                        .filter(|term| !term.is_empty())
                        .collect::<Vec<_>>()
                        .join(" OR ")
                );
                return weight
                    .map(|weight| format!("{group}^{weight}"))
                    .unwrap_or(group);
            }
            if let Some(inner) = part.strip_prefix('(').and_then(|v| v.strip_suffix(')')) {
                if let Some((term, weight)) = inner.rsplit_once(':') {
                    if weight.trim().parse::<f32>().is_ok() {
                        return format!("{}^{}", term.trim(), weight.trim());
                    }
                }
            }
            part.to_string()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::{normalize_query_syntax, MemorySearchRequest, SearchRuntime};
    use crate::{
        domain::{OwnerKey, OwnerRecord, OwnerType, TopicDefinition, TopicKey, TopicSource},
        ingest::{prepare_history_messages, sha256_bytes},
        storage::Database,
    };
    use serde_json::json;

    #[test]
    fn converts_legacy_deepmemo_query_syntax() {
        assert_eq!(
            normalize_query_syntax("VCP,[闲聊],{bug|修复:1.3},(代码:1.1)"),
            "VCP -闲聊 (bug OR 修复)^1.3 代码^1.1"
        );
    }

    #[test]
    fn hub_search_and_deepmemo_cover_cjk_rank_fallback_cursors_and_archived_topics() {
        use super::{hub_search_messages, HubSearchCursor, HubSearchRequest};
        use crate::storage::OwnerHubMetadata;

        let directory = tempfile::tempdir().expect("create hub search dir");
        let database =
            Database::open(&directory.path().join("chat.sqlite3")).expect("open database");

        let seed_owner = |owner_type: OwnerType, owner_id: &str, mode: &str, topics: &[&str]| {
            let owner = OwnerRecord {
                key: OwnerKey {
                    owner_type,
                    owner_id: owner_id.to_string(),
                },
                display_name: owner_id.to_string(),
                config_path: directory.path().join(format!("{owner_id}/config.json")),
                topics: topics
                    .iter()
                    .map(|tid| TopicDefinition {
                        topic_id: (*tid).to_string(),
                        display_name: Some(format!("Title {tid}")),
                        created_at: Some(1),
                        metadata: json!({}),
                    })
                    .collect(),
            };
            let hub_meta = OwnerHubMetadata {
                owner_mode: mode.to_string(),
                metadata_json: json!({"mode": mode}).to_string(),
                sidechat_topic_ids: std::collections::HashSet::new(),
                archived_topics: Vec::new(),
            };
            let user_data_dir = directory.path().join("UserData");
            database
                .upsert_owner_projected(&owner, &hub_meta, &user_data_dir)
                .expect("seed owner");
        };

        seed_owner(
            OwnerType::Agent,
            "agent-1",
            "",
            &["topic-1", "topic-archived", "sidechat_100_abcd"],
        );
        seed_owner(OwnerType::Group, "group-ok", "sequential", &["topic-g"]);
        seed_owner(OwnerType::Group, "group-game", "game", &["topic-game"]);

        let ingest =
            |owner_type: OwnerType, owner_id: &str, topic_id: &str, msgs: serde_json::Value| {
                let bytes = serde_json::to_vec(&msgs).expect("serialize");
                let prepared =
                    prepare_history_messages(&bytes, owner_type, owner_id, topic_id, &[])
                        .expect("prepare");
                database
                    .ingest_topic(
                        &TopicSource {
                            key: TopicKey {
                                owner_type,
                                owner_id: owner_id.to_string(),
                                topic_id: topic_id.to_string(),
                            },
                            source_path: directory
                                .path()
                                .join(format!("{owner_id}/{topic_id}/history.json")),
                        },
                        &prepared,
                        1,
                        bytes.len() as i64,
                        &sha256_bytes(&bytes),
                    )
                    .expect("ingest");
            };

        ingest(
            OwnerType::Agent,
            "agent-1",
            "topic-1",
            json!([
                {"id": "m1", "role": "user", "content": "测试 [闲聊] 与 {a:1} 以及 (foo 和 a:b 部署 _fileManagerData", "timestamp": 100},
                {"id": "m2", "role": "assistant", "content": "第二次 部署 任务", "timestamp": 200},
                {"id": "m3", "role": "user", "content": "第三次 部署 同时间戳", "timestamp": 200}
            ]),
        );
        ingest(
            OwnerType::Agent,
            "agent-1",
            "topic-archived",
            json!([
                {"id": "ma1", "role": "assistant", "content": "归档长期记忆 量子纠缠实验", "timestamp": 150}
            ]),
        );
        database
            .connection
            .lock()
            .execute(
                "UPDATE topics SET is_archived = 1 WHERE owner_id='agent-1' AND topic_id='topic-archived'",
                [],
            )
            .expect("mark topic archived");
        ingest(
            OwnerType::Agent,
            "agent-1",
            "sidechat_100_abcd",
            json!([{"id": "ms", "role": "user", "content": "[闲聊] 部署 sidechat", "timestamp": 300}]),
        );
        ingest(
            OwnerType::Group,
            "group-ok",
            "topic-g",
            json!([{"id": "mg", "role": "assistant", "name": "Nova", "agentId": "agent-nova", "content": "群聊 部署 成功", "timestamp": 250}]),
        );
        ingest(
            OwnerType::Group,
            "group-game",
            "topic-game",
            json!([{"id": "mgame", "role": "user", "content": "[闲聊] 部署 游戏群", "timestamp": 400}]),
        );

        let runtime = SearchRuntime::new(directory.path().join("search-index"), database.clone());
        let mut conn = database.try_acquire_read_conn().expect("read conn");

        // Punctuation queries and mid-identifier substring (`fileManager`) must both work in rank mode.
        for q in ["[闲聊]", "{a:1}", "(foo", "a:b", "fileManager"] {
            let res = hub_search_messages(
                Some(&runtime),
                &mut conn,
                &HubSearchRequest {
                    query: q.to_string(),
                    sort: Some("rank".to_string()),
                    limit: Some(10),
                    offset: Some(0),
                    ..Default::default()
                },
            )
            .expect("rank query should succeed");
            assert_eq!(
                res.items.len(),
                1,
                "query {q} should match only live whitelisted m1"
            );
            assert_eq!(res.items[0].msg_id, "m1");
            assert!(res.items[0].snippet.contains("<mark>"));
        }

        // DeepMemo recalls archived topics (`is_archived = 1`), while Hub search excludes them.
        let memo_windows = runtime
            .search_memories(&MemorySearchRequest {
                query: "量子纠缠".to_string(),
                owner_type: OwnerType::Agent,
                owner_id: "agent-1".to_string(),
                current_topic_id: Some("topic-1".to_string()),
                exclude_current_topic: true,
                window_before: 2,
                window_after: 2,
                candidate_limit: 10,
                result_limit: 5,
                max_chars: 10_000,
            })
            .expect("DeepMemo archived search");
        assert_eq!(memo_windows.len(), 1);
        assert_eq!(memo_windows[0].topic_id, "topic-archived");
        assert_eq!(
            memo_windows[0].messages[0].content,
            "归档长期记忆 量子纠缠实验"
        );

        let hub_archived = hub_search_messages(
            Some(&runtime),
            &mut conn,
            &HubSearchRequest {
                query: "量子纠缠".to_string(),
                sort: Some("rank".to_string()),
                limit: Some(10),
                ..Default::default()
            },
        )
        .expect("hub archived filter");
        assert!(hub_archived.items.is_empty());

        // Short <3 char CJK term with 5-tuple cursor pagination (including equal timestamp tie-breaking).
        let page1 = hub_search_messages(
            Some(&runtime),
            &mut conn,
            &HubSearchRequest {
                query: "部署".to_string(),
                sort: Some("time".to_string()),
                limit: Some(2),
                ..Default::default()
            },
        )
        .expect("short term page 1");
        assert_eq!(
            page1
                .items
                .iter()
                .map(|i| i.msg_id.as_str())
                .collect::<Vec<_>>(),
            vec!["mg", "m3"]
        );
        let cursor = page1.next_cursor.expect("page 1 must emit nextCursor");
        assert_eq!(
            cursor,
            HubSearchCursor {
                before_timestamp: 200,
                before_owner_type: "agent".to_string(),
                before_owner_id: "agent-1".to_string(),
                before_topic_id: "topic-1".to_string(),
                before_message_id: "m3".to_string(),
            }
        );

        let page2 = hub_search_messages(
            Some(&runtime),
            &mut conn,
            &HubSearchRequest {
                query: "部署".to_string(),
                sort: Some("time".to_string()),
                limit: Some(2),
                cursor: Some(cursor),
                ..Default::default()
            },
        )
        .expect("short term page 2");
        assert_eq!(
            page2
                .items
                .iter()
                .map(|i| i.msg_id.as_str())
                .collect::<Vec<_>>(),
            vec!["m2", "m1"]
        );
        assert!(page2.next_cursor.is_none());

        // Filtering by ownerType alone (without ownerId) must work cleanly.
        let group_only = hub_search_messages(
            Some(&runtime),
            &mut conn,
            &HubSearchRequest {
                query: "部署".to_string(),
                owner_type: Some(vcp_hub_contract::HubOwnerType::Group),
                ..Default::default()
            },
        )
        .expect("ownerType-only filter should succeed");
        assert_eq!(
            group_only
                .items
                .iter()
                .map(|i| i.msg_id.as_str())
                .collect::<Vec<_>>(),
            vec!["mg"]
        );
    }
}
