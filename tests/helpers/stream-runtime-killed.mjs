// 由 tests/stream-runtime.test.mjs 启动后强制结束：一条收到一半，一条一个字都没收到，一条已经存上。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fixture, text, waitFor, RECEIPT, sse } from './chat-stream-host-fixture.mjs';
const { createStreamRuntime } = createRequire(import.meta.url)('../../modules/services/streamRuntime');

const f = await fixture({ settings: { sideChatStreamHost: true }, runtime: ({ root, userData }) => createStreamRuntime({
    settings: { recovery: true }, dir: path.join(root, 'stream-runtime'), pendingDir: `${userData}.pending`, timing: { partials: { saveEveryMs: 20 } } }) });
const start = async run => { await waitFor(() => f.network.stream); const { stream } = f.network; f.network.stream = null; await run.result; return stream; };

const saved = await f.send('第一问');
let stream = await start(saved);
stream.enqueue(sse(text('完整回复')));
stream.enqueue(sse('[DONE]'));
stream.close();
await f.consume(f.doc, saved);

const half = await f.send('第二问');
stream = await start(half);
stream.enqueue(sse(text('先说一半')));
stream.enqueue(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'Pay', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }));
stream.enqueue(sse(text(`${RECEIPT}后半句`)));

const side = 'sidechat_1_ab';
f.topicHistory(side, [{ id: 'sq', role: 'user', content: '侧聊提问', timestamp: 1 }]);
f.handlers.get('chat-stream-host:attach')({ sender: f.webContents }, null);
const pendingDir = path.join(f.root, 'UserData.pending');
await waitFor(() => fs.readdirSync(pendingDir).some(name => name.endsWith('.json') && fs.readFileSync(path.join(pendingDir, name), 'utf8').includes('后半句')));
process.stdout.write(`${JSON.stringify({ root: f.root, half: half.id, saved: saved.id })}\n`);
setInterval(() => {}, 1000);
