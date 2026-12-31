"use strict";

const path = require("node:path");
const fences = new Map();

function getArchiveFence(appDataPath) {
  const resolved = path.resolve(appDataPath);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  if (fences.has(key)) return fences.get(key);
  let archive = null;
  const fence = {
    async withExclusiveArchive(_scope, operation) {
      if (archive) {
        throw Object.assign(new Error("另一个归档操作正在进行，请稍后重试"), { code: "TOPIC_ARCHIVE_BUSY" });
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
