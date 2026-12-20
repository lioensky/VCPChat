'use strict';

const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');

const PROVIDER_DEFAULTS = Object.freeze({
    typesafe: Object.freeze({
        url: 'https://api.typesafe.ai/v1/systemone',
        model: 'jev-latest'
    }),
    openrouter: Object.freeze({
        url: 'https://openrouter.ai/api/alpha/decisions',
        model: '~typesafe/jev-latest'
    })
});

const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504, 529]);
const QUESTION_TYPES = new Set(['noul', 'choice', 'score']);

function isDecisionModel(model) {
    return /^gemini-decision(?:-|$)/i.test(model.split('/').pop());
}

function parsePositiveInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.min(parsed, max);
}

function parseNonNegativeInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return Math.min(parsed, max);
}

function parseApiKeys(value) {
    return String(value || '')
        .split(/[,，|]/)
        .map(key => key.trim())
        .filter(Boolean);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

class JevClientError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = 'JevClientError';
        this.code = options.code || 'JEV_REQUEST_FAILED';
        this.status = options.status ?? null;
        this.retryable = options.retryable === true;
        this.provider = options.provider || null;
        this.cause = options.cause;
    }
}

class JevClient {
    constructor(options = {}) {
        this.options = { ...options };
        this.proxyAgents = new Map();
        this.apiKeyCursors = new Map();
    }

    _resolveConfig(overrides = {}) {
        const provider = String(
            overrides.provider
            || this.options.provider
            || process.env.JEV_PROVIDER
            || 'typesafe'
        ).trim().toLowerCase();
        const defaults = PROVIDER_DEFAULTS[provider] || PROVIDER_DEFAULTS.typesafe;
        const apiKeys = parseApiKeys(
            overrides.apiKey
            || this.options.apiKey
            || process.env.JEV_API_KEY
            || ''
        );
        const model = String(
            overrides.model
            || this.options.model
            || process.env.JEV_MODEL
            || defaults.model
        ).trim();
        const decision = isDecisionModel(model);
        const url = String(decision
            ? (overrides.url ?? this.options.url ?? process.env.JEV_API_URL ?? '')
            : (overrides.url || this.options.url || process.env.JEV_API_URL || defaults.url)
        ).trim();
        const timeoutMs = parsePositiveInteger(
            overrides.timeoutMs
            ?? this.options.timeoutMs
            ?? process.env.JEV_TIMEOUT_MS,
            30000,
            300000
        );
        const maxRetries = parseNonNegativeInteger(
            overrides.maxRetries
            ?? this.options.maxRetries
            ?? process.env.JEV_MAX_RETRIES,
            2,
            10
        );
        const retryBaseDelayMs = parsePositiveInteger(
            overrides.retryBaseDelayMs
            ?? this.options.retryBaseDelayMs
            ?? process.env.JEV_RETRY_BASE_DELAY_MS,
            500,
            30000
        );

        const proxyUrl = String(
            overrides.proxyUrl
            || this.options.proxyUrl
            || process.env.JEV_PROXY_URL
            || ''
        ).trim();

        return {
            provider,
            url,
            apiKeys,
            model,
            decision,
            timeoutMs,
            maxRetries,
            retryBaseDelayMs,
            proxyUrl,
            referer: String(
                overrides.referer
                || this.options.referer
                || process.env.JEV_HTTP_REFERER
                || ''
            ).trim(),
            title: String(
                overrides.title
                || this.options.title
                || process.env.JEV_APP_TITLE
                || 'VCPToolBox'
            ).trim()
        };
    }

    _selectApiKey(apiKeys) {
        if (!apiKeys.length) return '';

        // 每个 Key 池独立轮询；选择操作发生在首个异步点之前，并发调用不会取得同一游标。
        const poolId = JSON.stringify(apiKeys);
        const cursor = this.apiKeyCursors.get(poolId) || 0;
        this.apiKeyCursors.set(poolId, (cursor + 1) % apiKeys.length);
        return apiKeys[cursor % apiKeys.length];
    }

    _validateState(state) {
        if (state === undefined || state === null) {
            throw new JevClientError('Jev state 不能为空。', {
                code: 'JEV_INVALID_STATE'
            });
        }
        if (
            typeof state !== 'string'
            && typeof state !== 'object'
        ) {
            throw new JevClientError('Jev state 必须是字符串、对象或数组。', {
                code: 'JEV_INVALID_STATE'
            });
        }
    }

    _validateQuestions(questions) {
        if (
            !questions
            || typeof questions !== 'object'
            || Array.isArray(questions)
            || Object.keys(questions).length === 0
        ) {
            throw new JevClientError('Jev questions 必须是非空对象。', {
                code: 'JEV_INVALID_QUESTIONS'
            });
        }

        for (const [key, question] of Object.entries(questions)) {
            if (
                !question
                || typeof question !== 'object'
                || Array.isArray(question)
            ) {
                throw new JevClientError(`Jev 问题 "${key}" 必须是对象。`, {
                    code: 'JEV_INVALID_QUESTION'
                });
            }

            const type = String(question.type || '').toLowerCase();
            if (!QUESTION_TYPES.has(type)) {
                throw new JevClientError(
                    `Jev 问题 "${key}" 的 type 必须是 noul、choice 或 score。`,
                    { code: 'JEV_INVALID_QUESTION_TYPE' }
                );
            }
            if (
                typeof question.instructions !== 'string'
                || !question.instructions.trim()
            ) {
                throw new JevClientError(
                    `Jev 问题 "${key}" 缺少非空 instructions。`,
                    { code: 'JEV_INVALID_INSTRUCTIONS' }
                );
            }

            if (type === 'choice') {
                const criteria = question.criteria;
                const optionCount = criteria
                    && typeof criteria === 'object'
                    && !Array.isArray(criteria)
                    ? Object.keys(criteria).length
                    : 0;
                if (optionCount < 2 || optionCount > 255) {
                    throw new JevClientError(
                        `Jev Choice 问题 "${key}" 必须包含 2~255 个 criteria 选项。`,
                        { code: 'JEV_INVALID_CHOICE_CRITERIA' }
                    );
                }
            }

            if (
                type === 'score'
                && (
                    !Array.isArray(question.criteria)
                    || question.criteria.length < 2
                )
            ) {
                throw new JevClientError(
                    `Jev Score 问题 "${key}" 至少需要 2 个有序 criteria 等级。`,
                    { code: 'JEV_INVALID_SCORE_CRITERIA' }
                );
            }
        }
    }

    _getProxyAgent(proxyUrl) {
        if (!proxyUrl) return null;
        if (this.proxyAgents.has(proxyUrl)) {
            return this.proxyAgents.get(proxyUrl);
        }

        let parsedProxyUrl;
        try {
            parsedProxyUrl = new URL(proxyUrl);
        } catch (error) {
            throw new JevClientError(
                'JEV_PROXY_URL 不是有效 URL，请使用例如 http://127.0.0.1:7890。',
                {
                    code: 'JEV_INVALID_PROXY_URL',
                    cause: error
                }
            );
        }
        if (!['http:', 'https:'].includes(parsedProxyUrl.protocol)) {
            throw new JevClientError(
                'JEV_PROXY_URL 仅支持 http:// 或 https:// 代理。',
                { code: 'JEV_UNSUPPORTED_PROXY_PROTOCOL' }
            );
        }

        try {
            const agent = new HttpsProxyAgent(proxyUrl);
            this.proxyAgents.set(proxyUrl, agent);
            return agent;
        } catch (error) {
            throw new JevClientError(
                `无法创建 Jev HTTPS 代理 Agent: ${error.message}`,
                {
                    code: 'JEV_PROXY_AGENT_ERROR',
                    cause: error
                }
            );
        }
    }

    _contextHeaders(state, questions, config, body) {
        // Same lightweight weights as context compaction; not a tokenizer count
        // or a guarantee of the provider's actual budget.
        const count = value => {
            let cost = 0;
            for (const character of JSON.stringify(value)) {
                cost += character.codePointAt(0) > 127 ? 1 : 0.3;
            }
            return Math.ceil(cost);
        };
        if (config.decision) {
            // JPEG bytes are not text tokens. Reserve image headroom and bound transport separately.
            const visual = Array.isArray(body.input) && body.input[1]?.type === 'image';
            const over = visual ? body.input[1].data.length > 4194304 || count({...body, input: body.input[0]}) > 230000 : count(body) > 240000;
            if (over) {
                throw new JevClientError('Decision 上下文估算超过 240000 tokens，已取消请求。', {
                    code: 'JEV_CONTEXT_TOO_LARGE',
                    provider: config.provider
                });
            }
            return {};
        }
        const total = count({ state, questions });
        let largest = 0;
        for (const [key, question] of Object.entries(questions)) {
            largest = Math.max(largest, count({ state, questions: { [key]: question } }));
        }
        if (total > 240000 || largest > 240000) {
            throw new JevClientError('Jev 上下文估算超过 240000 tokens，已取消请求。', {
                code: 'JEV_CONTEXT_TOO_LARGE',
                provider: config.provider
            });
        }
        if (largest <= 32000 && total <= 64000) return {};
        if (config.provider !== 'typesafe') {
            throw new JevClientError('当前 Jev provider 未声明支持 TypeSafe 实验长上下文。', {
                code: 'JEV_LONG_CONTEXT_UNSUPPORTED',
                provider: config.provider
            });
        }
        return { 'TypeSafe-Danger-Zone-Long-Context': 'true' };
    }

    _buildHeaders(config, apiKey, extraHeaders = {}) {
        const headers = {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
        };
        if (!config.decision && config.provider === 'openrouter') {
            if (config.referer) headers['HTTP-Referer'] = config.referer;
            if (config.title) headers['X-OpenRouter-Title'] = config.title;
        }
        return { ...headers, ...extraHeaders };
    }

    _createRequestError(error, config) {
        const status = error?.response?.status ?? null;
        const responseData = error?.response?.data;
        const responseSummary = typeof responseData === 'string'
            ? responseData.substring(0, 1000)
            : responseData
                ? JSON.stringify(responseData).substring(0, 1000)
                : '';
        const retryable = RETRYABLE_STATUS_CODES.has(status)
            || error?.code === 'ECONNABORTED'
            || error?.code === 'ETIMEDOUT'
            || (!error?.response && !!error?.request);

        let message = `Jev 请求失败`;
        if (status) message += ` (HTTP ${status})`;
        if (responseSummary) message += `: ${responseSummary}`;
        else if (error?.message) message += `: ${error.message}`;

        return new JevClientError(message, {
            code: status ? `JEV_HTTP_${status}` : 'JEV_NETWORK_ERROR',
            status,
            retryable,
            provider: config.provider,
            cause: error
        });
    }

    isConfigured(overrides = {}) {
        const config = this._resolveConfig(overrides);
        return Boolean(config.url && config.apiKeys.length && config.model);
    }

    getStatus(overrides = {}) {
        const config = this._resolveConfig(overrides);
        return Object.freeze({
            configured: Boolean(config.url && config.apiKeys.length && config.model),
            provider: config.provider,
            url: config.url,
            model: config.model,
            timeoutMs: config.timeoutMs,
            maxRetries: config.maxRetries,
            proxyEnabled: Boolean(config.proxyUrl)
        });
    }

    async decide(state, questions, options = {}) {
        this._validateState(state);
        this._validateQuestions(questions);

        const config = this._resolveConfig(options);
        if (!config.url || !config.apiKeys.length || !config.model) {
            throw new JevClientError(
                config.decision
                    ? 'Gemini Decision 尚未配置，请填写完整 API URL 和 API Key。'
                    : 'Jev 尚未配置，请设置一个或多个 JEV_API_KEY，并按需设置 JEV_PROVIDER、JEV_API_URL 与 JEV_MODEL。',
                {
                    code: 'JEV_NOT_CONFIGURED',
                    provider: config.provider
                }
            );
        }

        // Share one image across questions and retries without counting Base64 as text.
        let assets;
        if (options.screenImage && !config.decision) {
            const raw = options.screenImage;
            if (typeof raw !== 'string' || raw.length > 4194304) throw new Error('Invalid or oversized Jev screenshot');
            const bytes = Buffer.from(raw.replace(/^data:image\/(?:png|jpe?g);base64,/i, ''), 'base64');
            const image = require('sharp')(bytes, { limitInputPixels: 32000000 });
            const meta = await image.metadata();
            if (!['jpeg', 'png'].includes(meta.format) || (meta.pages || 1) > 1) throw new Error('Jev requires a static PNG or JPEG');
            let data = bytes;
            if (Math.max(meta.width, meta.height) > 1568 || meta.orientation || meta.isProgressive || meta.depth !== 'uchar') {
                image.rotate().resize(1568, 1568, { fit: 'inside', withoutEnlargement: true });
                data = await (meta.format === 'png' ? image.png() : image.jpeg({ quality: 90, progressive: false })).toBuffer();
            }
            if (data.length > 3145728) throw new Error('Oversized Jev screenshot');
            const key = `img_${require('node:crypto').randomUUID()}`;
            assets = { [key]: { type: 'image', format: meta.format, data_base64: data.toString('base64') } };
            const context = typeof state === 'object' && state !== null && !Array.isArray(state) ? state : { context: state };
            let field = 'photo';
            while (Object.hasOwn(context, field)) field = '_' + field;
            state = { ...context, [field]: key };
        }
        const body = config.decision
            ? { model: config.model, input: options.screenImage ? [
                { type: 'text', text: JSON.stringify(state) },
                { type: 'image', mime_type: 'image/jpeg', data: options.screenImage }
            ] : typeof state === 'string' ? state : JSON.stringify(state), questions }
            : { model: config.model, state, questions, ...(assets ? { assets } : {}) };
        // 一次 decide（包括其全部重试）固定使用同一个 Key。
        const apiKey = this._selectApiKey(config.apiKeys);
        const headers = this._buildHeaders(config, apiKey, {
            ...options.headers,
            ...this._contextHeaders(state, questions, config, body),
            ...(assets ? { 'TypeSafe-Danger-Zone-Images': 'true' } : {})
        });
        const proxyAgent = this._getProxyAgent(config.proxyUrl);
        let lastError = null;

        for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
            try {
                const response = await axios.post(config.url, body, {
                    headers,
                    timeout: config.timeoutMs,
                    maxRedirects: 0,
                    signal: options.signal,
                    ...(proxyAgent ? {
                        httpsAgent: proxyAgent,
                        // 禁止 Axios 再读取环境代理或执行二次代理解析。
                        proxy: false
                    } : {})
                });
                if (
                    !response.data
                    || typeof response.data !== 'object'
                    || !response.data.answers
                    || typeof response.data.answers !== 'object'
                ) {
                    throw new JevClientError('Jev 返回了无效响应：缺少 answers 对象。', {
                        code: 'JEV_INVALID_RESPONSE',
                        provider: config.provider
                    });
                }
                return response.data;
            } catch (error) {
                lastError = error instanceof JevClientError
                    ? error
                    : this._createRequestError(error, config);
                if (
                    !lastError.retryable
                    || attempt >= config.maxRetries
                    || options.signal?.aborted
                ) {
                    throw lastError;
                }

                const retryAfterSeconds = Number.parseFloat(
                    error?.response?.headers?.['retry-after']
                );
                const retryDelayMs = Number.isFinite(retryAfterSeconds)
                    ? Math.max(0, retryAfterSeconds * 1000)
                    : config.retryBaseDelayMs * (2 ** attempt);
                await sleep(retryDelayMs);
            }
        }

        throw lastError || new JevClientError('Jev 请求失败。', {
            provider: config.provider
        });
    }
}

const jevClient = new JevClient();

module.exports = jevClient;
module.exports.JevClient = JevClient;
module.exports.JevClientError = JevClientError;
module.exports.parseApiKeys = parseApiKeys;
module.exports.isDecisionModel = isDecisionModel;