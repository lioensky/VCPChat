'use strict';
const {pathToFileURL} = require('node:url');
const {tagKey} = require('./tagKey');
const {postHumanTool} = require('../utils/vcpServerRoutes');
const folder = 'V学术论文库';
function unpack(v) {
    if (typeof v === 'string') {
        let obj;
        try { obj = JSON.parse(v); } catch { return v; }
        return obj && typeof obj === 'object' ? unpack(obj) : v;
    }
    if (Array.isArray(v)) return v.map(unpack).join('\n');
    if (v?.error || v?.status === 'error' || v?.isError) throw Error(String(v.error || '后端插件调用失败'));
    if (v?.fileName) return v;
    for (const key of ['original_plugin_output','result','content','text']) if (v?.[key] != null) return unpack(v[key]);
    throw Error('无法识别 HumanTool 回执');
}
function createIndex({store, paper, preferred, readSettings, post = postHumanTool}) {
    const busy = new Set();
    async function buildIndex(request) {
        const id = typeof request === 'string' ? request : request?.id;
        const item = paper(id);
        if (item.indexNotePath) return item.indexNotePath;
        if (busy.has(id) || item.indexPending) throw Error('正在提交或上次回执待核对，未重复创建');
        const r = preferred(item.records), a = item.artifacts.find(a => a.kind === 'pdf') || item.artifacts[0];
        if (!a) throw Error('请先下载原文');
        const draft = typeof request === 'string' ? {title:r.title, abstract:r.abstract, tags:item.records.flatMap(row=>row.tags)} : request;
        if (typeof draft.title !== 'string' || !draft.title.trim() || draft.title.length > 1000 || typeof draft.abstract !== 'string' || draft.abstract.length > 24000 || !Array.isArray(draft.tags) || draft.tags.length > 100 || draft.tags.some(t=>typeof t !== 'string' || t.length > 200 || /[\r\n]/.test(t))) throw Error('索引稿字段无效');
        const tags = [...new Set(draft.tags.map(t=>t.trim()).filter(Boolean))];
        const indexDraft = {title:draft.title.trim(), abstract:draft.abstract.trim(), tags};
        if (!tags.length) throw Error('缺少论文关键词，未入库');
        const indexTags = [...tags];
        const seen = new Set(tags.map(tagKey));
        if (draft.includeLocalTags !== false) for (const label of item.localTags || []) {
            const key = tagKey(label);
            if (!seen.has(key)) { indexTags.push(label); seen.add(key); }
        }
        const url = pathToFileURL(store.asset(id,a)).href;
        const authors = [r, ...item.records].map(row => (row.authors || []).filter(name => typeof name === 'string' && name.trim())).find(names => names.length);
        const args = {command:'create', preserveFileUrls:true, maid:'V学术', folder, fileName:id, Date:new Date().toISOString().slice(0,10), Tag:indexTags.join(', '), Content:`标题：${indexDraft.title}\n论文作者：${authors?.join('、') || '未提供'}\n论文日期：${r.date || '未提供'}\n摘要：${indexDraft.abstract || '未提供'}\n本地论文：${url}`};
        busy.add(id);
        try {
            const settings = await readSettings();
            if (!settings?.vcpToolKey?.trim()) throw Error('请先配置 VcpToolKey');
            store.commit({...paper(id), indexDraft, indexPending:true});
            const res = await post(settings,'DailyNote',args,{signal:AbortSignal.timeout(90000)});
            if (!res.ok) { if ([400,401,403].includes(res.status)) store.commit({...paper(id),indexPending:false}); throw Error(`索引写入 HTTP ${res.status}`); }
            const receipt = unpack(await res.json());
            if (receipt.folder !== folder || typeof receipt.fileName !== 'string' || !/^[^/\\\r\n]+\.(txt|md)$/i.test(receipt.fileName)) throw Error('索引回执路径待核对');
            const indexNotePath = `${folder}/${receipt.fileName}`;
            store.commit({...paper(id), indexNotePath,indexPending:false}); return indexNotePath;
        } finally { busy.delete(id); }
    }
    async function semanticSearch(query) {
        if (typeof query !== 'string' || !query.trim() || query.length > 300 || /\[音乐检索\]|\[\s*知识库\s*(?:[:：][^\]]+)?\]/.test(query)) throw Error('请输入论文检索词，不支持切换知识库');
        const byPath = new Map(store.all().filter(i=>i.indexNotePath).map(i=>[i.indexNotePath,i.id]));
        if (!byPath.size) return {ids:[],emptyLibrary:true};
        const res = await post(await readSettings(),'LightMemo',{query:query.trim(),folder,k:12,jev:'rrf'},{signal:AbortSignal.timeout(60000)});
        if (!res.ok) throw Error(`语义检索 HTTP ${res.status}`);
        const text = unpack(await res.json());
        if (typeof text !== 'string') throw Error('LightMemo 返回格式异常');
        const ids = new Set();
        for (const m of text.matchAll(/^--- \(来源: V学术论文库, [^\n]+\)\r?\n\s*\[路径: (.+?)\]\s*$/gm)) {
            const rel = m[1].replace(/\\/g,'/').split('/').slice(-2).join('/');
            if (byPath.has(rel)) ids.add(byPath.get(rel));
        }
        return {ids:[...ids],emptyLibrary:false};
    }
    return {buildIndex,semanticSearch};
}
module.exports = {createIndex};