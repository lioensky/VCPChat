import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import routes from '../modules/utils/vcpServerRoutes.js';

globalThis.vcpServerRoutes = routes;
globalThis.topicTitleInput = (await import('../modules/shared/topicTitleInput.js')).default;

test('missing topicSummaryModel uses the settings-page default', async () => {
    const root = process.cwd();
    const managerModule = await import(`../modules/utils/appSettingsManager.js?topic-summary=${Date.now()}`);
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-topic-summary-'));
    const manager = new managerModule.default(path.join(tempDir, 'settings.json'));
    const defaults = await manager.readSettings();
    assert.equal(defaults.topicSummaryModel, 'gemini-2.5-flash-preview-05-20');
    await fs.writeFile(path.join(tempDir, 'settings.json'), JSON.stringify({ vcpServerUrl: '' }));
    manager.clearCache();
    const legacySettings = await manager.readSettings({ fresh: true });
    assert.equal(legacySettings.topicSummaryModel, 'gemini-2.5-flash-preview-05-20');

    const previousWindow = globalThis.window;
    const previousFetch = globalThis.fetch;
    let requestBody;
    let requestFails = false;
    globalThis.window = {
        chatAPI: {
            async loadSettings() {
                return { vcpServerUrl: 'https://vcpchat.test', vcpApiKey: 'key' };
            },
        },
    };
    globalThis.fetch = async (url, options) => {
        assert.equal(url, 'https://vcpchat.test/v1/chat/completions');
        requestBody = JSON.parse(options.body);
        if (requestFails) return { ok: false, status: 413, async text() { return 'test rejection'; } };
        return { ok: true, async json() { return { choices: [{ message: { content: '测试标题' } }] }; } };
    };
    try {
        const moduleUrl = new URL('../modules/topicSummarizer.js', import.meta.url);
        moduleUrl.search = `?topic-summary=${Date.now()}`;
        await import(moduleUrl.href);
        const title = await globalThis.window.summarizeTopicFromMessages([
            { role: 'user', content: '你好' },
            { role: 'assistant', content: '你好' },
            { role: 'user', content: { text: '长问题'.repeat(400) } },
            { role: 'assistant', content: '😀'.repeat(1200) },
        ], '助手');
        assert.equal(title, '测试标题');
        assert.equal(requestBody.model, 'gemini-2.5-flash-preview-05-20');
        assert.equal(requestBody.messages[1].content, ['用户: 你好', '助手: 你好',
            `用户: ${'长问题'.repeat(166)}长…`, `助手: ${'😀'.repeat(499)}…`].join('\n'));
        requestFails = true;
        // 失败时返回 null 而非 "(备用)"，配合 onlyIfDefault 原子守卫保留默认标题待下轮自动重试
        assert.equal(await globalThis.window.summarizeTopicFromMessages([
            { role: 'user', content: '旧问题' },
            { role: 'assistant', content: '旧回答' },
            { role: 'user', content: { text: '长问题'.repeat(400) } },
            { role: 'assistant', content: '回答' },
        ], '助手'), null);
    } finally {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
        if (previousFetch === undefined) delete globalThis.fetch;
        else globalThis.fetch = previousFetch;
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});
