// 主窗口单聊请求体的验收夹具：每份夹具用真实的 JS 链路重放一遍，结果必须与已提交的期望逐字节相同。
// Rust 核心接手请求体组装时，用同一批夹具验收；见 docs/VChat-Core-Context.md。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('./core-request/', import.meta.url));
const fixturesDir = path.join(here, 'fixtures');
const names = fs.readdirSync(fixturesDir).filter(name => fs.existsSync(path.join(fixturesDir, name, 'fixture.json'))).sort();

// 每份夹具一个进程：时区和主进程模块的单例都是进程级的。
function check(name) {
    return new Promise(resolve => {
        const child = spawn(process.execPath, [path.join(here, 'record.mjs'), path.join(fixturesDir, name), '--check'], { windowsHide: true });
        let output = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.on('data', chunk => { output += chunk; });
        child.once('close', code => resolve({ name, code, output }));
    });
}

test('every fixture replays to its committed request body, byte for byte', async () => {
    assert.ok(names.length >= 20, '夹具目录不完整');
    const results = [];
    const queue = [...names];
    await Promise.all(Array.from({ length: 6 }, async () => {
        while (queue.length) results.push(await check(queue.shift()));
    }));
    const failed = results.filter(result => result.code !== 0);
    assert.deepEqual(failed.map(result => `${result.name}\n${result.output}`), []);
});

test('the fixtures cover every transformation the request body goes through', () => {
    const covered = new Set(names.flatMap(name => JSON.parse(fs.readFileSync(path.join(fixturesDir, name, 'fixture.json'), 'utf8')).covers));
    for (const required of [
        'plain text', 'multimodal image attachment', 'document attachment', 'regex rules', 'tavern preset',
        'timestamps on', 'timestamps off', 'sanitizer on with depth', 'sanitizer off', 'thought chain on', 'thought chain off',
        'checkpoint message', 'temporary prompt', 'invite', 'continuation prompt', 'native FC on', 'music injection on',
        'project home', 'hook-added system prompt (desk pet)', 'workspace placeholder', 'canvas placeholder', 'hidden tool results',
    ]) assert.ok(covered.has(required), `没有夹具覆盖：${required}`);
});

test('expected bodies are valid single-line JSON with no trailing newline', () => {
    for (const name of names) {
        const body = fs.readFileSync(path.join(fixturesDir, name, 'expected.body.json'), 'utf8');
        assert.equal(JSON.stringify(JSON.parse(body)), body, name);
    }
});
