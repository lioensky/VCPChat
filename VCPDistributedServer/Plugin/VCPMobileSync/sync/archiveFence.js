"use strict";

const path = require("node:path");
const fences = new Map();

function getArchiveFence(appDataPath) {
  const resolved = path.resolve(appDataPath);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  if (fences.has(key)) return fences.get(key);
  let activeSync = 0;
  let archive = null;
  const fence = {
    async runSync(operation) {
      // A new operation owns nothing while waiting. Keep this check and entry
      // in one JS turn so no new archive can start between them.
      while (archive) await archive;
      activeSync++;
      try { return await operation(); }
      finally { activeSync--; }
    },
    async withExclusiveArchive(_scope, operation) {
      if (activeSync || archive) {
        throw Object.assign(new Error("桌面同步正在处理数据，请稍后重试归档"), { code: "TOPIC_ARCHIVE_SYNC_BUSY" });
      }
      let release;
      archive = new Promise(resolve => { release = resolve; });
      try { return await operation(); }
      finally { archive = null; release(); }
    },
  };
  fences.set(key, fence);
  return fence;
}

module.exports = { getArchiveFence };
