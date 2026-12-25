//! 恢复日志：进行中的回复定期落盘，核心异常退出后下次启动补存已收到的部分。
//! 不含地址、密钥与请求内容。

use std::{fs, path::PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use crate::{domain::TopicKey, ingest::sha256_hex};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub topic: TopicKey,
    pub after: Option<String>,
    pub message: Box<RawValue>,
}

#[derive(Clone)]
pub struct Journal {
    dir: PathBuf,
}

impl Journal {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{}.json", sha256_hex(id.as_bytes())))
    }

    pub fn write(&self, entry: &Entry) -> std::io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        let path = self.path(&entry.id);
        let temporary = path.with_extension("tmp");
        fs::write(&temporary, serde_json::to_vec(entry)?)?;
        fs::rename(temporary, path)
    }

    pub fn remove(&self, id: &str) {
        let _ = fs::remove_file(self.path(id));
    }

    pub fn entries(&self) -> Vec<Entry> {
        let Ok(files) = fs::read_dir(&self.dir) else { return vec![] };
        files
            .flatten()
            .map(|file| file.path())
            .filter(|path| path.extension().is_some_and(|extension| extension == "json"))
            .filter_map(|path| {
                let entry = fs::read(&path).map_err(anyhow::Error::from).and_then(|bytes| Ok(serde_json::from_slice(&bytes)?));
                entry.map_err(|error| tracing::error!(path = %path.display(), %error, "unreadable reply journal kept")).ok()
            })
            .collect()
    }
}
