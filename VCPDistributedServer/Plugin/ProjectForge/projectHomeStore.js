'use strict';
// 工程首页：一件工作的计划。按二级标题分节的 markdown，主要分节是 目标、已定要求、当前工作、尚未处理、待用户回应，
// 路线、暂缓、已否定按需添加。长任务跨很多轮、中途被插话、上下文被压缩之后，Agent 读首页就能接上原来的目标和约定。
// 存在 Forge 数据目录的 homes/<projectId>.md（和 projectforge.db 同一目录）：不写进用户的代码目录，也不改原生服务的数据库结构。
// 话题的「主工作」记在 homes/_main/<话题 ID 摘要>.json：话题里第一份写了首页的工程，或写首页时带 main=true 改指；只看别的工程不会换。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_HOME_CHARS = 20000;
const SECTION_NAMES = ['目标', '已定要求', '当前工作', '尚未处理', '待用户回应'];
const OPTIONAL_SECTIONS = ['路线', '暂缓', '已否定'];

function homeDir(dbPath) {
    return path.join(path.dirname(dbPath), 'homes');
}

function homeFile(dbPath, projectId) {
    if (!/^[A-Za-z0-9_-]+$/.test(String(projectId || ''))) throw new Error('projectId 不合法');
    return path.join(homeDir(dbPath), `${projectId}.md`);
}

/** 话题主工作指针文件。话题 ID 来自宿主，取摘要当文件名，不拼用户输入。 */
function mainFile(dbPath, topicId) {
    const key = crypto.createHash('sha1').update(String(topicId)).digest('hex').slice(0, 20);
    return path.join(homeDir(dbPath), '_main', `${key}.json`);
}

function readMain(dbPath, topicId) {
    if (!topicId) return null;
    try {
        const data = JSON.parse(fs.readFileSync(mainFile(dbPath, topicId), 'utf8'));
        return data && data.topicId === topicId && data.projectId ? data : null;
    } catch {
        return null;
    }
}

function writeMain(dbPath, topicId, projectId, maid = '') {
    const file = mainFile(dbPath, topicId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ topicId, projectId, maid, at: new Date().toISOString() }), 'utf8');
    fs.renameSync(tmp, file);
}

/** 永久清除工程时一并删首页（主工作指针留着：指向不存在的首页时当作没有主工作）。 */
function removeHome(dbPath, projectId) {
    try { fs.unlinkSync(homeFile(dbPath, projectId)); return true; } catch { return false; }
}

function readHome(dbPath, projectId) {
    try {
        return fs.readFileSync(homeFile(dbPath, projectId), 'utf8');
    } catch {
        return '';
    }
}

/** 按二级标题切节（三级标题留在节里）。返回 { head, sections: [{ title, body }] }。 */
function splitSections(doc) {
    const lines = String(doc || '').split(/\r?\n/);
    const sections = [];
    const head = [];
    let current = null;
    for (const line of lines) {
        const match = /^##\s+(.+?)\s*$/.exec(line);
        if (match && !line.startsWith('###')) {
            current = { title: match[1], body: [] };
            sections.push(current);
        } else if (current) current.body.push(line);
        else head.push(line);
    }
    return {
        head: head.join('\n').trim(),
        sections: sections.map(section => ({ title: section.title, body: section.body.join('\n').trim() })),
    };
}

// 施工台按固定栏位编辑。兼容旧标题，保存时仍使用原来的二级标题。
const PLAN_SECTIONS = [...SECTION_NAMES, ...OPTIONAL_SECTIONS];

function planKey(title) {
    if (title.includes('当前阶段')) return '当前工作';
    if (title === '待办' || title.startsWith('待办事项')) return '尚未处理';
    return PLAN_SECTIONS.find(name => title.includes(name));
}

function readForEdit(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return '';
    }
}

function goalText(head) {
    return head.replace(/^#\s+.*(?:\n|$)/, '').trim();
}

function planOf(text) {
    const { head, sections } = splitSections(text);
    const plan = {};
    for (const item of sections) {
        const key = planKey(item.title);
        if (key && (!Object.hasOwn(plan, key) || item.title === key)) plan[key] = item.body;
    }
    if (!Object.hasOwn(plan, '目标')) plan['目标'] = goalText(head);
    return plan;
}

function joinSections({ head, sections }) {
    const parts = head ? [head] : [];
    for (const section of sections) parts.push(`## ${section.title}\n${section.body}`.trim());
    return `${parts.join('\n\n')}\n`;
}

/**
 * 写首页。没给 section：整页替换。给了 section：只替换标题包含它的那一节（没有就加在末尾），其他节原样保留，
 * 免得每次重写整页时漏掉暂缓、已否定这些不常改的节。
 */
function writeHome(dbPath, projectId, {
    section = '', content = '', projectName = '', fromPlan = false,
} = {}) {
    if (fromPlan && !PLAN_SECTIONS.includes(section)) throw new Error('请选择有效的工作计划分节。');
    const text = String(content || '').trim();
    if (!text) throw new Error('首页内容不能为空');
    const file = homeFile(dbPath, projectId);
    let next;
    if (!section) {
        next = `${text}\n`;
    } else {
        // 界面读取失败时不能把整份文件当空白覆盖。
        const doc = splitSections(fromPlan ? readForEdit(file) : readHome(dbPath, projectId));
        if (fromPlan && /^##\s+/m.test(text)) throw new Error('请只填写本节正文，不要添加二级标题。');
        if (!doc.head && !doc.sections.length && projectName) doc.head = `# ${projectName}`;
        const body = text.replace(/^##\s+.*\n?/, '').trim();
        const hit = fromPlan
            ? doc.sections.find(item => item.title === section)
                || doc.sections.find(item => planKey(item.title) === section)
            : doc.sections.find(item => item.title.includes(section) || section.includes(item.title));
        if (fromPlan && !hit && section === '目标') {
            // 一句话的短任务可能没有二级标题。将旧目标移入正式分节，保留工程标题。
            doc.head = doc.head.match(/^#\s+.*$/m)?.[0] || '';
        }
        if (hit) hit.body = body;
        else doc.sections.push({ title: section, body });
        next = joinSections(doc);
    }
    if (next.length > MAX_HOME_CHARS) throw new Error(`首页超过 ${MAX_HOME_CHARS} 字，请精简（已完成的细节写进开发脉络，不必留在首页）`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, next, 'utf8');
    fs.renameSync(tmp, file);
    return next;
}

/** 建工程回执里的提示（开关 PROJECTFORGE_HOME_HINT）。 */
function createHint({ mainProject }) {
    if (mainProject) {
        return `- 本话题的主工作是 \`${mainProject.id}\`（${mainProject.name}）。这个工程只记它自己的事；整件工作的目标、已定要求、尚未处理记到主工作的首页（UpdateHome）。`;
    }
    return '- 本话题还没有工作计划。要跨轮继续的工作，给工程写首页（UpdateHome），按「目标、已定要求、当前工作、尚未处理、待用户回应」分节，'
        + '路线、暂缓、已否定用得上再加；短活一句目标就够。写了首页的第一个工程就是本话题的主工作；之后每轮开工先用 GetProject 读它。';
}

module.exports = {
    homeDir, homeFile, readHome, writeHome, removeHome, splitSections, createHint, planOf,
    mainFile, readMain, writeMain, SECTION_NAMES, OPTIONAL_SECTIONS, MAX_HOME_CHARS,
};
