'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const sources = {
    EasyList: 'https://easylist.to/easylist/easylist.txt',
    'EasyList China': 'https://easylist-downloads.adblockplus.org/easylistchina.txt',
    EasyPrivacy: 'https://easylist.to/easylist/easyprivacy.txt'
};
const day = 86400000;
const bootstrap = '||doubleclick.net^$third-party\n||googlesyndication.com^$third-party\n||adservice.google.com^$third-party';
async function download(url, fetcher) {
    const response = await fetcher(url, { redirect:'error', signal:AbortSignal.timeout(30000) });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 16 * 1024 * 1024) throw Error('列表过大');
        chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!/^\[Adblock Plus [\d.]+\]/.test(text) || text.split('\n').length < 1000 || !text.trimEnd().endsWith('!') && !text.endsWith('\n')) throw Error('列表格式异常');
    return text;
}
class Rules {
    constructor(root, native, fetcher = fetch) {
        this.root = root;
        this.native = native;
        this.fetcher = fetcher;
        this.config = { disabled:[], exceptions:[], custom:'' };
        this.cache = {};
        this.errors = {};
        this.queue = Promise.resolve();
        this.ready = false;
    }
    async write(name, data) {
        const dest = path.join(this.root, name);
        await fs.writeFile(dest+'.tmp', data, 'utf8');
        await fs.rename(dest+'.tmp', dest);
    }
    run(fn) {
        const work = this.queue.then(fn);
        this.queue = work.catch(e => { this.error = e.message; });
        return work;
    }
    start() {
        return this.run(async () => {
            await fs.mkdir(this.root, {recursive:true});
            const read = name => fs.readFile(path.join(this.root,name),'utf8').catch(e => { if (e.code !== 'ENOENT') throw e; });
            const settings = await read('settings.json');
            if (settings) this.config = JSON.parse(settings);
            for (const name of Object.keys(sources)) {
                const raw = await read(name+'.json');
                if (raw) try { this.cache[name] = JSON.parse(raw); } catch { /* redownload */ }
            }
            await this.compile(this.config, this.cache);
        });
    }
    async compile(config, cache) {
        const lists = Object.keys(sources).filter(k => !config.disabled.includes(k)).map(k => cache[k]?.text || (k === 'EasyList' ? bootstrap : ''));
        await this.native.compile([...lists,config.custom].join('\n'));
        this.ready = true;
        this.error = '';
    }
    save(patch) {
        return this.run(async () => {
            const next = { ...this.config, ...patch(this.config) };
            if (typeof next.custom !== 'string' || Buffer.byteLength(next.custom)>262144 || !Array.isArray(next.disabled) || next.disabled.some(k => !Object.hasOwn(sources,k))) throw Error('规则配置无效或超过 256 KiB');
            const rebuild = next.custom !== this.config.custom || next.disabled !== this.config.disabled;
            if (rebuild) await this.compile(next,this.cache);
            try { await this.write('settings.json',JSON.stringify(next)); }
            catch (e) { if (rebuild) await this.compile(this.config,this.cache); throw e; }
            this.config = next;
        });
    }
    async update(force=false) {
        if (this.pending) return this.pending;
        this.pending = (async () => {
            const fresh = {};
            await Promise.all(Object.entries(sources).map(async ([name,url]) => {
                if (this.config.disabled.includes(name) || (!force && Date.now()-this.cache[name]?.time < day)) return;
                try {
                    fresh[name] = { text:await download(url,this.fetcher), time:Date.now() };
                    delete this.errors[name];
                } catch (e) { this.errors[name] = e.message; }
            }));
            if (!Object.keys(fresh).length) return;
            await this.run(async () => {
                const next = {...this.cache,...fresh};
                await this.compile(this.config,next);
                this.cache = next;
                for (const [name,item] of Object.entries(fresh)) await this.write(name+'.json',JSON.stringify(item));
            });
        })().finally(() => { this.pending = null; });
        return this.pending;
    }
    info() {
        return Object.keys(sources).map(name => ({name, time:this.cache[name]?.time, error:this.errors[name], enabled:!this.config.disabled.includes(name)}));
    }
}
module.exports = {Rules};
