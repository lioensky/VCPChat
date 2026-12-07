'use strict';
const { spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const gunzip = promisify(require('node:zlib').gunzip);
const { structured } = require('./sources');
const max = 8 * 1024 * 1024;
function pandoc(input, from, to) {
    return new Promise((resolve, reject) => {
        const proc = spawn('pandoc', ['--sandbox', `--from=${from}`, `--to=${to}`, '--wrap=none', ...(to === 'html' ? ['--mathml'] : [])], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        const chunks = [];
        let size = 0;
        let exceeded = false;
        const timer = setTimeout(() => { proc.kill(); reject(new Error('Pandoc 转换超时')); }, 30000);
        proc.stdin.on('error', () => {});
        proc.stdout.on('data', chunk => {
            size += chunk.length;
            if (size > max) { exceeded = true; proc.kill(); }
            else chunks.push(chunk);
        });
        proc.stderr.resume();
        proc.on('error', error => {
            clearTimeout(timer);
            reject(new Error(error.code === 'ENOENT' ? '本机 PATH 中没有 Pandoc' : '无法启动 Pandoc'));
        });
        proc.on('close', code => {
            clearTimeout(timer);
            if (exceeded || code !== 0) reject(new Error(exceeded ? 'Pandoc 输出超过限制' : `Pandoc 转换失败 (${code})`));
            else resolve(Buffer.concat(chunks));
        });
        proc.stdin.end(input);
    });
}
async function standaloneTex(bytes) {
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzip(bytes, { maxOutputLength: max });
    if (bytes.length > max || bytes.includes(0) || bytes.subarray(0, 4).toString('hex') === '504b0304') throw new Error('此入口仅接受独立 .tex；多文件源包已保留，尚未展开');
    const tex = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!/\\begin\s*\{document\}/.test(tex) || /\\(?:input|include|includegraphics|subfile|import|bibliography|addbibresource)\b/.test(tex)) throw new Error('不是独立 LaTeX 主稿，或包含外部源文件/资源，未生成不完整读稿');
    return tex;
}
async function buildTexReading(bytes) {
    const tex = await standaloneTex(bytes);
    const ast = await pandoc(Buffer.from(tex), 'latex', 'json');
    const [html, markdown] = await Promise.all([pandoc(ast, 'json', 'html'), pandoc(ast, 'json', 'markdown')]);
    const blocks = structured(Buffer.concat([Buffer.from('<article><h1>文档</h1>'), html, Buffer.from('</article>')]), 'html').slice(1)
        .map((block, index) => ({ ...block, id: `b${index + 1}` }));
    if (!blocks.length) throw new Error('Pandoc 未返回可读块');
    return { files: new Map([['raw/pandoc.json', ast]]), blocks, markdown, provenance: { parser: 'pandoc', sourceMap: 'block order only; no PDF coordinates' } };
}
async function translateTexSource(bytes, translate, language) {
    const tex = await standaloneTex(bytes);
    const document = /\\begin\{document\}([\s\S]*?)\\end\{document\}/.exec(tex);
    if (!document || /\\(?:begin|end)\s*\{/.test(document[1])) throw new Error('源码翻译仅开放无嵌套环境的独立主稿');
    const chunks = document[1].split(/(\r?\n[\t ]*\r?\n)/);
    const editable = [];
    const embedded = /(?<![\\$])\$(?!\$)(?:[^$\\\r\n]|\\[^\r\n])+?\$(?!\$)|\\\([^\r\n]*?\\\)|\\(?:cite|citep|citet|ref|eqref|pageref)\{[\w.:, -]+\}/g;
    const unsafe = /[\\{}$%#&_~^`]/;
    for (let index = 0; index < chunks.length; index += 2) {
        const original = chunks[index].trim();
        if (original.length < 4 || original.length > 2400) continue;
        const plain = original.replace(embedded, ' ');
        if (unsafe.test(plain) || !/\p{L}/u.test(plain)) continue;
        const prefix = `KEEP_${randomUUID().replaceAll('-', '')}_`;
        const held = [];
        const text = original.replace(embedded, source => `${prefix}${held.push(source) - 1}_END`);
        editable.push({ index, original, prefix, held, text });
    }
    if (!editable.length || editable.length > 30) throw new Error('可安全替换的正文段落为空或超过 30 段');
    const models = new Set(), qualities = new Set();
    for (const { index, original, prefix, held, text } of editable) {
        const result = await translate({ text, language, profile: 'tex' });
        const value = result.text?.trim();
        const slot = new RegExp(`${prefix}(\\d+)_END`, 'g');
        const order = value ? [...value.matchAll(slot)].map(match => match[1]) : [];
        const prose = value?.replace(slot, '');
        if (!prose?.trim() || unsafe.test(prose) || /\r?\n[\t ]*\r?\n/.test(prose) || prose.includes(prefix) ||
            order.length !== held.length || order.some((item, i) => item !== String(i))) throw new Error('TeX 译文改动了源码结构或占位符，未保存');
        if (result.model) models.add(result.model);
        if (result.quality) qualities.add(result.quality);
        const restored = value.replace(slot, (_, i) => held[Number(i)]);
        chunks[index] = chunks[index].replace(original, () => restored);
    }
    const start = document.index + '\\begin{document}'.length;
    return { tex: tex.slice(0, start) + chunks.join('') + tex.slice(start + document[1].length), models: [...models], qualities: [...qualities], translated: editable.length };
}
module.exports = { buildTexReading, translateTexSource };
