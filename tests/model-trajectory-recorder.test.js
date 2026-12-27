const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createModelTrajectoryRecorder, normalizeMessage, estimateTokens, beginTrajectoryCall } = require('../modules/modelTrajectory');

function tempRecorder(options = {}) {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-trajectory-'));
    let tick = 1000;
    const recorder = createModelTrajectoryRecorder({ rootDir, now: () => (tick += 250), ...options });
    return { recorder, rootDir, cleanup: () => fs.rmSync(rootDir, { recursive: true, force: true }) };
}

const chunk = (delta, extra = {}) => ({ model: 'm-1', choices: [{ delta, finish_reason: extra.finish_reason ?? null }], ...(extra.usage ? { usage: extra.usage } : {}) });

test('normalizeMessage handles strings, part arrays, images and tool calls without storing base64', () => {
    assert.deepEqual(normalizeMessage({ role: 'user', content: '你好' }, 100), { role: 'user', parts: [{ kind: 'text', text: '你好' }] });
    const multi = normalizeMessage({
        role: 'user',
        content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]
    }, 100);
    assert.equal(multi.parts[1].kind, 'image');
    assert.equal(multi.parts[1].mediaType, 'image/png');
    assert.equal(JSON.stringify(multi).includes('AAAA'), false);
    const assistant = normalizeMessage({ role: 'assistant', content: '', tool_calls: [{ id: 't1', function: { name: 'f', arguments: '{"a":1}' } }] }, 100);
    assert.deepEqual(assistant.parts, [{ kind: 'tool-call', toolCallId: 't1', toolName: 'f', input: '{"a":1}' }]);
    const tool = normalizeMessage({ role: 'tool', tool_call_id: 't1', content: 'ok' }, 100);
    assert.deepEqual(tool.parts, [{ kind: 'tool-result', toolCallId: 't1', toolName: undefined, output: 'ok' }]);
    assert.match(normalizeMessage({ role: 'user', content: 'x'.repeat(50) }, 10).parts[0].text, /已截断 40 个字符/u);
});

test('estimateTokens counts CJK per character and latin per ~4 characters', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens('你好世界'), 4);
    assert.equal(estimateTokens('abcdefgh'), 2);
});

test('streamed call accumulates text, reasoning, tool calls, finish reason and usage', async () => {
    const { recorder, cleanup } = tempRecorder();
    try {
        const call = recorder.begin({
            sessionKey: 'agent_a__topic_1',
            requestId: 'msg-1',
            source: { kind: 'main', agentName: 'Nova' },
            model: 'm-1',
            params: { temperature: 0.7, apiKey: 'sk-secret', vcpApiKey: 'sk-secret2', max_tokens: 100, requestId: 'x' },
            messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }]
        });
        const running = await recorder.list('agent_a__topic_1');
        assert.equal(running.records.length, 1);
        assert.equal(running.records[0].status, 'running');

        call.chunk(chunk({ reasoning_content: '想' }));
        call.chunk(chunk({ reasoning_content: '一下' }));
        call.chunk(chunk({ content: '你' }));
        call.chunk(chunk({ content: '好' }));
        call.chunk(chunk({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'lookup', arguments: '{"q":' } }] }));
        call.chunk(chunk({ tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }));
        call.chunk({ raw: 'bad', error: 'json_parse_error' });
        call.chunk(chunk({}, { finish_reason: 'tool_calls', usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } }));
        call.finish();
        call.finish({ error: new Error('late') });

        const { records, truncated } = await recorder.list('agent_a__topic_1');
        assert.equal(truncated, false);
        assert.equal(records.length, 1);
        const [record] = records;
        assert.equal(record.status, 'completed');
        assert.equal(record.requestId, 'msg-1');
        assert.equal(record.durationMs, record.endedAt - record.startedAt);
        assert.deepEqual(record.model.params, { temperature: 0.7, max_tokens: 100 }, 'secrets and requestId are never recorded');
        assert.equal(JSON.stringify(record).includes('sk-secret'), false);
        assert.equal(record.request.messages.length, 2);
        assert.equal(record.response.text, '你好');
        assert.equal(record.response.reasoningText, '想一下');
        assert.deepEqual(record.response.toolCalls, [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'lookup', input: '{"q":"x"}' }]);
        assert.equal(record.response.finishReason, 'tool_calls');
        assert.deepEqual(record.response.usage, { inputTokens: 12, outputTokens: 5, totalTokens: 17 });
        assert.equal(record.response.modelId, 'm-1');
        assert.equal(record.error, undefined);
    } finally { cleanup(); }
});

test('non-stream response, missing usage estimate, errors and aborts', async () => {
    const { recorder, cleanup } = tempRecorder();
    try {
        const ok = recorder.begin({ sessionKey: 's', messages: [{ role: 'user', content: 'abcdefgh' }] });
        ok.finish({ response: { model: 'm-2', choices: [{ message: { content: '你好', reasoning_content: 'r' }, finish_reason: 'stop' }] } });
        const failed = recorder.begin({ sessionKey: 's', messages: [] });
        failed.finish({ error: { name: 'HTTPError', message: 'VCP请求失败: 500' } });
        const aborted = recorder.begin({ sessionKey: 's', messages: [] });
        aborted.chunk(chunk({ content: '半句' }));
        aborted.finish({ aborted: true, error: { name: 'AbortError', message: '请求已中止' } });

        const { records } = await recorder.list('s');
        assert.deepEqual(records.map(record => record.status), ['completed', 'error', 'aborted']);
        assert.equal(records[0].response.text, '你好');
        assert.equal(records[0].response.reasoningText, 'r');
        assert.equal(records[0].response.usage.estimated, true);
        assert.equal(records[0].response.usage.inputTokens, 2);
        assert.deepEqual(records[1].error, { name: 'HTTPError', message: 'VCP请求失败: 500' });
        assert.equal(records[1].response, null);
        assert.equal(records[2].response.text, '半句', 'partial output of an aborted call is kept');
    } finally { cleanup(); }
});

test('list returns only the most recent records and says so; clear removes the file; sessions are isolated', async () => {
    const { recorder, rootDir, cleanup } = tempRecorder({ maxRecords: 3 });
    try {
        for (let i = 0; i < 5; i += 1) recorder.begin({ sessionKey: 'a', requestId: `r${i}`, messages: [] }).finish();
        recorder.begin({ sessionKey: 'b', messages: [] }).finish();
        const a = await recorder.list('a');
        assert.deepEqual(a.records.map(record => record.requestId), ['r2', 'r3', 'r4']);
        assert.equal(a.truncated, true);
        assert.equal(a.total, 5);
        assert.equal((await recorder.list('b')).records.length, 1);
        assert.equal((await recorder.list('missing')).records.length, 0);
        await recorder.clear('a');
        assert.equal((await recorder.list('a')).records.length, 0);
        assert.equal(fs.existsSync(path.join(rootDir, 'b.jsonl')), true);
    } finally { cleanup(); }
});

test('oversized files are compacted to the newest records; corrupt lines are skipped', async () => {
    const { recorder, rootDir, cleanup } = tempRecorder({ maxRecords: 2, maxFileBytes: 600 });
    try {
        for (let i = 0; i < 6; i += 1) recorder.begin({ sessionKey: 'big', requestId: `r${i}`, messages: [{ role: 'user', content: 'x'.repeat(200) }] }).finish();
        await recorder.list('big');
        fs.appendFileSync(path.join(rootDir, 'big.jsonl'), '{not json\n');
        const { records } = await recorder.list('big');
        assert.ok(records.length <= 2 + 1);
        assert.equal(records.at(-1).requestId, 'r5');
        assert.ok(fs.statSync(path.join(rootDir, 'big.jsonl')).size < 3000);
    } finally { cleanup(); }
});

test('subscribers hear about start, finish and clear; a throwing subscriber does not break recording', async () => {
    const { recorder, cleanup } = tempRecorder();
    try {
        const events = [];
        recorder.subscribe(() => { throw new Error('boom'); });
        const unsubscribe = recorder.subscribe(event => events.push(`${event.status}:${event.sessionKey}`));
        const call = recorder.begin({ sessionKey: 's', messages: [] });
        call.finish();
        await recorder.clear('s');
        assert.deepEqual(events, ['running:s', 'completed:s', 'cleared:s']);
        unsubscribe();
        recorder.begin({ sessionKey: 's', messages: [] }).finish();
        assert.equal(events.length, 3);
    } finally { cleanup(); }
});

test('beginTrajectoryCall is a safe no-op before the shared recorder is configured', () => {
    const call = beginTrajectoryCall({ sessionKey: 'x', messages: [] });
    call.chunk({});
    call.finish();
    assert.equal(call.id, null);
});

test('session key and source come from the request context (group beats agent)', () => {
    const { sessionKeyFromContext, sourceFromContext } = require('../modules/modelTrajectory');
    assert.equal(sessionKeyFromContext({ agentId: 'a1', topicId: 't1' }), 'a1__t1');
    assert.equal(sessionKeyFromContext({ groupId: 'g1', agentId: 'a1', topicId: 't1' }), 'g1__t1');
    assert.equal(sessionKeyFromContext({ agentId: 'a1' }), 'unscoped');
    assert.equal(sessionKeyFromContext(null), 'unscoped');
    assert.deepEqual(sourceFromContext({ agentId: 'a1', agentName: 'Nova', topicId: 't1' }), { kind: 'main', agentId: 'a1', agentName: 'Nova', topicId: 't1' });
    assert.equal(sourceFromContext({ groupId: 'g1', isGroupMessage: true }).kind, 'group');
    assert.equal(sourceFromContext({ agentId: 'a1' }, 'title').kind, 'title');
});

test('topic title generation is recorded as a title call when it knows its topic, and not at all without one', async () => {
    const { configureSharedRecorder } = require('../modules/modelTrajectory');
    const topicTitleManager = require('../Groupmodules/topicTitleManager');
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-trajectory-title-'));
    const recorder = configureSharedRecorder({ rootDir });
    const realFetch = globalThis.fetch;
    let bodies = [];
    globalThis.fetch = async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return { ok: true, json: async () => ({ model: 'title-m', choices: [{ message: { content: '周报整理' }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 4, total_tokens: 44 } }) };
    };
    try {
        const history = [{ role: 'user', content: '帮我整理周报', name: '用户' }, { role: 'assistant', content: '好的', name: 'Nova' }];
        const settings = { vcpUrl: 'http://127.0.0.1:1/v1/chat/completions', vcpApiKey: 'sk-real-key', userName: '用户', topicSummaryModel: 'title-m' };
        assert.equal(await topicTitleManager.generateTitleForHistory(history, settings, { agentId: 'a1', topicId: 't1' }), '周报整理');
        await topicTitleManager.generateTitleForHistory(history, settings);
        const { records } = await recorder.list('a1__t1');
        assert.equal(records.length, 1);
        assert.equal(records[0].source.kind, 'title');
        assert.equal(records[0].model.modelId, 'title-m');
        assert.equal(records[0].response.text, '周报整理');
        assert.equal(records[0].response.usage.totalTokens, 44);
        assert.equal(JSON.stringify(records[0]).includes('sk-real-key'), false);
        assert.equal((await recorder.list('unscoped')).records.length, 0);
        assert.equal(bodies.length, 2);
    } finally {
        globalThis.fetch = realFetch;
        fs.rmSync(rootDir, { recursive: true, force: true });
    }
});

const readLines = file => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const conversation = turns => {
    const messages = [{ role: 'system', content: 'S'.repeat(400) }];
    for (let i = 0; i < turns; i += 1) messages.push({ role: 'user', content: `问题 ${i}` }, { role: 'assistant', content: `回答 ${i}` });
    return [...messages, { role: 'user', content: `问题 ${turns}` }];
};

test('later calls only store the new messages, and reading puts the full context back (also from a fresh recorder)', async () => {
    const { recorder, rootDir, cleanup } = tempRecorder({ baselineEvery: 4 });
    try {
        for (let turn = 0; turn < 6; turn += 1) recorder.begin({ sessionKey: 'd', requestId: `r${turn}`, messages: conversation(turn) }).finish();
        const { records } = await recorder.list('d');
        records.forEach((record, turn) => assert.equal(record.request.messages.length, conversation(turn).length));
        assert.equal(records[5].request.messages[0], records[4].request.messages[0], 'cached records share message objects');
        const lines = readLines(path.join(rootDir, 'd.jsonl'));
        assert.deepEqual(lines.map(line => line.request.messagesKind || 'full'), ['full', 'delta', 'delta', 'delta', 'full', 'delta']);
        assert.equal(lines[1].request.messageOffset, 2);
        assert.deepEqual(lines[1].request.messages.map(message => message.role), ['assistant', 'user']);
        assert.equal(JSON.stringify(lines[3]).includes('SSSS'), false, 'the system prompt is not repeated in deltas');

        const fresh = createModelTrajectoryRecorder({ rootDir, baselineEvery: 4 });
        const reread = await fresh.list('d');
        assert.deepEqual(reread.records.map(record => record.request.messages), records.map(record => record.request.messages));
        assert.equal(reread.records[3].request.messages[0], reread.records[2].request.messages[0]);
        fresh.begin({ sessionKey: 'd', requestId: 'r6', messages: conversation(6) }).finish();
        assert.equal((await fresh.list('d')).records.at(-1).request.messages.length, conversation(6).length);
        assert.equal(readLines(path.join(rootDir, 'd.jsonl')).at(-1).request.messagesKind, 'delta', 'a reloaded topic continues the delta chain');
    } finally { cleanup(); }
});

test('a tail read that starts inside a delta chain marks the unrecoverable records instead of guessing', async () => {
    const { recorder, rootDir, cleanup } = tempRecorder({ baselineEvery: 3 });
    try {
        for (let turn = 0; turn < 5; turn += 1) recorder.begin({ sessionKey: 't', requestId: `r${turn}`, messages: conversation(turn) }).finish();
        await recorder.list('t');
        const file = path.join(rootDir, 't.jsonl');
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
        // 最后两行（基线 r3 + 增量 r4）再加 r2 的后半行：只能拼出 r3、r4
        const tailBytes = Buffer.byteLength(lines.slice(-2).join('\n') + '\n') + 20;
        const tailRecorder = createModelTrajectoryRecorder({ rootDir, maxReadBytes: tailBytes, baselineEvery: 3 });
        const { records, truncated } = await tailRecorder.list('t');
        assert.equal(truncated, true);
        assert.deepEqual(records.map(record => record.requestId), ['r3', 'r4']);
        assert.equal(records[1].request.messages.length, conversation(4).length);

        const deltaOnly = createModelTrajectoryRecorder({ rootDir, maxReadBytes: Buffer.byteLength(lines.at(-1) + '\n') + 1 });
        const partial = (await deltaOnly.list('t')).records;
        assert.equal(partial.length, 1);
        assert.equal(partial[0].request.omittedMessages, conversation(3).length);
        assert.deepEqual(partial[0].request.messages.map(message => message.role), ['assistant', 'user']);
    } finally { cleanup(); }
});

test('records written before delta storage still read; an oversized old file is compacted once, not on every append', async () => {
    const { rootDir, cleanup } = tempRecorder();
    try {
        const file = path.join(rootDir, 'old.jsonl');
        const old = turn => ({ id: `o${turn}`, requestId: `o${turn}`, startedAt: turn, status: 'completed', request: { messages: conversation(turn).map(message => normalizeMessage(message, 1e6)) }, response: null });
        fs.writeFileSync(file, Array.from({ length: 8 }, (_, turn) => `${JSON.stringify(old(turn))}\n`).join(''));
        const before = fs.statSync(file).size;
        const recorder = createModelTrajectoryRecorder({ rootDir, maxFileBytes: Math.floor(before / 2) });
        const { records } = await recorder.list('old');
        assert.equal(records.at(-1).request.messages.length, conversation(7).length);
        assert.ok(fs.statSync(file).size < before, 'compacted into delta form');
        const written = readLines(file);
        assert.equal(written[0].request.messagesKind, undefined, 'the first kept record is a full baseline');
        assert.ok(written.slice(1).every(line => line.request.messagesKind === 'delta'));

        // 单条记录本身就超过上限：压缩之后不会每追加一条就重写整份文件
        const huge = createModelTrajectoryRecorder({ rootDir, maxFileBytes: 2000 });
        const big = [{ role: 'system', content: 'B'.repeat(3000) }];
        let rewrites = 0;
        const realRename = fs.promises.rename;
        fs.promises.rename = async (...args) => { rewrites += 1; return realRename(...args); };
        try {
            for (let i = 0; i < 6; i += 1) huge.begin({ sessionKey: 'huge', messages: [...big, { role: 'user', content: `q${i}` }] }).finish();
            await huge.list('huge');
        } finally { fs.promises.rename = realRename; }
        assert.ok(rewrites <= 2, `rewrote ${rewrites} times`);
        assert.equal((await huge.list('huge')).records.at(-1).request.messages[1].parts[0].text, 'q5');
    } finally { cleanup(); }
});

test('usage keeps cached and reasoning tokens', () => {
    const { normalizeUsage } = require('../modules/modelTrajectory');
    assert.deepEqual(normalizeUsage({ prompt_tokens: 100, completion_tokens: 30, total_tokens: 130, prompt_tokens_details: { cached_tokens: 64 }, completion_tokens_details: { reasoning_tokens: 12 } }),
        { inputTokens: 100, outputTokens: 30, totalTokens: 130, cachedInputTokens: 64, reasoningTokens: 12 });
    assert.equal(normalizeUsage({ input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 8 }).cachedInputTokens, 8);
    assert.equal(normalizeUsage({ prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 6 }).cachedInputTokens, 6);
    assert.deepEqual(normalizeUsage({ prompt_tokens: 5 }), { inputTokens: 5, outputTokens: undefined, totalTokens: 5 });
    assert.equal(normalizeUsage({}), null);
});

test('long agent ids keep one trajectory file per topic; short keys keep their old file names', () => {
    const { sanitizeFileKey, sessionKeyFromContext } = require('../modules/modelTrajectory');
    assert.equal(sanitizeFileKey('agent_a__topic_1'), 'agent_a__topic_1');
    const agentId = `${'名'.repeat(100)}_1700000000000`;
    const keys = ['topic_1', 'topic_2', 'sidechat_1791000000000_abcdef'].map(topicId => sanitizeFileKey(sessionKeyFromContext({ agentId, topicId })));
    assert.equal(new Set(keys).size, 3);
    for (const key of keys) assert.ok(key.length <= 120, key);
    assert.notEqual(sanitizeFileKey(sessionKeyFromContext({ agentId: `${agentId}x`, topicId: 'topic_1' })), keys[0]);
});

test('clearOwner removes every topic file of that agent and nothing of other agents', async () => {
    const { recorder, rootDir, cleanup } = tempRecorder();
    try {
        const longAgent = `${'长'.repeat(70)}_1700000000000`;
        const sessions = ['agent_a__topic_1', 'agent_a__sidechat_1791000000000_abcdef', 'agent_ab__topic_1', 'agent_b__topic_1',
            `${longAgent}__topic_1`, `${longAgent}__topic_2`];
        for (const sessionKey of sessions) {
            const call = recorder.begin({ sessionKey, model: 'm', messages: [{ role: 'user', content: 'q' }] });
            call.finish({ response: { choices: [{ message: { content: 'a' } }] } });
        }
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(fs.readdirSync(rootDir).length, 6);
        assert.equal(await recorder.clearOwner('agent_a'), 2);
        assert.equal(await recorder.clearOwner(longAgent), 2);
        assert.deepEqual(fs.readdirSync(rootDir).sort(), ['agent_ab__topic_1.jsonl', 'agent_b__topic_1.jsonl']);
        assert.equal((await recorder.list('agent_a__topic_1')).records.length, 0);
    } finally { cleanup(); }
});

test('a call still running when its topic is cleared does not write the file back', async () => {
    const { recorder, rootDir, cleanup } = tempRecorder();
    try {
        const running = recorder.begin({ sessionKey: 'agent_a__sidechat_1791000000000_abcdef', model: 'm', messages: [{ role: 'user', content: 'q' }] });
        const ownerRunning = recorder.begin({ sessionKey: 'agent_b__topic_1', model: 'm', messages: [{ role: 'user', content: 'q' }] });
        running.chunk(chunk({ content: 'partial' }));
        await recorder.clear('agent_a__sidechat_1791000000000_abcdef');
        await recorder.clearOwner('agent_b');
        running.finish();
        ownerRunning.finish({ response: { choices: [{ message: { content: 'a' } }] } });
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual(fs.readdirSync(rootDir), []);
        const next = recorder.begin({ sessionKey: 'agent_a__topic_2', model: 'm', messages: [] });
        next.finish({ response: { choices: [{ message: { content: 'a' } }] } });
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual(fs.readdirSync(rootDir), ['agent_a__topic_2.jsonl']);
    } finally { cleanup(); }
});

test('multi-round tool_calls reusing index=0 stay split and accumulate per-round usage without double counting', async () => {
    const { recorder, cleanup } = tempRecorder();
    try {
        const call = recorder.begin({ sessionKey: 'a__t_loop', model: 'm', messages: [{ role: 'user', content: 'run tools' }] });
        // 第 1 轮：流式增量 usage（同一轮内不应重复累加），带 2 个并发工具
        call.chunk({ choices: [{ delta: { reasoning_content: 'r1' } }], usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } });
        call.chunk({ choices: [{ delta: { content: 'step1', tool_calls: [
            { index: 0, id: 'call_1', function: { name: 'vcptools', arguments: '{"a":1}' } },
            { index: 1, id: 'call_2', function: { name: 'vcptools', arguments: '{"b":2}' } }
        ] } }], usage: { prompt_tokens: 1000, completion_tokens: 30, total_tokens: 1030 } });
        // 第 2 轮：VCP 复用 index=0 发新 id，同时第 2 轮输入变长、输出重新计数
        call.chunk({ choices: [{ delta: { tool_calls: [
            { index: 0, id: 'call_3', function: { name: 'vcptools', arguments: '{"c":3}' } }
        ] } }] });
        call.chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
        call.chunk({ usage: { prompt_tokens: 1500, completion_tokens: 20, total_tokens: 1520 } });
        // 第 3 轮：无 id 但已有 args 后再来新 name 的兜底切分，并经过动态裁剪输入变小
        call.chunk({ choices: [{ delta: { content: 'done', tool_calls: [
            { index: 0, function: { name: 'other_tool', arguments: '{"d":4}' } }
        ] }, finish_reason: 'stop' }] });
        call.chunk({ usage: { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240, prompt_tokens_details: { cached_tokens: 600 } } });
        call.finish();

        const { records } = await recorder.list('a__t_loop');
        assert.equal(records.length, 1);
        const resp = records[0].response;
        assert.deepEqual(resp.toolCalls, [
            { kind: 'tool-call', toolCallId: 'call_1', toolName: 'vcptools', input: '{"a":1}' },
            { kind: 'tool-call', toolCallId: 'call_2', toolName: 'vcptools', input: '{"b":2}' },
            { kind: 'tool-call', toolCallId: 'call_3', toolName: 'vcptools', input: '{"c":3}' },
            { kind: 'tool-call', toolName: 'other_tool', input: '{"d":4}' }
        ]);
        assert.deepEqual(resp.usage, {
            inputTokens: 3700,
            outputTokens: 90,
            totalTokens: 3790,
            cachedInputTokens: 600,
            rounds: 3,
            lastRound: {
                inputTokens: 1200,
                outputTokens: 40,
                totalTokens: 1240,
                cachedInputTokens: 600
            }
        });
    } finally { cleanup(); }
});

test('seals active tool calls and commits round usage at text boundary when finish_reason is stripped', async () => {
    const { recorder, cleanup } = tempRecorder();
    try {
        const call = recorder.begin({ sessionKey: 'a__t_stripped', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
        // 第 1 轮：VCP streamHandler 剥离 finish_reason，先发 usage，再发 tool_calls(finish_reason: null)
        call.chunk({ choices: [{ delta: { content: 'thinking' }, finish_reason: null }] });
        call.chunk({ choices: [{ delta: {} }], usage: { prompt_tokens: 1000, completion_tokens: 25, total_tokens: 1025 } });
        call.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'vcptools', arguments: '{"k":1}' } }] }, finish_reason: null }] });
        // 第 2 轮：紧跟工具结果文本且没有新 tool_calls，即便巧合出现相同 inputTokens 且 outputTokens 更大也不得覆盖第 1 轮
        call.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\nok' }, finish_reason: 'stop' }] });
        call.chunk({ choices: [{ delta: {} }], usage: { prompt_tokens: 1000, completion_tokens: 30, total_tokens: 1030 } });
        call.finish();

        const { records } = await recorder.list('a__t_stripped');
        assert.deepEqual(records[0].response.toolCalls, [
            { kind: 'tool-call', toolCallId: 'call_a', toolName: 'vcptools', input: '{"k":1}' }
        ]);
        assert.deepEqual(records[0].response.usage, {
            inputTokens: 2000,
            outputTokens: 55,
            totalTokens: 2055,
            rounds: 2,
            lastRound: {
                inputTokens: 1000,
                outputTokens: 30,
                totalTokens: 1030
            }
        });
    } finally { cleanup(); }
});

test('preserves input and cache tokens when trailing same-round usage delta omits prompt_tokens or sends 0', async () => {
    const { recorder, cleanup } = tempRecorder();
    try {
        const call1 = recorder.begin({ sessionKey: 'a__t_partial_usage', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
        call1.chunk({ choices: [{ delta: {} }], usage: { input_tokens: 1000, output_tokens: 1, cache_read_input_tokens: 800 } });
        call1.chunk({ choices: [{ delta: { content: 'ok' } }], usage: { completion_tokens: 50, total_tokens: 50 } });
        call1.finish();

        const call2 = recorder.begin({ sessionKey: 'a__t_partial_usage', model: 'm', messages: [{ role: 'user', content: 'hi2' }] });
        call2.chunk({ choices: [{ delta: {} }], usage: { prompt_tokens: 1200, completion_tokens: 2, total_tokens: 1202, prompt_tokens_details: { cached_tokens: 900 } } });
        call2.chunk({ choices: [{ delta: { content: 'ok2' } }], usage: { prompt_tokens: 0, completion_tokens: 60, total_tokens: 60 } });
        call2.finish();

        const { records } = await recorder.list('a__t_partial_usage');
        assert.deepEqual(records[0].response.usage, {
            inputTokens: 1000,
            outputTokens: 50,
            totalTokens: 1050,
            cachedInputTokens: 800
        });
        assert.deepEqual(records[1].response.usage, {
            inputTokens: 1200,
            outputTokens: 60,
            totalTokens: 1260,
            cachedInputTokens: 900
        });
    } finally { cleanup(); }
});

test('does not double-count leading usage frames across rounds and does not split same-id tool deltas repeating function.name', async () => {
    const { recorder, cleanup } = tempRecorder();
    try {
        // S1/S2: 第 2 轮先发首帧 usage(delta:{})，紧接着才发正文/reasoning，不应把第 2 轮首帧重复提交
        const call = recorder.begin({ sessionKey: 'a__t_audit', model: 'm', messages: [{ role: 'user', content: 'go' }] });
        call.chunk({ choices: [{ delta: { content: 'r1' } }], usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } });
        // 同 id 续传重复带 function.name，必须合并成 1 条而不是拦腰劈两半
        call.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_same', function: { name: 'vcptools', arguments: '{"a":' } }] } }] });
        call.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_same', function: { name: 'vcptools', arguments: '1}' } }] } }] });
        // 第 2 轮首帧先到 usage（无 delta 内容），带新 inputTokens 与 cache
        call.chunk({ choices: [{ delta: {} }], usage: { input_tokens: 1500, output_tokens: 1, cache_read_input_tokens: 900 } });
        // 随后第 2 轮先吐 reasoning_content，再吐正文，最后尾帧只补 output_tokens
        call.chunk({ choices: [{ delta: { reasoning_content: 'think2' } }] });
        call.chunk({ choices: [{ delta: { content: 'done2' }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 40, total_tokens: 40 } });
        call.finish();

        // 验证 reasoning_content 在静默工具后也能作为轮次边界
        const silentTool = recorder.begin({ sessionKey: 'a__t_audit', model: 'm', messages: [{ role: 'user', content: 'go2' }] });
        silentTool.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c_silent', function: { name: 'vcptools', arguments: '{}' } }] } }], usage: { prompt_tokens: 500, completion_tokens: 5, total_tokens: 505 } });
        silentTool.chunk({ choices: [{ delta: { reasoning_content: 'r2_only' } }] });
        silentTool.chunk({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 500, completion_tokens: 15, total_tokens: 515 } });
        silentTool.finish();

        const { records } = await recorder.list('a__t_audit');
        assert.deepEqual(records[0].response.toolCalls, [
            { kind: 'tool-call', toolCallId: 'call_same', toolName: 'vcptools', input: '{"a":1}' }
        ]);
        assert.deepEqual(records[0].response.usage, {
            inputTokens: 2500,
            outputTokens: 50,
            totalTokens: 2550,
            cachedInputTokens: 900,
            rounds: 2,
            lastRound: {
                inputTokens: 1500,
                outputTokens: 40,
                totalTokens: 1540,
                cachedInputTokens: 900
            }
        });
        assert.deepEqual(records[1].response.usage, {
            inputTokens: 1000,
            outputTokens: 20,
            totalTokens: 1020,
            rounds: 2,
            lastRound: {
                inputTokens: 500,
                outputTokens: 15,
                totalTokens: 515
            }
        });
    } finally { cleanup(); }
});

test('chunk() emits throttled running updates during streaming and never leaks a stale running event after finish', async () => {
    const { recorder, cleanup } = tempRecorder({ progressIntervalMs: 30 });
    const events = [];
    const unsubscribe = recorder.subscribe(event => events.push(event));
    try {
        const call = recorder.begin({ sessionKey: 'a__stream', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
        assert.equal(events.length, 1);
        assert.equal(events[0].status, 'running');

        // 空心跳不触发进度推送
        call.chunk({ choices: [{ delta: { role: 'assistant', content: '' } }] });
        call.chunk({ choices: [{ delta: { content: 'hello ' } }] });
        call.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'vcptools', arguments: '{"x":' } }] } }] });

        await new Promise(resolve => setTimeout(resolve, 60));
        assert.ok(events.length >= 2, 'throttled running event emitted during streaming');
        assert.equal(events.at(-1).status, 'running');

        const { records: live } = await recorder.list('a__stream');
        assert.equal(live[0].status, 'running');
        assert.equal(live[0].response.text, 'hello ');
        assert.equal(live[0].response.toolCalls[0].input, '{"x":');

        // 刚发新 chunk 马上 finish，定时器必须被清掉，不能在 completed 之后补发 running
        call.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] });
        call.finish();
        const countAtFinish = events.length;
        assert.equal(events.at(-1).status, 'completed');

        await new Promise(resolve => setTimeout(resolve, 60));
        assert.equal(events.length, countAtFinish);
    } finally {
        unsubscribe();
        cleanup();
    }
});

test('records per-tool-call hosted batch indices while omitting the field for non-hosted calls', async () => {
    const { recorder, cleanup } = tempRecorder();
    try {
        const plain = recorder.begin({ sessionKey: 'a__batch_idx', model: 'm', messages: [{ role: 'user', content: 'plain' }] });
        plain.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'p1', function: { name: 'weather', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
        plain.finish();

        const hosted = recorder.begin({ sessionKey: 'a__batch_idx', model: 'm', messages: [{ role: 'user', content: 'hosted' }] });
        // 行内反引号与围栏代码块中的字面提及不得递增批次计数
        hosted.chunk({ choices: [{ delta: { content: '示例 `<<<[VCP_TOOL_BATCH_START:fake]>>>` 与\n```\n<<<[VCP_TOOL_BATCH_START:fake2]>>>\n```\n' } }] });
        hosted.chunk({ choices: [{ delta: {} }], usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_tokens_details: { cached_tokens: 800 } } });
        hosted.chunk({ choices: [{ delta: { tool_calls: [
            { index: 0, id: 'c1', function: { name: 'vcptools', arguments: '{"s":1}' } },
            { index: 1, id: 'c2', function: { name: 'vcptools', arguments: '{"s":2}' } }
        ] } }] });
        hosted.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\nok0\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n继续' } }] });
        // 第 2 小轮故意不返回 usage，验证 batchUsages[1] 为 null 且绝不借用第 1 小轮
        hosted.chunk({ choices: [{ delta: { tool_calls: [
            { index: 0, id: 'c3', function: { name: 'vcptools', arguments: '{"s":3}' } }
        ] } }] });
        hosted.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b1]>>>\nok1\n<<<[VCP_TOOL_BATCH_END:b1]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n完成' }, finish_reason: 'stop' }] });
        hosted.chunk({ choices: [{ delta: {} }], usage: { prompt_tokens: 1600, completion_tokens: 45, total_tokens: 1645, prompt_tokens_details: { cached_tokens: 1100 } } });
        hosted.finish();

        const { records } = await recorder.list('a__batch_idx');
        assert.equal(records[0].response.toolCallBatchIndices, undefined);
        assert.equal(records[0].response.batchUsages, undefined);
        assert.deepEqual(records[1].response.toolCallBatchIndices, [0, 0, 1]);
        assert.deepEqual(records[1].response.batchUsages, [
            { inputTokens: 1000, outputTokens: 20, totalTokens: 1020, cachedInputTokens: 800 },
            null
        ]);
        assert.deepEqual(records[1].response.trailingRoundUsage, {
            inputTokens: 1600,
            outputTokens: 45,
            totalTokens: 1645,
            cachedInputTokens: 1100
        });
        assert.equal(records[1].response.usage.lastRound.inputTokens, 1600);
    } finally { cleanup(); }
});

test('trailingRoundUsage stays null during incomplete final rounds and same-chunk batch boundaries advance toolCallBatchIndices', async () => {
    const { recorder, cleanup } = tempRecorder();
    try {
        // 2 轮工具都有 usage，第 3 轮正在打字或中途 abort 未报 usage 时，trailingRoundUsage 必须为 null
        const abortedCall = recorder.begin({ sessionKey: 'a__trailing', model: 'm', messages: [{ role: 'user', content: 'go' }] });
        abortedCall.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'vcptools', arguments: '{}' } }] } }], usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } });
        abortedCall.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\nok0\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n' } }] });
        abortedCall.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't2', function: { name: 'vcptools', arguments: '{}' } }] } }], usage: { prompt_tokens: 1200, completion_tokens: 15, total_tokens: 1215 } });
        // 同一个 chunk 同时携带 b1 批次起始标记与下一轮 tool_calls（t3）
        abortedCall.chunk({
            choices: [{
                delta: {
                    content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b1]>>>\nok1\n<<<[VCP_TOOL_BATCH_END:b1]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n',
                    tool_calls: [{ index: 0, id: 't3', function: { name: 'vcptools', arguments: '{"k":3}' } }]
                }
            }]
        });
        const liveSnap = (await recorder.list('a__trailing')).records[0];
        assert.deepEqual(liveSnap.response.toolCallBatchIndices, [0, 1, 2]);
        assert.equal(liveSnap.response.trailingRoundUsage, null);

        abortedCall.finish({ aborted: true });
        const { records } = await recorder.list('a__trailing');
        assert.equal(records[0].response.trailingRoundUsage, null);
        assert.equal(records[0].response.usage.lastRound.inputTokens, 1200);

        // 第 1 轮未上报 usage，仅第 2 轮上报时，trailingRoundUsage 仍应拿到第 2 轮用量
        const lateOnly = recorder.begin({ sessionKey: 'a__trailing', model: 'm', messages: [{ role: 'user', content: 'go2' }] });
        lateOnly.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't4', function: { name: 'vcptools', arguments: '{}' } }] } }] });
        lateOnly.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\nok\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n完毕' }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 25, total_tokens: 925 } });
        lateOnly.finish();
        const afterLate = await recorder.list('a__trailing');
        assert.deepEqual(afterLate.records[1].response.trailingRoundUsage, {
            inputTokens: 900,
            outputTokens: 25,
            totalTokens: 925
        });
    } finally { cleanup(); }
});

test('records reasoningBatchBreaks across multi-round hosted calls and omits when reasoning is empty', async () => {
    const { recorder, cleanup } = tempRecorder();
    try {
        const call = recorder.begin({ sessionKey: 'a__rbreaks', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
        call.chunk({ choices: [{ delta: { reasoning_content: 'R1想一下', tool_calls: [{ index: 0, id: 'c1', function: { name: 'vcptools', arguments: '{}' } }] } }] });
        call.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\n结果1\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n' } }] });
        // 第 2 轮无思考直接出工具
        call.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c2', function: { name: 'vcptools', arguments: '{}' } }] } }] });
        // 第 2 轮边界与第 3 轮思考同帧到达时，先打断点再累加新思考
        call.chunk({
            choices: [{
                delta: {
                    content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b1]>>>\n结果2\n<<<[VCP_TOOL_BATCH_END:b1]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n最终答案',
                    reasoning_content: 'R3总结一下'
                },
                finish_reason: 'stop'
            }]
        });
        call.finish();

        const noReason = recorder.begin({ sessionKey: 'a__rbreaks', model: 'm', messages: [{ role: 'user', content: 'no' }] });
        noReason.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c3', function: { name: 'vcptools', arguments: '{}' } }] } }] });
        noReason.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\nok\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n好' } }] });
        noReason.finish();

        const { records } = await recorder.list('a__rbreaks');
        assert.equal(records[0].response.reasoningText, 'R1想一下R3总结一下');
        assert.deepEqual(records[0].response.reasoningBatchBreaks, [5, 5]);
        assert.equal(records[1].response.reasoningBatchBreaks, undefined);

        // 工具结果正文里自带行首嵌套标记或未闭合围栏代码块时，不能污染后续轮次计数与断点
        const nested = recorder.begin({ sessionKey: 'a__rbreaks', model: 'm', messages: [{ role: 'user', content: 'nested' }] });
        nested.chunk({ choices: [{ delta: { reasoning_content: 'R1', tool_calls: [{ index: 0, id: 'n1', function: { name: 'vcptools', arguments: '{}' } }] } }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
        nested.chunk({
            choices: [{
                delta: {
                    content: [
                        '\n<<<[ROLE_DIVIDE_USER]>>>',
                        '<<<[VCP_TOOL_BATCH_START:b0]>>>',
                        '```js\n<<<[VCP_TOOL_BATCH_START:fake]>>>',
                        '<<<[VCP_TOOL_BATCH_END:b0]>>>',
                        '<<<[END_ROLE_DIVIDE_USER]>>>\n'
                    ].join('\n')
                }
            }]
        });
        nested.chunk({ choices: [{ delta: { reasoning_content: 'R2', tool_calls: [{ index: 0, id: 'n2', function: { name: 'vcptools', arguments: '{}' } }] } }], usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 } });
        nested.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b1]>>>\nok\n<<<[VCP_TOOL_BATCH_END:b1]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n完成' } }] });
        nested.finish();
        const afterNested = await recorder.list('a__rbreaks');
        assert.deepEqual(afterNested.records[2].response.reasoningBatchBreaks, [2, 4]);
        assert.deepEqual(afterNested.records[2].response.toolCallBatchIndices, [0, 1]);
        assert.equal(afterNested.records[2].response.batchUsages.length, 2);

        // 长 batchId 若在跨 chunk 传输时被从中间切开，末片 ]>>> 到齐时仍应准确触发批次计数与断点
        const splitHeader = recorder.begin({ sessionKey: 'a__rbreaks', model: 'm', messages: [{ role: 'user', content: 'split' }] });
        splitHeader.chunk({ choices: [{ delta: { reasoning_content: 'R1', tool_calls: [{ index: 0, id: 's1', function: { name: 'vcptools', arguments: '{}' } }] } }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
        splitHeader.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:2026-12-16T08:34:53.' } }] });
        splitHeader.chunk({ choices: [{ delta: { content: '123+08:00]>>>\nok\n<<<[VCP_TOOL_BATCH_END:2026-12-16T08:34:53.123+08:00]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n' } }] });
        splitHeader.chunk({ choices: [{ delta: { reasoning_content: 'R2', tool_calls: [{ index: 0, id: 's2', function: { name: 'vcptools', arguments: '{}' } }] } }] });
        splitHeader.finish();
        const afterSplit = await recorder.list('a__rbreaks');
        assert.deepEqual(afterSplit.records[3].response.reasoningBatchBreaks, [2]);
        assert.deepEqual(afterSplit.records[3].response.toolCallBatchIndices, [0, 1]);
        assert.equal(afterSplit.records[3].response.batchUsages.length, 1);
    } finally { cleanup(); }
});

test('records per-round and per-tool timings without counting batch wrapper text as model prose', async () => {
    let clock = 1700000000000;
    const { recorder, cleanup } = tempRecorder({ now: () => (clock += 1000) });
    try {
        const call = recorder.begin({ sessionKey: 'a__timings', model: 'm', messages: [{ role: 'user', content: 'go' }] });
        const startAt = clock;
        call.chunk({
            choices: [{
                delta: {
                    reasoning_content: '先思考',
                    tool_calls: [
                        { index: 0, id: 't1', function: { name: 'vcptools', arguments: '{}' } },
                        { index: 1, id: 't2', function: { name: 'vcptools', arguments: '{}' } }
                    ]
                }
            }]
        });
        const r1ReasonAt = clock;
        call.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\nok0\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n' } }] });
        const batch0At = clock;
        call.chunk({ choices: [{ delta: { reasoning_content: '再思考' } }] });
        const r2ReasonAt = clock;
        call.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't3', function: { name: 'vcptools', arguments: '{}' } }] } }] });
        const t3At = clock;
        call.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b1]>>>\nok1\n<<<[VCP_TOOL_BATCH_END:b1]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n最终答案' }, finish_reason: 'stop' }] });
        const batch1AndProseAt = clock;
        call.finish();

        const { records } = await recorder.list('a__timings');
        assert.deepEqual(records[0].response.timings, {
            roundStarts: [startAt, batch0At, batch1AndProseAt],
            batchReceived: [batch0At, batch1AndProseAt],
            reasoningStarts: [r1ReasonAt, r2ReasonAt, null],
            proseStarts: [null, null, batch1AndProseAt],
            toolCallStarts: [r1ReasonAt, r1ReasonAt, t3At]
        });

        const fragmented = recorder.begin({ sessionKey: 'a__timings', model: 'm', messages: [{ role: 'user', content: 'frag' }] });
        fragmented.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'f1', function: { name: 'vcptools', arguments: '{}' } }] } }] });
        fragmented.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:2026-12-16T10:00:' } }] });
        fragmented.chunk({ choices: [{ delta: { content: '01.000+08:00]>>>\n很长的工具正文第一片' } }] });
        fragmented.chunk({ choices: [{ delta: { content: '\n很长的工具正文第二片\n<<<[VCP_TOOL_BATCH_END:2026-12-16T10:00:01.000+08:00]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n' } }] });
        fragmented.chunk({ choices: [{ delta: { content: '真正答复' }, finish_reason: 'stop' }] });
        const realReplyAt = clock;
        fragmented.finish();
        const fragRecords = (await recorder.list('a__timings')).records;
        assert.deepEqual(fragRecords[1].response.timings.proseStarts, [null, realReplyAt]);
    } finally { cleanup(); }
});

test('hosted batch fragments avoid summary capture and wait for the matching end', async () => {
    const snapshots = [];
    let time = 100;
    const { recorder, cleanup } = tempRecorder({
        now: () => ++time,
        toolRecordCache: { scheduleCaptureFromText: () => snapshots.push(1), captureNowFromText: () => snapshots.push(2) }
    });
    try {
        const id = 'abcd'.repeat(35);
        const call = recorder.begin({ sessionKey: 'a__fragments' });
        const send = text => { for (const content of text) call.chunk(chunk({ content })); };
        const header = `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n`;
        send(header);
        const receivedAt = time;
        const body = '结果\n<<<[VCP_TOOL_BATCH_END:other]>>>\n[本轮工具调用摘要结束]';
        send(body);
        assert.deepEqual(snapshots, []);
        send(`\n<<<[VCP_TOOL_BATCH_END:${id}]>>>\n`);
        send('答');
        const startedAt = time;
        call.finish();
        const { records } = await recorder.list('a__fragments');
        assert.deepEqual(snapshots, []);
        assert.deepEqual(records[0].response.timings.batchReceived, [receivedAt]);
        assert.deepEqual(records[0].response.timings.proseStarts, [null, startedAt]);
    } finally {
        cleanup();
    }
});

test('chunks inside an open hosted batch do not rescan the whole reply', () => {
    const { recorder, cleanup } = tempRecorder();
    const includes = String.prototype.includes;
    let fullScans = 0;
    try {
        const call = recorder.begin({ sessionKey: 'a__open-batch' });
        call.chunk(chunk({ content: '<<<[VCP_TOOL_BATCH_START:b0]>>>\n' }));
        String.prototype.includes = function (search, ...rest) {
            if (search === '<<<[VCP_TOOL_BATCH_START:' && this.length > 64) fullScans++;
            return includes.call(this, search, ...rest);
        };
        for (let i = 0; i < 200; i++) call.chunk(chunk({ content: 'tool output line ' + i + '\n' }));
        String.prototype.includes = includes;
        assert.equal(fullScans, 0);
        call.finish();
    } finally {
        String.prototype.includes = includes;
        cleanup();
    }
});

test('split END marker across ] and >>>, split wrapper tags, and trailing whitespace chunks preserve proseStarts and trailingRoundUsage', async () => {
    let clock = 5000;
    const { recorder, cleanup } = tempRecorder({ now: () => { clock += 20; return clock; } });
    try {
        const call = recorder.begin({ sessionKey: 'a__split', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
        call.chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't1', function: { name: 'vcptools', arguments: '{}' } }] } }] });
        // 先来半个 ROLE_DIVIDE_USER 标签，不能误计为第 0 轮正文
        call.chunk({ choices: [{ delta: { content: '\n<<<[ROLE_' } }] });
        call.chunk({ choices: [{ delta: { content: 'DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\nok\n<<<[VCP_TOOL_BATCH_END:b0]' } }] });
        // 结束标签恰好劈在 ] 与 >>> 之间，后接半个 END_ROLE_DIVIDE_USER
        call.chunk({ choices: [{ delta: { content: '>>>\n<<<[END_ROLE_' } }] });
        call.chunk({ choices: [{ delta: { content: 'DIVIDE_USER]>>>\n' } }] });
        call.chunk({ choices: [{ delta: { content: '真正答复' } }] });
        const realProseAt = clock;
        call.chunk({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320 }
        });
        // 末轮 finish_reason + usage 之后再落入一个尾随空白 chunk，不能丢失 trailingRoundUsage
        call.chunk({ choices: [{ delta: { content: '\n' } }] });
        call.finish();

        const { records } = await recorder.list('a__split');
        assert.deepEqual(records[0].response.timings.proseStarts, [null, realProseAt]);
        assert.deepEqual(records[0].response.trailingRoundUsage, {
            inputTokens: 300,
            outputTokens: 20,
            totalTokens: 320
        });
    } finally {
        cleanup();
    }
});
