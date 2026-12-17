import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
    extractTcrIdsFromText,
    sanitizeToolRecordForCache,
    createToolRecordCache
} = require('../modules/toolRecordCache.js');

async function makeTempEnv() {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tcr-cache-test-'));
    const cacheDir = path.join(tmp, 'ToolRecordCache');
    const settingsFile = path.join(tmp, 'settings.json');
    const forumConfigFile = path.join(tmp, 'forum.config.json');
    return { tmp, cacheDir, settingsFile, forumConfigFile };
}

test('extractTcrIdsFromText ignores prose examples and extracts only summary-block IDs', () => {
    const text = [
        '正文中提到示范 ID: tcr-999-fake 应该忽略。',
        '[本轮工具调用摘要:]',
        'FileOperator 调用成功 (记录ID: tcr-100-aaaa)；LinuxShellExecutor 调用失败 (记录ID: tcr-101-bbbb)；ToolCallRecordQuery 调用成功。',
        '[本轮工具调用摘要结束]'
    ].join('\n');

    assert.deepEqual(extractTcrIdsFromText(text), ['tcr-100-aaaa', 'tcr-101-bbbb']);
});

test('sanitizeToolRecordForCache strips data URI base64, raw multimodal data, and clips >maxTextChars', () => {
    const hugeBase64 = 'A'.repeat(6000);
    const hugeText = 'X'.repeat(200);
    const cleaned = sanitizeToolRecordForCache({
        id: 'tcr-1',
        toolName: 'ImageTool',
        success: true,
        callContent: {
            inlineUri: `data:image/png;base64,${hugeBase64}`,
            embeddedMd: `截图如下: ![pic](data:image/webp;base64,${hugeBase64}) 完毕`,
            normal: 'ok'
        },
        returnContent: [
            { type: 'image', mimeType: 'image/jpeg', data: hugeBase64 },
            { b64_json: hugeBase64 },
            { longText: hugeText }
        ]
    }, 100);

    assert.equal(cleaned.sanitized, true);
    assert.match(cleaned.callContent.inlineUri, /^\[已省略内联多媒体数据: image\/png/);
    assert.match(cleaned.callContent.embeddedMd, /^截图如下: !\[pic\]\(\[已省略内嵌多媒体数据: image\/webp/);
    assert.equal(cleaned.callContent.normal, 'ok');
    assert.match(cleaned.returnContent[0].data, /^\[已省略内联图片数据: image\/jpeg/);
    assert.match(cleaned.returnContent[1].b64_json, /^\[已省略二进制\/Base64载荷/);
    assert.match(cleaned.returnContent[2].longText, /已按 .* 缓存上限截断，原长 200 字符/);
});

test('createToolRecordCache refuses requests without credentials and trips breaker on 401 until config changes', async () => {
    const env = await makeTempEnv();
    try {
        await fsp.writeFile(env.settingsFile, JSON.stringify({ vcpServerUrl: 'http://127.0.0.1:6005/v1/chat/completions' }));
        let fetchCalls = 0;
        let serverStatus = 401;
        const cache = createToolRecordCache({
            rootDir: env.cacheDir,
            settingsFile: env.settingsFile,
            forumConfigFile: env.forumConfigFile,
            fetchFn: async (url, opts) => {
                fetchCalls += 1;
                assert.match(url, /^http:\/\/127\.0\.0\.1:6005\/admin_api\/tool-call-records\?id=/);
                assert.match(opts.headers.Authorization, /^Basic /);
                if (serverStatus !== 200) {
                    return { ok: false, status: serverStatus, json: async () => ({}) };
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        status: 'success',
                        records: [{ id: 'tcr-1', toolName: 'Demo', callContent: { a: 1 }, returnContent: 'ok' }]
                    })
                };
            }
        });

        // 1. 无 forum.config.json：绝不发 HTTP 请求
        const noCreds = await cache.getRecords({ sessionKey: 'a__t1', ids: ['tcr-1'] });
        assert.equal(noCreds.authStatus, 'no-credentials');
        assert.equal(fetchCalls, 0);

        // 2. 写入错误凭据后遇到 401，立即熔断，第二次不再打远端
        await fsp.writeFile(env.forumConfigFile, JSON.stringify({ username: 'admin', password: 'wrong' }));
        const first401 = await cache.getRecords({ sessionKey: 'a__t1', ids: ['tcr-1'] });
        assert.equal(first401.authStatus, 'unauthorized');
        assert.equal(fetchCalls, 1);

        const secondTry = await cache.getRecords({ sessionKey: 'a__t1', ids: ['tcr-1'] });
        assert.equal(secondTry.authStatus, 'unauthorized');
        assert.equal(fetchCalls, 1);

        // 3. 更新密码（mtime 与内容改变）后熔断自动解除并落盘侧挂缓存
        serverStatus = 200;
        await fsp.writeFile(env.forumConfigFile, JSON.stringify({ username: 'admin', password: 'right' }));
        const okRes = await cache.getRecords({ sessionKey: 'a__t1', ids: ['tcr-1'] });
        assert.equal(okRes.authStatus, 'ok');
        assert.equal(okRes.records['tcr-1'].returnContent, 'ok');
        assert.equal(fetchCalls, 2);

        // 4. 命中本地侧挂缓存后，不发网络请求；新建缓存实例也能直接从磁盘读出
        const cachedHit = await cache.getRecords({ sessionKey: 'a__t1', ids: ['tcr-1'] });
        assert.equal(cachedHit.records['tcr-1'].callContent.a, 1);
        assert.equal(fetchCalls, 2);

        const reloadedCache = createToolRecordCache({
            rootDir: env.cacheDir,
            settingsFile: env.settingsFile,
            forumConfigFile: env.forumConfigFile,
            fetchFn: async () => { throw new Error('should not fetch'); }
        });
        const fromDisk = await reloadedCache.getRecords({ sessionKey: 'a__t1', ids: ['tcr-1'] });
        assert.equal(fromDisk.records['tcr-1'].returnContent, 'ok');

        // 5. clearSession 与 clearOwner 同步清除本地侧挂缓存文件
        assert.equal(await reloadedCache.clearSession('a__t1'), true);
        assert.equal(await reloadedCache.clearSession('a__t1'), false);
    } finally {
        await fsp.rm(env.tmp, { recursive: true, force: true });
    }
});

test('createToolRecordCache chunks batches >30, deduplicates in-flight IDs, skips missing IDs unless forced, and clears owner', async () => {
    const env = await makeTempEnv();
    try {
        await fsp.writeFile(env.settingsFile, JSON.stringify({ vcpServerUrl: '192.168.1.10:6005' }));
        await fsp.writeFile(env.forumConfigFile, JSON.stringify({ username: 'u', password: 'p' }));

        const requestedBatches = [];
        const cache = createToolRecordCache({
            rootDir: env.cacheDir,
            settingsFile: env.settingsFile,
            forumConfigFile: env.forumConfigFile,
            fetchFn: async (url) => {
                const parsedUrl = new URL(url);
                const ids = parsedUrl.searchParams.get('id').split(',');
                requestedBatches.push(ids.length);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        status: 'success',
                        // 故意漏掉 tcr-missing-0，验证 404 缺失记忆
                        records: ids.filter(id => id !== 'tcr-missing-0').map(id => ({
                            id,
                            toolName: 'Demo',
                            callContent: { id },
                            returnContent: `res:${id}`
                        }))
                    })
                };
            }
        });

        const ids = Array.from({ length: 35 }, (_, i) => (i === 0 ? 'tcr-missing-0' : `tcr-batch-${i}`));
        const [resA, resB] = await Promise.all([
            cache.getRecords({ sessionKey: 'agentX__t1', ids }),
            cache.getRecords({ sessionKey: 'agentX__t1', ids: ['tcr-batch-1', 'tcr-batch-2'] })
        ]);
        // 35 条应拆成 30 + 5 两批，且并发重叠请求 resB 不应重发 HTTP
        assert.deepEqual(requestedBatches, [30, 5]);
        assert.equal(Object.keys(resA.records).length, 34);
        assert.deepEqual(resA.missingIds, ['tcr-missing-0']);
        assert.equal(resB.records['tcr-batch-1'].returnContent, 'res:tcr-batch-1');

        // 已知缺失的 ID 在非 forceRefresh 下不再重复请求
        await cache.getRecords({ sessionKey: 'agentX__t1', ids: ['tcr-missing-0'] });
        assert.equal(requestedBatches.length, 2);

        // 强制刷新时会重查
        await cache.getRecords({ sessionKey: 'agentX__t1', ids: ['tcr-missing-0'], forceRefresh: true });
        assert.equal(requestedBatches.length, 3);

        // clearOwner 清空该助手全部会话缓存
        await cache.getRecords({ sessionKey: 'agentX__t2', ids: ['tcr-batch-1'] });
        const removed = await cache.clearOwner('agentX');
        assert.equal(removed >= 1, true);
        const filesLeft = await fsp.readdir(env.cacheDir);
        assert.equal(filesLeft.length, 0);
    } finally {
        await fsp.rm(env.tmp, { recursive: true, force: true });
    }
});

test('createToolRecordCache discards stale in-flight fetch results if session was cleared mid-request', async () => {
    const env = await makeTempEnv();
    try {
        await fsp.writeFile(env.settingsFile, JSON.stringify({ vcpServerUrl: 'http://127.0.0.1:6005' }));
        await fsp.writeFile(env.forumConfigFile, JSON.stringify({ username: 'u', password: 'p' }));

        let releaseFetch;
        const fetchGate = new Promise(resolve => { releaseFetch = resolve; });
        const cache = createToolRecordCache({
            rootDir: env.cacheDir,
            settingsFile: env.settingsFile,
            forumConfigFile: env.forumConfigFile,
            fetchFn: async () => {
                await fetchGate;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        status: 'success',
                        records: [{ id: 'tcr-z1', toolName: 'Demo', callContent: {}, returnContent: 'zombie' }]
                    })
                };
            }
        });

        const fetchPromise = cache.getRecords({ sessionKey: 'agentZ__t1', ids: ['tcr-z1'] });
        await new Promise(r => setTimeout(r, 10));
        await cache.clearSession('agentZ__t1');
        releaseFetch();
        await fetchPromise;

        const files = await fsp.readdir(env.cacheDir).catch(() => []);
        assert.equal(files.length, 0);
    } finally {
        await fsp.rm(env.tmp, { recursive: true, force: true });
    }
});

test('createToolRecordCache discards stale in-flight fetch results if owner was cleared mid-request', async () => {
    const env = await makeTempEnv();
    try {
        await fsp.writeFile(env.settingsFile, JSON.stringify({ vcpServerUrl: 'http://127.0.0.1:6005' }));
        await fsp.writeFile(env.forumConfigFile, JSON.stringify({ username: 'u', password: 'p' }));

        let releaseFetch;
        const fetchGate = new Promise(resolve => { releaseFetch = resolve; });
        const cache = createToolRecordCache({
            rootDir: env.cacheDir,
            settingsFile: env.settingsFile,
            forumConfigFile: env.forumConfigFile,
            fetchFn: async () => {
                await fetchGate;
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        status: 'success',
                        records: [{ id: 'tcr-owner-z1', toolName: 'Demo', callContent: {}, returnContent: 'zombie' }]
                    })
                };
            }
        });

        const fetchPromise = cache.getRecords({ sessionKey: 'agentOwnerZ__t1', ids: ['tcr-owner-z1'] });
        await new Promise(r => setTimeout(r, 10));
        await cache.clearOwner('agentOwnerZ');
        releaseFetch();
        await fetchPromise;

        const files = await fsp.readdir(env.cacheDir).catch(() => []);
        assert.equal(files.length, 0);
    } finally {
        await fsp.rm(env.tmp, { recursive: true, force: true });
    }
});

test('createToolRecordCache propagates authStatus and errorMessage to concurrent waiters on in-flight failures', async () => {
    const env = await makeTempEnv();
    try {
        await fsp.writeFile(env.settingsFile, JSON.stringify({ vcpServerUrl: 'http://127.0.0.1:6005' }));
        await fsp.writeFile(env.forumConfigFile, JSON.stringify({ username: 'u', password: 'bad' }));

        let releaseFetch;
        const gate = new Promise(resolve => { releaseFetch = resolve; });
        const cache = createToolRecordCache({
            rootDir: env.cacheDir,
            settingsFile: env.settingsFile,
            forumConfigFile: env.forumConfigFile,
            fetchFn: async () => {
                await gate;
                return { ok: false, status: 401, json: async () => ({}) };
            }
        });

        const p1 = cache.getRecords({ sessionKey: 'agentWait__t1', ids: ['tcr-wait-1'] });
        await new Promise(r => setTimeout(r, 10));
        const p2 = cache.getRecords({ sessionKey: 'agentWait__t1', ids: ['tcr-wait-1'] });
        releaseFetch();
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(r1.authStatus, 'unauthorized');
        assert.equal(r2.authStatus, 'unauthorized');
        assert.match(r2.errorMessage, /401/);
    } finally {
        await fsp.rm(env.tmp, { recursive: true, force: true });
    }
});

test('createToolRecordCache evicts oldest session from memory when maxMemBytes is exceeded without deleting disk history', async () => {
    const env = await makeTempEnv();
    try {
        await fsp.writeFile(env.settingsFile, JSON.stringify({ vcpServerUrl: 'http://127.0.0.1:6005' }));
        await fsp.writeFile(env.forumConfigFile, JSON.stringify({ username: 'u', password: 'p' }));

        let fetchCount = 0;
        const payload = 'x'.repeat(2500);
        const cache = createToolRecordCache({
            rootDir: env.cacheDir,
            settingsFile: env.settingsFile,
            forumConfigFile: env.forumConfigFile,
            maxMemBytes: 8000,
            fetchFn: async (url) => {
                fetchCount += 1;
                const parsed = new URL(url);
                const id = parsed.searchParams.get('id');
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        success: true,
                        records: [{ id, toolName: 'T', success: true, callContent: payload, returnContent: payload }]
                    })
                };
            }
        });

        await cache.getRecords({ sessionKey: 'agentMem__t1', ids: ['tcr-mem-1'] });
        await cache.getRecords({ sessionKey: 'agentMem__t2', ids: ['tcr-mem-2'] });
        const statsAfterTwo = cache.getMemoryStats();
        assert.equal(statsAfterTwo.sessions, 1);
        assert.deepEqual(statsAfterTwo.cachedKeys, ['agentMem__t2']);

        // Reloading t1 must read cleanly from disk without hitting network again
        const reloaded = await cache.getRecords({ sessionKey: 'agentMem__t1', ids: ['tcr-mem-1'] });
        assert.equal(fetchCount, 2);
        assert.equal(reloaded.records['tcr-mem-1'].callContent, payload);
        assert.deepEqual(cache.getMemoryStats().cachedKeys, ['agentMem__t1']);
    } finally {
        await fsp.rm(env.tmp, { recursive: true, force: true });
    }
});

test('modelTrajectory recorder notifies toolRecordCache on streaming batch summary, finish, clear, and clearOwner', async () => {
    const { createModelTrajectoryRecorder } = await import('../modules/modelTrajectory.js');
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'vcp-rec-tcr-hook-'));
    const events = [];
    const fakeCache = {
        scheduleCaptureFromText(sessionKey, text) { events.push(['schedule', sessionKey, text.includes('tcr-live-1')]); },
        captureNowFromText(sessionKey, text) { events.push(['now', sessionKey, text.includes('tcr-live-1')]); return Promise.resolve(); },
        clearSession(sessionKey) { events.push(['clearSession', sessionKey]); return Promise.resolve(); },
        clearOwner(owner) { events.push(['clearOwner', owner]); return Promise.resolve(); }
    };
    const recorder = createModelTrajectoryRecorder({ rootDir: tmpRoot, toolRecordCache: fakeCache });
    try {
        const call = recorder.begin({ sessionKey: 'agentZ__t1', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
        call.chunk({
            choices: [{
                delta: {
                    content: '\n<<<[VCP_TOOL_BATCH_START:b0]>>>\n[本轮工具调用摘要:]\nDemo 调用成功 (记录ID: tcr-live-1)。\n[本轮工具调用摘要结束]\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n'
                }
            }]
        });
        call.finish();
        await recorder.clear('agentZ__t1');
        await recorder.clearOwner('agentZ');
        assert.deepEqual(events, [
            ['schedule', 'agentZ__t1', true],
            ['now', 'agentZ__t1', true],
            ['clearSession', 'agentZ__t1'],
            ['clearOwner', 'agentZ']
        ]);
    } finally {
        await fsp.rm(tmpRoot, { recursive: true, force: true });
    }
});
