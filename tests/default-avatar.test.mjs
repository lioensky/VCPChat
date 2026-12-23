import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const avatar = createRequire(import.meta.url)('../modules/shared/defaultAvatar.js');
const ids = Array.from({ length: 400 }, (_, i) => `_Agent_${1700000000000 + i * 7919}`);

test('an agent keeps one placeholder and the colours spread evenly', () => {
    const count = new Map();
    for (const id of ids) {
        const src = avatar.forAgent(id);
        assert.equal(avatar.forAgent(id), src);
        assert.equal(avatar.isDefaultAgent(`file:///C:/chat/${src}?v=1`), true);
        assert.ok(fs.existsSync(new URL(`../${src}`, import.meta.url)), src);
        count.set(src, (count.get(src) || 0) + 1);
    }
    assert.equal(count.size, 8);
    assert.ok(Math.min(...count.values()) >= 25, JSON.stringify([...count]));
});

test('groups, missing ids and real avatars are told apart', () => {
    assert.equal(avatar.forItem({ type: 'group', id: 'g' }), 'assets/default_group_avatar.png');
    assert.equal(avatar.forAgent(''), 'assets/default_avatar.png');
    assert.equal(avatar.isDefaultAgent('file:///C:/AppData/Agents/a/avatar.png'), false);
    assert.equal(avatar.isDefaultAgent('assets/default_user_avatar.png'), false);
    assert.equal(avatar.isDefaultAgent(null), false);
});
