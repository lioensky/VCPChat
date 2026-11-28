'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

async function getGroupchatCast(agents, userDataDir) {
    const recent = [];
    const defaults = [];
    for (const { id, name, avatarUrl } of agents) {
        const member = { id, name: typeof name === 'string' && name.trim() ? name.trim() : id, avatarUrl };
        if (/^(kerr|nova)$/i.test(member.name)) defaults.push(member);
        const topicsDir = path.join(userDataDir, id, 'topics');
        const topics = await fs.readdir(topicsDir, { withFileTypes: true }).catch(() => []);
        let last = 0;
        for (const topic of topics) {
            if (!topic.isDirectory()) continue;
            const history = await fs.lstat(path.join(topicsDir, topic.name, 'history.json')).catch(() => null);
            // 新建话题只写 []；不读取正文，mtime 也会计入历史编辑。
            if (history?.isFile() && history.size > 4) last = Math.max(last, history.mtimeMs);
        }
        if (last) recent.push({ member, last });
    }
    recent.sort((a, b) => b.last - a.last || a.member.id.localeCompare(b.member.id));
    return { recent: recent.slice(0, 4).map(({ member }) => member), defaults };
}

module.exports = { getGroupchatCast };
