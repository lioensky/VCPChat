import test from 'node:test';
import assert from 'node:assert/strict';
import { equalHistoryJson } from '../modules/chat/historyJsonEquality.js';

test('cloned attachment payloads are equal without depending on property insertion order', () => {
    const data = { imageFrames: ['a'.repeat(1024 * 1024), 'second'], extractedText: 'text' };
    const left = [{ name: 'book.pdf', _fileManagerData: data }];
    const right = structuredClone(left);
    right[0] = { _fileManagerData: right[0]._fileManagerData, name: 'book.pdf' };
    assert.equal(equalHistoryJson(left, right), true);
    right[0]._fileManagerData.imageFrames[0] = 'a'.repeat(1024 * 1024 - 1) + 'b';
    assert.equal(equalHistoryJson(left, right), false);
    right[0]._fileManagerData = structuredClone(data);
    assert.equal(equalHistoryJson(left, right), true);
    right[0].hiddenInContext = true;
    assert.equal(equalHistoryJson(left, right), false);
});

test('message part order, shape, deletions and text edits are significant', () => {
    const a = { type: 'text', text: 'a' };
    const b = { type: 'text', text: 'b' };
    assert.equal(equalHistoryJson([a, b], [b, a]), false);
    assert.equal(equalHistoryJson([a, b], [a]), false);
    assert.equal(equalHistoryJson([a], { 0: a }), false);
    assert.equal(equalHistoryJson(null, []), false);
    assert.equal(equalHistoryJson('a', 'b'), false);
    assert.equal(equalHistoryJson({ a: 1 }, { b: 1 }), false);
});
