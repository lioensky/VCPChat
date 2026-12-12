'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScholarAgent } = require('../modules/scholar/agent');
const plugin = require('../VCPDistributedServer/Plugin/ScholarController/ScholarControllerService');

const rows = Array.from({ length: 10 }, (_, i) => ({ page: i + 1, text: `fixture ${i + 1}` }));

function fixture() {
    let reads = 0;
    const read = async () => { reads++; return rows; };
    plugin.initialize({ services: { scholarAgent: createScholarAgent(async () => ({
        get: () => ({
            id: 'paper', record: { title: 'Fixture' },
            artifacts: [{ hash: 'fixture-hash', kind: 'html' }],
            readings: [{ id: 'edition', hash: 'fixture-hash', kind: 'html' }]
        }),
        read,
        readEdition: read
    })) } });
    return {
        call: (command, args = {}) => plugin.processToolCall({ command, id: 'paper', ...args }),
        readCount: () => reads
    };
}

test('Read and SearchText cap oversized limits and use the effective limit for continuation', async () => {
    const { call } = fixture();
    for (const command of ['Read', 'SearchText']) {
        const args = command === 'SearchText' ? { query: 'fixture' } : {};
        const first = await call(command, { ...args, limit: '12000' });
        assert.equal(first.details.requestedLimit, 12000);
        assert.equal(first.details.limit, 8);
        assert.equal(first.details.items.length, 8);
        assert.equal(first.details.nextOffset, 8);
        assert.match(first.content[0].text, /请求 limit=12000 超过单次上限，本次已按 limit=8 返回。/);
        assert.match(first.content[0].text, /nextOffset：8/);

        const last = await call(command, { ...args, offset: first.details.nextOffset, limit: 8 });
        assert.equal(last.details.requestedLimit, undefined);
        assert.deepEqual(last.details.items.map(row => row.page), [9, 10]);
        assert.equal(last.details.nextOffset, null);
        assert.doesNotMatch(last.content[0].text, /超过单次上限|nextOffset：/);
    }

    const defaultPage = await call('Read', { limit: null, offset: '' });
    assert.equal(defaultPage.details.offset, 0);
    assert.equal(defaultPage.details.limit, 4);
    assert.equal(defaultPage.details.nextOffset, 4);
});

test('invalid integers name the field, range and default before reading content', async () => {
    const { call, readCount } = fixture();
    await assert.rejects(call('Read', { offset: '1.5' }), /参数 offset 必须为整数；允许范围 \[0, 1000000\]；默认 0/);
    await assert.rejects(call('Read', { offset: 1000001 }), /参数 offset=1000001 超出允许范围 \[0, 1000000\]；默认 0/);
    await assert.rejects(call('Read', { limit: 0 }), /参数 limit=0 超出允许范围 \[1, 8\]；默认 4/);
    await assert.rejects(call('Read', { limit: '9007199254740992' }), /参数 limit 必须为整数；允许范围 \[1, 8\]；默认 4/);
    await assert.rejects(call('Read', { limit: true }), /参数 limit 必须为整数；允许范围 \[1, 8\]；默认 4/);
    await assert.rejects(call('Read', { readingId: 'edition', page: 0 }), /参数 page=0 超出允许范围 \[1, 100000\]；默认 1/);
    await assert.rejects(call('Read', { readingId: 'edition', pages: 9 }), /参数 pages=9 超出允许范围 \[1, 8\]；默认 4/);
    await assert.rejects(call('List', { limit: 31 }), /参数 limit=31 超出允许范围 \[1, 30\]；默认 15/);
    assert.equal(readCount(), 0);
});