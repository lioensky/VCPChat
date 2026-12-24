// 每片处理耗时是否随回复长度增长：node scripts/bench-stream-facts.mjs [字数...]
// 对照组只跑现有 streamSession 的快照推进（不含渲染、IPC 和边界扫描）。
import { createStreamFacts } from '../modules/chat/streamFacts.js';
import { createStreamSession } from '../modules/chat/streamSession.js';
import { createNativeToolCallStream } from '../modules/chat/nativeToolCallStream.js';

const sizes = process.argv.slice(2).map(Number).filter(Boolean);
const chop = text => text.match(/[\s\S]{1,12}/g);
const fill = (line, size) => line.repeat(Math.ceil(size / line.length));
const hosted = { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: 'vcptools', arguments: '{"tool_name":"A"}' } }] }, finish_reason: 'tool_calls' }] };
const cases = {
    正文: size => chop(fill('这是一行普通正文，带 `代码` 和标点。\n', size)),
    代码块: size => chop('```js\n' + fill('const a = { b: `x` };\n', size) + '```\n'),
    写文件请求: size => chop('<<<[TOOL_REQUEST]>>>\ntool_name:「始」File「末」,\ncontent:「始」' + fill('const a = { b: [1] };\n', size) + '「末」\n<<<[END_TOOL_REQUEST]>>>\n'),
    FC大回执: size => ['说明\n', hosted, ...chop('<<<[VCP_TOOL_BATCH_START:1]>>>\n' + fill('{"k":"值"}\n', size) + '<<<[VCP_TOOL_BATCH_END:1]>>>\n')],
    FC长参数: size => chop(fill('参数 text ', size)).map((text, order) => ({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...(order ? {} : { id: 'c', type: 'function' }), function: { ...(order ? {} : { name: 'vcptools' }), arguments: text } }] } }] })),
};
function run(build, size) {
    const events = build(size);
    const facts = createStreamFacts();
    const times = new Float64Array(events.length);
    let sink = 0;
    for (let index = 0; index < events.length; index++) {
        const begin = performance.now();
        facts.push(events[index]);
        sink += facts.boundary + facts.tokens.live + facts.tail.length;
        times[index] = performance.now() - begin;
    }
    const mean = part => part.reduce((sum, value) => sum + value, 0) / part.length * 1000;
    const tenth = Math.ceil(times.length / 10);
    const session = createStreamSession({ sessionId: 's', conversationKey: 'k' });
    const native = createNativeToolCallStream();
    const begin = performance.now();
    for (const event of events) for (const value of native.push(event)) session.pushChunk(value);
    const old = (performance.now() - begin) / events.length * 1000;
    const sorted = times.slice().sort();
    return { 片数: events.length, 平均us: mean(times).toFixed(2), 前10pct_us: mean(times.slice(0, tenth)).toFixed(2), 后10pct_us: mean(times.slice(-tenth)).toFixed(2),
        p99us: (sorted[Math.floor(sorted.length * 0.99)] * 1000).toFixed(1), 最大ms: sorted.at(-1).toFixed(2), 现有session平均us: old.toFixed(2), sink: sink > 0 };
}
for (const build of Object.values(cases)) run(build, 20_000); // 预热
const rows = {};
for (const [name, build] of Object.entries(cases)) for (const size of sizes.length ? sizes : [100_000, 500_000]) {
    const { sink, ...row } = run(build, size);
    rows[`${name} ${size / 10000}万`] = row;
}
console.table(rows);
