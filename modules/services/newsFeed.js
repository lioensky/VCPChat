'use strict';
const path = require('node:path');
const { fileURLToPath } = require('node:url');

function createNewsFeed(root, readConfig, request = fetch) {
    const pages = new Set(['main.html', path.join('Newsmodules', 'news.html')]);
    let pending;
    async function load() {
        const { apiBaseUrl, username, password } = await readConfig();
        if (!apiBaseUrl || !username || !password) return { error: '请检查服务器地址和论坛登录配置' };
        const auth = Buffer.from(`${username}:${password}`).toString('base64');
        const response = await request(`${apiBaseUrl}/admin_api/dailyhot`, {
            headers: { Authorization: `Basic ${auth}` }, redirect: 'error', signal: AbortSignal.timeout(12000),
        });
        if (response.status === 404) return { error: '未找到热榜缓存，请检查 DailyHot' };
        if (!response.ok) return { error: `热榜请求失败 · HTTP ${response.status}` };
        const body = await response.json();
        if (!body?.success || !Array.isArray(body.data)) return { error: '热榜格式异常' };
        const data = [];
        for (const row of body.data) {
            if (typeof row?.title !== 'string' || !row.title.trim() || typeof row.url !== 'string') continue;
            let url;
            try { url = new URL(row.url); } catch { continue; }
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
            const source = typeof row.source === 'string' && row.source.trim() || url.hostname;
            data.push({ source, title: row.title.trim(), url: url.href });
        }
        return { data };
    }
    return event => {
        const denied = { error: '无权读取新闻' };
        try {
            const frame = event.senderFrame;
            if (!frame || frame !== event.sender.mainFrame || event.sender.isDestroyed() ||
                !pages.has(path.relative(root, fileURLToPath(frame.url)))) return denied;
        } catch { return denied; }
        return pending ??= load().catch(() => ({ error: '热榜暂时不可用，请稍后刷新' }))
            .finally(() => { pending = null; });
    };
}
module.exports = { createNewsFeed };
