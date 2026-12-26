'use strict';

// 单聊话题的自动命名：回复完成后，仍是默认名且已有两轮对话的话题请模型起一个标题。
// 在主进程里做（由聊天核心的结束帧触发），不需要窗口。存的时候只在标题仍是默认名时才写，
// 所以重复触发没有副作用；失败的按话题记次数，避免每条回复都去试。
const { boundBubbleText, isUntitled } = require('../shared/topicTitleInput');
const { isContextCheckpoint } = require('../shared/topicUnread');

const MIN_MESSAGES = 4;
const MAX_FAILURES = 3;
const RETRY_COOLDOWN_MS = 60000;
const TITLE_CODE_POINTS = 12;

function* attachmentExtras(attachments) {
    if (!Array.isArray(attachments)) return;
    for (const attachment of attachments) {
        const file = attachment?._fileManagerData;
        const text = file?.extractedText || attachment?.extractedText;
        const name = file?.name || attachment?.name;
        if (typeof text === 'string' && text) {
            yield `\n\n[附加文件: ${typeof name === 'string' && name ? name : '未知文件'}]\n${text}`;
        } else if (typeof name === 'string' && name) {
            yield `\n\n[附加文件: ${name}]`;
        }
    }
}

/** 最近四条对话，按“说话人: 正文”排成给模型看的素材。 */
function buildSummaryContent(messages, agentName, userName) {
    return messages.slice(-MIN_MESSAGES).map(message => {
        const text = boundBubbleText(message.content, attachmentExtras(message.attachments));
        return `${message.role === 'user' ? (userName || '用户') : agentName}: ${text}`;
    }).join('\n');
}

/** 模型的原始回答清成标题：去思考块，取首个非空行，去编号、前缀与标点，至多 12 个字符。无效时为 null。 */
function cleanTitle(raw) {
    if (typeof raw !== 'string') return null;
    const firstLine = raw
        .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
        .replace(/<think\b[^>]*>[\s\S]*$/gi, '')
        .split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
    if (!firstLine || isUntitled(firstLine, 'agent')) return null;
    const stripped = firstLine
        .replace(/^\s*(?:\d+|[①②③④⑤⑥⑦⑧⑨⑩一二三四五六七八九十]+)\s*[\.\uff0e、:：\)\）]\s*/, '')
        .replace(/^(?:话题|标题|总结|Topic|Title|Summary)\s*[:：\-]\s*/i, '')
        .trim();
    if (!stripped || isUntitled(stripped, 'agent')) return null;
    // 留下各种文字与数字，去掉标点和空白；按码点截断，不切开代理对。
    const title = Array.from(stripped.replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ''))
        .slice(0, TITLE_CODE_POINTS).join('');
    return title && !isUntitled(title, 'agent') ? title : null;
}

/**
 * @param {object} deps
 * @param {(agentId: string, topicId: string) => Promise<Array>} deps.readHistory
 * @param {(agentId: string) => Promise<object>} deps.readAgentConfig
 * @param {() => Promise<object>} deps.readSettings
 * @param {(content: string, settings: object, trace: object) => Promise<string|null>} deps.generate 请模型起标题，返回原始回答
 * @param {(agentId: string, topicId: string, title: string, options: object) => Promise<object>} deps.saveTitle
 */
function createTopicAutoTitle({
    readHistory, readAgentConfig, readSettings, generate, saveTitle,
    now = Date.now, logger = console, caseInsensitiveIds = process.platform === 'win32',
}) {
    const inFlight = new Set();
    const retries = new Map(); // 话题 -> { failures, lastCount, lastAt }

    async function attempt({ agentId, topicId } = {}) {
        if (!agentId || !topicId || /^sidechat_/.test(String(topicId))) return { titled: false };
        const key = `${caseInsensitiveIds ? String(agentId).toLowerCase() : agentId}:${topicId}`;
        if (inFlight.has(key)) return { titled: false };
        inFlight.add(key);

        let count = 0;
        const failed = () => {
            const previous = retries.get(key);
            retries.set(key, { failures: (previous?.failures || 0) + 1, lastCount: count, lastAt: now() });
            return { titled: false };
        };
        try {
            const config = await readAgentConfig(agentId);
            const topic = Array.isArray(config?.topics) ? config.topics.find(item => item?.id === topicId) : null;
            // 话题已删除或已经有名字：不必读历史。
            if (!topic || !isUntitled(topic.name, 'agent')) {
                retries.delete(key);
                return { titled: false };
            }

            const history = await readHistory(agentId, topicId);
            if (!Array.isArray(history)) return { titled: false };
            const messages = history.filter(message => message && !message.isThinking
                && (message.role === 'user' || message.role === 'assistant') && !isContextCheckpoint(message));
            count = messages.length;
            if (count < MIN_MESSAGES) return { titled: false };

            const retry = retries.get(key);
            if (retry) {
                if (retry.failures >= MAX_FAILURES) return { titled: false };
                // 失败过的：多了一轮对话或过了冷却才再试。
                if (count < retry.lastCount + 2 && now() - retry.lastAt < RETRY_COOLDOWN_MS) return { titled: false };
            }

            const settings = await readSettings() || {};
            if (!settings.vcpServerUrl || !settings.vcpApiKey) return { titled: false };
            const raw = await generate(
                buildSummaryContent(messages, config.name || 'AI', settings.userName),
                { vcpUrl: settings.vcpServerUrl, vcpApiKey: settings.vcpApiKey, topicSummaryModel: settings.topicSummaryModel },
                { agentId, topicId },
            );
            const title = cleanTitle(raw);
            // 没起出有效标题：保持默认名，下一轮再试。
            if (!title) return failed();

            const saved = await saveTitle(agentId, topicId, title, { onlyIfDefault: true });
            if (saved?.skipped) {
                retries.delete(key);
                return { titled: false };
            }
            if (!saved?.success) {
                logger.error(`[TopicAutoTitle] 标题“${title}”保存失败:`, saved?.error);
                return failed();
            }
            retries.delete(key);
            return { titled: true, title };
        } catch (error) {
            logger.error('[TopicAutoTitle] 自动命名失败', agentId, topicId, error?.message || error);
            return count >= MIN_MESSAGES ? failed() : { titled: false };
        } finally {
            inFlight.delete(key);
        }
    }

    return { attempt };
}

module.exports = { createTopicAutoTitle, cleanTitle, buildSummaryContent };
