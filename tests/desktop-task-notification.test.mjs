import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const {
    isMainWindowForeground,
    focusMainWindowSafely,
    formatDesktopNotificationContent,
    createDesktopTaskNotificationService,
} = require('../modules/services/desktopTaskNotification.js');

const {
    cleanDesktopNotificationSummary,
    createDesktopTaskNotificationDeduper,
    isEligibleSingleChatNotification,
    resolveAgentAndTopicNames,
    notifyDesktopTaskOutcome,
} = await import('../modules/renderer/desktopTaskNotificationNotifier.js');

function createMockNotificationClass({ onShow = null } = {}) {
    const instances = [];
    class MockNotification {
        static isSupported() {
            return true;
        }

        constructor(options) {
            this.options = options;
            this.listeners = new Map();
            this.shown = false;
            instances.push(this);
        }

        on(event, handler) {
            if (!this.listeners.has(event)) this.listeners.set(event, []);
            this.listeners.get(event).push(handler);
        }

        emit(event, ...args) {
            for (const handler of this.listeners.get(event) || []) {
                handler(...args);
            }
        }

        show() {
            this.shown = true;
            if (typeof onShow === 'function') onShow(this);
        }
    }
    return { MockNotification, instances };
}

function createMockWindow({ visible = true, minimized = false, focused = true, destroyed = false } = {}) {
    const calls = [];
    return {
        calls,
        isDestroyed: () => destroyed,
        isVisible: () => visible,
        isMinimized: () => minimized,
        isFocused: () => focused,
        restore: () => { calls.push('restore'); minimized = false; },
        show: () => { calls.push('show'); visible = true; },
        focus: () => { calls.push('focus'); focused = true; },
    };
}

test('主进程通知服务：全局开关关闭或未设置时静默跳过', async () => {
    const { MockNotification, instances } = createMockNotificationClass();
    const service = createDesktopTaskNotificationService({
        getMainWindow: () => createMockWindow({ focused: false }),
        settingsManager: { readSettings: async () => ({ enableDesktopTaskNotification: false }) },
        NotificationClass: MockNotification,
    });

    const res = await service.notify({
        messageId: 'm1',
        status: 'completed',
        agentName: 'Nova',
        topicTitle: '日常',
        summary: '任务已完成',
        isActiveTopic: false,
    });

    assert.deepEqual(res, { sent: false, reason: 'disabled' });
    assert.equal(instances.length, 0);
});

test('主进程通知服务：前后台真值表（窗口前台看本话题不弹，切话题或失焦/i3切屏/最小化必弹）', async () => {
    // 1. 看着当前话题 + 窗口前台聚焦 -> 不弹
    {
        const { MockNotification, instances } = createMockNotificationClass();
        const service = createDesktopTaskNotificationService({
            getMainWindow: () => createMockWindow({ visible: true, minimized: false, focused: true }),
            settingsManager: { readSettings: async () => ({ enableDesktopTaskNotification: true }) },
            NotificationClass: MockNotification,
        });
        const res = await service.notify({
            messageId: 'm-fg',
            status: 'completed',
            agentName: 'Nova',
            summary: '测试内容',
            isActiveTopic: true,
        });
        assert.deepEqual(res, { sent: false, reason: 'foreground' });
        assert.equal(instances.length, 0);
    }

    // 2. 窗口在前台，但用户在 VChat 内切去了另一个话题 -> 弹
    {
        const { MockNotification, instances } = createMockNotificationClass();
        const service = createDesktopTaskNotificationService({
            getMainWindow: () => createMockWindow({ visible: true, minimized: false, focused: true }),
            settingsManager: { readSettings: async () => ({ enableDesktopTaskNotification: true }) },
            NotificationClass: MockNotification,
        });
        const res = await service.notify({
            messageId: 'm-other-topic',
            status: 'completed',
            agentName: 'Nova',
            topicTitle: '代码重构',
            summary: '我已经检查完所有边界了',
            isActiveTopic: false,
        });
        assert.deepEqual(res, { sent: true });
        assert.equal(instances.length, 1);
        assert.equal(instances[0].options.title, 'Nova 已完成回复');
        assert.equal(instances[0].options.body, '[代码重构] 我已经检查完所有边界了');
    }

    // 3. 看的是当前话题，但 i3 切去别的工作区（isVisible 仍为 true 但 isFocused 为 false）-> 弹
    {
        const { MockNotification, instances } = createMockNotificationClass();
        const service = createDesktopTaskNotificationService({
            getMainWindow: () => createMockWindow({ visible: true, minimized: false, focused: false }),
            settingsManager: { readSettings: async () => ({ enableDesktopTaskNotification: true }) },
            NotificationClass: MockNotification,
        });
        const res = await service.notify({
            messageId: 'm-i3-blur',
            status: 'completed',
            agentName: 'Nova',
            summary: 'i3 切屏也能看见',
            isActiveTopic: true,
        });
        assert.deepEqual(res, { sent: true });
        assert.equal(instances.length, 1);
    }

    // 4. 最小化或隐藏到托盘 -> 弹
    {
        const { MockNotification, instances } = createMockNotificationClass();
        const service = createDesktopTaskNotificationService({
            getMainWindow: () => createMockWindow({ visible: false, minimized: true, focused: false }),
            settingsManager: { readSettings: async () => ({ enableDesktopTaskNotification: true }) },
            NotificationClass: MockNotification,
        });
        const res = await service.notify({
            messageId: 'm-tray',
            status: 'failed',
            agentName: 'Nova',
            topicTitle: '长任务',
            summary: '',
            isActiveTopic: true,
        });
        assert.deepEqual(res, { sent: true });
        assert.equal(instances[0].options.title, 'Nova 回复失败');
        assert.equal(instances[0].options.body, '[长任务] 生成回复时发生错误');
    }
});

test('主进程通知服务：保留 Notification 引用防 GC 并在点击后安全唤醒主窗口并释放引用', async () => {
    const win = createMockWindow({ visible: false, minimized: true, focused: false });
    const { MockNotification, instances } = createMockNotificationClass();
    const service = createDesktopTaskNotificationService({
        getMainWindow: () => win,
        settingsManager: { readSettings: async () => ({ enableDesktopTaskNotification: true }) },
        NotificationClass: MockNotification,
    });

    const res = await service.notify({
        messageId: 'm-click',
        status: 'completed',
        agentName: 'Nova',
        summary: '点我回来',
        isActiveTopic: false,
    });

    assert.deepEqual(res, { sent: true });
    assert.equal(service._activeCount(), 1);

    instances[0].emit('click');
    assert.deepEqual(win.calls, ['restore', 'show', 'focus']);
    assert.equal(service._activeCount(), 0);
});

test('主进程工具函数：平台不支持或窗口已销毁时不抛异常', async () => {
    assert.equal(isMainWindowForeground(null), false);
    assert.equal(isMainWindowForeground(createMockWindow({ destroyed: true })), false);
    assert.equal(focusMainWindowSafely(createMockWindow({ destroyed: true })), false);
    assert.equal(formatDesktopNotificationContent({ status: 'completed', agentName: 'Nova', summary: '   ' }), null);

    const { MockNotification } = createMockNotificationClass();
    const service = createDesktopTaskNotificationService({
        getMainWindow: () => null,
        settingsManager: { readSettings: async () => ({ enableDesktopTaskNotification: true }) },
        NotificationClass: MockNotification,
        isSupported: () => false,
    });
    assert.deepEqual(await service.notify({ status: 'completed', agentName: 'Nova', summary: 'hi', isActiveTopic: false }), {
        sent: false,
        reason: 'unsupported',
    });

    const { MockNotification: ThrowingNotif } = createMockNotificationClass({
        onShow: () => {
            throw new Error('dbus error');
        },
    });
    const throwingService = createDesktopTaskNotificationService({
        getMainWindow: () => null,
        settingsManager: { readSettings: async () => ({ enableDesktopTaskNotification: true }) },
        NotificationClass: ThrowingNotif,
    });
    assert.deepEqual(await throwingService.notify({ status: 'completed', agentName: 'Nova', summary: 'hi', isActiveTopic: false }), {
        sent: false,
        reason: 'error',
    });
    assert.equal(throwingService._activeCount(), 0);
});

test('渲染端摘要清洗：剥离思考链、工具块、HTML 与 Markdown 并做单行截断', () => {
    const raw = `<think>内部推理过程\n多行</think>\n<<<[TOOL_REQUEST]>>>\ntool_name:「始」X「末」\n<<<[END_TOOL_REQUEST]>>>\n### 完成总结\n这是 **加粗** 和 <span>HTML</span> 与 [链接](https://a.test) 文本。`;
    assert.equal(
        cleanDesktopNotificationSummary(raw),
        '完成总结 这是 加粗 和 HTML 与 链接 文本。'
    );
    assert.equal(
        cleanDesktopNotificationSummary('当 x < 10 且 y > 5 时已完成'),
        '当 x < 10 且 y > 5 时已完成'
    );
    assert.equal(
        cleanDesktopNotificationSummary([{ type: 'text', text: '多模态数组文本' }]),
        '多模态数组文本'
    );
    assert.equal(
        cleanDesktopNotificationSummary('![结果图](https://example.com/a.png)'),
        '[图片]'
    );
    const emojiEdge = `${'a'.repeat(78)}🚀完成`;
    const truncated = cleanDesktopNotificationSummary(emojiEdge);
    assert.equal(truncated, `${'a'.repeat(78)}🚀…`);
    assert.equal(truncated.isWellFormed ? truncated.isWellFormed() : !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(truncated), true);
    assert.equal(cleanDesktopNotificationSummary('<think>未闭合思考中'), '');
});

test('渲染端通知：api.getAgentConfig 保留 this 上下文且正确查到原助手名', async () => {
    const sent = [];
    const api = {
        prefix: 'Nova',
        async getAgentConfig(agentId) {
            return {
                name: `${this.prefix}-Pro`,
                topics: [{ id: 't_bg', name: `来自-${agentId}` }],
            };
        },
        async desktopTaskNotify(payload) {
            sent.push(payload);
            return { sent: true };
        },
    };
    const deduper = createDesktopTaskNotificationDeduper();
    const res = await notifyDesktopTaskOutcome({
        api,
        deduper,
        status: 'completed',
        messageId: 'm-this',
        context: { agentId: 'a_bg', topicId: 't_bg' },
        content: '已完成',
        isActiveTopic: false,
        selectedItem: { id: 'a_other', name: '其他助手' },
    });
    assert.deepEqual(res, { sent: true });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].agentName, 'Nova-Pro');
    assert.equal(sent[0].topicTitle, '来自-a_bg');
});

test('渲染端过滤与去重：跳过群聊、侧栏、取消，且同 messageId 绝不重复发送', async () => {
    const sentPayloads = [];
    const api = {
        desktopTaskNotify: async payload => {
            sentPayloads.push(payload);
            return { sent: true };
        },
    };
    const deduper = createDesktopTaskNotificationDeduper(3);

    assert.equal(isEligibleSingleChatNotification({ isGroupMessage: true, agentId: 'g1', topicId: 't1' }), false);
    assert.equal(isEligibleSingleChatNotification({ agentId: 'a1', topicId: 'sidechat_123_abcd' }), false);
    assert.equal(isEligibleSingleChatNotification({ agentId: 'a1', topicId: 'topic_1' }), true);

    await notifyDesktopTaskOutcome({
        api,
        deduper,
        status: 'cancelled',
        messageId: 'm-cancel',
        context: { agentId: 'a1', topicId: 't1' },
        content: '被取消',
    });
    await notifyDesktopTaskOutcome({
        api,
        deduper,
        status: 'completed',
        messageId: 'm-dup',
        context: { agentId: 'a1', topicId: 't1', agentName: 'Nova', topicTitle: '主话题' },
        content: '第一遍完成',
        isActiveTopic: false,
    });
    await notifyDesktopTaskOutcome({
        api,
        deduper,
        status: 'failed',
        messageId: 'm-dup',
        context: { agentId: 'a1', topicId: 't1', agentName: 'Nova', topicTitle: '主话题' },
        error: '紧接着 renderError 重复回调',
        isActiveTopic: false,
    });

    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].status, 'completed');
    assert.equal(sentPayloads[0].summary, '第一遍完成');
});

test('渲染端名称解析：切去别的助手后仍能按 context.agentId 精准反查原助手名与原话题名', async () => {
    const resolved = await resolveAgentAndTopicNames({
        context: { agentId: 'agent_nova', topicId: 'topic_99' },
        selectedItem: { id: 'agent_other', name: '别的助手' },
        getAgentConfig: async agentId => {
            assert.equal(agentId, 'agent_nova');
            return {
                name: 'Nova',
                topics: [{ id: 'topic_99', name: '后台代码审查' }],
            };
        },
    });
    assert.deepEqual(resolved, { agentName: 'Nova', topicTitle: '后台代码审查' });
});
