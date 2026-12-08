//! OS 级目录文件监听：Windows 下基于 `ReadDirectoryChangesW` 后台线程监听
//! `FILE_NOTIFY_CHANGE_FILE_NAME | DIR_NAME | LAST_WRITE | SIZE`，自动过滤
//! `DEFAULT_IGNORED_DIRS`（含 `.forge`）；非 Windows 平台提供零依赖编译兜底。

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use crate::scan::DEFAULT_IGNORED_DIRS;

#[cfg(windows)]
const MAX_DIRTY_PATHS_BEFORE_RESCAN: usize = 2048;

/// 取出一次监听增量快照。
#[derive(Debug, Default)]
pub struct WatchDelta {
    pub dirty_paths: HashSet<PathBuf>,
    pub needs_full_rescan: bool,
}

/// 规范化 root 键：剥离 Windows `\\?\` 前缀以便与调用方路径一致。
pub fn normalize_root_key(root: &Path) -> String {
    let canonical = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let raw = canonical.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let trimmed = stripped.trim_end_matches(['\\', '/']);
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_string()
    }
}

fn is_default_ignored_path(rel: &Path) -> bool {
    for comp in rel.components() {
        if let Component::Normal(os) = comp {
            let lower = os.to_string_lossy().to_ascii_lowercase();
            if lower.ends_with(".egg-info")
                || DEFAULT_IGNORED_DIRS.contains(&lower.as_str())
            {
                return true;
            }
        }
    }
    false
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::ffi::{c_void, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::sync::atomic::AtomicBool;
    use std::sync::Mutex;
    use std::thread::{self, JoinHandle};

    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_OPERATION_ABORTED, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
        FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
        FILE_NOTIFY_CHANGE_SIZE, FILE_NOTIFY_INFORMATION, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    #[link(name = "kernel32")]
    extern "system" {
        fn CancelIoEx(hfile: HANDLE, lpoverlapped: *const c_void) -> i32;
        fn ReadDirectoryChangesW(
            hdirectory: HANDLE,
            lpbuffer: *mut c_void,
            nbufferlength: u32,
            bwatchsubtree: i32,
            dwnotifyfilter: u32,
            lpbytesreturned: *mut u32,
            lpoverlapped: *mut c_void,
            lpcompletionroutine: *const c_void,
        ) -> i32;
    }

    #[derive(Clone, Copy)]
    struct SendHandle(HANDLE);
    unsafe impl Send for SendHandle {}
    unsafe impl Sync for SendHandle {}

    struct SharedState {
        dirty_paths: HashSet<PathBuf>,
        needs_full_rescan: bool,
    }

    pub struct WatchedRoot {
        handle: SendHandle,
        stop: Arc<AtomicBool>,
        state: Arc<Mutex<SharedState>>,
        thread: Option<JoinHandle<()>>,
    }

    impl WatchedRoot {
        pub fn start(root: &Path, dirty_events: Arc<AtomicU64>) -> Option<Self> {
            let mut wide: Vec<u16> = root.as_os_str().encode_wide().collect();
            wide.push(0);
            let handle = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    FILE_LIST_DIRECTORY,
                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    FILE_FLAG_BACKUP_SEMANTICS,
                    std::ptr::null_mut(),
                )
            };
            if handle == INVALID_HANDLE_VALUE || handle.is_null() {
                return None;
            }
            let send_handle = SendHandle(handle);
            let stop = Arc::new(AtomicBool::new(false));
            let state = Arc::new(Mutex::new(SharedState {
                dirty_paths: HashSet::new(),
                needs_full_rescan: false,
            }));
            let thread_stop = Arc::clone(&stop);
            let thread_state = Arc::clone(&state);
            let base_root = root.to_path_buf();
            let handle_for_thread = send_handle;

            let thread = thread::Builder::new()
                .name("pf-watcher".into())
                .spawn(move || {
                    watch_loop(handle_for_thread, base_root, thread_stop, thread_state, dirty_events);
                })
                .ok()?;

            Some(Self {
                handle: send_handle,
                stop,
                state,
                thread: Some(thread),
            })
        }

        pub fn take_delta(&self) -> WatchDelta {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            WatchDelta {
                dirty_paths: std::mem::take(&mut guard.dirty_paths),
                needs_full_rescan: std::mem::replace(&mut guard.needs_full_rescan, false),
            }
        }

        pub fn is_active(&self) -> bool {
            !self.stop.load(Ordering::SeqCst)
        }
    }

    impl Drop for WatchedRoot {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            unsafe {
                CancelIoEx(self.handle.0, std::ptr::null());
            }
            if let Some(join) = self.thread.take() {
                let _ = join.join();
            }
            unsafe {
                CloseHandle(self.handle.0);
            }
        }
    }

    fn watch_loop(
        handle: SendHandle,
        base_root: PathBuf,
        stop: Arc<AtomicBool>,
        state: Arc<Mutex<SharedState>>,
        dirty_events: Arc<AtomicU64>,
    ) {
        // 64 KiB，按 u32 对齐满足 FILE_NOTIFY_INFORMATION 要求
        let mut buf = vec![0u32; 16_384];
        let buf_bytes = (buf.len() * std::mem::size_of::<u32>()) as u32;
        let filter = FILE_NOTIFY_CHANGE_FILE_NAME
            | FILE_NOTIFY_CHANGE_DIR_NAME
            | FILE_NOTIFY_CHANGE_LAST_WRITE
            | FILE_NOTIFY_CHANGE_SIZE;

        while !stop.load(Ordering::SeqCst) {
            let mut bytes_returned: u32 = 0;
            let ok = unsafe {
                ReadDirectoryChangesW(
                    handle.0,
                    buf.as_mut_ptr() as *mut c_void,
                    buf_bytes,
                    1,
                    filter,
                    &mut bytes_returned,
                    std::ptr::null_mut(),
                    std::ptr::null(),
                )
            };
            if ok == 0 {
                let err = unsafe { GetLastError() };
                if stop.load(Ordering::SeqCst) || err == ERROR_OPERATION_ABORTED {
                    break;
                }
                // 缓冲区溢出或句柄异常：回退为全量重扫并标记线程停机以便重启
                let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                guard.dirty_paths.clear();
                guard.needs_full_rescan = true;
                dirty_events.fetch_add(1, Ordering::Relaxed);
                stop.store(true, Ordering::SeqCst);
                break;
            }
            if bytes_returned == 0 {
                // bytes_returned == 0 表示内核通知缓冲区溢出
                let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                guard.dirty_paths.clear();
                guard.needs_full_rescan = true;
                dirty_events.fetch_add(1, Ordering::Relaxed);
                continue;
            }

            let mut changed = Vec::new();
            let base_ptr = buf.as_ptr() as *const u8;
            let mut offset = 0usize;
            while offset + std::mem::size_of::<FILE_NOTIFY_INFORMATION>() <= bytes_returned as usize {
                let info = unsafe { &*(base_ptr.add(offset) as *const FILE_NOTIFY_INFORMATION) };
                let name_units = (info.FileNameLength as usize) / 2;
                let name_ptr = info.FileName.as_ptr();
                let slice = unsafe { std::slice::from_raw_parts(name_ptr, name_units) };
                let rel = PathBuf::from(OsString::from_wide(slice));
                if !is_default_ignored_path(&rel) {
                    changed.push(base_root.join(rel));
                }
                if info.NextEntryOffset == 0 {
                    break;
                }
                offset = offset.saturating_add(info.NextEntryOffset as usize);
            }

            if !changed.is_empty() {
                let count = changed.len() as u64;
                let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
                if !guard.needs_full_rescan {
                    for p in changed {
                        guard.dirty_paths.insert(p);
                    }
                    if guard.dirty_paths.len() > MAX_DIRTY_PATHS_BEFORE_RESCAN {
                        guard.dirty_paths.clear();
                        guard.needs_full_rescan = true;
                    }
                }
                dirty_events.fetch_add(count, Ordering::Relaxed);
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;

    pub struct WatchedRoot;

    impl WatchedRoot {
        pub fn start(_root: &Path, _dirty_events: Arc<AtomicU64>) -> Option<Self> {
            None
        }

        pub fn take_delta(&self) -> WatchDelta {
            WatchDelta {
                dirty_paths: HashSet::new(),
                needs_full_rescan: true,
            }
        }

        pub fn is_active(&self) -> bool {
            false
        }
    }
}

/// 多根目录 OS 文件监听管理器。
#[derive(Default)]
pub struct RootWatcher {
    roots: HashMap<String, imp::WatchedRoot>,
    dirty_events: Arc<AtomicU64>,
}

impl RootWatcher {
    /// 确保对 `root` 开启监听；已监听或成功启动返回 true。
    pub fn watch(&mut self, root: &Path) -> bool {
        let key = normalize_root_key(root);
        if let Some(existing) = self.roots.get(&key) {
            if existing.is_active() {
                return true;
            }
            self.roots.remove(&key);
        }
        if let Some(w) = imp::WatchedRoot::start(root, Arc::clone(&self.dirty_events)) {
            self.roots.insert(key, w);
            true
        } else {
            false
        }
    }

    pub fn is_watching(&self, root: &Path) -> bool {
        let key = normalize_root_key(root);
        self.roots.get(&key).is_some_and(|w| w.is_active())
    }

    pub fn take_delta(&self, root: &Path) -> Option<WatchDelta> {
        let key = normalize_root_key(root);
        self.roots.get(&key).map(|w| w.take_delta())
    }

    pub fn watched_roots(&self) -> usize {
        self.roots.len()
    }

    pub fn dirty_events(&self) -> u64 {
        self.dirty_events.load(Ordering::Relaxed)
    }

    pub fn clear(&mut self) {
        self.roots.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_default_dirs_including_dot_forge() {
        assert!(is_default_ignored_path(Path::new(".forge/worktree/a.js")));
        assert!(is_default_ignored_path(Path::new("node_modules/pkg/index.js")));
        assert!(is_default_ignored_path(Path::new("target/debug/app.exe")));
        assert!(!is_default_ignored_path(Path::new("src/scan.rs")));
    }

    #[cfg(windows)]
    #[test]
    fn windows_watcher_detects_modified_file_and_ignores_dot_forge() {
        use std::fs;
        use std::time::{Duration, Instant};

        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join(".forge")).unwrap();
        let tracked = dir.path().join("hello.js");
        let ignored = dir.path().join(".forge").join("ignored.js");
        fs::write(&tracked, "function a() {}\n").unwrap();

        let mut watcher = RootWatcher::default();
        assert!(watcher.watch(dir.path()));
        assert_eq!(watcher.watched_roots(), 1);

        // 等待后台线程进入 ReadDirectoryChangesW，并在并发测试负载下按需重试写入消除调度竞态
        std::thread::sleep(Duration::from_millis(40));
        fs::write(&ignored, "function skip() {}\n").unwrap();
        fs::write(&tracked, "function b() {}\n").unwrap();

        let deadline = Instant::now() + Duration::from_secs(3);
        let mut next_poke = Instant::now() + Duration::from_millis(200);
        let mut poke_seq = 0u32;
        let mut seen = false;
        while Instant::now() < deadline {
            if let Some(delta) = watcher.take_delta(dir.path()) {
                if delta.dirty_paths.contains(&tracked) {
                    assert!(!delta.dirty_paths.contains(&ignored));
                    seen = true;
                    break;
                }
            }
            if Instant::now() >= next_poke {
                poke_seq += 1;
                fs::write(&tracked, format!("function b{poke_seq}() {{}}\n")).unwrap();
                next_poke = Instant::now() + Duration::from_millis(200);
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        assert!(seen, "watcher 应在 2 秒内捕获 hello.js 变更");
        assert!(watcher.dirty_events() >= 1);
    }
}
