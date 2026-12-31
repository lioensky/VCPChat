'use strict';

const { ChatDataServiceClient, ChatDataServiceError } = require('./client');
const {
    ChatDataServiceLifecycle,
    PROTOCOL_VERSION
} = require('./lifecycle');

class ChatDataServiceFacade {
    constructor(options) {
        this.lifecycle = new ChatDataServiceLifecycle(options);
        this.logger = options?.logger || console;
    }

    /**
     * 等服务就绪并返回客户端；没能就绪时返回 null（原因在 lastStartError 与 state 里）。
     * 重启由 lifecycle 自己按退避安排，这里不会另起进程。
     */
    async start() {
        try {
            return await this.lifecycle.start();
        } catch (error) {
            this.logger.error?.('[VCP-CDS] 聊天核心未能启动:', error?.message || error);
            return null;
        }
    }

    /** 现状：{ status, code, message, attempt, retryAt }。 */
    get state() {
        return this.lifecycle.state;
    }

    /** 用户排除故障后重试。 */
    async retry() {
        try {
            return await this.lifecycle.retry();
        } catch {
            return null;
        }
    }

    get client() {
        return this.lifecycle.client;
    }

    get isAvailable() {
        return this.lifecycle.isReady;
    }

    get lastStartError() {
        return this.lifecycle.lastStartError;
    }

    async withClient(operation, fallback = null) {
        const client = this.client;
        if (!client) return fallback;
        try {
            return await operation(client);
        } catch (error) {
            this.logger.warn?.('[VCP-CDS] operation failed:', error);
            return fallback;
        }
    }

    searchMemories(request) {
        return this.withClient(client => client.searchMemories(request), {
            windows: [],
            formattedResult: '',
            degraded: true
        });
    }

    stop() {
        return this.lifecycle.stop();
    }
}

module.exports = {
    ChatDataServiceFacade,
    ChatDataServiceLifecycle,
    ChatDataServiceClient,
    ChatDataServiceError,
    PROTOCOL_VERSION
};
