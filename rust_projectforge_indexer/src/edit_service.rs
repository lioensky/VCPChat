//! Internal native EditCode command. Transport wiring is a separate acceptance step.
use std::path::{Path, PathBuf};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use crate::{storage::{Store, Result}, edit::Step,
    edit_pipeline::{self, ValidatedPreparation}, validation::Receipt,
    validation_process::ValidatorProcess};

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
    let request_hash = format!("{:x}", Sha256::digest(
        serde_json::to_vec(&json!({"method":"edit.execute","params":params}))?));
    let mut plan = Plan {
        project_id: batch.project_id, root: PathBuf::new(), kind: "edit".into(),
        reason: batch.reason, maid: batch.maid, changes: Vec::new(), review: json!({}),
    };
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
        }
        persist_terminal_result(store, &batch.operation_id, &plan.project_id, &request_hash, result)
    };
    let mut ready = Vec::new();
    let mut identities = std::collections::HashSet::new();
    let mut syntax_checked = serde_json::Map::new();
    let mut unsupported = Vec::new();
    for file in batch.files {
        let edit = match edit_pipeline::prepare_with_expected(&plan.root, &file.file_path,
            allowed_roots, &file.steps, false, file.expected_hash.as_deref()) {
            Ok(edit_pipeline::Preparation::Ready(edit)) => edit,
            Ok(edit_pipeline::Preparation::Rejected(rejected)) => return reject(store, json!({
                "state":"planningRejected", "filePath":file.file_path,
                "sourceHash":rejected.snapshot_hash, "outcome":rejected.outcome,
            })),
            Err(message) => return reject(store, json!({
                "state":"planningRejected", "filePath":file.file_path, "message":message,
            })),
        };
        let identity = batch_file_identity(&edit.path.absolute)?;
        if !identities.insert(identity.clone()) {
            return reject(store, json!({"state":"planningRejected", "filePath":file.file_path,
                "message":"duplicate edit file (same filesystem identity)"}));
        }
        let after = crate::text_snapshot::TextSnapshot::decode(edit.plan.bytes.clone())?;
        let review = review_file(&edit.path.relative, &edit.snapshot.text, &after.text).await?;
        let applicable = edit_pipeline::syntax_gate_applicable(&edit.path.absolute);
        syntax_checked.insert(edit.path.relative.clone(), json!(file.reject_new_syntax && (applicable || review.supported)));
        if !applicable && !review.supported { unsupported.push(edit.path.relative.clone()); }
        if review.rejects_syntax(file.reject_new_syntax) {
            return reject(store, json!({"state":"syntaxRejected", "filePath":file.file_path, "review":review}));
        }
        if file.reject_new_syntax && applicable {
            if let Some(line) = edit_pipeline::new_tree_sitter_error(&edit.path.absolute, &edit.snapshot.text, &after.text)? {
                return reject(store, json!({"state":"syntaxRejected", "filePath":file.file_path, "line":line,
                    "message":format!("new Tree-sitter syntax error at line {line}"), "review":review}));
            }
        }
        ready.push((edit, identity));
    }
    let mut counts = serde_json::Map::new();
    for (edit, identity) in ready {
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
            if rejected.outcome.ambiguities.is_empty() {
                let result=json!({
                    "state":"planningRejected","outcome":rejected.outcome,
                    "sourceHash":rejected.snapshot_hash
                });
                return persist_terminal_result(store, &request.operation_id, &request.project_id,
                    &request_hash, result);
            }
            let tx=store.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            validate_operation_slot(&tx, &request.operation_id, &request.project_id)?;
            let ticket_id=crate::edit_tickets::issue_rejection(
                &tx, &request.operation_id, &request.project_id, &request_hash,
                &rejected.snapshot_hash, params, &rejected.outcome.ambiguities,
            )?;
            let result=json!({
                "state":"planningRejected","outcome":rejected.outcome,
                "sourceHash":rejected.snapshot_hash,"ticketId":ticket_id
            });
            insert_operation(&tx, &request.operation_id, &request_hash, &result)?;
            tx.commit()?;
            Ok(result)
        }
        ValidatedPreparation::SyntaxRejected(review) => {
            let result=json!({"state":"syntaxRejected","review":review});
            persist_terminal_result(store, &request.operation_id, &request.project_id,
                &request_hash, result)
        }
        ValidatedPreparation::Ready { edit, review } => {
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
}