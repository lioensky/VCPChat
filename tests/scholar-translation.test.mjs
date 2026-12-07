import test from 'node:test';
import assert from 'node:assert/strict';
import { createTranslation } from '../modules/scholar/translate.js';
import { translateTexSource } from '../modules/scholar/pandoc.js';

test('academic requests use all three V Translation models and the common extra requirements field', async () => {
    let quality = 'fast';
    const models = { fast: 'f', balanced: 'b', quality: 'q' };
    const requests = [];
    const translate = createTranslation({ getQuality: () => quality,
        getSettings: () => ({ vcpServerUrl: 'https://vcp.example', vcpApiKey: 'test' }), getTranslatorSettings: () => ({ models }),
        fetcher: async (url, init) => {
            assert.equal(url, 'https://vcp.example/v1/chat/completions');
            requests.push(JSON.parse(init.body));
            return Response.json({ choices: [{ message: { content: '译文' } }] });
        } });
    for (const tier of Object.keys(models)) {
        quality = tier;
        assert.deepEqual(await translate({ text: 'Block', language: 'zh-CN', profile: 'tex' }), { text: '译文', model: models[tier], quality: tier });
    }
    assert.deepEqual(requests.map(row => row.model), ['f', 'b', 'q']);
    for (const { messages } of requests) {
        assert.match(messages[0].content, /额外要求：.*LaTeX/s);
        assert.deepEqual(messages[1], { role: 'user', content: 'Block' });
    }
});

test('TeX translation restores formula and citation exactly, rejects reordered slots and new commands', async () => {
    const input = Buffer.from(String.raw`\documentclass{article}
\begin{document}
\section{Original}

The formula $x_{1}$ is cited in \cite{paper}.
\end{document}`);
    const output = await translateTexSource(input, async ({ text, profile }) => {
        assert.equal(profile, 'tex');
        assert.doesNotMatch(text, /x_\{1\}|\\cite/);
        return { text: text.replace('The formula', '公式'), model: 'q', quality: 'quality' };
    }, 'zh-CN');
    assert.equal(output.tex, input.toString().replace('The formula', '公式'));
    assert.deepEqual(output.qualities, ['quality']);
    await assert.rejects(translateTexSource(input, async ({ text }) => {
        const slots = text.match(/KEEP_[a-f0-9]+_\d+_END/g);
        return { text: `公式 ${slots[1]} ${slots[0]}` };
    }, 'zh-CN'), /源码结构或占位符/);
    await assert.rejects(translateTexSource(input, async ({ text }) => ({ text: text + '\\textbf{new}' }), 'zh-CN'), /源码结构或占位符/);
});