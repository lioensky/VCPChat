'use strict';
// 一次性的模型请求：调用方自带消息，非流式，返回回复正文。
// 不是聊天：没有话题、历史、排队和流通道，也不触发聊天挂钩（桌宠、调用轨迹、心情）。
// 请求体的加工与聊天共用 modules/chat/chatRequestBody.js，所以设置里的净化、音乐信息等同样生效。
const { randomUUID } = require('crypto');
const { vcpChatUrl, vcpServerEndpoint } = require('../utils/vcpServerRoutes');
const { describeChatRequestError, readChatHttpError, chatResponseError } = require('../chatRequestError');
const { normalizeRequestMessages, buildChatRequestBody } = require('../chat/chatRequestBody');

const INTERRUPT_TIMEOUT_MS = 5000;

function replyText(response) {
    if (!Array.isArray(response?.choices)) throw new Error('服务端未返回有效回复');
    const content = response.choices[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('');
}

function createVcpComplete({
    readSettings,
    getMusicState = null,
    appDataRoot = null,
    fetch: request = (...args) => fetch(...args),
} = {}) {
    if (typeof readSettings !== 'function') throw new Error('vcpComplete requires readSettings');

    async function transport(settings) {
        const resolved = settings || await readSettings() || {};
        if (!resolved.vcpServerUrl) throw new Error('请先配置 VCP 服务器 URL。');
        return resolved;
    }
    const headers = settings => ({ 'Content-Type': 'application/json', 'Authorization': `Bearer ${settings.vcpApiKey}` });

    /**
     * 发一次请求并返回回复正文。失败（网络、HTTP、服务端报错、无有效回复）一律抛错；
     * signal 中止时抛出 fetch 的 AbortError。
     * context 只用于请求体里的 requestContext（让后端知道是哪个 Agent 在调用工具）和原生函数调用开关。
     */
    async function complete({ messages, model, modelConfig = {}, requestId = `complete_${randomUUID()}`, context = null, signal, settings } = {}) {
        if (!Array.isArray(messages) || !messages.length) throw new Error('一次性请求需要 messages');
        signal?.throwIfAborted();
        const resolved = await transport(settings);
        const config = { ...modelConfig, ...(model ? { model } : {}), stream: false };
        if (!config.model) throw new Error('一次性请求需要 model');
        const { body } = await buildChatRequestBody({
            messages: normalizeRequestMessages(messages), modelConfig: config, requestId, context,
            settings: resolved, getMusicState, appDataRoot,
        });
        signal?.throwIfAborted();
        const response = await request(vcpChatUrl(resolved.vcpServerUrl, resolved.enableVcpToolInjection), {
            method: 'POST', headers: headers(resolved), body: JSON.stringify(body), signal,
        });
        if (!response.ok) {
            const failure = await readChatHttpError(response);
            throw Object.assign(new Error(failure.error), { status: failure.status });
        }
        const payload = await response.json();
        const refused = chatResponseError(payload);
        if (refused) throw refused;
        return replyText(payload);
    }

    /** 请后端中止同一 requestId 的请求；返回后端是否接受。本地连接由调用方的 signal 关闭。 */
    async function interrupt(requestId, { settings } = {}) {
        try {
            const resolved = await transport(settings);
            const response = await request(vcpServerEndpoint(resolved.vcpServerUrl, 'interrupt'), {
                method: 'POST', headers: headers(resolved), body: JSON.stringify({ requestId }),
                // 服务卡住时中止请求本身也会挂住；超时按未接受处理
                signal: AbortSignal.timeout(INTERRUPT_TIMEOUT_MS),
            });
            if (!response.ok) {
                console.error('[vcpComplete - interrupt]', (await readChatHttpError(response)).error);
                return false;
            }
            return !chatResponseError(await response.json());
        } catch (error) {
            console.error('[vcpComplete - interrupt]', describeChatRequestError(error, undefined, '中止请求失败').error);
            return false;
        }
    }

    return Object.freeze({ complete, interrupt });
}

module.exports = { createVcpComplete, replyText };
