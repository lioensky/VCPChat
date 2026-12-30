//! Internal native EditCode command. Transport wiring is a separate acceptance step.
use std::path::{Path, PathBuf};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use crate::{storage::{Store, Result}, edit::Step,
    edit_pipeline::{self, ValidatedPreparation}, validation::Receipt,
    validation_process::ValidatorProcess};

const BATCH_VALIDATION_CONCURRENCY: usize = 4;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    operation_id: String,
    project_id: String,
    file_path: String,
    reason: String,
    maid: Option<String>,
    steps: Vec<Step>,
    #[serde(default, alias="todoId")]
    todo: Option<Value>,
    #[serde(default)]
    best_effort: bool,
    #[serde(default = "reject_default")]
    reject_new_syntax: bool,
    #[serde(default)]
    expected_hash: Option<String>,
    #[serde(default)]
    dry_run: bool,
}
fn reject_default() -> bool { true }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BatchRequest {
    operation_id: String,
    project_id: String,
    reason: String,
    maid: Option<String>,
    #[serde(alias = "todoId")]
    todo: Option<Value>,
    files: Vec<BatchEntry>,
    #[serde(default)]
    dry_run: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BatchEntry {
    file_path: String,
    steps: Vec<Step>,
    #[serde(default = "reject_default")]
    reject_new_syntax: bool,
    expected_hash: Option<String>,
}

#[derive(Clone, Eq, PartialEq, Hash)]
#[cfg(any(unix, windows))]
struct FileIdentity(u64, u64);

#[derive(Clone, Eq, PartialEq, Hash)]
#[cfg(not(any(unix, windows)))]
struct FileIdentity(PathBuf);

#[cfg(unix)]
fn batch_file_identity(path: &Path) -> Result<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let metadata = std::fs::metadata(path)?;
    Ok(FileIdentity(metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn batch_file_identity(path: &Path) -> Result<FileIdentity> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
    let file = std::fs::File::open(path)?;
    let mut info = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // File owns the handle and Windows initializes the output on success.
    let info = unsafe {
        if GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        info.assume_init()
    };
    Ok(FileIdentity(
        info.dwVolumeSerialNumber.into(),
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

#[cfg(not(any(unix, windows)))]
fn batch_file_identity(path: &Path) -> Result<FileIdentity> {
    Ok(FileIdentity(path.canonicalize()?))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct WriteEvidence {
    batch_id: Option<i64>,
    actor: Option<String>,
    created_at: Option<String>,
    external: bool,
}

impl WriteEvidence {
    fn unrecorded() -> Self {
        Self { batch_id: None, actor: Some("外部".into()), created_at: None, external: true }
    }
}

struct Revision {
    evidence: WriteEvidence,
    before: Option<String>,
    after: Option<String>,
}

// Both durable edit paths publish nodes; batch plans need not store placements.
fn revisions(store: &Store, project: &str, path: &str, live: &str) -> Result<Vec<Revision>> {
    use rusqlite::OptionalExtension;
    let state: Option<Option<String>> = store.db.query_row(
        "SELECT hash FROM file_state WHERE project_id=? AND file_path=?",
        [project,path], |row| row.get(0)).optional()?;
    let Some(hash) = state else { return Ok(Vec::new()) };
    let mut rows = Vec::new();
    if hash.as_deref() != Some(live) {
        rows.push(Revision { evidence: WriteEvidence::unrecorded(), before: hash, after: Some(live.into()) });
    }
    let mut stmt = store.db.prepare(
        "SELECT n.batch_id,b.maid,n.created_at,n.op,n.before_hash,n.after_hash
         FROM nodes n LEFT JOIN batches b ON b.id=n.batch_id AND b.project_id=n.project_id
         WHERE n.project_id=? AND n.file_path=? ORDER BY n.id DESC LIMIT 16")?;
    for row in stmt.query_map([project,path], |r| {
        let external = r.get::<_,String>(3)? == "external";
        let actor = if external { Some("外部".into()) } else { r.get(1)? };
        Ok(Revision {
            evidence: WriteEvidence { batch_id:r.get(0)?, actor, created_at:r.get(2)?, external },
            before:r.get(4)?, after:r.get(5)?,
        })
    })? { rows.push(row?); }
    Ok(rows)
}

// Diagnostics are evidence, not proof that a particular writer broke the anchor.
fn planning_failure(store: &Store, project: &str, maid: Option<&str>,
    rejected: &edit_pipeline::RejectedPreparation) -> Value {
    let mut result = json!({"state":"planningRejected","filePath":rejected.relative,
        "sourceHash":rejected.snapshot_hash,"outcome":rejected.outcome});
    let miss = rejected.outcome.errors.iter().any(|e| matches!(e.message.as_str(),
        "target not found" | "elision anchors not found" | "expect anchor not found within drift budget"
        | "symbol not found in snapshot outline"));
    if miss {
        if let Ok(history) = revisions(store, project, &rejected.relative, &rejected.snapshot_hash) {
            if let Some(r) = history.into_iter().find(|r| r.evidence.external || maid != r.evidence.actor.as_deref()) {
                result["recentWrite"] = json!(r.evidence);
            }
        }
    }
    result
}

// Walk backwards by content, not by old line numbers: edits above the symbol
// may have shifted it. An intervening edit of beta must not hide a change to alpha.
fn symbol_conflict(store: &Store, project: &str, maid: Option<&str>, steps: &[Step],
    expected: Option<&str>, edit: &edit_pipeline::ReadyEdit) -> Result<Option<Value>> {
    use crate::{edit::Action, symbol_address::{self, Selection}};
    if expected.is_some() || edit.plan.expected_hash == edit.plan.after_hash { return Ok(None); }
    let mut pending = Vec::new();
    for p in &edit.plan.outcome.placements {
        if p.op != "symbol" { continue; }
        let st = steps.iter().find(|s| s.step == p.step).ok_or("missing planned step")?;
        let current = &edit.snapshot.text[p.original_start_byte..p.original_end_byte];
        if st.expect.as_ref().is_some_and(|s| {
            let s = s.replace("\r\n", "\n").replace('\r', "\n");
            s.strip_suffix('\n').unwrap_or(&s) == current.strip_suffix('\n').unwrap_or(current)
        }) { continue; }
        pending.push((st,p,current));
    }
    if pending.is_empty() { return Ok(None); }
    let path = &edit.path.relative;
    let history = revisions(store,project,path,&edit.snapshot.hash)?;
    let own = |e: &WriteEvidence| !e.external && maid == e.actor.as_deref();
    if history.iter().all(|r| own(&r.evidence)) { return Ok(None); }
    let lang = crate::lang::Lang::from_path(&edit.path.absolute).ok_or("missing edit language")?;
    let mut parser = tree_sitter::Parser::new();
    let mut cursor = edit.snapshot.hash.as_str();
    let mut budget = 16 * 1024 * 1024usize;
    for revision in &history {
        if pending.is_empty() { break; }
        let e = &revision.evidence;
        let uncertain = |reason: &str| Some(json!({"state":"planningRejected","filePath":path,
            "sourceHash":edit.snapshot.hash,"code":"SYMBOL_HISTORY_UNCERTAIN",
            "message":format!("{reason}，请重读后使用完整 expect 或局部 target")}));
        if revision.after.as_deref() != Some(cursor) { return Ok(uncertain("符号历史链不连续")); }
        let prior = if let Some(hash) = revision.before.as_deref() {
            cursor = hash;
            let size: usize = store.db.query_row("SELECT size FROM blobs WHERE hash=?",[hash],|r|r.get(0))?;
            if size > budget { return Ok(uncertain("符号历史检查超出预算")); }
            budget -= size;
            Store::text_blob(&store.db,hash)?
        } else { None };
        let text = prior.as_deref().unwrap_or("");
        let outline = crate::symbols::outline(lang,text,&mut parser)?;
        if outline.has_error { return Ok(uncertain("历史符号无法可靠定位")); }
        let lines: Vec<_> = text.split_inclusive('\n').collect();
        let mut next = Vec::new();
        for (st,p,current) in pending {
            let Action::Symbol {symbol,body,pick,line,..} = &st.action else { unreachable!() };
            let unchanged = match symbol_address::select(&outline.symbols,symbol,*pick,*line) {
                Ok(Selection::Found(i)) => {
                    let (a,b) = symbol_address::range(&outline.symbols[i],*body,0,lines.len())?;
                    lines[a-1..b].iter().copied().eq(current.split_inclusive('\n'))
                }
                Ok(Selection::NotFound) => false,
                _ => return Ok(uncertain("历史符号定位有歧义")),
            };
            if unchanged { next.push((st,p,current)); continue; }
            if !own(e) {
                let batch = e.batch_id.map(|id|format!("b{id}")).unwrap_or_else(||"未入账".into());
                return Ok(Some(json!({"state":"planningRejected","filePath":path,
                    "code":"SYMBOL_WRITE_CONFLICT","sourceHash":edit.snapshot.hash,
                    "recentWrite":e,"step":st.step,"symbol":symbol,
                    "startLine":p.original_start_line,"endLine":p.original_end_line,
                    "message":format!("整符号覆盖冲突：#{symbol} 当前 L{}–L{}，最近变更 @{} ({batch})；请重读后使用完整 expect 或局部 target",p.original_start_line,p.original_end_line,e.actor.as_deref().unwrap_or("未署名"))})));
            }
        }
        pending = next;
    }
    Ok(None)
}

async fn execute_batch(store: &mut Store, params: &Value, allowed_roots: &[PathBuf],
    review_file: impl AsyncFn(&str, &str, &str) -> std::result::Result<crate::validation::Review, String>,
) -> Result<Value> {
    use crate::file_commit::{self, Change, Plan};
    let batch: BatchRequest = serde_json::from_value(params.clone())?;
    if batch.operation_id.is_empty() || batch.operation_id.len() > 128
        || batch.project_id.is_empty() || batch.project_id.len() > 64
        || batch.reason.trim().is_empty() || batch.reason.len() > 2000
        || batch.maid.as_ref().is_some_and(|s| s.trim().is_empty() || s.len() > 128)
        || batch.files.is_empty() || batch.files.len() > 200
        || batch.files.iter().any(|file| file.file_path.is_empty() || file.file_path.len() > 4096
            || file.steps.is_empty() || file.steps.len() > 200
            || file.expected_hash.as_ref().is_some_and(|hash| hash.len() != 64
                || !hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))) {
        return Err("invalid native batch edit request or budget".into());
    }
    let dry_run = batch.dry_run;
    let request_hash = format!("{:x}", Sha256::digest(
        serde_json::to_vec(&json!({"method":"edit.execute","params":params}))?));
    let mut plan = Plan {
        project_id: batch.project_id, root: PathBuf::new(), kind: "edit".into(),
        reason: batch.reason, maid: batch.maid, changes: Vec::new(), review: json!({}),
    };
    if !dry_run {
        if file_commit::operation_status(store, &batch.operation_id)?.is_some() {
            // commit replays or resumes the stored plan before consulting the supplied plan image.
            return file_commit::commit(store, &batch.operation_id, &request_hash, plan, allowed_roots);
        }
        let status = store.query("operation.status", &json!({"operationId":batch.operation_id}))?;
        if status.get("state").and_then(Value::as_str) != Some("unknown") {
            if status.get("requestHash").and_then(Value::as_str) != Some(&request_hash) {
                return Err("operationId reused with different request".into());
            }
            return match status.get("state").and_then(Value::as_str) {
                Some("committed" | "planningRejected" | "syntaxRejected") =>
                    status.get("result").cloned().ok_or_else(|| "missing operation result".into()),
                _ => Err("previous operation is not replayable; query its status".into()),
            };
        }
    }
    let project = store.query("store.getProject", &json!({"projectId":plan.project_id}))?;
    if project.get("deleted_at").is_some_and(|v| !v.is_null()) {
        return Err("project is deleted".into());
    }
    plan.root = project.get("root").and_then(Value::as_str)
        .ok_or("project missing or invalid root")?.into();
    let mut todo_id = None;
    for seq in crate::todo_refs::parse(batch.todo.as_ref())? {
        let todo = store.query("store.getTodoBySeq", &json!({"projectId":plan.project_id,"seq":seq}))?;
        let id = todo.get("id").and_then(Value::as_i64).filter(|id| *id > 0)
            .ok_or("referenced todo does not exist in this project")?;
        todo_id.get_or_insert(id);
    }
    let reject = |store: &mut Store, mut result: Value| {
        if let Some(object) = result.as_object_mut() {
            object.insert("operationId".into(), json!(batch.operation_id));
            if dry_run {
                object.insert("dryRun".into(), json!(true));
            }
        }
        if dry_run {
            return Ok(result);
        }
        persist_terminal_result(store, &batch.operation_id, &plan.project_id, &request_hash, result)
    };
    struct PreparedBatchItem {
        file_path: String,
        reject_new_syntax: bool,
        edit: edit_pipeline::ReadyEdit,
        identity: FileIdentity,
        after: crate::text_snapshot::TextSnapshot,
    }
    let mut prepared_items = Vec::with_capacity(batch.files.len());
    let mut identities = std::collections::HashSet::new();
    for file in batch.files {
        let edit = match edit_pipeline::prepare_with_expected(&plan.root, &file.file_path,
            allowed_roots, &file.steps, false, file.expected_hash.as_deref()) {
            Ok(edit_pipeline::Preparation::Ready(edit)) => edit,
            Ok(edit_pipeline::Preparation::Rejected(rejected)) => {
                let result = planning_failure(store, &plan.project_id, plan.maid.as_deref(), &rejected);
                return reject(store, result);
            }
            Err(message) => return reject(store, json!({
                "state":"planningRejected", "filePath":file.file_path, "message":message,
            })),
        };
        if let Some(conflict) = symbol_conflict(store, &plan.project_id, plan.maid.as_deref(),
            &file.steps, file.expected_hash.as_deref(), &edit)? {
            return reject(store, conflict);
        }
        let identity = batch_file_identity(&edit.path.absolute)?;
        if !identities.insert(identity.clone()) {
            return reject(store, json!({"state":"planningRejected", "filePath":file.file_path,
                "message":"duplicate edit file (same filesystem identity)"}));
        }
        let after = crate::text_snapshot::TextSnapshot::decode(edit.plan.bytes.clone())?;
        prepared_items.push(PreparedBatchItem {
            file_path: file.file_path,
            reject_new_syntax: file.reject_new_syntax,
            edit,
            identity,
            after,
        });
    }
    // Bounded concurrent validation across files (sliding window up to BATCH_VALIDATION_CONCURRENCY).
    let mut reviews: Vec<Option<crate::validation::Review>> = (0..prepared_items.len()).map(|_| None).collect();
    {
        use std::future::Future;
        use std::pin::Pin;
        use std::task::Poll;
        type ReviewFut<'a> = Pin<Box<dyn Future<Output = (usize, std::result::Result<crate::validation::Review, String>)> + 'a>>;
        let mut in_flight: Vec<ReviewFut<'_>> = Vec::with_capacity(BATCH_VALIDATION_CONCURRENCY);
        let mut next_idx = 0usize;
        let review_ref = &review_file;
        while next_idx < prepared_items.len() || !in_flight.is_empty() {
            while in_flight.len() < BATCH_VALIDATION_CONCURRENCY && next_idx < prepared_items.len() {
                let idx = next_idx;
                let item = &prepared_items[idx];
                next_idx += 1;
                in_flight.push(Box::pin(async move {
                    let res = review_ref(&item.edit.path.relative, &item.edit.snapshot.text, &item.after.text).await;
                    (idx, res)
                }));
            }
            let completed = std::future::poll_fn(|cx| {
                let mut done = Vec::new();
                let mut i = 0;
                while i < in_flight.len() {
                    match in_flight[i].as_mut().poll(cx) {
                        Poll::Ready(out) => {
                            drop(in_flight.swap_remove(i));
                            done.push(out);
                        }
                        Poll::Pending => {
                            i += 1;
                        }
                    }
                }
                if done.is_empty() {
                    Poll::Pending
                } else {
                    Poll::Ready(done)
                }
            })
            .await;
            for (idx, res) in completed {
                reviews[idx] = Some(res?);
            }
        }
    }
    let mut ready = Vec::with_capacity(prepared_items.len());
    let mut syntax_checked = serde_json::Map::new();
    let mut unsupported = Vec::new();
    for (item, review_opt) in prepared_items.into_iter().zip(reviews.into_iter()) {
        let review = review_opt.ok_or("missing batch validation review")?;
        let applicable = edit_pipeline::syntax_gate_applicable(&item.edit.path.absolute);
        syntax_checked.insert(item.edit.path.relative.clone(), json!(item.reject_new_syntax && (applicable || review.supported)));
        if !applicable && !review.supported { unsupported.push(item.edit.path.relative.clone()); }
        if review.rejects_syntax(item.reject_new_syntax) {
            return reject(store, json!({"state":"syntaxRejected", "filePath":item.file_path, "review":review}));
        }
        if item.reject_new_syntax && applicable {
            if let Some(line) = edit_pipeline::new_tree_sitter_error(&item.edit.path.absolute, &item.edit.snapshot.text, &item.after.text)? {
                return reject(store, json!({"state":"syntaxRejected", "filePath":item.file_path, "line":line,
                    "message":format!("new Tree-sitter syntax error at line {line}"), "review":review}));
            }
        }
        ready.push((item.edit, item.identity, item.after, review));
    }
    if dry_run {
        let mut counts = serde_json::Map::new();
        let mut previews = Vec::with_capacity(ready.len());
        for (edit, _identity, after, review) in ready {
            let unchanged = edit.plan.expected_hash == edit.plan.after_hash;
            let diff = crate::line_diff::unified(
                &edit.snapshot.text,
                &after.text,
                &format!("a/{}", edit.path.relative),
                &format!("b/{}", edit.path.relative),
                3,
                400,
                512 * 1024,
            )?;
            if !unchanged {
                counts.insert(edit.path.relative.clone(), json!({"added":diff.added, "removed":diff.removed}));
            }
            previews.push(json!({
                "filePath": edit.path.relative,
                "beforeHash": edit.plan.expected_hash,
                "afterHash": edit.plan.after_hash,
                "unchanged": unchanged,
                "diff": {
                    "text": diff.text,
                    "added": diff.added,
                    "removed": diff.removed,
                    "truncated": diff.truncated,
                },
                "review": review,
            }));
        }
        return Ok(json!({
            "dryRun": true,
            "operationId": batch.operation_id,
            "status": "ok",
            "files": previews,
            "review": {"syntaxChecked": syntax_checked, "unsupported": unsupported, "lineCounts": counts},
        }));
    }
    let mut counts = serde_json::Map::new();
    for (edit, identity, _after, _review) in ready {
        if let Err(message) = edit_pipeline::revalidate(&edit, allowed_roots) {
            return reject(store, json!({"state":"planningRejected", "filePath":edit.path.relative, "message":message}));
        }
        if batch_file_identity(&edit.path.absolute)? != identity {
            return reject(store, json!({"state":"planningRejected", "filePath":edit.path.relative,
                "message":"file identity changed during batch validation"}));
        }
        if edit.plan.expected_hash == edit.plan.after_hash { continue; }
        let stats = crate::line_diff::stats_bounded(std::str::from_utf8(&edit.snapshot.original)?,
            std::str::from_utf8(&edit.plan.bytes)?).map_err(|e| format!("line count rejected: {e}"))?;
        counts.insert(edit.path.relative.clone(), json!({"added":stats.added, "removed":stats.removed}));
        plan.changes.push(Change { path: edit.path.relative, before: Some(edit.snapshot.original),
            after: Some(edit.plan.bytes), op: "edit".into(), summary: None, todo_id });
    }
    plan.review = json!({"syntaxChecked":syntax_checked, "unsupported":unsupported, "lineCounts":counts});
    file_commit::commit(store, &batch.operation_id, &request_hash, plan, allowed_roots)
}

fn validate_operation_slot(tx: &rusqlite::Transaction<'_>, operation_id: &str,
    project_id: &str) -> Result<()> {
    let active: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM projects WHERE id=? AND deleted_at IS NULL)",
        [project_id], |r| r.get(0))?;
    if !active { return Err("project missing or deleted".into()); }
    let occupied: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM service_operations WHERE id=?
         UNION ALL SELECT 1 FROM file_commit_intents WHERE operation_id=?
         UNION ALL SELECT 1 FROM file_commit_plans WHERE operation_id=?)",
        rusqlite::params![operation_id, operation_id, operation_id], |r| r.get(0))?;
    if occupied { return Err("operation already exists; query status".into()); }
    Ok(())
}

fn insert_operation(tx: &rusqlite::Transaction<'_>, operation_id: &str,
    request_hash: &str, result: &Value) -> Result<()> {
    let encoded = serde_json::to_string(result)?;
    if encoded.len() > 2 * 1024 * 1024 {
        return Err("terminal result budget exceeded".into());
    }
    tx.execute(
        "INSERT INTO service_operations(id,request_hash,result,created_at)
         VALUES (?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
        rusqlite::params![operation_id, request_hash, encoded])?;
    Ok(())
}

fn persist_terminal_result(store: &mut Store, operation_id: &str, project_id: &str,
    request_hash: &str, result: Value) -> Result<Value> {
    let tx = store.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    validate_operation_slot(&tx, operation_id, project_id)?;
    insert_operation(&tx, operation_id, request_hash, &result)?;
    tx.commit()?;
    Ok(result)
}

pub async fn execute(store: &mut Store, params: &Value, allowed_roots: &[PathBuf],
    validator: &ValidatorProcess) -> Result<Value> {
    if params.get("files").is_some() {
        return execute_batch(store, params, allowed_roots,
            async |path, before, after| validator.review(path, before, after).await).await;
    }
    let request: Request = serde_json::from_value(params.clone())?;
    if request.operation_id.is_empty() || request.operation_id.len() > 128
        || request.project_id.is_empty() || request.project_id.len() > 64
        || request.file_path.is_empty() || request.file_path.len() > 4096
        || request.reason.trim().is_empty() || request.reason.len() > 2000
        || request.maid.as_ref().is_some_and(|s| s.trim().is_empty() || s.len() > 128)
        || request.steps.is_empty() || request.steps.len() > 200
        || request.expected_hash.as_ref().is_some_and(|hash| hash.len() != 64
            || !hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) {
        return Err("invalid native edit request or budget".into());
    }
    let request_hash = format!("{:x}", Sha256::digest(
        serde_json::to_vec(&json!({"method":"edit.execute","params":params}))?));
    if !request.dry_run {
        let status = store.query("operation.status", &json!({"operationId":request.operation_id}))?;
        if status["state"] != "unknown" {
            if status["requestHash"].as_str() != Some(&request_hash) {
                return Err("operationId reused with different request".into());
            }
            return match status["state"].as_str() {
                Some("committed") | Some("planningRejected") | Some("syntaxRejected") =>
                    Ok(status["result"].clone()),
                Some("prepared") => {
                    let intent = store.load_intent(&request.operation_id)?;
                    crate::commit_coordinator::resume(store, &intent, allowed_roots)
                }
                _ => Err("previous attempt with this operationId ended in conflict (before snapshot preserved, resource lock released); retry with a new operationId".into()),
            };
        }
    }
    let project = store.query("store.getProject", &json!({"projectId":request.project_id}))?;
    let root = project["root"].as_str().ok_or("project missing or invalid root")?;
    if !project["deleted_at"].is_null() {
        return Err("project is deleted".into());
    }
    let sequences=crate::todo_refs::parse(request.todo.as_ref())?;
    let mut todos=Vec::new();
    for seq in sequences {
        let todo=store.query("store.getTodoBySeq",
            &json!({"projectId":request.project_id,"seq":seq}))?;
        let id=todo["id"].as_i64().ok_or("referenced todo does not exist")?;
        todos.push(crate::commit_journal::TodoBinding{id,seq});
    }
    let prepared = edit_pipeline::prepare_validated_with_expected(
        Path::new(root), &request.file_path, allowed_roots, &request.steps,
        request.best_effort, request.reject_new_syntax, validator,
        request.expected_hash.as_deref(),
    ).await?;
    match prepared {
        ValidatedPreparation::PlanningRejected(rejected) => {
            let mut result = planning_failure(store, &request.project_id, request.maid.as_deref(), &rejected);
            if request.dry_run {
                result["dryRun"] = json!(true);
                return Ok(result);
            }
            if rejected.outcome.ambiguities.is_empty() {
                return persist_terminal_result(store, &request.operation_id, &request.project_id,
                    &request_hash, result);
            }
            let tx=store.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            validate_operation_slot(&tx, &request.operation_id, &request.project_id)?;
            let ticket_id=crate::edit_tickets::issue_rejection(
                &tx, &request.operation_id, &request.project_id, &request_hash,
                &rejected.snapshot_hash, params, &rejected.outcome.ambiguities,
            )?;
            result["ticketId"] = json!(ticket_id);
            insert_operation(&tx, &request.operation_id, &request_hash, &result)?;
            tx.commit()?;
            Ok(result)
        }
        ValidatedPreparation::SyntaxRejected(review) => {
            if request.dry_run {
                return Ok(json!({
                    "dryRun": true,
                    "state": "syntaxRejected",
                    "filePath": request.file_path,
                    "review": review
                }));
            }
            let result=json!({"state":"syntaxRejected","review":review});
            persist_terminal_result(store, &request.operation_id, &request.project_id,
                &request_hash, result)
        }
        ValidatedPreparation::Ready { edit, review } => {
            if let Some(mut conflict) = symbol_conflict(store, &request.project_id, request.maid.as_deref(),
                &request.steps, request.expected_hash.as_deref(), &edit)? {
                conflict["operationId"] = json!(request.operation_id);
                if request.dry_run {
                    conflict["dryRun"] = json!(true);
                    return Ok(conflict);
                }
                return persist_terminal_result(store, &request.operation_id, &request.project_id, &request_hash, conflict);
            }
            if request.dry_run {
                let after = crate::text_snapshot::TextSnapshot::decode(edit.plan.bytes.clone())?;
                let diff = crate::line_diff::unified(
                    &edit.snapshot.text,
                    &after.text,
                    &format!("a/{}", edit.path.relative),
                    &format!("b/{}", edit.path.relative),
                    3,
                    400,
                    512 * 1024,
                )?;
                return Ok(json!({
                    "dryRun": true,
                    "operationId": request.operation_id,
                    "status": if edit.plan.expected_hash == edit.plan.after_hash { "unchanged" } else { "ok" },
                    "filePath": edit.path.relative,
                    "beforeHash": edit.plan.expected_hash,
                    "afterHash": edit.plan.after_hash,
                    "applied": edit.plan.outcome.applied,
                    "placements": edit.plan.outcome.placements,
                    "skipped": edit.plan.outcome.errors,
                    "diff": {
                        "text": diff.text,
                        "added": diff.added,
                        "removed": diff.removed,
                        "truncated": diff.truncated,
                    },
                    "review": review
                }));
            }
            if edit.plan.expected_hash == edit.plan.after_hash {
                edit_pipeline::revalidate(&edit, allowed_roots)?;
                let result=json!({
                    "operationId":request.operation_id,"status":"unchanged",
                    "filePath":edit.path.relative,"afterHash":edit.plan.after_hash,
                    "applied":edit.plan.outcome.applied,
                    "placements":edit.plan.outcome.placements,
                    "skipped":edit.plan.outcome.errors,"review":review
                });
                return persist_terminal_result(store, &request.operation_id,
                    &request.project_id, &request_hash, result);
            }
            let receipt = Receipt::bind(&edit, &review, request.reject_new_syntax)?;
            edit_pipeline::revalidate(&edit, allowed_roots)?;
            let mut context=crate::commit_journal::CommitContext::from_plan(&edit,&request.steps)?;
            context.todos=todos;
            store.prepare_validated_intent(&request.operation_id, &request_hash,
                &request.project_id, &edit, &request.reason, request.maid.as_deref(), &receipt,&context)?;
            let intent = store.load_intent(&request.operation_id)?;
            crate::commit_coordinator::resume(store, &intent, allowed_roots)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn unsupported_review(path: &str, before: &str, after: &str)
        -> std::result::Result<crate::validation::Review, String> {
        let hash = |text: &str| format!("{:x}", Sha256::digest(text.as_bytes()));
        let reply = json!({"ok":true,"result":{"protocolVersion":1,
            "validatorVersion":"pf-validation-v1","filePath":path,"beforeHash":hash(before),
            "afterHash":hash(after),"state":"unsupported"}});
        crate::validation::decode(&serde_json::to_vec(&reply).unwrap(), path, before, after)
    }

    fn batch_fixture() -> (tempfile::TempDir, Store, PathBuf, Value) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut store = Store::open(&root.join("pf.db")).unwrap();
        store.mutate("store.createProject", &json!({"operationId":"create","projectId":"p1",
            "name":"test","root":root.to_str().unwrap()})).unwrap();
        std::fs::write(root.join("a.txt"), "alpha\n").unwrap();
        std::fs::write(root.join("b.js"), "const b = 1;\n").unwrap();
        let params = json!({"operationId":"batch","projectId":"p1","reason":"test transaction","files":[
            {"filePath":"a.txt","steps":[{"step":1,"op":"target","target":"alpha","replace":"beta"}]},
            {"filePath":"b.js","steps":[{"step":1,"op":"target","target":"1","replace":"2"}]}
        ]});
        (dir, store, root, params)
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap()
    }

    fn symbol_request(id: &str, actor: &str, name: &str, content: &str) -> Value {
        json!({"operationId":id,"projectId":"p1","maid":actor,"reason":"symbol guard",
            "files":[{"filePath":"b.js","steps":[{"step":1,"op":"symbol","symbol":name,"content":content}]}]})
    }

    fn apply_batch(store: &mut Store, root: &Path, request: &Value) -> Value {
        runtime().block_on(execute_batch(store, request, &[root.to_owned()], unsupported_review)).unwrap()
    }

    #[test]
    fn symbol_guard_sees_through_interleaved_moves_and_rejects_atomically() {
        let (_dir, mut store, root, fixture) = batch_fixture();
        let file = root.join("b.js");
        std::fs::write(&file, "function beta() {}\nfunction alpha() {}\n").unwrap();
        let alpha = "function alpha() {\n  return 1;\n}";
        let a = apply_batch(&mut store,&root,&symbol_request("a","A","alpha",alpha));
        assert_eq!(a["status"],"ok");
        let b = symbol_request("b","B","beta","function beta() {\n  return 2;\n}");
        assert_eq!(apply_batch(&mut store,&root,&b)["status"],"ok");
        let mut stale = symbol_request("stale","B","alpha","function alpha() {}");
        stale["files"][0]["steps"][0]["expect"] = json!("function alpha() {");
        stale["files"].as_array_mut().unwrap().insert(0,fixture["files"][0].clone());
        stale["dryRun"] = json!(true);
        let preview = apply_batch(&mut store,&root,&stale);
        assert_eq!(preview["code"],"SYMBOL_WRITE_CONFLICT", "{preview}");
        assert_eq!(preview["recentWrite"]["batchId"],a["batchId"]);
        assert_eq!(preview["recentWrite"]["actor"],"A");
        assert_eq!(preview["startLine"],4);
        stale["dryRun"] = json!(false);
        let refused = apply_batch(&mut store,&root,&stale);
        assert_eq!(refused["state"],"planningRejected");
        assert_eq!(apply_batch(&mut store,&root,&stale),refused);
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(),"alpha\n");
        assert!(std::fs::read_to_string(&file).unwrap().contains(alpha));
        stale["operationId"] = json!("confirmed");
        stale["files"][1]["steps"][0]["expect"] = json!(alpha.replace('\n',"\r\n"));
        assert_eq!(apply_batch(&mut store,&root,&stale)["status"],"ok");
    }

    #[test]
    fn symbol_guard_legacy_anonymous_pair_is_not_evidence_of_different_actors() {
        let (_dir, mut store, root, _) = batch_fixture();
        std::fs::write(root.join("b.js"),"function alpha() {}\n").unwrap();
        for n in 1..=2 {
            let mut req = symbol_request(&format!("anon-{n}"),"unused","alpha",
                &format!("function alpha() {{ return {n}; }}"));
            req.as_object_mut().unwrap().remove("maid");
            assert_eq!(apply_batch(&mut store,&root,&req)["status"],"ok");
        }
        let known = symbol_request("named","未署名","alpha","function alpha() {}");
        assert_eq!(apply_batch(&mut store,&root,&known)["code"],"SYMBOL_WRITE_CONFLICT");
    }

    #[test]
    fn symbol_guard_external_before_and_after_journaling_and_checked_hash() {
        let (_dir, mut store, root, _) = batch_fixture();
        let file = root.join("b.js");
        std::fs::write(&file,"function alpha() {}\nfunction beta() {}\n").unwrap();
        let first = symbol_request("first","A","alpha","function alpha() { return 1; }");
        assert_eq!(apply_batch(&mut store,&root,&first)["status"],"ok");
        std::fs::write(&file,"function alpha() { return 3; }\nfunction beta() {}\n").unwrap();
        let mut stale = symbol_request("stale","A","alpha","function alpha() {}");
        let refusal = apply_batch(&mut store,&root,&stale);
        assert_eq!(refusal["recentWrite"]["external"],true);
        assert!(refusal["recentWrite"]["batchId"].is_null());
        let b = symbol_request("other","A","beta","function beta() { return 2; }");
        assert_eq!(apply_batch(&mut store,&root,&b)["status"],"ok");
        stale["operationId"] = json!("retry");
        let second = apply_batch(&mut store,&root,&stale);
        assert_eq!(second["recentWrite"]["external"],true);
        assert!(second["recentWrite"]["batchId"].is_number());
        stale["operationId"] = json!("checked");
        stale["files"][0]["expectedHash"] = second["sourceHash"].clone();
        assert_eq!(apply_batch(&mut store,&root,&stale)["status"],"ok");
    }

    #[test]
    fn symbol_guard_single_same_actor_and_scoped_target_are_not_blind_overwrites() {
        let (_dir, mut store, root, _) = batch_fixture();
        let file = root.join("mod.rs");
        std::fs::write(&file,"fn alpha() {}\n").unwrap();
        let validator = ValidatorProcess::new(root.clone(),root.clone(),root.clone(),std::time::Duration::from_secs(5));
        let rt = runtime();
        let mut run = |req: &Value| rt.block_on(execute(&mut store,req,std::slice::from_ref(&root),&validator)).unwrap();
        let mut req = json!({"projectId":"p1","filePath":"mod.rs","reason":"single guard","maid":"A","operationId":"one",
            "steps":[{"step":1,"op":"symbol","symbol":"alpha","content":"fn alpha() { let x = 1; }"}]});
        assert_eq!(run(&req)["status"],"ok");
        req["operationId"] = json!("two");
        req["steps"][0]["content"] = json!("fn alpha() { let x = 2; }");
        assert_eq!(run(&req)["status"],"ok");
        req["operationId"] = json!("three");
        req["maid"] = json!("B");
        req["steps"][0]["content"] = json!("");
        req["dryRun"] = json!(true);
        assert_eq!(run(&req)["code"],"SYMBOL_WRITE_CONFLICT");
        req["dryRun"] = json!(false);
        let refusal = run(&req);
        assert_eq!(refusal["code"],"SYMBOL_WRITE_CONFLICT");
        assert_eq!(run(&req),refusal);
        req["operationId"] = json!("four");
        req["steps"][0] = json!({"step":1,"op":"target","symbol":"alpha","target":"x = 2","replace":"x = 3"});
        assert_eq!(run(&req)["status"],"ok");
        assert_eq!(std::fs::read_to_string(file).unwrap(),"fn alpha() { let x = 3; }\n");
    }

    #[test]
    fn batch_edit_commits_two_nodes_in_one_batch_and_replays() {
        let (_dir, mut store, root, params) = batch_fixture();
        let roots = [root.clone()];
        let rt = runtime();
        let receipt = rt.block_on(execute_batch(&mut store, &params, &roots, unsupported_review)).unwrap();
        assert_eq!(receipt["status"], "ok");
        assert_eq!(receipt["nodeIds"].as_array().unwrap().len(), 2);
        assert_eq!(receipt["review"]["unsupported"], json!(["a.txt"]));
        assert_eq!(receipt["review"]["syntaxChecked"]["b.js"], true);
        assert_eq!(receipt["review"]["lineCounts"]["b.js"], json!({"added":1,"removed":1}));
        let batch = receipt["batchId"].as_i64().unwrap();
        let count: i64 = store.db.query_row("SELECT count(*) FROM nodes WHERE batch_id=?", [batch], |r| r.get(0)).unwrap();
        assert_eq!(count, 2);
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "beta\n");
        assert_eq!(std::fs::read_to_string(root.join("b.js")).unwrap(), "const b = 2;\n");
        assert_eq!(rt.block_on(execute_batch(&mut store, &params, &roots, unsupported_review)).unwrap(), receipt);
        let mut different = params;
        different.as_object_mut().unwrap().insert("reason".into(), json!("changed"));
        let error = rt.block_on(execute_batch(&mut store, &different, &roots, unsupported_review)).unwrap_err();
        assert!(error.to_string().contains("operationId reused"));
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn batch_edit_rejects_hard_link_aliases() {
        let (_dir, mut store, root, mut params) = batch_fixture();
        std::fs::hard_link(root.join("a.txt"), root.join("alias.txt")).unwrap();
        params.as_object_mut().unwrap().insert("files".into(), json!([
            {"filePath":"a.txt","steps":[{"step":1,"op":"target","target":"alpha","replace":"beta"}]},
            {"filePath":"alias.txt","steps":[{"step":1,"op":"target","target":"alpha","replace":"gamma"}]}
        ]));
        let roots = [root.clone()];
        let receipt = runtime().block_on(execute_batch(&mut store, &params, &roots, unsupported_review)).unwrap();
        assert_eq!(receipt["state"], "planningRejected");
        assert_eq!(receipt["filePath"], "alias.txt");
        assert!(receipt["message"].as_str().unwrap().contains("duplicate"));
        for path in ["a.txt", "alias.txt"] {
            assert_eq!(std::fs::read_to_string(root.join(path)).unwrap(), "alpha\n");
        }
    }

    #[test]
    fn batch_edit_rejects_anchor_and_syntax_failures_without_source_or_history_writes() {
        for (state, target, replace) in [("planningRejected", "absent", "2"), ("syntaxRejected", "1", "(")] {
            let (_dir, mut store, root, params) = batch_fixture();
            let mut files: Vec<Value> = serde_json::from_value(params.get("files").unwrap().clone()).unwrap();
            files[1] = json!({"filePath":"b.js","steps":[{"step":1,"op":"target","target":target,"replace":replace}]});
            let params = json!({"operationId":"batch","projectId":"p1","reason":"test transaction","files":files});
            let roots = [root.clone()];
            let rt = runtime();
            let receipt = rt.block_on(execute_batch(&mut store, &params, &roots, unsupported_review)).unwrap();
            assert_eq!(receipt["state"], state);
            assert_eq!(receipt["filePath"], "b.js");
            assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "alpha\n");
            assert_eq!(std::fs::read_to_string(root.join("b.js")).unwrap(), "const b = 1;\n");
            for table in ["batches", "nodes", "file_commit_plans"] {
                let count: i64 = store.db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0)).unwrap();
                assert_eq!(count, 0, "{table}");
            }
            assert_eq!(rt.block_on(execute_batch(&mut store, &params, &roots, unsupported_review)).unwrap(), receipt);
        }
    }

    #[test]
    fn batch_edit_validates_files_with_bounded_concurrency_and_dry_run_writes_nothing() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (_dir, mut store, root, _) = batch_fixture();
        let mut files = Vec::new();
        for i in 0..6 {
            let name = format!("f{i}.txt");
            std::fs::write(root.join(&name), format!("val = {i}\n")).unwrap();
            files.push(json!({"filePath": name, "steps": [{"step": 1, "op": "target", "target": format!("val = {i}"), "replace": format!("val = {}", i + 10)}]}));
        }
        let params = json!({"operationId":"batch-conc","projectId":"p1","reason":"dryrun + concurrency","dryRun":true,"files":files});
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let roots = [root.clone()];
        let rt = runtime();
        let res = rt.block_on(execute_batch(&mut store, &params, &roots, async |path, before, after| {
            let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(cur, Ordering::SeqCst);
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            active.fetch_sub(1, Ordering::SeqCst);
            unsupported_review(path, before, after).await
        })).unwrap();
        assert_eq!(res["dryRun"], true);
        assert_eq!(res["status"], "ok");
        assert_eq!(res["files"].as_array().unwrap().len(), 6);
        assert!(res["files"][0]["diff"]["text"].as_str().unwrap().contains("+val = 10"));
        let observed_peak = peak.load(Ordering::SeqCst);
        assert!(observed_peak >= 2 && observed_peak <= BATCH_VALIDATION_CONCURRENCY, "peak={observed_peak}");
        for i in 0..6 {
            assert_eq!(std::fs::read_to_string(root.join(format!("f{i}.txt"))).unwrap(), format!("val = {i}\n"));
        }
        for table in ["batches", "nodes", "service_operations", "file_commit_plans"] {
            let count: i64 = store.db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0)).unwrap();
            assert_eq!(count, if table == "service_operations" { 1 } else { 0 }, "{table}");
        }
    }

    #[test]
    fn single_edit_dry_run_previews_diff_and_diagnostics_with_zero_writes() {
        let (_dir, mut store, root, _) = batch_fixture();
        std::fs::write(root.join("cfg.json"), "{\"a\": 1}\n").unwrap();
        let validator = ValidatorProcess::new(root.clone(), root.clone(), root.clone(), std::time::Duration::from_secs(5));
        let roots = [root.clone()];
        let rt = runtime();
        let ok_params = json!({
            "operationId":"dry-1","projectId":"p1","filePath":"cfg.json","reason":"preview",
            "dryRun":true,
            "steps":[{"step":1,"op":"target","target":"1","replace":"2"}]
        });
        let ok_res = rt.block_on(execute(&mut store, &ok_params, &roots, &validator)).unwrap();
        assert_eq!(ok_res["dryRun"], true);
        assert_eq!(ok_res["status"], "ok");
        assert_eq!(ok_res["diff"]["added"], 1);
        assert_eq!(ok_res["diff"]["removed"], 1);
        assert!(ok_res["diff"]["text"].as_str().unwrap().contains("\"a\": 2"));
        assert_eq!(ok_res["review"]["supported"], true);
        assert_eq!(std::fs::read_to_string(root.join("cfg.json")).unwrap(), "{\"a\": 1}\n");

        let bad_params = json!({
            "operationId":"dry-2","projectId":"p1","filePath":"cfg.json","reason":"preview bad",
            "dryRun":true,
            "steps":[{"step":1,"op":"target","target":"1","replace":","}]
        });
        let bad_res = rt.block_on(execute(&mut store, &bad_params, &roots, &validator)).unwrap();
        assert_eq!(bad_res["dryRun"], true);
        assert_eq!(bad_res["state"], "syntaxRejected");
        assert_eq!(bad_res["review"]["introduced"][0]["ruleId"], "json-syntax");
        for table in ["batches", "nodes", "file_commit_intents"] {
            let count: i64 = store.db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0)).unwrap();
            assert_eq!(count, 0, "{table}");
        }
    }
}