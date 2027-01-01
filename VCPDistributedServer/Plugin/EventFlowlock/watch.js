'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

function stamp(stat) {
  return [stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(':');
}
async function stat(file) {
  try { return await fsp.stat(file); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
}
async function readJson(file, before) {
  try {
    before ||= await stat(file);
    if (!before?.isFile()) return;
    const raw = await fsp.readFile(file, 'utf8');
    const after = await stat(file);
    if (!after || stamp(before) !== stamp(after)) return { partial: true };
    return { value: JSON.parse(raw), raw, stat: after, stamp: stamp(after) };
  } catch (error) {
    if (error instanceof SyntaxError || ['EBUSY', 'EPERM'].includes(error.code)) return { partial: true };
    if (error.code !== 'ENOENT') throw error;
  }
}

// Watch the parent too: replacing a directory invalidates an inode-bound watcher.
class DirectoryWatch {
  constructor(clock, dir, change, recover, recursive = false, interval = 1000) {
    Object.assign(this, { clock, dir, change, recover, recursive, interval });
    this.handles = [];
    this.delay = interval;
  }
  open() {
    this.close();
    this.active = true;
    const listen = (dir, recursive, callback) => {
      const watcher = fs.watch(dir, { recursive, persistent: false }, (event, name) => {
        if (!this.active) return;
        if (!name) return this.repair();
        callback(String(name), event);
      });
      this.handles.push(watcher);
      watcher.on('error', () => this.repair());
    };
    try {
      listen(path.dirname(this.dir), false, (name, event) => { if (event === 'rename' && name === path.basename(this.dir)) this.repair(); });
      listen(this.dir, this.recursive, this.change);
      this.delay = this.interval;
    } catch { this.repair(this.delay); this.delay = Math.min(60000, this.delay * 2); }
  }
  repair(delay = 100) {
    if (this.active) this.clock.at(this, Date.now() + delay, async() => {
      if (!this.active) return;
      this.open();
      await this.recover();
    });
  }
  close() {
    this.active = false;
    this.clock.cancel(this);
    for (const h of this.handles) h.close();
    this.handles.length = 0;
  }
}
module.exports = { DirectoryWatch, readJson, stat, stamp };
