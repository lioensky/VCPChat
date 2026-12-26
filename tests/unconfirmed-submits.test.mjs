import test from 'node:test';
import assert from 'node:assert/strict';
import { createUnconfirmedSubmits } from '../modules/renderer/unconfirmedSubmits.js';

// 没等到答复的提交：草稿放回输入框时记下那次的回执与消息标识；用户原样重发时带上同一份，核心认得出是同一次。
function memory() {
    const data = new Map();
    return { getItem: key => (data.has(key) ? data.get(key) : null), setItem: (key, value) => data.set(key, String(value)), removeItem: key => data.delete(key) };
}
const topic = { ownerType: 'agent', ownerId: 'a1', topicId: 't1' };
const receipt = { key: 'host:1', fingerprint: 'f1' };
const unconfirmed = { success: false, code: 'SUBMIT_UNCONFIRMED', unconfirmed: true, receipt };
const message = (id, text, more = {}) => ({ id, role: 'user', content: text, timestamp: Date.now(), ...more });

test('原样重发：沿用那次的消息标识与回执；窗口重新加载后仍在', () => {
    const storage = memory();
    const first = createUnconfirmedSubmits({ storage });
    assert.equal(first.take(topic, message('m1', '在吗')), null, '没有待定的提交');
    first.note(topic, message('m1', '在吗'), unconfirmed);
    // 窗口重新加载：另一个实例读同一处存储
    const reloaded = createUnconfirmedSubmits({ storage });
    assert.deepEqual(reloaded.take(topic, message('m2', '在吗')), { id: 'm1', receipt });
    assert.equal(reloaded.take(topic, message('m3', '在吗')), null, '只用一次：这次重发有了明确的答复就不再留着');
});

test('重发又没等到答复：同一份回执接着留着', () => {
    const store = createUnconfirmedSubmits({ storage: memory() });
    store.note(topic, message('m1', '在吗'), unconfirmed);
    const again = store.take(topic, message('m2', '在吗'));
    store.note(topic, message(again.id, '在吗'), unconfirmed);
    assert.deepEqual(store.take(topic, message('m3', '在吗')), { id: 'm1', receipt });
});

test('改过的草稿是另一条消息；别的话题、清掉的草稿、过期的都不带回执', () => {
    let now = 1_000_000;
    const store = createUnconfirmedSubmits({ storage: memory(), now: () => now });
    const attached = more => message('m1', '看图', { attachments: [{ src: 'file:///a.png', name: 'a.png' }], ...more });
    store.note(topic, attached(), unconfirmed);
    assert.equal(store.take({ ...topic, topicId: 't2' }, attached()), null);
    assert.equal(store.take({ ...topic, ownerType: 'group' }, attached()), null);
    assert.equal(store.take(topic, message('m2', '看图')), null, '少了附件：不是那条');
    assert.equal(store.take(topic, attached()), null, '发过别的内容之后，那份草稿已经不在了');

    store.note(topic, attached(), unconfirmed);
    assert.deepEqual(store.take(topic, attached({ id: 'm9', timestamp: 5 })), { id: 'm1', receipt }, '标识与时间不算内容');

    store.note(topic, attached(), unconfirmed);
    store.forget(topic);
    assert.equal(store.take(topic, attached()), null, '草稿被清掉');

    store.note(topic, attached(), unconfirmed);
    now += 25 * 3600 * 1000;
    assert.equal(store.take(topic, attached()), null, '隔了一天');
});

test('有明确答复的提交不记；存储用不了时只是不记，不报错', () => {
    const store = createUnconfirmedSubmits({ storage: memory() });
    store.note(topic, message('m1', '在吗'), { success: true, id: 'e1' });
    store.note(topic, message('m1', '在吗'), { success: false, code: 'CONFLICT' });
    store.note(topic, message('m1', '在吗'), { success: false, code: 'SUBMIT_UNCONFIRMED' });
    assert.equal(store.take(topic, message('m2', '在吗')), null);
    const broken = createUnconfirmedSubmits({ storage: { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); }, removeItem() {} } });
    broken.note(topic, message('m1', '在吗'), unconfirmed);
    assert.equal(broken.take(topic, message('m2', '在吗')), null);
});
