// 上游报错回复的协议解析。窗口与主进程（flowlockService）读的是同一份 flowlock-protocol.js；
// 报错回复怎样中断会话见 tests/flowlock-service.test.cjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const protocol = require('../Flowlockmodules/flowlock-protocol.js');

test('flowlock-protocol detects upstream error replies and suppresses commands and rendering', () => {

    const errorMsg = '[ERROR]代理服务器在连接上游API时失败，可能已达到重试上限或网络错误：Fetch failedafterall retries.';
    const parsed = protocol.parse(errorMsg);
    assert.equal(parsed.isUpstreamError, true);
    assert.equal(parsed.shouldStart, false);
    assert.equal(parsed.hasCommands, false);
    assert.equal(protocol.transformForRender(errorMsg), errorMsg);

    // 带有空格或者换行的 [ERROR]
    const errorWithSpaces = '  \n [ERROR] 上游API连接超时';
    const parsedSpaces = protocol.parse(errorWithSpaces);
    assert.equal(parsedSpaces.isUpstreamError, true);
    assert.equal(parsedSpaces.shouldStart, false);

    // 即使错误消息中包含 [[Flowlock::Start]] 也绝不应启动或渲染气泡
    const sneakyError = '[ERROR] 连接失败 [[Flowlock::Start]] [[Flowlock::NextHeartbeat::5]]';
    const parsedSneaky = protocol.parse(sneakyError);
    assert.equal(parsedSneaky.isUpstreamError, true);
    assert.equal(parsedSneaky.shouldStart, false);
    assert.equal(parsedSneaky.hasCommands, false);
    assert.equal(protocol.transformForRender(sneakyError), sneakyError);

    // 正常文本中偶尔提到 error 词汇不应被误判为 upstream error
    const normalMsg = '任务中处理了一个 error 代码：\n[[Flowlock::Start]]';
    const parsedNormal = protocol.parse(normalMsg);
    assert.equal(parsedNormal.isUpstreamError, false);
    assert.equal(parsedNormal.shouldStart, true);
});

test('the window copy and the main-process copy of the protocol are the same module', () => {
    const window = {};
    const context = vm.createContext({ window, global: window });
    vm.runInContext(fs.readFileSync(new URL('../Flowlockmodules/flowlock-protocol.js', import.meta.url), 'utf8'), context);
    const sample = '做完了\n[[Flowlock::NextHeartbeat::30]]';
    assert.deepEqual(JSON.parse(JSON.stringify(window.flowlockProtocol.parse(sample))), JSON.parse(JSON.stringify(protocol.parse(sample))));
    assert.equal(protocol.parse(sample).nextHeartbeatSeconds, 30);
});
