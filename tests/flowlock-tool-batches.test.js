const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const box = { window: {}, console };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../Flowlockmodules/flowlock-protocol.js'), 'utf8'), box);
const { parse } = box.window.flowlockProtocol;
const edge = (side, id) => `<<<[VCP_TOOL_BATCH_${side}:${id}]>>>`;
const batch = (id, data) => [edge('START', id), data, edge('END', id)].join('\r\n');
const open = '[' + '[VCP调用结果信息汇总:';
const close = 'VCP调用结果结束' + ']]';
const cmd = s => '[' + '[Flowlock::' + s + ']]';
const start = cmd('Start');
test('truncated historical receipt inside a complete batch cannot consume the final turn', () => {
    const data = [open, open, cmd('Stop'), close].join('\n');
    const text = ['🌿', batch('t1', data), batch('t2', '```'), start, cmd('NextHeartbeat::60'),
        cmd('NextPrompt') + '继续' + '[[/Flowlock::NextPrompt]]'].join('\n');
    const p = parse(text);
    assert.equal(p.shouldStart, true);
    assert.equal(p.nextHeartbeatSeconds, 60);
    assert.equal(p.nextPrompt, '继续');
    assert.equal(p.terminalType, null);
    assert.equal(p.safeText.length, text.length);
    assert.equal(p.safeText.indexOf(start), text.indexOf(start));
});
test('batch contents never supply commands, even with a different nested batch ID', () => {
    const inner = batch('other', start) + '\n' + cmd('Complete');
    assert.equal(parse(batch('outer', inner)).hasCommands, false);
});
test('absent or mismatched batch end isolates the remaining stream', () => {
    for (const end of ['', edge('END', 'b')]) {
        assert.equal(parse([edge('START', 'a'), end, start].join('\n')).hasCommands, false);
    }
});
test('legacy receipts retain nesting and incomplete-tail isolation', () => {
    assert.equal(parse([open, open, close, start].join('\n')).hasCommands, false);
    assert.equal(parse([open, open, close, cmd('Stop'), close, start].join('\n')).shouldStart, true);
    assert.equal(parse([open, batch('a', close), start].join('\n')).hasCommands, false);
});
test('code examples outside a batch are still ignored', () => {
    assert.equal(parse([batch('a', open), '```', start, '```'].join('\n')).hasCommands, false);
});
test('quoted partial summary inside a request does not consume the final reply', () => {
    const req = name => '<'.repeat(3) + '[' + name + ']' + '>'.repeat(3);
    const field = 'script:' + '\u300c始ESCAPE\u300d' + 'count(' + '[' + '本轮工具调用摘要:]' + ')\n' + cmd('Stop') + '\n' + '\u300c末ESCAPE\u300d';
    const text = [batch('one', open + open + close), req('TOOL_REQUEST'), field,
        req('END_TOOL_REQUEST'), batch('two', 'ok'), start, cmd('NextHeartbeat::60')].join('\n');
    const result = parse(text);
    assert.equal(result.shouldStart, true);
    assert.equal(result.nextHeartbeatSeconds, 60);
    assert.equal(result.terminalType, null);
    assert.equal(parse(['[' + '本轮工具调用摘要:]', start].join('\n')).hasCommands, false);
});
