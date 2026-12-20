'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const {
    JevClient,
    parseApiKeys
} = require('../modules/services/jevClient');

const QUESTIONS = Object.freeze({
    accepted: Object.freeze({
        type: 'noul',
        instructions: 'Is accepted?'
    })
});

function successResponse() {
    return {
        data: {
            answers: {
                accepted: {
                    type: 'noul',
                    noul: 0.9
                }
            }
        }
    };
}

test('parseApiKeys 支持英文逗号、中文逗号和竖线并忽略空项', () => {
    assert.deepEqual(
        parseApiKeys(' key-a, key-b，key-c | key-d || ，, '),
        ['key-a', 'key-b', 'key-c', 'key-d']
    );
    assert.deepEqual(parseApiKeys(' single-key '), ['single-key']);
    assert.deepEqual(parseApiKeys(' ,，|| '), []);
    assert.deepEqual(parseApiKeys(null), []);
});

test('单 Key 配置保持兼容', async t => {
    const originalPost = axios.post;
    t.after(() => {
        axios.post = originalPost;
    });

    const authorizations = [];
    axios.post = async (_url, _body, requestConfig) => {
        authorizations.push(requestConfig.headers.Authorization);
        return successResponse();
    };

    const client = new JevClient({
        apiKey: 'single-key',
        maxRetries: 0
    });

    await client.decide('state-1', QUESTIONS);
    await client.decide('state-2', QUESTIONS);

    assert.deepEqual(authorizations, [
        'Bearer single-key',
        'Bearer single-key'
    ]);
});

test('并发调用按 Key 池顺序进行简单轮询', async t => {
    const originalPost = axios.post;
    t.after(() => {
        axios.post = originalPost;
    });

    const authorizations = [];
    axios.post = async (_url, _body, requestConfig) => {
        authorizations.push(requestConfig.headers.Authorization);
        await new Promise(resolve => setImmediate(resolve));
        return successResponse();
    };

    const client = new JevClient({
        apiKey: 'key-a,key-b，key-c|key-d',
        maxRetries: 0
    });

    await Promise.all([
        client.decide('state-1', QUESTIONS),
        client.decide('state-2', QUESTIONS),
        client.decide('state-3', QUESTIONS),
        client.decide('state-4', QUESTIONS),
        client.decide('state-5', QUESTIONS)
    ]);

    assert.deepEqual(authorizations, [
        'Bearer key-a',
        'Bearer key-b',
        'Bearer key-c',
        'Bearer key-d',
        'Bearer key-a'
    ]);
});

test('同一次 decide 的重试固定使用首次选中的 Key', async t => {
    const originalPost = axios.post;
    t.after(() => {
        axios.post = originalPost;
    });

    const authorizations = [];
    let requestCount = 0;
    axios.post = async (_url, _body, requestConfig) => {
        authorizations.push(requestConfig.headers.Authorization);
        requestCount += 1;
        if (requestCount === 1) {
            const error = new Error('rate limited');
            error.response = {
                status: 429,
                data: 'rate limited',
                headers: { 'retry-after': '0' }
            };
            throw error;
        }
        return successResponse();
    };

    const client = new JevClient({
        apiKey: 'key-a|key-b',
        maxRetries: 1
    });

    await client.decide('state-1', QUESTIONS);
    await client.decide('state-2', QUESTIONS);

    assert.deepEqual(authorizations, [
        'Bearer key-a',
        'Bearer key-a',
        'Bearer key-b'
    ]);
});

test('仅含分隔符和空白的 Key 配置视为未配置', () => {
    const client = new JevClient({
        apiKey: ' ,，|| ',
        model: 'jev-latest'
    });

    assert.equal(client.isConfigured(), false);
    assert.equal(client.getStatus().configured, false);
});


test('模型而非端点决定 Jev / Decision 请求格式', async t => {
    const url = 'https://example.test/custom/decisions?fixture=1';
    const state = { text: 'hello' };
    const response = successResponse();
    const post = t.mock.method(axios, 'post', async () => response);
    const client = new JevClient({ url, apiKey: 'fixture', provider: 'openrouter', maxRetries: 0 });
    assert.strictEqual(await client.decide(state, QUESTIONS, { model: '~typesafe/jev-latest' }), response.data);
    const longText = '字'.repeat(33000);
    assert.strictEqual(await client.decide(longText, QUESTIONS, { model: 'gemini-decision-2' }), response.data);
    await client.decide(state, QUESTIONS, { model: 'google/gemini-decision-1' });
    const [[jevUrl, jevBody], [decisionUrl, decisionBody, decisionRequest], [, objectBody]] =
        post.mock.calls.map(call => call.arguments);
    assert.equal(jevUrl, url);
    assert.equal(decisionUrl, url);
    assert.deepEqual(jevBody, { model: '~typesafe/jev-latest', state, questions: QUESTIONS });
    assert.deepEqual(decisionBody, { model: 'gemini-decision-2', input: longText, questions: QUESTIONS });
    assert.equal(objectBody.input, JSON.stringify(state));
    assert.deepEqual(decisionRequest.headers, { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' });
    const screenImage = 'a'.repeat(900000);
    await client.decide(state, QUESTIONS, {model:'gemini-decision-2', screenImage});
    const blocks = post.mock.calls[3].arguments[1].input;
    assert.deepEqual(blocks[0], {type:'text',text:JSON.stringify(state)});
    assert.deepEqual(blocks[1], {type:'image',mime_type:'image/jpeg',data:screenImage});
});

test('Jev screenshot: one shared asset, scoped headers and bounded dimensions', async t => {
    const sharp = require('sharp');
    const screenImage = (await sharp({create:{width:1920,height:1080,channels:3,background:'red'}}).jpeg({progressive:true}).toBuffer()).toString('base64');
    const post = t.mock.method(axios, 'post', async () => successResponse());
    const client = new JevClient({provider:'typesafe',url:'https://example.invalid',apiKey:'fixture',maxRetries:0});
    const state = Object.freeze({text:'字'.repeat(33000)});
    await client.decide(state, QUESTIONS, {screenImage,model:'jev-latest'});
    const [,body,{headers}] = post.mock.calls[0].arguments;
    assert.equal(headers['TypeSafe-Danger-Zone-Images'], 'true');
    assert.equal(headers['TypeSafe-Danger-Zone-Long-Context'], 'true');
    assert.deepEqual(Object.keys(body.assets), [body.state.photo]);
    assert.match(body.state.photo, /^img_/);
    assert.equal(JSON.stringify([body.state, body.questions]).split(body.state.photo).length, 2);
    const meta = await sharp(Buffer.from(body.assets[body.state.photo].data_base64,'base64')).metadata();
    assert.equal(meta.width,1568);
    assert.equal(meta.isProgressive,false);
    await client.decide('text', QUESTIONS, {model:'jev-latest'});
    await client.decide('text', QUESTIONS, {model:'gemini-decision-2',screenImage});
    for (const {arguments:[,payload,request]} of post.mock.calls.slice(1)) {
        assert.equal(payload.assets,undefined);
        assert.equal(request.headers['TypeSafe-Danger-Zone-Images'],undefined);
    }
});