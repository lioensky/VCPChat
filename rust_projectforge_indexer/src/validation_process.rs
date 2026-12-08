//! Isolated ecosystem validation. Configuration is service-owned, not tool input.
//! The fixed worker chooses the ecosystem adapter; this runner contains the
//! worker and every descendant it spawns, including Python's py_compile child.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use crate::validation::{self, Review};

/// Owns OS-level containment for the worker and every descendant it creates.
/// Windows uses a kill-on-close Job Object; Unix uses a dedicated process group.
struct ProcessTree {
    #[cfg(windows)]
    job: windows_sys::Win32::Foundation::HANDLE,
    #[cfg(unix)]
    pid: i32,
}

#[cfg(windows)]
unsafe impl Send for ProcessTree {}
#[cfg(windows)]
unsafe impl Sync for ProcessTree {}

// POSIX kill(2): the Unix process-group leader is the worker itself.
#[cfg(unix)]
extern "C" {
    fn kill(pid: i32, signal: i32) -> i32;
}
#[cfg(unix)]
const UNIX_SIGKILL: i32 = 9;
#[cfg(unix)]
const UNIX_ESRCH: i32 = 3;

impl ProcessTree {
    fn attach(child: &Child) -> Result<Self, String> {
        #[cfg(windows)]
        {
            use std::ffi::c_void;
            use std::mem::{size_of, zeroed};
            use windows_sys::Win32::System::JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            };
            let process = child.raw_handle().ok_or("validation child handle unavailable")?;
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Err("validation job creation failed".into());
                }
                let tree = Self { job };
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const c_void,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) == 0
                {
                    return Err("validation job configuration failed".into());
                }
                if AssignProcessToJobObject(job, process) == 0 {
                    return Err("validation process-tree assignment failed".into());
                }
                Ok(tree)
            }
        }
        #[cfg(unix)]
        {
            let pid = child.id().ok_or("validation child pid unavailable")?;
            Ok(Self {
                pid: i32::try_from(pid).map_err(|_| "validation child pid overflow")?,
            })
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = child;
            Err("validation process-tree supervision unsupported on this platform".into())
        }
    }

    fn terminate(&self) -> Result<(), String> {
        #[cfg(windows)]
        unsafe {
            use windows_sys::Win32::System::JobObjects::TerminateJobObject;
            if TerminateJobObject(self.job, 1) == 0 {
                return Err("validation job termination failed".into());
            }
            Ok(())
        }
        #[cfg(unix)]
        unsafe {
            if kill(-self.pid, UNIX_SIGKILL) == 0 {
                return Ok(());
            }
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() == Some(UNIX_ESRCH) {
                Ok(())
            } else {
                Err(format!("validation process-group termination failed: {error}"))
            }
        }
        #[cfg(not(any(windows, unix)))]
        {
            Err("validation process-tree supervision unsupported on this platform".into())
        }
    }
}

#[cfg(windows)]
impl Drop for ProcessTree {
    fn drop(&mut self) {
        if !self.job.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.job);
            }
        }
    }
}

const MAX_PERSISTENT_WORKERS: usize = 2;
const MAX_STDOUT_BYTES: usize = 2 * 1024 * 1024;
const MAX_HANDSHAKE_BYTES: usize = 64 * 1024;

struct PersistentWorker {
    child: Child,
    tree: ProcessTree,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

enum SpawnFailure {
    UnsupportedHandshake,
    Deadline,
    Fatal(String),
}

impl PersistentWorker {
    async fn spawn(
        executable: &Path,
        worker: &Path,
        cwd: &Path,
        timeout: Duration,
    ) -> Result<Self, SpawnFailure> {
        let mut command = Command::new(executable);
        command
            .arg(worker)
            .arg("--persistent")
            .current_dir(cwd)
            .env("ELECTRON_RUN_AS_NODE", "1")
            .env("NODE_OPTIONS", "")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command
            .spawn()
            .map_err(|e| SpawnFailure::Fatal(format!("validation spawn failed: {e}")))?;
        let tree = match ProcessTree::attach(&child) {
            Ok(tree) => tree,
            Err(error) => {
                let _ = child.start_kill();
                let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
                return Err(SpawnFailure::Fatal(format!(
                    "{error}; validation worker termination is unconfirmed"
                )));
            }
        };
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| SpawnFailure::Fatal("missing worker stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| SpawnFailure::Fatal("missing worker stdout".into()))?;
        let mut persistent = Self {
            child,
            tree,
            stdin,
            stdout: BufReader::new(stdout),
        };
        let handshake = tokio::time::timeout(
            timeout,
            bounded_read_line(&mut persistent.stdout, MAX_HANDSHAKE_BYTES),
        )
        .await;
        let ready_line = match handshake {
            Ok(Ok(Some(line))) => line,
            Ok(Ok(None)) | Ok(Err(_)) => {
                persistent.terminate_and_reap().await.map_err(SpawnFailure::Fatal)?;
                return Err(SpawnFailure::UnsupportedHandshake);
            }
            Err(_) => {
                persistent.terminate_and_reap().await.map_err(SpawnFailure::Fatal)?;
                return Err(SpawnFailure::Deadline);
            }
        };
        let parsed: serde_json::Value = match serde_json::from_slice(&ready_line) {
            Ok(v) => v,
            Err(_) => {
                persistent.terminate_and_reap().await.map_err(SpawnFailure::Fatal)?;
                return Err(SpawnFailure::UnsupportedHandshake);
            }
        };
        if parsed["type"] != "ready"
            || parsed["protocolVersion"] != 1
            || parsed["mode"] != "persistent"
        {
            persistent.terminate_and_reap().await.map_err(SpawnFailure::Fatal)?;
            return Err(SpawnFailure::UnsupportedHandshake);
        }
        Ok(persistent)
    }

    async fn terminate_and_reap(mut self) -> Result<(), String> {
        let terminate_error = self.tree.terminate().err();
        let cleanup = tokio::time::timeout(Duration::from_secs(3), self.child.wait()).await;
        if let Some(error) = terminate_error {
            return Err(format!(
                "validation process-tree termination failed; termination unconfirmed: {error}"
            ));
        }
        match cleanup {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(error)) => Err(format!(
                "validation reaping failed; termination unconfirmed: {error}"
            )),
            Err(_) => Err("validation cleanup deadline exceeded; worker termination unconfirmed".into()),
        }
    }
}

impl Drop for PersistentWorker {
    fn drop(&mut self) {
        let _ = self.tree.terminate();
        let _ = self.child.start_kill();
    }
}

#[derive(Default)]
struct PersistentPool {
    idle: Vec<PersistentWorker>,
    persistent_supported: Option<bool>,
}

pub struct ValidatorProcess {
    pub executable: PathBuf,
    pub worker: PathBuf,
    pub cwd: PathBuf,
    pub timeout: Duration,
    pool: Arc<Mutex<PersistentPool>>,
    next_id: AtomicU64,
}

async fn bounded_read(reader: &mut (impl AsyncRead + Unpin), limit: usize) -> Result<Vec<u8>, String> {
    let mut result = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
        let n = reader.read(&mut buffer).await.map_err(|e|e.to_string())?;
        if n == 0 { return Ok(result); }
        if n > limit.saturating_sub(result.len()) {
            return Err("validation pipe output budget exceeded".into());
        }
        result.extend_from_slice(&buffer[..n]);
    }
}

async fn bounded_read_line(
    reader: &mut BufReader<ChildStdout>,
    limit: usize,
) -> Result<Option<Vec<u8>>, String> {
    let mut line = Vec::new();
    loop {
        let buf = reader.fill_buf().await.map_err(|e| e.to_string())?;
        if buf.is_empty() {
            if line.is_empty() {
                return Ok(None);
            }
            return Ok(Some(line));
        }
        let newline_pos = buf.iter().position(|&b| b == b'\n');
        let take = newline_pos.map(|idx| idx + 1).unwrap_or(buf.len());
        if take > limit.saturating_sub(line.len()) {
            return Err("validation pipe output budget exceeded".into());
        }
        line.extend_from_slice(&buf[..take]);
        reader.consume(take);
        if newline_pos.is_some() {
            return Ok(Some(line));
        }
    }
}

enum PersistentFailure {
    EofOrBrokenPipe(String),
    ProtocolOrWorker(String),
    Deadline,
}

impl ValidatorProcess {
    pub fn new(executable: PathBuf, worker: PathBuf, cwd: PathBuf, timeout: Duration) -> Self {
        Self {
            executable,
            worker,
            cwd,
            timeout,
            pool: Arc::new(Mutex::new(PersistentPool::default())),
            next_id: AtomicU64::new(1),
        }
    }

    fn supports_persistent(&self) -> bool {
        let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(supported) = guard.persistent_supported {
            return supported;
        }
        let detected = std::fs::read_to_string(&self.worker)
            .map(|src| src.contains("--persistent"))
            .unwrap_or(false);
        guard.persistent_supported = Some(detected);
        detected
    }

    fn take_idle(&self) -> Option<PersistentWorker> {
        let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        guard.idle.pop()
    }

    fn return_idle(&self, worker: PersistentWorker) {
        let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        if guard.persistent_supported != Some(false) && guard.idle.len() < MAX_PERSISTENT_WORKERS {
            guard.idle.push(worker);
        }
    }

    fn disable_persistent(&self) {
        let mut guard = self.pool.lock().unwrap_or_else(|e| e.into_inner());
        guard.persistent_supported = Some(false);
        guard.idle.clear();
    }

    pub async fn review(&self, file_path:&str, before:&str, after:&str)->Result<Review,String> {
        if self.timeout.is_zero() || self.timeout > Duration::from_secs(60) {
            return Err("validation timeout must be within 1..60000ms".into());
        }
        if !self.executable.is_absolute() || !self.worker.is_absolute() || !self.cwd.is_absolute() {
            return Err("validation runtime paths must be absolute".into());
        }
        if !validation::ecosystem_worker_supported(file_path) {
            return validation::native_review(file_path, before, after);
        }
        // Ecosystem-linted extensions (.js/.cjs/.mjs/.css/.py) run inside the isolated worker.
        let input=validation::request(file_path,before,after)?;
        if input.len()>64*1024*1024 {return Err("validation wire input budget exceeded".into());}
        if self.supports_persistent() {
            return self.review_persistent(file_path, before, after, &input).await;
        }
        self.review_oneshot(file_path, before, after, &input).await
    }

    async fn review_persistent(
        &self,
        file_path: &str,
        before: &str,
        after: &str,
        oneshot_input: &[u8],
    ) -> Result<Review, String> {
        let mut retried_stale = false;
        loop {
            let (mut worker, reused) = match self.take_idle() {
                Some(w) => (w, true),
                None => match PersistentWorker::spawn(&self.executable, &self.worker, &self.cwd, self.timeout).await {
                    Ok(w) => (w, false),
                    Err(SpawnFailure::UnsupportedHandshake) => {
                        self.disable_persistent();
                        return self.review_oneshot(file_path, before, after, oneshot_input).await;
                    }
                    Err(SpawnFailure::Deadline) => {
                        return Err("validation deadline exceeded; no successful review".into());
                    }
                    Err(SpawnFailure::Fatal(msg)) => return Err(msg),
                },
            };
            let req_id = self.next_id.fetch_add(1, Ordering::Relaxed);
            let framed_input = validation::request_with_id(req_id, file_path, before, after)?;
            if framed_input.len() > 64 * 1024 * 1024 {
                worker.terminate_and_reap().await?;
                return Err("validation wire input budget exceeded".into());
            }
            let exchange = async {
                worker.stdin.write_all(&framed_input).await.map_err(|e| {
                    PersistentFailure::EofOrBrokenPipe(format!("validation worker write failed: {e}"))
                })?;
                worker.stdin.write_all(b"\n").await.map_err(|e| {
                    PersistentFailure::EofOrBrokenPipe(format!("validation worker write failed: {e}"))
                })?;
                worker.stdin.flush().await.map_err(|e| {
                    PersistentFailure::EofOrBrokenPipe(format!("validation worker flush failed: {e}"))
                })?;
                let Some(line) = bounded_read_line(&mut worker.stdout, MAX_STDOUT_BYTES)
                    .await
                    .map_err(PersistentFailure::ProtocolOrWorker)?
                else {
                    return Err(PersistentFailure::EofOrBrokenPipe(
                        "validation worker exited before responding".into(),
                    ));
                };
                let wire: serde_json::Value = serde_json::from_slice(&line)
                    .map_err(|e| PersistentFailure::ProtocolOrWorker(e.to_string()))?;
                if wire["id"].as_u64() != Some(req_id) {
                    return Err(PersistentFailure::ProtocolOrWorker(
                        "validation response id mismatch".into(),
                    ));
                }
                validation::decode(&line, file_path, before, after)
                    .map_err(PersistentFailure::ProtocolOrWorker)
            };
            match tokio::time::timeout(self.timeout, exchange).await {
                Ok(Ok(review)) => {
                    self.return_idle(worker);
                    return Ok(review);
                }
                outcome => {
                    worker.terminate_and_reap().await?;
                    let failure = match outcome {
                        Ok(Err(f)) => f,
                        Err(_) => PersistentFailure::Deadline,
                        Ok(Ok(_)) => unreachable!(),
                    };
                    match failure {
                        PersistentFailure::EofOrBrokenPipe(_) if reused && !retried_stale => {
                            retried_stale = true;
                            continue;
                        }
                        PersistentFailure::EofOrBrokenPipe(_) if !reused => {
                            // Fresh persistent worker exited without answering: fall back safely to one-shot.
                            self.disable_persistent();
                            return self.review_oneshot(file_path, before, after, oneshot_input).await;
                        }
                        PersistentFailure::EofOrBrokenPipe(msg)
                        | PersistentFailure::ProtocolOrWorker(msg) => return Err(msg),
                        PersistentFailure::Deadline => {
                            return Err("validation deadline exceeded; no successful review".into());
                        }
                    }
                }
            }
        }
    }

    async fn review_oneshot(
        &self,
        file_path: &str,
        before: &str,
        after: &str,
        input: &[u8],
    ) -> Result<Review, String> {
        let mut command=Command::new(&self.executable);
        command.arg(&self.worker).current_dir(&self.cwd)
            .env("ELECTRON_RUN_AS_NODE","1").env("NODE_OPTIONS","")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        #[cfg(unix)]
        command.process_group(0);
        let mut child=command.spawn().map_err(|e|format!("validation spawn failed: {e}"))?;
        // Assign before writing stdin: the worker cannot spawn py_compile until
        // it has received the request, so every descendant is already contained.
        let tree=match ProcessTree::attach(&child) {
            Ok(tree)=>tree,
            Err(error)=>{
                let _=child.start_kill();
                let _=tokio::time::timeout(Duration::from_secs(3),child.wait()).await;
                return Err(format!("{error}; validation worker termination is unconfirmed"));
            }
        };
        let mut stdin=child.stdin.take().ok_or("missing worker stdin")?;
        let mut stdout=child.stdout.take().ok_or("missing worker stdout")?;
        let mut stderr=child.stderr.take().ok_or("missing worker stderr")?;
        let operation=async {
            let write=async {
                stdin.write_all(input).await.map_err(|e|e.to_string())?;
                stdin.shutdown().await.map_err(|e|e.to_string())?;
                drop(stdin); // worker reads to EOF before analysis
                Ok::<(),String>(())
            };
            let out=bounded_read(&mut stdout,MAX_STDOUT_BYTES);
            let err=bounded_read(&mut stderr,64*1024);
            let wait=async {child.wait().await.map_err(|e|e.to_string())};
            let (_,out,err,status)=tokio::try_join!(write,out,err,wait)?;
            if !status.success() {
                return Err(format!("validation worker failed ({status}): {}",
                    String::from_utf8_lossy(&err[..err.len().min(2000)])));
            }
            validation::decode(&out,file_path,before,after)
        };
        match tokio::time::timeout(self.timeout,operation).await {
            Ok(Ok(review))=>Ok(review),
            failure=>{
                // Kill the whole contained tree, then reap the direct child.
                // Dropping ProcessTree also closes a kill-on-close Job Object.
                let terminate_error=tree.terminate().err();
                let cleanup=tokio::time::timeout(Duration::from_secs(3),child.wait()).await;
                if let Some(error)=terminate_error {
                    return Err(format!("validation process-tree termination failed; termination unconfirmed: {error}"));
                }
                match cleanup {
                    Ok(Ok(_)) => {}
                    Ok(Err(error)) => return Err(format!("validation reaping failed; termination unconfirmed: {error}")),
                    Err(_) => return Err("validation cleanup deadline exceeded; worker termination unconfirmed".into()),
                }
                match failure {
                    Ok(Err(error))=>Err(error),
                    Err(_)=>Err("validation deadline exceeded; no successful review".into()),
                    Ok(Ok(_))=>unreachable!(),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires PF_VALIDATOR_NODE; run explicitly with --ignored"]
    fn actual_node_json_validation_is_hash_bound() {
        let executable=PathBuf::from(std::env::var_os("PF_VALIDATOR_NODE")
            .expect("PF_VALIDATOR_NODE must name an absolute Node executable"));
        let root=PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
        let runner=ValidatorProcess::new(
            executable,
            root.join("VCPDistributedServer/Plugin/ProjectForge/validationWorker.cjs"),
            root,Duration::from_secs(10),
        );
        let runtime=tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            let review=runner.review("fixture.json","{}","{\"broken\":").await.unwrap();
            assert!(review.supported);
            assert!(review.rejects_syntax(true));
            let dir=tempfile::tempdir().unwrap();
            let file=dir.path().join("a.json");
            std::fs::write(&file,b"{\"value\":1}\n").unwrap();
            let roots=vec![dir.path().to_path_buf()];
            let broken:Vec<crate::edit::Step>=serde_json::from_value(serde_json::json!([
                {"step":1,"op":"replace","start":1,"end":1,"content":"{\"value\":"}
            ])).unwrap();
            let result=crate::edit_pipeline::prepare_validated(
                dir.path(),"a.json",&roots,&broken,false,true,&runner).await.unwrap();
            let crate::edit_pipeline::ValidatedPreparation::SyntaxRejected(review)=result
                else {panic!("new syntax error must be rejected before commit")};
            assert!(review.rejects_syntax(true));
            let valid:Vec<crate::edit::Step>=serde_json::from_value(serde_json::json!([
                {"step":1,"op":"target","target":"1","replace":"2"}
            ])).unwrap();
            let result=crate::edit_pipeline::prepare_validated(
                dir.path(),"a.json",&roots,&valid,false,true,&runner).await.unwrap();
            let crate::edit_pipeline::ValidatedPreparation::Ready{edit,review}=result
                else {panic!("valid edit must have a validated native plan")};
            assert!(review.supported);
            assert_eq!(edit.plan.bytes,b"{\"value\":2}\n");
            assert_eq!(std::fs::read(&file).unwrap(),b"{\"value\":1}\n");
            let failed=ValidatorProcess::new(
                runner.executable.clone(),dir.path().join("missing-worker.cjs"),
                runner.cwd.clone(),runner.timeout,
            );
            let js_file=dir.path().join("a.js");
            std::fs::write(&js_file,b"const value = 1;\n").unwrap();
            assert!(crate::edit_pipeline::prepare_validated(
                dir.path(),"a.js",&roots,&valid,false,true,&failed).await.is_err());
            assert_eq!(std::fs::read(&js_file).unwrap(),b"const value = 1;\n");
            let ambiguous:Vec<crate::edit::Step>=serde_json::from_value(serde_json::json!([
                {"step":1,"op":"target","target":"missing","replace":"2"}
            ])).unwrap();
            let result=crate::edit_pipeline::prepare_validated(
                dir.path(),"a.json",&roots,&ambiguous,false,true,&failed).await.unwrap();
            let crate::edit_pipeline::ValidatedPreparation::PlanningRejected(outcome)=result
                else {panic!("invalid plan must not invoke missing validator")};
            assert_eq!(outcome.outcome.status,"error");
            // Real ecosystem review -> durable receipt -> restart -> native commit.
            let receipt=crate::validation::Receipt::bind(&edit,&review,true).unwrap();
            let db=dir.path().join("pf.db");
            let mut store=crate::storage::Store::open(&db).unwrap();
            store.mutate("store.createProject",&serde_json::json!({
                "operationId":"create","projectId":"p1","name":"real-validation",
                "root":dir.path().to_str().unwrap()
            })).unwrap();
            use sha2::{Digest,Sha256};
            let context=crate::commit_journal::CommitContext::from_plan(&edit,&valid).unwrap();
            store.prepare_validated_intent("edit",&format!("{:x}",Sha256::digest(b"immutable request")),
                "p1",&edit,"real Node validated edit",Some("Kerr"),&receipt,&context).unwrap();
            assert_eq!(std::fs::read(&file).unwrap(),b"{\"value\":1}\n");
            drop(store);
            let mut store=crate::storage::Store::open(&db).unwrap();
            let intent=store.load_intent("edit").unwrap();
            crate::commit_coordinator::resume(&mut store,&intent,&roots).unwrap();
            assert_eq!(std::fs::read(&file).unwrap(),b"{\"value\":2}\n");
            assert_eq!(store.query("store.projectStats",&serde_json::json!({"projectId":"p1"}))
                .unwrap()["nodeCount"],1);
            assert!(store.pending_intents().unwrap().is_empty());
            let command=serde_json::json!({
                "operationId":"service-edit","projectId":"p1","filePath":"a.json",
                "reason":"native service composition","maid":"Kerr",
                "steps":[{"step":1,"op":"target","target":"2","replace":"3"}]
            });
            let result=crate::edit_service::execute(&mut store,&command,&roots,&runner).await.unwrap();
            assert_eq!(std::fs::read(&file).unwrap(),b"{\"value\":3}\n");
            // Replay must not search for the now-absent target or invoke validation.
            let replay=crate::edit_service::execute(&mut store,&command,&roots,&failed).await.unwrap();
            assert_eq!(replay,result);
            let mut changed=command.clone();
            changed["reason"]=serde_json::json!("different immutable request");
            assert!(crate::edit_service::execute(&mut store,&changed,&roots,&runner).await.is_err());
            assert_eq!(store.query("store.projectStats",&serde_json::json!({"projectId":"p1"}))
                .unwrap()["nodeCount"],2);
            // Python is enabled only behind the supervised runner: prove real
            // py_compile diagnostics, not an "adapter not enabled" shortcut.
            let python=runner.review("fixture.py","x=1\n","x=2\n").await.unwrap();
            assert!(python.supported);
            assert!(!python.rejects_syntax(true));
            let broken_python=runner.review("fixture.py","x=1\n","def broken(:\n").await.unwrap();
            assert!(broken_python.supported);
            assert!(broken_python.rejects_syntax(true));
            let plain_text=runner.review("fixture.txt","a","b").await.unwrap();
            assert!(!plain_text.supported);
            // A timed-out worker may have already spawned a grandchild. The job
            // object/process group must kill it before its delayed write lands.
            let tree_dir=tempfile::tempdir().unwrap();
            let tree_worker=tree_dir.path().join("tree-worker.cjs");
            std::fs::write(&tree_worker, r#"
const { spawn } = require('node:child_process');
const path = require('node:path');
const marker = path.join(__dirname, 'grandchild.marker');
spawn(process.execPath, ['-e',
  `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'alive'), 1200)`
], { stdio: 'ignore', windowsHide: true });
setInterval(() => {}, 1000);
"#).unwrap();
            let marker=tree_dir.path().join("grandchild.marker");
            let tree_runner=ValidatorProcess::new(
                runner.executable.clone(),tree_worker,
                runner.cwd.clone(),Duration::from_millis(250),
            );
            let error=tree_runner.review("fixture.js","const a = 1;","const a = 2;").await.unwrap_err();
            assert!(error.contains("deadline exceeded"), "{error}");
            tokio::time::sleep(Duration::from_millis(1600)).await;
            assert!(!marker.exists(), "grandchild escaped the native process tree");
            let tiny=ValidatorProcess::new(
                runner.executable.clone(),runner.worker.clone(),runner.cwd.clone(),Duration::from_millis(1),
            );
            assert!(tiny.review("fixture.js","const a = 1;","const a = 2;").await.is_err());
        });
    }

    fn find_node_executable() -> Option<PathBuf> {
        if let Some(p) = std::env::var_os("PF_VALIDATOR_NODE") {
            let path = PathBuf::from(p);
            if path.is_absolute() && path.is_file() {
                return Some(path);
            }
        }
        let cmd = if cfg!(windows) { "where" } else { "which" };
        let out = std::process::Command::new(cmd).arg("node").output().ok()?;
        if !out.status.success() {
            return None;
        }
        let first = String::from_utf8_lossy(&out.stdout)
            .lines()
            .next()
            .map(str::trim)?
            .to_string();
        let path = PathBuf::from(first);
        (path.is_absolute() && path.is_file()).then_some(path)
    }

    #[test]
    fn persistent_worker_reuses_process_rebuilds_on_error_and_falls_back() {
        let Some(node) = find_node_executable() else { return; };
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let pid_log = root.join("pids.log");
        let persistent_script = root.join("mock-persistent.cjs");
        std::fs::write(&persistent_script, format!(r#"
const fs = require('node:fs');
const readline = require('node:readline');
const pidLog = {};
const isPersistent = process.argv.includes('--persistent');
fs.appendFileSync(pidLog, String(process.pid) + '\n');
function handle(line) {{
  const req = JSON.parse(line);
  if (req.after.includes('CRASH_NOW')) {{ process.exit(2); }}
  if (req.after.includes('HANG_NOW')) {{ return; }}
  if (req.after.includes('BAD_PROTO')) {{ process.stdout.write('not-json\n'); return; }}
  const res = {{
    id: req.id,
    ok: true,
    result: {{
      protocolVersion: 1, validatorVersion: 'pf-validation-v1',
      filePath: req.filePath, beforeHash: req.beforeHash, afterHash: req.afterHash,
      state: 'completed', before: [], after: [], introduced: []
    }}
  }};
  process.stdout.write(JSON.stringify(res) + '\n');
}}
if (isPersistent) {{
  process.stdout.write(JSON.stringify({{ type: 'ready', protocolVersion: 1, mode: 'persistent' }}) + '\n');
  const rl = readline.createInterface({{ input: process.stdin }});
  rl.on('line', line => {{ if (line.trim()) handle(line); }});
}} else {{
  let data = '';
  process.stdin.on('data', c => data += c);
  process.stdin.on('end', () => handle(data));
}}
"#, serde_json::to_string(&pid_log.to_string_lossy()).unwrap())).unwrap();

        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let runner = ValidatorProcess::new(node.clone(), persistent_script, root.clone(), Duration::from_secs(5));
            let r1 = runner.review("a.js", "const x = 1;", "const x = 2;").await.unwrap();
            let r2 = runner.review("a.js", "const x = 2;", "const x = 3;").await.unwrap();
            assert!(r1.supported && r2.supported);
            let pids_after_reuse: Vec<String> = std::fs::read_to_string(&pid_log)
                .unwrap()
                .lines()
                .map(str::to_string)
                .collect();
            assert_eq!(pids_after_reuse.len(), 1, "persistent worker must be reused across calls");

            // Protocol error must kill worker and rebuild on next call.
            assert!(runner.review("a.js", "const x = 1;", "BAD_PROTO").await.is_err());
            let r3 = runner.review("a.js", "const x = 1;", "const x = 4;").await.unwrap();
            assert!(r3.supported);
            let pids_after_rebuild: Vec<String> = std::fs::read_to_string(&pid_log)
                .unwrap()
                .lines()
                .map(str::to_string)
                .collect();
            assert_eq!(pids_after_rebuild.len(), 2, "worker must rebuild after protocol error");
            assert_ne!(pids_after_rebuild[0], pids_after_rebuild[1]);

            // One-shot fallback when worker does not support --persistent.
            let oneshot_script = root.join("mock-oneshot.cjs");
            std::fs::write(&oneshot_script, r#"
let data = '';
process.stdin.on('data', c => data += c);
process.stdin.on('end', () => {
  const req = JSON.parse(data);
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      protocolVersion: 1, validatorVersion: 'pf-validation-v1',
      filePath: req.filePath, beforeHash: req.beforeHash, afterHash: req.afterHash,
      state: 'completed', before: [], after: [], introduced: []
    }
  }) + '\n');
});
"#).unwrap();
            let fallback_runner = ValidatorProcess::new(node.clone(), oneshot_script, root.clone(), Duration::from_secs(5));
            let rf = fallback_runner.review("b.js", "const y = 1;", "const y = 2;").await.unwrap();
            assert!(rf.supported);

            // Timeout in persistent mode must kill process tree and rebuild cleanly on next call.
            let timeout_runner = ValidatorProcess::new(node.clone(), root.join("mock-persistent.cjs"), root.clone(), Duration::from_millis(300));
            let ok_first = timeout_runner.review("a.js", "const z = 1;", "const z = 2;").await.unwrap();
            assert!(ok_first.supported);
            let err = timeout_runner.review("a.js", "const z = 1;", "HANG_NOW").await.unwrap_err();
            assert!(err.contains("deadline exceeded"), "{err}");
            let ok_recovered = timeout_runner.review("a.js", "const z = 1;", "const z = 3;").await.unwrap();
            assert!(ok_recovered.supported);

            // End-to-end smoke against the real validationWorker.cjs --persistent handshake.
            let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
            let real_worker = repo_root.join("VCPDistributedServer/Plugin/ProjectForge/validationWorker.cjs");
            if real_worker.is_file() {
                let real_runner = ValidatorProcess::new(node, real_worker, repo_root, Duration::from_secs(10));
                let js_ok = real_runner.review("fixture.js", "const a = 1;\n", "const a = 2;\n").await.unwrap();
                assert!(js_ok.supported);
                assert!(!js_ok.rejects_syntax(true));
                let js_bad = real_runner.review("fixture.js", "const a = 1;\n", "const a = (;\n").await.unwrap();
                assert!(js_bad.supported);
                assert!(js_bad.rejects_syntax(true));
            }
        });
    }
}