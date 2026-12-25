// 主窗口单聊请求体的验收夹具。请求体由 Rust 核心组装，逐字节的比对在它那边
// （rust_chat_data_service/src/core/context/tests.rs 的 request_bodies_match_the_recorded_fixtures_byte_for_byte）；
// 这里只看夹具文件本身：覆盖面齐全、期望的写法规范。见 docs/VChat-Core-Context.md。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('./core-request/', import.meta.url));
const fixturesDir = path.join(here, 'fixtures');
const names = fs.readdirSync(fixturesDir).filter(name => fs.existsSync(path.join(fixturesDir, name, 'fixture.json'))).sort();

test('the fixtures cover every transformation the request body goes through', () => {
    assert.ok(names.length >= 20, '夹具目录不完整');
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
