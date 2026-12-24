// 固定种子的合成输入。不含真实聊天内容。
export function random(seed) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), state | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = n => Math.floor(next() * n);
    return { next, int, chance: p => next() < p, pick: list => list[int(list.length)] };
}

const START = '<<<[TOOL_REQUEST]>>>', END = '<<<[END_TOOL_REQUEST]>>>';
const RESULT = '[[VCP调用结果信息汇总:', RESULT_END = 'VCP调用结果结束]]';
const USER = '<<<[ROLE_DIVIDE_USER]>>>', USER_END = '<<<[END_ROLE_DIVIDE_USER]>>>';
const batch = (id, body, close = id) => `<<<[VCP_TOOL_BATCH_START:${id}]>>>${body}<<<[VCP_TOOL_BATCH_END:${close}]>>>`;

/** 协议标记与容易误判的片段随机拼接。 */
const PIECES = [
    '你好，世界', 'plain text ', 'emoji 😀👩‍👩‍👧 ', '\n', '\n\n', '\r\n', ' ', '\t', '\u3000', '\u00a0', ',', ':', '：', '\u2028',
    '`', '``', '```\n', '```js\n', '~~~\n', '   ```\n', '`code`', '`a\nb`', '(・`ω´・)', '(`・ω・´)ゞ', '<', '<<', '>', '>>>', '「', '」', '{', '}',
    START, END, '<<[end_tool_request]>>', '<<<<<[END_TOOL_REQUEST]>>>>>', `\`${START}\``, `\`${END}\``,
    'tool_name:「始」Demo「末」', '\narg:「始」value', '「末」', ',x：「始ESCAPE」raw 「末」 inner「末ESCAPE」', '\nk:{始}v{末}', 'k:{始escape}v{末escape}', '\nbroken:「始', '「始」',
    `\n${END}name:「始」`, `\n<<<[END_TOOL_REQUEST]>>>name:「始」q「末」`,
    RESULT, RESULT_END, `${RESULT_END}\n`, `\n${RESULT}\n- 状态: ok\n${RESULT_END}\n`, `\n${RESULT} inline ${RESULT_END} tail\n`,
    `\n${RESULT}\n${RESULT}\ninner\n${RESULT_END}\n${RESULT_END}\n`, `x ${RESULT}`, `<!--VCP_THOUGHT_CHAIN_12-->${RESULT}`,
    '<<<[VCP_TOOL_BATCH_START:', '<<<[VCP_TOOL_BATCH_START:]>>>', '<<<[VCP_TOOL_BATCH_END:a]>>>', '<<<[VCP_TOOL_BATCH_START:a]>>>',
    batch('a', '\n回执 a\n'), batch('b-2', `\n${RESULT}\nunpaired\n`), batch('c', ' x ', 'd'), batch('a', `\n${START}\n`),
    USER, USER_END, `${USER}\n`, `\n${USER_END}\n`, `${USER_END}  `, `${USER_END}x`, `\n${USER}\n${batch('t1', '\n结果\n')}\n${USER_END}\n`, '<<<[ROLE_DIVIDE_ASSISTANT]>>>',
    `\n${START}\ntool_name:「始」Demo「末」,\ncommand:「始」run「末」\n${END}\n`,
];
export const soup = (r, max = 14) => Array.from({ length: 1 + r.int(max) }, () => r.pick(PIECES)).join('');

const split = (r, text, max) => {
    const out = [];
    for (let i = 0; i < text.length;) { const n = 1 + r.int(max); out.push(text.slice(i, i + n)); i += n; }
    return out;
};
const ODD = [undefined, null, 0, -0, 1, 1.5, -1, 1024, 1e400, 1e21, 1e-7, '', 'x', '5', true, false, [], {}, [1, [2]], { length: 1 }, { 2: 'b', 1: 'a', z: 1 }];

function chunkFor(r, text) {
    const delta = { content: text };
    return r.pick([
        () => ({ choices: [{ index: 0, delta }] }), () => ({ choices: [{ delta }] }), () => ({ id: 'c', object: 'chunk', choices: [{ index: 0, delta, finish_reason: null }] }),
        () => ({ content: text }), () => ({ delta }), () => text, () => ({ raw: text }),
        () => ({ choices: [{ index: 1, delta: { content: 'other' } }, { index: 0, delta }] }), () => ({ choices: [{ index: 1, delta }] }),
        () => ({ choices: [{ index: null, delta }], usage: r.chance(0.2) ? usage(r) : undefined }),
    ])();
}
const usage = r => ({
    prompt_tokens: r.pick([10, 1234, '77', 0, null, 3.5, 'x', [9], undefined]), completion_tokens: r.pick([5, 0, undefined, ' 0x10 ', true, 2.5]),
    ...(r.chance(0.3) ? { total_tokens: r.pick([99, null]) } : {}), ...(r.chance(0.3) ? { prompt_tokens_details: { cached_tokens: r.pick([4, 0, null]) } } : {}),
    ...(r.chance(0.2) ? { input_tokens: 8, prompt_cache_hit_tokens: 3, output_tokens_details: { reasoning_tokens: 2 } } : {}),
});

function toolCalls(r) {
    const count = 1 + r.int(3), out = [];
    const calls = Array.from({ length: count }, (_, index) => ({
        index, id: r.chance(0.05) ? 'dup' : `call_${r.int(1000)}`, args: r.chance(0.1) ? r.pick(['{bad', '[]', '1', '']) : JSON.stringify({ tool_name: 'Demo', text: soup(r, 3) }),
    }));
    const wrap = parts => ({ choices: [{ index: 0, delta: { tool_calls: parts } }] });
    if (r.chance(0.25)) {
        out.push({ choices: [{ index: 0, message: { tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: 'vcptools', arguments: c.args } })) } }] });
    } else {
        if (r.chance(0.3)) calls.reverse();
        for (const c of calls) {
            if (r.chance(0.5)) out.push(preview(r, c));
            out.push(wrap([{ index: c.index, id: c.id, type: 'function', function: { name: 'vcp', arguments: '' } }]));
            out.push(wrap([{ index: c.index, function: { name: 'tools' } }]));
            for (const part of split(r, c.args, 30)) out.push(wrap([{ index: c.index, function: { arguments: part } }]));
        }
        if (r.chance(0.1)) out.push(wrap([r.pick([null, 5, { index: 1024 }, { index: 0, id: 'changed' }, { index: 0, function: { arguments: 3 } }, { index: 'x' }])]));
        out.push(r.pick([
            { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }, { choices: [{ index: 0, delta: { vcp_tool_calls_complete: true } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, null,
        ]));
        if (r.chance(0.5)) out.push({ vcp_fc_preview: null });
    }
    if (r.chance(0.8)) out.push(...split(r, r.pick([`\n${USER}\n${batch('fc', `\n${soup(r, 4)}\n`)}\n${USER_END}\n`, batch('fc', '\nok\n'), `\n${USER}\n${batch('fc', 'ok')}`]), 40).map(t => chunkFor(r, t)));
    return out.filter(Boolean);
}
const preview = (r, c) => ({
    choices: [], vcp_fc_preview: r.pick([
        { parts: [{ index: c.index, name: 'vcp' }] }, { parts: [{ index: c.index, name: 'x', arguments: c.args.slice(0, 9) }] }, { replace: true, parts: [{ index: c.index, name: 'vcptools', arguments: c.args }] },
        null, { parts: 'x' }, 5, { parts: [null, { index: -1, name: 'n' }, { index: 1.5 }, { index: 3, name: 4, arguments: 'z' }] },
    ]),
});

function odd(r) {
    const v = () => r.pick(ODD);
    return r.pick([
        () => v() ?? null, () => ({ choices: v() }), () => ({ choices: [v(), { delta: { content: 'x' } }] }), () => ({ choices: [{ index: v(), delta: v(), message: v() }], content: v() }),
        () => ({ choices: { 0: { delta: { content: 'obj' } } } }), () => ({ choices: { find: v() } }), () => ({ error: r.pick(['', 0, null, false]), raw: 'raw' }),
        () => ({ choices: [{ delta: { content: 'y', tool_calls: v() } }], raw: v() }), () => ({ usage: v() }), () => ({ delta: { content: v() }, content: v() }),
        () => ({ choices: [{ delta: { tool_calls: [{ index: v(), id: v(), type: v(), function: v() }] } }] }), () => ({ vcp_context_budget: { stage: 'tool_loop' }, content: 'stopped' }),
    ])();
}
const failure = r => r.pick([
    { error: { message: '模拟  限流\n', status: 429 } }, { error: 'text error' }, { error: {}, message: 'outer', status: 503 }, { error: true }, { error: { message: '[object Object]', status: 700 } },
    { vcp_context_budget: { stage: 'outbound' }, choices: [{ delta: { content: ' [ERROR]  超出上限 ' } }] }, { vcp_context_budget: { stage: 'outbound' } }, { error: { message: '长'.repeat(239) + '😀tail' } },
]);

function line(r, chunk) {
    let json = JSON.stringify(chunk) ?? 'null';
    // 转义写法会把代理对拆成两半，也会产生不成对的代理。
    if (r.chance(0.3)) json = json.replace(/[\u0080-\uffff]/g, c => (r.chance(0.7) ? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}` : c));
    if (r.chance(0.05)) json = json.replace(/^\{/, '{ "9":1.0, "dup":1,"1" : -0, "dup": 1E+2 ,');
    return `data: ${r.chance(0.05) ? '\ufeff ' : ''}${json}${r.pick(['\n\n', '\n\n', '\r\n\r\n', '\n', ' \t\n\n'])}`;
}
const NOISE = [': keep-alive\n\n', 'event: message\n', 'id: 7\n', '\n', '\r\n', 'data:\n', 'data: \n\n', 'data:{"content":"no space"}\n\n', ' data: {"content":"indent"}\n',
    'data: {"content":\ndata: "two lines"}\n\n', 'data: {bad json}\n\n', 'data: {"content":"tab\there"}\n\n', 'data: 01\n\n', 'data: "\\ud83d"\n\n', 'data: "\\ude00"\n\n', 'data: null\n\n', 'data: {"content":"x"}}\n\n', 'data: [done]\n\n', 'retry: 1\r', 'data: "cr"\rdata: "cr2"\n\n'];

function history(r, messageId) {
    const text = () => soup(r, 5);
    const one = i => r.pick([
        () => ({ id: `m${i}`, role: 'user', content: text() }), () => ({ id: `m${i}`, role: 'user', content: [{ type: 'text', text: text() }, { type: 'image_url', image_url: {} }, 'bare', { type: 'text', text: 12 }, { type: 'text' }] }),
        () => ({ id: `m${i}`, role: 'assistant', content: text(), contextUsage: r.pick([undefined, { inputTokens: 1 + r.int(400) }, { inputTokens: 50 + r.int(99), prefixEstimate: r.int(300) }, { inputTokens: '5' }, { inputTokens: 40.5, prefixEstimate: -1 }]) }),
        () => ({ id: `m${i}`, role: 'assistant', content: text(), assistantSegments: [{ content: 'a' }, { tool_calls: [{ id: 'c', type: 'function', function: { name: 'n', arguments: '{"文":"字"}' } }] }] }),
        () => ({ id: `m${i}`, role: 'assistant', content: { a: '中', b: 1.0 }, tool_calls: [{ id: 'z' }], assistantSegments: [{ tool_calls: [1] }] }),
        () => ({ id: `m${i}`, role: 'user', content: text(), attachments: [{ name: '图.png', type: 'image/png' }, { name: 'd', _fileManagerData: { extractedText: text(), imageFrames: [1, 2] } }, { type: 'text/plain', extractedText: 'e' }, null] }),
        () => ({ id: `m${i}`, role: 'assistant', isThinking: true, content: '思考中' }),
        () => ({ id: `m${i}`, role: 'user', content: 'c', contextCompaction: { kind: 'vchat-context-checkpoint', version: r.pick([1, 1, 2]), checkpoint: r.pick([text(), '  ', '[upstream_error] x', 'upstream_stalled：1', 'upstream_stalledX', ' { "error" : 1}', '{"errors":1}']) } }),
    ])();
    const out = Array.from({ length: r.int(6) }, (_, i) => one(i));
    if (r.chance(0.6)) out.splice(r.chance(0.8) ? out.length : r.int(out.length + 1), 0, { id: messageId, role: 'assistant', content: '', isThinking: true, ...(r.chance(0.8) ? { timestamp: r.pick([1699999999999, '2026-12-24T00:00:00Z']) } : {}) });
    return out;
}
export const probeInput = r => (r.chance(0.6) ? { text: soup(r, 24) } : { history: history(r, 'x'), systemPrompt: r.pick([undefined, null, '', '系统提示 text', 5]) });

/** 一条流的完整命令序列：[{ at, kind, value }]。 */
export function streamCase(r, id, operationId) {
    const messageId = `msg-${id}`;
    const start = {
        messageId, operationId: operationId(messageId), since: 1700000000000, enabled: r.chance(0.6), history: history(r, messageId),
        config: { contextTokenLimit: r.pick([undefined, 0, 1, 60, 150, '300', 700, 1500, 1e9]), systemPrompt: r.pick([undefined, '', '提示 prompt']) },
        context: { agentId: `agent-${id}`, topicId: `topic-${id}`, ...(r.chance(0.8) ? { agentName: r.pick(['小克', 'A "q"']) } : {}), ...(r.chance(0.7) ? { admissionToken: 'lease' } : {}) },
    };
    if (id % 50 === 0) {
        // 接力请求没有回音：恰好 3 秒时自行收尾
        start.context.admissionToken = 'lease';
        const bytes = text => Buffer.from(line(r, { content: text }));
        const at = r.int(40);
        return { start, ops: [
            { at: 0, kind: 'queue', value: true }, { at, kind: 'bytes', value: bytes(`${RESULT}\nok\n${RESULT_END}`) },
            ...[2980, 2999, 3000, 3001].map(ms => ({ at: at + ms, kind: 'bytes', value: bytes(String(ms)) })), { at: at + 9000, kind: 'eof' },
        ] };
    }
    let body = r.chance(0.1) ? '\ufeff' : '';
    for (let round = r.int(5); round >= 0; round--) {
        if (r.chance(0.35)) body += toolCalls(r).map(c => line(r, c)).join('');
        else for (const text of split(r, soup(r), r.pick([2, 8, 60]))) body += line(r, chunkFor(r, text));
        if (r.chance(0.2)) body += line(r, odd(r));
        if (r.chance(0.2)) body += r.pick(NOISE);
        if (r.chance(0.03)) body += line(r, { content: '大'.repeat(12000 + r.int(12000)) });
        // 落在 64 KiB 归并上限两侧：估算字节 = JSON 长度 × 3
        if (r.chance(0.05)) body += r.pick([[21844], [21845], [21846], [10000, 11845], [10000, 11846], [1, 21845]].map(sizes => sizes.map(n => `data: ${n > 14 ? `{"content":"${'x'.repeat(n - 14)}"}` : 1}\n`).join('')));
        if (r.chance(0.2)) body += line(r, { choices: [], usage: usage(r) });
        if (r.chance(0.04)) body += line(r, failure(r));
    }
    const done = r.chance(0.6);
    if (done) body += r.pick(['data: [DONE]\n\n', 'data: [DONE]\r\n', 'data:  [DONE] \n']) + (r.chance(0.2) ? 'data: "late"\n\n' : '');
    else if (r.chance(0.3)) body += r.pick(['data: "tail without newline"', 'data: [DONE]', 'data: {"content":"cut']);
    let bytes = Buffer.from(body);
    if (r.chance(0.08)) for (let n = 1 + r.int(4); n > 0 && bytes.length; n--) bytes[r.int(bytes.length)] = r.pick([0xff, 0xc3, 0xe4, 0xf0, 0x80, 0xed]);

    const ops = [];
    let at = 0;
    const step = () => { at += r.pick([0, 0, 0, 1, 3, 11, 12, 13, 23, 24, 25, 60, r.chance(0.1) ? r.pick([2999, 3000, 3500]) : 5]); return at; };
    const add = (kind, value) => ops.push({ at: step(), kind, value });
    if (r.chance(0.02)) add(r.pick(['cancel', 'requestError']), 'fetch  failed');
    else if (r.chance(0.02)) add('httpError', r.pick([{ status: 429, body: '{"error":{"message":"慢一点","status":500}}' }, { status: 502, body: '<html>' }, { status: 404, body: '\ufeff"文本"' }]));
    const cut = r.pick([1, 3, 40, 400, 4000, 200000]);
    const size = cut < 40 ? Math.max(cut, Math.ceil(bytes.length / 1500)) : cut;
    for (let i = 0; i < bytes.length;) {
        const n = 1 + r.int(size * 2);
        add('bytes', bytes.subarray(i, i + n));
        i += n;
        if (r.chance(0.02)) add('queue', r.chance(0.8));
        if (r.chance(0.01)) add('settle');
        if (r.chance(0.0003)) add('cancel');
    }
    if (r.chance(0.3)) add('settle');
    add('tick');
    add(r.pick(['eof', 'eof', 'eof', 'cancel', 'readError']), '连接  被重置');
    return { start, ops };
}
