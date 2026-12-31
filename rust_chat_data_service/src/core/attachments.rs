//! 附件库。远端客户端把原始字节传给核心，消息里只带引用；存出来的文件与附件对象
//! 和桌面端 `modules/fileManager.js` 的 `storeFile` 对同样的字节给出的一致（同一目录、同一哈希、同一文件名）。
//! 模型收到的仍是 base64：组装请求时照旧向主进程取 `attachmentFrames`，这里不参与。

use std::{
    io::{Cursor, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    body::{Body, Bytes},
    extract::{Path as Segment, Query, Request, State},
    http::{
        header::{
            ACCEPT_RANGES, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, ETAG, RANGE,
        },
        HeaderMap, HeaderValue, StatusCode,
    },
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufWriter},
    sync::Semaphore,
};

use super::ChatCore;
use crate::{
    error::{ServiceError, ServiceResult},
    util::{etag_matches_headers, is_sha256_hex_lower, normalize_sha256_hex, sniff_mime},
};

/// 单个附件的上限。超出的以 413 拒绝。
pub const MAX_UPLOAD_BYTES: u64 = 64 * 1024 * 1024;
const MAX_NAME_CHARS: usize = 255;
const MAX_EXTENSION_CHARS: usize = 32;
/// 缩略图只收这么多像素以内的图片：解码前按文件头里的尺寸核对，挡住解压炸弹。
const MAX_THUMB_PIXELS: u64 = 50_000_000;
/// 缩略图的边长只有这几档，请求的尺寸向上取到最近的一档：缓存因此有界。
const THUMB_EDGES: [u32; 5] = [64, 128, 256, 512, 1024];
const THUMB_QUALITY: u8 = 80;
/// 解码很占内存，同时只做这么多张。
const THUMB_WORKERS: usize = 2;
/// 缩略图缓存的上限：超出时从最早做的删起。
const MAX_THUMB_CACHE_BYTES: u64 = 256 * 1024 * 1024;
const THUMB_DIR: &str = ".thumbs";
const UPLOAD_PREFIX: &str = ".upload-";
/// 上次运行没传完留下的临时文件，过了这么久就清掉。
const STALE_UPLOAD: Duration = Duration::from_secs(24 * 60 * 60);
const HEAD_BYTES: usize = 32;
const CHUNK_BYTES: usize = 64 * 1024;
const UPLOAD_WRITE_BUF_BYTES: usize = 256 * 1024;
const NAME_HEADER: &str = "x-attachment-name";

pub struct Attachments {
    /// 实际读写的位置：`UserData/attachments`，与主进程的 `ATTACHMENTS_DIR` 是同一个目录。
    dir: PathBuf,
    limit: AtomicU64,
    thumb_budget: AtomicU64,
    decoding: Semaphore,
    swept: std::sync::Once,
}

impl Attachments {
    pub fn new(user_data: &Path) -> Arc<Self> {
        let dir = user_data.join("attachments");
        Arc::new(Self {
            dir,
            limit: AtomicU64::new(MAX_UPLOAD_BYTES),
            thumb_budget: AtomicU64::new(MAX_THUMB_CACHE_BYTES),
            decoding: Semaphore::new(THUMB_WORKERS),
            swept: std::sync::Once::new(),
        })
    }

    #[cfg(test)]
    pub fn set_limit(&self, bytes: u64) {
        self.limit.store(bytes, Ordering::Relaxed);
    }

    #[cfg(test)]
    pub fn set_thumb_budget(&self, bytes: u64) {
        self.thumb_budget.store(bytes, Ordering::Relaxed);
    }

    #[cfg(test)]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// 供 `POST /v1/chat/submit` 与 `POST /v1/hub/topics/.../turns/append` 使用：
    /// - 桌面端（`strict_hub = false`）：带 `src`/`internalPath` 指向附件库的附件保持原样核对，缺失返回 `400 INVALID_REQUEST`；
    ///   实时引用、外链或无哈希旧写法不受影响；纯哈希引用在 `UserData/attachments/` 中定位并原地补全。
    /// - Hub 写路径（`strict_hub = true`）：非实时引用附件必须携带合法 64 位 SHA-256 哈希（非法/缺失返回 `400`）；
    ///   预填路径或纯哈希在附件库中缺失时统一汇总返回 `422 attachment_missing { missingHashes }`。
    ///
    /// 返回 `Ok(Some(json))` 表示消息已改写，返回 `Ok(None)` 表示消息无需改写。
    pub fn resolve_and_check(
        &self,
        message: &str,
        root: &str,
        strict_hub: bool,
    ) -> ServiceResult<Option<String>> {
        if !message.contains("\"attachments\"") {
            return Ok(None);
        }
        // 解析不了的（如含半个代理对）不拦：消息本身的合法性另有人管。
        let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(message) else {
            return Ok(None);
        };
        let Some(attachments) = parsed
            .get_mut("attachments")
            .and_then(|list| list.as_array_mut())
        else {
            return Ok(None);
        };

        let mut missing_hashes: Vec<String> = Vec::new();
        let mut mutated = false;

        for attachment in attachments.iter_mut() {
            if !attachment.is_object() {
                if strict_hub {
                    return Err(ServiceError::InvalidRequest(
                        "附件项须为 JSON 对象".to_string(),
                    ));
                }
                continue;
            }
            let data = attachment.get("_fileManagerData");
            let live = |from: Option<&serde_json::Value>| {
                from.and_then(|from| from.get("isLiveReference"))
                    == Some(&serde_json::Value::Bool(true))
            };
            if live(Some(attachment)) || live(data) {
                continue;
            }
            let Some(hash) = [data, Some(&*attachment)]
                .into_iter()
                .flatten()
                .find_map(|from| from.get("hash")?.as_str())
                .and_then(normalize_sha256_hex)
            else {
                if strict_hub {
                    return Err(ServiceError::InvalidRequest(
                        "附件缺少有效的 64 位 SHA-256 哈希".to_string(),
                    ));
                }
                continue;
            };
            let source = ["src", "internalPath"]
                .into_iter()
                .find_map(|name| {
                    attachment
                        .get(name)?
                        .as_str()
                        .filter(|text| !text.is_empty())
                })
                .or_else(|| {
                    data.and_then(|d| {
                        d.get("internalPath")?
                            .as_str()
                            .filter(|text| !text.is_empty())
                    })
                })
                .map(str::to_owned);

            if let Some(source) = source {
                let plain = source.strip_prefix("file://").unwrap_or(&source);
                let in_store_file = plain
                    .rfind(['/', '\\'])
                    .map(|at| (&plain[..at], &plain[at + 1..]))
                    .filter(|(parent, file)| file.starts_with(&hash) && self.is_store(parent, root))
                    .map(|(_, file)| file);
                if let Some(file) = in_store_file {
                    if !self.dir.join(file).is_file() {
                        if strict_hub {
                            if !missing_hashes.contains(&hash) {
                                missing_hashes.push(hash);
                            }
                            continue;
                        }
                        let name = [Some(&*attachment), data]
                            .into_iter()
                            .flatten()
                            .find_map(|from| {
                                from.get("name")?.as_str().filter(|text| !text.is_empty())
                            })
                            .unwrap_or(file);
                        return Err(ServiceError::InvalidRequest(format!(
                            "附件「{name}」（{hash}）不在附件库里：先用 POST /v1/chat/attachments 上传，再提交消息"
                        )));
                    }
                    continue;
                }
                if !strict_hub {
                    continue;
                }
            }

            let raw_name = [Some(&*attachment), data]
                .into_iter()
                .flatten()
                .find_map(|from| from.get("name")?.as_str().filter(|text| !text.is_empty()))
                .unwrap_or(&hash)
                .to_owned();
            let hint_type = [Some(&*attachment), data]
                .into_iter()
                .flatten()
                .find_map(|from| from.get("type")?.as_str().filter(|text| !text.is_empty()))
                .unwrap_or("")
                .to_owned();
            let hidden = attachment.get("hiddenInContext") == Some(&serde_json::Value::Bool(true))
                || data.and_then(|d| d.get("hiddenInContext"))
                    == Some(&serde_json::Value::Bool(true));
            let json_size = [Some(&*attachment), data]
                .into_iter()
                .flatten()
                .find_map(|from| from.get("size")?.as_u64())
                .unwrap_or(0);
            let existing_created_at = [data, Some(&*attachment)]
                .into_iter()
                .flatten()
                .find_map(|from| from.get("createdAt")?.as_u64());

            let Some((stored, path)) = self.locate_sync(&hash, &raw_name) else {
                if !missing_hashes.contains(&hash) {
                    missing_hashes.push(hash);
                }
                continue;
            };

            let size = std::fs::metadata(&path)
                .map(|meta| meta.len())
                .unwrap_or(json_size);
            let kind = if hint_type.is_empty()
                && extension(&raw_name).is_empty()
                && !extension(&stored).is_empty()
            {
                stored_type(&stored, &hint_type)
            } else {
                stored_type(&raw_name, &hint_type)
            };
            let location = format!(
                "file://{}",
                Path::new(root).join("attachments").join(&stored).display()
            );
            let created_at = existing_created_at.unwrap_or_else(|| {
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_or(0, |at| at.as_millis() as u64)
            });

            let file_data = FileData {
                id: format!("attachment_{hash}"),
                name: raw_name.clone(),
                internal_file_name: stored,
                internal_path: location.clone(),
                r#type: kind.clone(),
                size,
                hash,
                created_at,
                extracted_text: None,
                image_frames: None,
                pdf_meta: None,
            };
            let mut materialized = serde_json::to_value(MessageAttachment {
                r#type: kind,
                src: location,
                name: raw_name,
                size,
                data: file_data,
            })
            .map_err(ServiceError::internal)?;
            if hidden {
                if let Some(obj) = materialized.as_object_mut() {
                    obj.insert("hiddenInContext".to_string(), serde_json::Value::Bool(true));
                }
            }
            *attachment = materialized;
            mutated = true;
        }

        if !missing_hashes.is_empty() {
            return Err(ServiceError::AttachmentMissing { missing_hashes });
        }
        if mutated {
            let serialized = serde_json::to_string(&parsed).map_err(ServiceError::internal)?;
            Ok(Some(serialized))
        } else {
            Ok(None)
        }
    }

    fn locate_sync(&self, hash: &str, name: &str) -> Option<(String, PathBuf)> {
        if checked_name(name).is_ok() {
            let exact = format!("{hash}{}", extension(name));
            let candidate = self.dir.join(&exact);
            if candidate.is_file() {
                return Some((exact, candidate));
            }
        }
        let mut names: Vec<String> = std::fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|fname| {
                fname
                    .strip_prefix(hash)
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
            })
            .collect();
        names.sort();
        names.into_iter().next().map(|fname| {
            let path = self.dir.join(&fname);
            (fname, path)
        })
    }

    fn is_store(&self, parent: &str, root: &str) -> bool {
        let plain = |text: &str| {
            let text = text
                .strip_prefix(r"\\?\")
                .unwrap_or(text)
                .replace('\\', "/");
            // file:///D:/… 去掉协议后多一个斜杠。
            let bytes = text.as_bytes();
            let text = if bytes.len() > 2 && bytes[0] == b'/' && bytes[2] == b':' {
                text[1..].to_owned()
            } else {
                text
            };
            let text = text.trim_end_matches('/').to_owned();
            if cfg!(windows) {
                text.to_lowercase()
            } else {
                text
            }
        };
        let wanted = plain(parent);
        if wanted == plain(&Path::new(root).join("attachments").to_string_lossy())
            || wanted == plain(&self.dir.to_string_lossy())
        {
            return true;
        }
        // 同一个目录的另一种写法（联接、大小写）。
        match (
            std::fs::canonicalize(parent),
            std::fs::canonicalize(&self.dir),
        ) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        }
    }

    /// 清掉上次运行没传完的临时文件。每次运行只做一遍。
    fn sweep(&self) {
        self.swept.call_once(|| {
            let Ok(entries) = std::fs::read_dir(&self.dir) else {
                return;
            };
            for entry in entries.flatten() {
                let stale = entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(UPLOAD_PREFIX)
                    && entry
                        .metadata()
                        .and_then(|meta| meta.modified())
                        .is_ok_and(|at| at.elapsed().is_ok_and(|age| age > STALE_UPLOAD));
                if stale {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        });
    }
}

/// 两条接口都挂在命令路由上（服务令牌）。正文是原始字节，自己按流核对大小，不用 JSON 的上限。
pub fn routes() -> Router<ChatCore> {
    Router::new()
        .route("/v1/chat/attachments", post(upload))
        .route("/v1/chat/attachments/{id}", get(download))
}

// ---- 拒绝 ----

#[derive(Debug)]
struct Refusal(StatusCode, &'static str, String);

impl IntoResponse for Refusal {
    fn into_response(self) -> Response {
        let Refusal(status, code, message) = self;
        // 与 `ServiceError` 的错误体同形。
        (status, Json(serde_json::json!({ "error": { "code": code, "message": message, "retryable": status.is_server_error() } }))).into_response()
    }
}

fn invalid(message: impl Into<String>) -> Refusal {
    Refusal(StatusCode::BAD_REQUEST, "INVALID_REQUEST", message.into())
}

fn missing() -> Refusal {
    Refusal(
        StatusCode::NOT_FOUND,
        "NOT_FOUND",
        "附件库里没有这个附件".into(),
    )
}

fn broken(error: impl std::fmt::Display) -> Refusal {
    Refusal(
        StatusCode::INTERNAL_SERVER_ERROR,
        "INTERNAL_ERROR",
        format!("附件库读写失败：{error}"),
    )
}

fn too_large(limit: u64) -> Refusal {
    Refusal(
        StatusCode::PAYLOAD_TOO_LARGE,
        "PAYLOAD_TOO_LARGE",
        format!("附件超过上限 {limit} 字节"),
    )
}

fn unsupported(code: &'static str, message: impl Into<String>) -> Refusal {
    Refusal(StatusCode::UNSUPPORTED_MEDIA_TYPE, code, message.into())
}

// ---- 名字与类型：与 fileManager.storeFile 相同的规则 ----

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let pair = std::str::from_utf8(bytes.get(at + 1..at + 3)?).ok()?;
            out.push(u8::from_str_radix(pair, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Node 的 `path.extname`：从最后一个点起；没有点、或点在开头（隐藏文件）时为空。
fn extension(name: &str) -> &str {
    match name.rfind('.') {
        Some(at) if at > 0 => &name[at..],
        _ => "",
    }
}

/// 名字只用来显示与取扩展名（库里的文件名是“哈希 + 扩展名”），但会写进历史与提示词：不收路径与控制字符。
fn checked_name(name: &str) -> Result<&str, Refusal> {
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        return Err(invalid(format!("文件名须为 1 到 {MAX_NAME_CHARS} 个字符")));
    }
    if name == "."
        || name == ".."
        || name.chars().any(|c| {
            c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
    {
        return Err(invalid("文件名不能含路径分隔符、控制字符或 : * ? \" < > |"));
    }
    let tail: Vec<char> = extension(name).chars().skip(1).collect();
    let plain = tail
        .iter()
        .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-'));
    if name.ends_with(['.', ' ']) || tail.len() > MAX_EXTENSION_CHARS || !plain {
        return Err(invalid(
            "扩展名只能是字母、数字、下划线与连字符，至多 32 个字符；文件名不能以点或空格结尾",
        ));
    }
    Ok(name)
}

fn checked_type(declared: &str) -> Result<String, Refusal> {
    let kind = declared
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let token = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!#$&-^_.+".contains(&b))
    };
    match kind.split_once('/') {
        Some((family, sub)) if kind.len() <= 127 && token(family) && token(sub) => Ok(kind),
        _ => Err(invalid("类型须为 MIME 类型，如 image/png")),
    }
}

/// `storeFile` 里按扩展名补类型的那张表。
fn type_by_extension(extension: &str) -> Option<&'static str> {
    Some(match extension {
        ".txt" => "text/plain",
        ".json" => "application/json",
        ".xml" => "application/xml",
        ".csv" => "text/csv",
        ".html" => "text/html",
        ".css" => "text/css",
        ".pdf" => "application/pdf",
        ".doc" => "application/msword",
        ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".xls" => "application/vnd.ms-excel",
        ".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".ppt" => "application/vnd.ms-powerpoint",
        ".pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".png" => "image/png",
        ".gif" => "image/gif",
        ".svg" => "image/svg+xml",
        ".mp3" => "audio/mpeg",
        ".wav" => "audio/wav",
        ".ogg" => "audio/ogg",
        ".flac" => "audio/flac",
        ".aac" => "audio/aac",
        ".aiff" => "audio/aiff",
        ".mp4" => "video/mp4",
        ".webm" => "video/webm",
        ".js" | ".mjs" | ".bat" | ".sh" | ".py" | ".java" | ".c" | ".cpp" | ".h" | ".hpp"
        | ".cs" | ".go" | ".rb" | ".php" | ".swift" | ".kt" | ".kts" | ".ts" | ".tsx" | ".jsx"
        | ".vue" | ".yml" | ".yaml" | ".toml" | ".ini" | ".log" | ".sql" | ".jsonc" | ".rs"
        | ".dart" | ".lua" | ".r" | ".pl" | ".ex" | ".exs" | ".zig" | ".hs" | ".scala"
        | ".groovy" | ".d" | ".nim" | ".cr" => "text/plain",
        _ => return None,
    })
}

/// `storeFile` 定类型的规则：给了明确类型就用它，否则按扩展名；`.mp3` 一律 `audio/mpeg`。
fn stored_type(name: &str, hint: &str) -> String {
    let extension = extension(name).to_lowercase();
    if extension == ".mp3" {
        return "audio/mpeg".into();
    }
    if hint.is_empty() || hint == "application/octet-stream" {
        return type_by_extension(&extension)
            .unwrap_or("application/octet-stream")
            .into();
    }
    hint.into()
}

/// 桌面端附加这个文件时会不会去取正文（`getTextContent`：文本、PDF、docx）。这里不取，答复里照实说。
/// `name` 可以是文件名，也可以是路径。
pub fn desktop_extracts_text(name: &str, kind: &str) -> bool {
    let name = &name[name.rfind(['/', '\\']).map_or(0, |at| at + 1)..];
    const TEXT: &[&str] = &[
        ".txt", ".md", ".json", ".xml", ".csv", ".html", ".css", ".js", ".mjs", ".bat", ".sh",
        ".py", ".java", ".c", ".cpp", ".h", ".hpp", ".cs", ".go", ".rb", ".php", ".swift", ".kt",
        ".ts", ".tsx", ".jsx", ".vue", ".yml", ".yaml", ".toml", ".ini", ".log", ".sql", ".jsonc",
        ".rs", ".dart", ".lua", ".r", ".pl", ".ex", ".exs", ".zig", ".hs", ".scala", ".groovy",
        ".d", ".nim", ".cr",
    ];
    const DOCX: &str = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    if kind.is_empty() || kind == "application/octet-stream" {
        let extension = extension(name).to_lowercase();
        return TEXT.contains(&extension.as_str()) || extension == ".pdf" || extension == ".docx";
    }
    kind.starts_with("text/") || kind == "application/pdf" || kind == DOCX
}

/// 声明为图片的，文件头须对得上：认得出的几种必须一致，认不出的（svg、heic…）不能其实是另一种图片。
fn check_image(kind: &str, head: &[u8]) -> Result<(), Refusal> {
    const KNOWN: &[&str] = &[
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "image/bmp",
        "image/tiff",
    ];
    if !kind.starts_with("image/") {
        return Ok(());
    }
    let declared = match kind {
        "image/jpg" | "image/pjpeg" => "image/jpeg",
        "image/x-png" => "image/png",
        "image/x-ms-bmp" => "image/bmp",
        other => other,
    };
    match sniff_mime(head).filter(|found| found.starts_with("image/")) {
        Some(found) if found == declared => Ok(()),
        Some(found) => Err(unsupported(
            "TYPE_MISMATCH",
            format!("声明的类型是 {kind}，内容却是 {found}"),
        )),
        None if KNOWN.contains(&declared) => Err(unsupported(
            "TYPE_MISMATCH",
            format!("声明的类型是 {kind}，内容不是这种图片"),
        )),
        None => Ok(()),
    }
}

// ---- 上传 ----

#[derive(Deserialize)]
struct Naming {
    name: Option<String>,
    r#type: Option<String>,
}

/// `storeFile` 返回的对象，字段与次序相同。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileData {
    id: String,
    name: String,
    internal_file_name: String,
    internal_path: String,
    r#type: String,
    size: u64,
    hash: String,
    created_at: u64,
    extracted_text: Option<String>,
    image_frames: Option<Vec<String>>,
    pdf_meta: Option<serde_json::Value>,
}

/// 消息里的一项附件，窗口的 `toMessageAttachments` 写出来的样子。
#[derive(Serialize)]
struct MessageAttachment {
    r#type: String,
    src: String,
    name: String,
    size: u64,
    #[serde(rename = "_fileManagerData")]
    data: FileData,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Uploaded {
    ok: bool,
    /// 原样放进消息的 `attachments`。
    attachment: MessageAttachment,
    /// 库里早有同样的内容，这次没有新写文件。
    existing: bool,
    /// `notExtracted`：桌面端附加这类文件时会取出正文（`extractedText`），这里没有取；`notApplicable`：本来就不取。
    text_extraction: &'static str,
}

/// 写到一半的上传：没有落位就删掉（出错、超限、对方断开）。
struct Partial(Option<PathBuf>);

impl Partial {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    fn path(&self) -> &Path {
        self.0.as_deref().expect("partial path still active")
    }

    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for Partial {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

async fn upload(State(core): State<ChatCore>, request: Request) -> Result<Json<Uploaded>, Refusal> {
    let store = core.attachments.clone();
    let limit = store.limit.load(Ordering::Relaxed);
    let Query(naming) = Query::<Naming>::try_from_uri(request.uri())
        .map_err(|_| invalid("查询参数须为百分号编码的 UTF-8"))?;
    let headers = request.headers();
    let header = |name: &str| {
        headers.get(name).map(|value| {
            value
                .to_str()
                .map_err(|_| invalid(format!("{name} 须为 ASCII（文件名用百分号编码）")))
        })
    };
    let name = match (naming.name, header(NAME_HEADER).transpose()?) {
        (Some(name), _) => name,
        (None, Some(encoded)) => {
            percent_decode(encoded).ok_or_else(|| invalid("文件名须为百分号编码的 UTF-8"))?
        }
        (None, None) => {
            return Err(invalid(format!(
                "缺少文件名：查询参数 name 或请求头 {NAME_HEADER}"
            )))
        }
    };
    let name = checked_name(&name)?.to_owned();
    let hint = match (naming.r#type, header(CONTENT_TYPE.as_str()).transpose()?) {
        (Some(kind), _) => checked_type(&kind)?,
        (None, Some(kind)) => checked_type(kind)?,
        (None, None) => String::new(),
    };
    let kind = stored_type(&name, &hint);
    let announced = header(CONTENT_LENGTH.as_str())
        .transpose()?
        .and_then(|length| length.parse::<u64>().ok());
    if announced.is_some_and(|length| length > limit) {
        return Err(too_large(limit));
    }

    fs::create_dir_all(&store.dir).await.map_err(broken)?;
    let sweeping = store.clone();
    tokio::task::spawn_blocking(move || sweeping.sweep());

    // 边收边写边算哈希：不把整份留在内存里；256 KiB 缓冲合并小块写盘。
    let mut partial = Partial::new(
        store
            .dir
            .join(format!("{UPLOAD_PREFIX}{}.tmp", uuid::Uuid::new_v4())),
    );
    let mut writer = BufWriter::with_capacity(
        UPLOAD_WRITE_BUF_BYTES,
        fs::File::create(partial.path()).await.map_err(broken)?,
    );
    let (mut hasher, mut size, mut head) = (Sha256::new(), 0_u64, Vec::with_capacity(HEAD_BYTES));
    let mut chunks = request.into_body().into_data_stream();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(|error| invalid(format!("上传中断：{error}")))?;
        size += chunk.len() as u64;
        if size > limit {
            return Err(too_large(limit));
        }
        if head.len() < HEAD_BYTES {
            head.extend_from_slice(&chunk[..chunk.len().min(HEAD_BYTES - head.len())]);
        }
        hasher.update(&chunk);
        writer.write_all(&chunk).await.map_err(broken)?;
    }
    if size == 0 {
        return Err(invalid("附件是空的"));
    }
    check_image(&kind, &head)?;

    let hash = hex::encode(hasher.finalize());
    let stored = format!("{hash}{}", extension(&name));
    let target = store.dir.join(&stored);
    // 同样的内容已在库里（大小也对）就不再写，跳过 flush + fsync，直接异步清掉临时文件。
    let same = |target: PathBuf| async move {
        fs::metadata(&target)
            .await
            .is_ok_and(|meta| meta.is_file() && meta.len() == size)
    };
    let existing = same(target.clone()).await;
    if existing {
        drop(writer);
        let _ = fs::remove_file(partial.path()).await;
        partial.disarm();
    } else {
        writer.flush().await.map_err(broken)?;
        writer.into_inner().sync_all().await.map_err(broken)?;
        // 改名是原子的：读的人要么看不到，要么看到完整的文件。同样内容同时上传时，后到的改名可能被占用拒绝，文件已在就算成。
        match fs::rename(partial.path(), &target).await {
            Ok(()) => partial.disarm(),
            Err(error) => {
                if !same(target.clone()).await {
                    return Err(broken(error));
                }
                let _ = fs::remove_file(partial.path()).await;
                partial.disarm();
            }
        }
    }

    // 路径照主进程的写法：数据目录用它推来的那一种，与桌面端写进历史的逐字相同。
    let location = format!(
        "file://{}",
        Path::new(&core.topics.wire().user_data_root())
            .join("attachments")
            .join(&stored)
            .display()
    );
    let created_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |at| at.as_millis() as u64);
    let text_extraction = if desktop_extracts_text(&name, &kind) {
        "notExtracted"
    } else {
        "notApplicable"
    };
    Ok(Json(Uploaded {
        ok: true,
        attachment: MessageAttachment {
            r#type: kind.clone(),
            src: location.clone(),
            name: name.clone(),
            size,
            data: FileData {
                id: format!("attachment_{hash}"),
                name,
                internal_file_name: stored,
                internal_path: location,
                r#type: kind,
                size,
                hash,
                created_at,
                extracted_text: None,
                image_frames: None,
                pdf_meta: None,
            },
        },
        existing,
        text_extraction,
    }))
}

// ---- 下载 ----

#[derive(Deserialize)]
struct Fetch {
    thumb: Option<String>,
}

/// 路径段是 `哈希` 或 `哈希.扩展名`（即 `internalFileName`）。只有十六进制与受限的扩展名，拼不出别处的路径。
async fn locate(store: &Arc<Attachments>, id: &str) -> Result<(String, PathBuf), Refusal> {
    let (hash, tail) = id.split_at(id.find('.').unwrap_or(id.len()));
    if !is_sha256_hex_lower(hash) {
        return Err(invalid("附件标识须为 64 位小写十六进制的哈希，可带扩展名"));
    }
    if !tail.is_empty() {
        let name = format!("{hash}{tail}");
        if extension(&name) != tail || checked_name(&name).is_err() || tail.len() < 2 {
            return Err(invalid("扩展名无效"));
        }
        let path = store.dir.join(name);
        return if fs::metadata(&path).await.is_ok_and(|meta| meta.is_file()) {
            Ok((hash.to_owned(), path))
        } else {
            Err(missing())
        };
    }
    // 同样的内容以不同扩展名存过几份时，取名字最靠前的一份：内容相同。
    let (dir, prefix) = (store.dir.clone(), hash.to_owned());
    let found = tokio::task::spawn_blocking(move || {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| {
                name.strip_prefix(prefix.as_str())
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
            })
            .collect();
        names.sort();
        names.into_iter().next()
    })
    .await
    .map_err(broken)?;
    found
        .map(|name| (hash.to_owned(), store.dir.join(name)))
        .ok_or_else(missing)
}

fn not_modified_response(etag: &str) -> Result<Response, Refusal> {
    Response::builder()
        .header(ETAG, etag)
        .header(ACCEPT_RANGES, "bytes")
        .header(CACHE_CONTROL, "private, max-age=31536000, immutable")
        .header("x-content-type-options", "nosniff")
        .status(StatusCode::NOT_MODIFIED)
        .body(Body::empty())
        .map_err(broken)
}

async fn download(
    State(core): State<ChatCore>,
    Segment(id): Segment<String>,
    Query(fetch): Query<Fetch>,
    headers: HeaderMap,
) -> Result<Response, Refusal> {
    let store = core.attachments.clone();
    let (hash, path) = locate(&store, &id).await?;
    if let Some(wanted) = fetch.thumb {
        let wanted: u32 = wanted
            .parse()
            .ok()
            .filter(|edge| *edge > 0)
            .ok_or_else(|| invalid("thumb 须为正整数（像素）"))?;
        let edge = THUMB_EDGES
            .into_iter()
            .find(|edge| *edge >= wanted)
            .unwrap_or(THUMB_EDGES[THUMB_EDGES.len() - 1]);
        let tag = format!("{hash}-t{edge}");
        let etag = format!("\"{tag}\"");
        if etag_matches_headers(&headers, &etag) {
            return not_modified_response(&etag);
        }
        let small = thumbnail(&store, &hash, &path, edge).await?;
        let file = fs::File::open(&small).await.map_err(|_| missing())?;
        return serve(file, &[], &etag, "image/jpeg", &headers).await;
    }
    let etag = format!("\"{hash}\"");
    if etag_matches_headers(&headers, &etag) {
        return not_modified_response(&etag);
    }
    let mut file = fs::File::open(&path).await.map_err(|_| missing())?;
    let mut head = [0_u8; HEAD_BYTES];
    let mut read = 0_usize;
    while read < head.len() {
        let n = file.read(&mut head[read..]).await.map_err(broken)?;
        if n == 0 {
            break;
        }
        read += n;
    }
    let by_name = || match extension(&path.to_string_lossy()).to_lowercase().as_str() {
        ".webp" => Some("image/webp"),
        ".bmp" => Some("image/bmp"),
        ".md" => Some("text/markdown"),
        other => type_by_extension(other),
    };
    let kind = sniff_mime(&head[..read])
        .or_else(by_name)
        .unwrap_or("application/octet-stream");
    // 文本一律按 UTF-8 之外不作声明；带上 nosniff，浏览器不会把它当成别的东西执行。
    serve(file, &head[..read], &etag, kind, &headers).await
}

enum Span {
    Whole,
    Part(u64, u64),
    Unsatisfiable,
}

/// 只认单段；多段或写错的按整份给（RFC 9110 允许忽略 Range）。
fn span(range: Option<&str>, length: u64) -> Span {
    let Some(spec) = range.and_then(|range| range.trim().strip_prefix("bytes=")) else {
        return Span::Whole;
    };
    let Some((first, last)) = spec.split_once('-').filter(|_| !spec.contains(',')) else {
        return Span::Whole;
    };
    match (
        first.trim().parse::<u64>(),
        last.trim().parse::<u64>(),
        first.trim().is_empty(),
        last.trim().is_empty(),
    ) {
        (_, Ok(tail), true, _) if tail == 0 || length == 0 => Span::Unsatisfiable,
        (_, Ok(tail), true, _) => Span::Part(length.saturating_sub(tail), length - 1),
        (Ok(first), _, _, true) if first < length => Span::Part(first, length - 1),
        (Ok(first), Ok(last), _, _) if first <= last && first < length => {
            Span::Part(first, last.min(length - 1))
        }
        (Ok(first), _, _, _) if first >= length => Span::Unsatisfiable,
        _ => Span::Whole,
    }
}

async fn serve(
    mut file: fs::File,
    prefetched: &[u8],
    etag: &str,
    kind: &str,
    request: &HeaderMap,
) -> Result<Response, Refusal> {
    let length = file.metadata().await.map_err(broken)?.len();
    let text = |name| {
        request
            .get(name)
            .and_then(|value: &HeaderValue| value.to_str().ok())
    };
    let mut response = Response::builder()
        .header(ETAG, etag)
        .header(ACCEPT_RANGES, "bytes")
        // 按内容寻址：同一个标识下的内容永远不变。
        .header(CACHE_CONTROL, "private, max-age=31536000, immutable")
        .header("x-content-type-options", "nosniff");
    if etag_matches_headers(request, etag) {
        return response
            .status(StatusCode::NOT_MODIFIED)
            .body(Body::empty())
            .map_err(broken);
    }
    // If-Range 对不上时按整份给。
    let range = text(RANGE).filter(|_| {
        request
            .get("if-range")
            .is_none_or(|known| known.as_bytes() == etag.as_bytes())
    });
    let (first, last) = match span(range, length) {
        Span::Whole => (0, length.saturating_sub(1)),
        Span::Part(first, last) => {
            response = response
                .status(StatusCode::PARTIAL_CONTENT)
                .header(CONTENT_RANGE, format!("bytes {first}-{last}/{length}"));
            (first, last)
        }
        Span::Unsatisfiable => {
            let response = response
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(CONTENT_RANGE, format!("bytes */{length}"));
            return response.body(Body::empty()).map_err(broken);
        }
    };
    let wanted = if length == 0 { 0 } else { last - first + 1 };
    let (first_chunk, remaining) = if first == 0 && !prefetched.is_empty() {
        let take_len = prefetched.len().min(wanted as usize);
        (
            Some(Bytes::copy_from_slice(&prefetched[..take_len])),
            wanted - take_len as u64,
        )
    } else {
        if first > 0 {
            file.seek(SeekFrom::Start(first)).await.map_err(broken)?;
        }
        (None, wanted)
    };
    let chunks = futures::stream::unfold(
        (first_chunk, file, remaining),
        |(mut head_chunk, mut file, left)| async move {
            if let Some(chunk) = head_chunk.take() {
                return Some((Ok(chunk), (None, file, left)));
            }
            if left == 0 {
                return None;
            }
            let cap = CHUNK_BYTES.min(left as usize);
            let mut buf = Vec::with_capacity(cap);
            match (&mut file).take(cap as u64).read_buf(&mut buf).await {
                // 文件比开始时短了：照实断开，不补零。
                Ok(0) => Some((
                    Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof)),
                    (None, file, 0),
                )),
                Ok(read) => Some((Ok(Bytes::from(buf)), (None, file, left - read as u64))),
                Err(error) => Some((Err(error), (None, file, 0))),
            }
        },
    );
    response
        .header(CONTENT_TYPE, kind)
        .header(CONTENT_LENGTH, wanted)
        .body(Body::from_stream(chunks))
        .map_err(broken)
}

// ---- 缩略图 ----

/// 缩略图存在附件库的 `.thumbs/` 里，文件名是“哈希-边长.jpg”：做过一次就直接给。
async fn thumbnail(
    store: &Arc<Attachments>,
    hash: &str,
    source: &Path,
    edge: u32,
) -> Result<PathBuf, Refusal> {
    let dir = store.dir.join(THUMB_DIR);
    let target = dir.join(format!("{hash}-{edge}.jpg"));
    if fs::metadata(&target)
        .await
        .is_ok_and(|meta| meta.is_file() && meta.len() > 0)
    {
        return Ok(target);
    }
    let _turn = store.decoding.acquire().await.map_err(broken)?;
    let source = source.to_owned();
    let encoded = tokio::task::spawn_blocking(move || shrink(&source, edge))
        .await
        .map_err(broken)??;
    fs::create_dir_all(&dir).await.map_err(broken)?;
    let mut partial =
        Partial::new(dir.join(format!("{UPLOAD_PREFIX}{}.tmp", uuid::Uuid::new_v4())));
    fs::write(partial.path(), &encoded).await.map_err(broken)?;
    match fs::rename(partial.path(), &target).await {
        Ok(()) => partial.disarm(),
        Err(error) => {
            if !fs::try_exists(&target).await.unwrap_or(false) {
                return Err(broken(error));
            }
            let _ = fs::remove_file(partial.path()).await;
            partial.disarm();
        }
    }
    let (budget, kept) = (store.thumb_budget.load(Ordering::Relaxed), target.clone());
    let trim = tokio::task::spawn_blocking(move || trim_thumbs(&dir, budget, &kept));
    #[cfg(test)]
    let _ = trim.await;
    #[cfg(not(test))]
    drop(trim);
    Ok(target)
}

/// 缓存超出上限时从最早做的删起，直到回到上限以内；刚做的那一张留着。只在新做了一张之后查一遍。
fn trim_thumbs(dir: &Path, budget: u64, kept: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(SystemTime, u64, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let meta = entry.metadata().ok().filter(|meta| meta.is_file())?;
            Some((
                meta.modified().unwrap_or(UNIX_EPOCH),
                meta.len(),
                entry.path(),
            ))
        })
        .collect();
    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    files.sort();
    for (_, size, path) in files {
        if total <= budget {
            break;
        }
        if path != kept && std::fs::remove_file(&path).is_ok() {
            total -= size;
        }
    }
}

/// 解码、按拍摄方向摆正、缩到边长以内、透明处垫白，编成 JPEG。
fn shrink(source: &Path, edge: u32) -> Result<Vec<u8>, Refusal> {
    use image::ImageDecoder;
    let not_image = || {
        unsupported(
            "NOT_AN_IMAGE",
            "这个附件不是可以生成缩略图的图片（支持 PNG、JPEG、GIF、WebP、BMP）",
        )
    };
    let unreadable =
        |error: image::ImageError| unsupported("NOT_AN_IMAGE", format!("图片无法解码：{error}"));
    let reader = image::ImageReader::open(source)
        .map_err(broken)?
        .with_guessed_format()
        .map_err(broken)?;
    if reader.format().is_none() {
        return Err(not_image());
    }
    let mut decoder = reader.into_decoder().map_err(|error| match error {
        image::ImageError::Unsupported(_) => not_image(),
        other => unreadable(other),
    })?;
    // 先看文件头里的尺寸：一个几 KB 的文件可以声称有几亿像素。
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > MAX_THUMB_PIXELS {
        return Err(Refusal(
            StatusCode::UNPROCESSABLE_ENTITY,
            "IMAGE_TOO_LARGE",
            format!("图片 {width}×{height} 超过缩略图的像素上限 {MAX_THUMB_PIXELS}"),
        ));
    }
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(MAX_THUMB_PIXELS * 8);
    decoder.set_limits(limits).map_err(unreadable)?;
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut picture = image::DynamicImage::from_decoder(decoder).map_err(unreadable)?;
    picture.apply_orientation(orientation);
    if picture.width() > edge || picture.height() > edge {
        picture = picture.thumbnail(edge, edge);
    }
    let mut flat = image::RgbImage::new(picture.width(), picture.height());
    for (to, from) in flat.pixels_mut().zip(picture.to_rgba8().pixels()) {
        let alpha = u32::from(from[3]);
        for channel in 0..3 {
            to[channel] =
                ((u32::from(from[channel]) * alpha + 255 * (255 - alpha) + 127) / 255) as u8;
        }
    }
    let mut out = Cursor::new(Vec::new());
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, THUMB_QUALITY)
        .encode_image(&flat)
        .map_err(unreadable)?;
    Ok(out.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_follow_node_extname_and_refuse_paths() {
        assert_eq!(extension("a.tar.gz"), ".gz");
        assert_eq!(extension(".gitignore"), "");
        assert_eq!(extension("无扩展名"), "");
        assert_eq!(extension("图.PNG"), ".PNG");
        for good in [
            "a.png",
            "照片 1.JPG",
            ".gitignore",
            "README",
            "x.日本",
            "a.b-c_d",
        ] {
            assert!(checked_name(good).is_ok(), "{good}");
        }
        for bad in [
            "",
            ".",
            "..",
            "../a.png",
            "a/b.png",
            "a\\b.png",
            "C:x.png",
            "a.png\n",
            "a.",
            "a.p g",
            "a.p%g",
            "a ",
            &"长".repeat(256),
            "a.abcdefghijklmnopqrstuvwxyz0123456789",
        ] {
            assert!(checked_name(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn types_resolve_as_store_file_does() {
        assert_eq!(stored_type("a.png", ""), "image/png");
        assert_eq!(
            stored_type("a.PNG", "application/octet-stream"),
            "image/png"
        );
        assert_eq!(stored_type("a.webp", ""), "application/octet-stream");
        assert_eq!(stored_type("a.webp", "image/webp"), "image/webp");
        assert_eq!(stored_type("a.mp3", "audio/mp3"), "audio/mpeg");
        assert_eq!(stored_type("a.rs", ""), "text/plain");
        assert_eq!(stored_type("a.md", ""), "application/octet-stream");
        assert!(desktop_extracts_text("a.md", "application/octet-stream"));
        assert!(desktop_extracts_text("a.bin", "application/pdf"));
        assert!(!desktop_extracts_text("a.png", "image/png"));
        assert_eq!(checked_type("Image/PNG; charset=x").unwrap(), "image/png");
        assert!(checked_type("png").is_err());
        assert!(checked_type("image/p ng").is_err());
    }

    #[test]
    fn ranges() {
        let part = |range, length| match span(Some(range), length) {
            Span::Part(first, last) => Some((first, last)),
            Span::Whole => None,
            Span::Unsatisfiable => Some((u64::MAX, u64::MAX)),
        };
        assert_eq!(part("bytes=0-3", 10), Some((0, 3)));
        assert_eq!(part("bytes=4-", 10), Some((4, 9)));
        assert_eq!(part("bytes=-3", 10), Some((7, 9)));
        assert_eq!(part("bytes=-30", 10), Some((0, 9)));
        assert_eq!(part("bytes=8-99", 10), Some((8, 9)));
        assert_eq!(part("bytes=10-", 10), Some((u64::MAX, u64::MAX)));
        assert_eq!(part("bytes=-0", 10), Some((u64::MAX, u64::MAX)));
        assert_eq!(part("bytes=0-1,4-5", 10), None);
        assert_eq!(part("bytes=5-2", 10), None);
        assert_eq!(part("items=0-1", 10), None);
    }

    #[test]
    fn percent_decoding() {
        assert_eq!(
            percent_decode("%E5%9B%BE%20a.png").as_deref(),
            Some("图 a.png")
        );
        assert_eq!(percent_decode("%E5%9B"), None);
        assert_eq!(percent_decode("%zz"), None);
        assert_eq!(percent_decode("a%2"), None);
    }

    #[test]
    fn resolve_and_check_materializes_mobile_hashes_and_returns_422_when_missing() {
        let dir = tempfile::tempdir().unwrap();
        let store = Attachments::new(dir.path());
        std::fs::create_dir_all(&store.dir).unwrap();
        let present = "1".repeat(64);
        let missing1 = "2".repeat(64);
        let missing2 = "3".repeat(64);
        std::fs::write(store.dir.join(format!("{present}.png")), b"pngbytes").unwrap();
        let root = dir.path().to_string_lossy().to_string();

        // Missing hashes -> 422 attachment_missing with missingHashes list.
        let missing_msg = serde_json::json!({
            "id": "m1",
            "role": "user",
            "content": "hi",
            "attachments": [
                { "hash": present, "name": "ok.png", "type": "image/png" },
                { "hash": missing1, "name": "m1.png", "type": "image/png" },
                { "hash": missing2, "name": "m2.txt", "type": "text/plain" }
            ]
        })
        .to_string();
        match store.resolve_and_check(&missing_msg, &root, true) {
            Err(ServiceError::AttachmentMissing { missing_hashes }) => {
                assert_eq!(missing_hashes, vec![missing1.clone(), missing2.clone()]);
            }
            other => panic!("expected AttachmentMissing, got {other:?}"),
        }

        // Present hash-only attachment materializes into canonical desktop MessageAttachment.
        let present_msg = serde_json::json!({
            "id": "m2",
            "role": "user",
            "content": "hi",
            "attachments": [
                { "hash": present, "name": "ok.png", "type": "image/png", "hiddenInContext": true },
                { "hash": present, "name": "visible.png", "type": "image/png", "hiddenInContext": false }
            ]
        })
        .to_string();
        let resolved = store
            .resolve_and_check(&present_msg, &root, true)
            .unwrap()
            .expect("should materialize");
        let parsed: serde_json::Value = serde_json::from_str(&resolved).unwrap();
        let att0 = &parsed["attachments"][0];
        assert!(att0["src"].as_str().unwrap().starts_with("file://"));
        assert_eq!(
            att0["_fileManagerData"]["id"],
            format!("attachment_{present}")
        );
        assert_eq!(
            att0["_fileManagerData"]["internalFileName"],
            format!("{present}.png")
        );
        assert_eq!(att0["_fileManagerData"]["size"], 8);
        assert_eq!(att0["hiddenInContext"], true);
        let att1 = &parsed["attachments"][1];
        assert!(
            att1.get("hiddenInContext").is_none(),
            "hiddenInContext omitted when false"
        );
    }
}
