'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { replaceFile } = require('../utils/atomicReplace');

const validColor = color => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function readDocument(file) {
    try {
        if (!(await fs.lstat(file)).isFile()) throw new Error('书签路径不是普通文件');
        const doc = JSON.parse(await fs.readFile(file, 'utf8'));
        if (doc?.version !== 1 || !isRecord(doc.marks) ||
            !Object.values(doc.marks).every(mark => isRecord(mark) && validColor(mark.color))) {
            throw new Error('无法识别的书签格式');
        }
        return doc;
    } catch (error) {
        if (error.code === 'ENOENT') return { version: 1, marks: {} };
        throw error;
    }
}

function createTurnBookmarks(queue) {
    // 和删除话题共享串行边界；路径只来自主进程，不接受渲染端文件名。
    function run(scope, write, action) {
        return queue.run(scope, async () => {
            const history = queue.getHistoryPath(scope.itemId, scope.topicId);
            const dir = path.dirname(history);
            try {
                if (!(await fs.lstat(dir)).isDirectory()) throw new Error('无效的话题目录');
                if (write && !(await fs.lstat(history)).isFile()) throw new Error('缺少话题历史');
            } catch (error) {
                if (!write && error.code === 'ENOENT') return {};
                throw error;
            }
            const file = path.join(dir, 'bookmarks.json');
            return action(file, await readDocument(file));
        });
    }

    return {
        read(scope) {
            return run(scope, false, (_, { marks }) =>
                Object.fromEntries(Object.entries(marks).map(([id, mark]) => [id, mark.color.toLowerCase()])));
        },
        async set(scope, id, color) {
            if (typeof id !== 'string' || !id || id.length > 512 || (color !== null && !validColor(color))) {
                throw new TypeError('无效的楼层标记');
            }
            return run(scope, true, async (file, doc) => {
                const marks = new Map(Object.entries(doc.marks));
                if (color === null) {
                    if (!marks.delete(id)) return;
                } else {
                    marks.set(id, { ...marks.get(id), color: color.toLowerCase() });
                }
                if (!marks.size) return fs.unlink(file);
                doc.marks = Object.fromEntries(marks);
                await replaceFile(file, JSON.stringify(doc, null, 2) + '\n');
            });
        }
    };
}

module.exports = { createTurnBookmarks };