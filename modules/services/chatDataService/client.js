'use strict';

const { TextDecoder } = require('node:util');

const DEFAULT_TIMEOUT_MS = 15_000;
// 话题被占住（归档、搬移，核心至多替它占 30 秒）时，这几种命令在核心里等着。这边要等得比它久：
// 先报了超时，那边随后照做，用户看到的就是“失败了却又发出去了”。
const HELD_CHAT_COMMANDS = new Set(['submit', 'import', 'history']);
const HELD_TIMEOUT_MS = 45_000;

class ChatDataServiceError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = 'ChatDataServiceError';
        this.code = options.code || 'CDS_ERROR';
        this.status = options.status || null;
        this.retryable = options.retryable === true;
        this.cause = options.cause;
    }
}

function hasJsonContent(line) {
    for (const byte of line) {
        if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) return true;
    }
    return false;
}

function parseNdjsonLine(line, decoder, label) {
    let text;
    try {
        text = decoder.decode(line);
    } catch (error) {
        throw new ChatDataServiceError(`VCP-CDS returned invalid UTF-8 in ${label}.`, {
            code: 'INVALID_RESPONSE',
            cause: error
        });
    }
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new ChatDataServiceError(`VCP-CDS returned invalid JSON in ${label}.`, {
            code: 'INVALID_RESPONSE',
            cause: error
        });
    }
}

async function* decodeNdjsonBody(body, { maxLineBytes }) {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let fragments = [];
    let lineBytes = 0;

    for await (const rawChunk of body) {
        const chunk = Buffer.isBuffer(rawChunk)
            ? rawChunk
            : rawChunk instanceof Uint8Array
                ? Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength)
                : Buffer.from(rawChunk);
        let start = 0;
        while (start < chunk.length) {
            const newline = chunk.indexOf(0x0a, start);
            if (newline === -1) break;
            const part = chunk.subarray(start, newline);
            if (lineBytes + part.length > maxLineBytes) {
                throw new ChatDataServiceError('VCP-CDS NDJSON frame exceeds line budget.', {
                    code: 'RESPONSE_TOO_LARGE'
                });
            }
            const length = lineBytes + part.length;
            const line = fragments.length
                ? Buffer.concat([...fragments, part], length)
                : part;
            fragments = [];
            lineBytes = 0;
            if (hasJsonContent(line)) {
                yield parseNdjsonLine(line, decoder, 'NDJSON frame');
            }
            start = newline + 1;
        }
        if (start < chunk.length) {
            const remainder = chunk.subarray(start);
            lineBytes += remainder.length;
            if (lineBytes > maxLineBytes) {
                throw new ChatDataServiceError('VCP-CDS NDJSON frame exceeds line budget.', {
                    code: 'RESPONSE_TOO_LARGE'
                });
            }
            // Copy only the bounded residual frame bytes. Retaining a subarray
            // must not pin an arbitrarily large transport chunk in memory.
            fragments.push(Buffer.from(remainder));
        }
    }

    if (lineBytes > 0) {
        const line = fragments.length === 1
            ? fragments[0]
            : Buffer.concat(fragments, lineBytes);
        if (hasJsonContent(line)) {
            yield parseNdjsonLine(line, decoder, 'trailing NDJSON frame');
        }
    }
}

class ChatDataServiceClient {
    constructor({ port, authToken, protocolVersion = 3, timeoutMs = DEFAULT_TIMEOUT_MS }) {
        if (!Number.isInteger(port) || port <= 0 || port > 65535) {
            throw new ChatDataServiceError('Invalid VCP-CDS port.', { code: 'INVALID_CONFIGURATION' });
        }
        if (!authToken || typeof authToken !== 'string') {
            throw new ChatDataServiceError('Missing VCP-CDS auth token.', { code: 'INVALID_CONFIGURATION' });
        }

        this.baseUrl = `http://127.0.0.1:${port}`;
        this.authToken = authToken;
        this.protocolVersion = protocolVersion;
        this.timeoutMs = timeoutMs;
    }

    async request(method, pathname, body, options = {}) {
        const controller = new AbortController();
        const timeoutMs = options.timeoutMs === null
            ? null
            : options.timeoutMs ?? this.timeoutMs;
        let didTimeout = false;
        const timeout = timeoutMs === null
            ? null
            : setTimeout(() => {
                didTimeout = true;
                controller.abort();
            }, timeoutMs);

        const abortFromCaller = () => controller.abort();
        if (options.signal) {
            if (options.signal.aborted) {
                clearTimeout(timeout);
                throw new ChatDataServiceError('VCP-CDS request was cancelled.', {
                    code: 'CANCELLED',
                    retryable: false
                });
            }
            options.signal.addEventListener('abort', abortFromCaller, { once: true });
        }

        try {
            const response = await fetch(`${this.baseUrl}${pathname}`, {
                method,
                headers: {
                    Accept: 'application/json',
                    Authorization: `Bearer ${this.authToken}`,
                    ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: controller.signal
            });

            const text = await response.text();
            let payload = null;
            if (text) {
                try {
                    payload = JSON.parse(text);
                } catch (error) {
                    throw new ChatDataServiceError('VCP-CDS returned invalid JSON.', {
                        code: 'INVALID_RESPONSE',
                        status: response.status,
                        retryable: response.status >= 500,
                        cause: error
                    });
                }
            }

            if (!response.ok) {
                const detail = payload?.error || {};
                throw new ChatDataServiceError(
                    detail.message || `VCP-CDS request failed with HTTP ${response.status}.`,
                    {
                        code: detail.code || 'HTTP_ERROR',
                        status: response.status,
                        retryable: detail.retryable === true || response.status >= 500
                    }
                );
            }
            return payload;
        } catch (error) {
            if (error instanceof ChatDataServiceError) throw error;
            if (error?.name === 'AbortError') {
                throw new ChatDataServiceError(
                    didTimeout ? 'VCP-CDS request timed out.' : 'VCP-CDS request was cancelled.',
                    {
                        code: didTimeout ? 'TIMEOUT' : 'CANCELLED',
                        retryable: didTimeout,
                        cause: error
                    }
                );
            }
            throw new ChatDataServiceError('Unable to connect to VCP-CDS.', {
                code: 'UNAVAILABLE',
                retryable: true,
                cause: error
            });
        } finally {
            clearTimeout(timeout);
            if (options.signal) {
                options.signal.removeEventListener('abort', abortFromCaller);
            }
        }
    }

    chat(command, body) {
        return this.request('POST', `/v1/chat/${command}`, body, HELD_CHAT_COMMANDS.has(command) ? { timeoutMs: HELD_TIMEOUT_MS } : {});
    }

    /** 整份运行态推给聊天核心（modules/services/chatCoreRuntime.js）。 */
    chatRuntime(state) {
        return this.chat('runtime', state);
    }

    /** 答复核心在事件流上发来的 materials 请求（modules/services/chatCoreMaterials.js）。图片帧可能很大，放宽等待。 */
    chatMaterials(answer) {
        return this.request('POST', '/v1/chat/materials', answer, { timeoutMs: 60_000 });
    }

    /** 聊天核心给主进程的事件流；连接断开即结束。 */
    async *chatHostFrames({ signal } = {}) {
        const response = await fetch(`${this.baseUrl}/v1/chat/host`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${this.authToken}`, 'Content-Type': 'application/json' },
            body: '{}',
            signal
        });
        if (!response.ok || !response.body) {
            throw new ChatDataServiceError(`VCP-CDS event stream failed with HTTP ${response.status}.`, {
                code: 'HTTP_ERROR', status: response.status
            });
        }
        let buffer = '';
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
            buffer += chunk;
            for (let end; (end = buffer.indexOf('\n\n')) >= 0;) {
                const event = buffer.slice(0, end);
                buffer = buffer.slice(end + 2);
                if (event.startsWith('data:')) yield JSON.parse(event.slice(5));
            }
        }
    }

    async *requestNdjson(method, pathname, body, options = {}) {
        const controller = new AbortController();
        const maxLineBytes = options.maxLineBytes ?? 32 * 1024 * 1024;
        const abortFromCaller = () => controller.abort();
        if (options.signal) {
            if (options.signal.aborted) {
                throw new ChatDataServiceError('VCP-CDS request was cancelled.', {
                    code: 'CANCELLED',
                    retryable: false
                });
            }
            options.signal.addEventListener('abort', abortFromCaller, { once: true });
        }

        try {
            const response = await fetch(`${this.baseUrl}${pathname}`, {
                method,
                headers: {
                    Accept: 'application/x-ndjson',
                    Authorization: `Bearer ${this.authToken}`,
                    ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: controller.signal
            });
            if (!response.ok) {
                const text = await response.text();
                let detail = null;
                try {
                    detail = text ? JSON.parse(text)?.error : null;
                } catch {}
                throw new ChatDataServiceError(
                    detail?.message || `VCP-CDS request failed with HTTP ${response.status}.`,
                    {
                        code: detail?.code || 'HTTP_ERROR',
                        status: response.status,
                        retryable: detail?.retryable === true || response.status >= 500
                    }
                );
            }
            if (!response.body) {
                throw new ChatDataServiceError('VCP-CDS returned an empty NDJSON body.', {
                    code: 'INVALID_RESPONSE'
                });
            }

            for await (const frame of decodeNdjsonBody(response.body, {
                maxLineBytes
            })) {
                yield frame;
            }
        } catch (error) {
            if (error instanceof ChatDataServiceError) throw error;
            if (error?.name === 'AbortError') {
                throw new ChatDataServiceError('VCP-CDS request was cancelled.', {
                    code: 'CANCELLED',
                    retryable: false,
                    cause: error
                });
            }
            throw new ChatDataServiceError('Unable to stream from VCP-CDS.', {
                code: 'UNAVAILABLE',
                retryable: true,
                cause: error
            });
        } finally {
            controller.abort();
            if (options.signal) {
                options.signal.removeEventListener('abort', abortFromCaller);
            }
        }
    }

    async health(options) {
        const response = await fetch(`${this.baseUrl}/v1/health`, {
            signal: options?.signal
        }).catch(error => {
            throw new ChatDataServiceError('Unable to connect to VCP-CDS.', {
                code: 'UNAVAILABLE',
                retryable: true,
                cause: error
            });
        });
        if (!response.ok) {
            throw new ChatDataServiceError(`VCP-CDS health check failed with HTTP ${response.status}.`, {
                code: 'HEALTH_CHECK_FAILED',
                status: response.status,
                retryable: true
            });
        }
        const health = await response.json();
        // 版本门禁已收敛到 READY 握手（lifecycle.js validateHandshake，
        // protocol+schema 双校验）；health() 只做连通性/形状验证，
        // 不再对同一进程毫秒级重复比较同一版本号。
        if (!health || typeof health !== 'object' || health.status !== 'ready') {
            throw new ChatDataServiceError('VCP-CDS health check returned an unexpected payload.', {
                code: 'HEALTH_CHECK_FAILED',
                retryable: true
            });
        }
        return health;
    }

    status(options) {
        return this.request('GET', '/v1/status', undefined, options);
    }

    reconcile(options) {
        return this.request('POST', '/v1/reconcile', {}, {
            timeoutMs: null,
            ...options
        });
    }

    rebuildSearchIndex(options) {
        return this.request('POST', '/v1/rebuild-search-index', {}, {
            timeoutMs: 300_000,
            ...options
        });
    }

    ingestHistoryPath(path, origin = 'electron', options) {
        return this.request('POST', '/v1/ingest/history-path', { path, origin }, options);
    }

    searchMessages(request, options) {
        return this.request('POST', '/v1/search/messages', request, options);
    }

    searchMemories(request, options) {
        return this.request('POST', '/v1/search/memories', request, options);
    }

    flush(options) {
        return this.request('POST', '/v1/flush', {}, options);
    }

    shutdown(options) {
        return this.request('POST', '/v1/shutdown', {}, {
            timeoutMs: 3_000,
            ...options
        });
    }
}

module.exports = {
    ChatDataServiceClient,
    ChatDataServiceError,
    DEFAULT_TIMEOUT_MS
};
