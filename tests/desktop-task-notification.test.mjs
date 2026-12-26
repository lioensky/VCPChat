import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// 回复结局的通知整条在主进程做（窗口不在也通知）；“每条回复只通知一次”由 chatReplyFinish 的落盘账保证。
const {
    isMainWindowForeground,
    focusMainWindowSafely,
    formatDesktopNotificationContent,
    createDesktopTaskNotificationService,
    cleanDesktopNotificationSummary,
    isEligibleSingleChatNotification,
    resolveAgentAndTopicNames,
    createReplyOutcomeNotifier,
} = require('../modules/services/desktopTaskNotification.js');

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

test('摘要清洗：剥离思考链、工具块、HTML 与 Markdown 并做单行截断', () => {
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

test('回复结局通知：按回复所在的助手与话题反查名称，不看窗口当前选中谁', async () => {
    const sent = [];
    const notify = createReplyOutcomeNotifier({
        service: { notify: async payload => { sent.push(payload); return { sent: true }; } },
        getAgentConfig: async agentId => ({ name: 'Nova-Pro', topics: [{ id: 't_bg', name: `来自-${agentId}` }] }),
    });
    const res = await notify({
        status: 'completed', messageId: 'm-this', context: { agentId: 'a_bg', topicId: 't_bg' },
        content: '**已完成**', isActiveTopic: false,
    });
    assert.deepEqual(res, { sent: true });
    assert.deepEqual(sent, [{
        messageId: 'm-this', status: 'completed', agentName: 'Nova-Pro', topicTitle: '来自-a_bg',
        summary: '已完成', isActiveTopic: false,
    }]);
});

test('回复结局通知的过滤：跳过群聊、辅助对话、取消与空正文；失败用错误原因作摘要', async () => {
    const sentPayloads = [];
    const notify = createReplyOutcomeNotifier({
        service: { notify: async payload => { sentPayloads.push(payload); return { sent: true }; } },
    });

    assert.equal(isEligibleSingleChatNotification({ isGroupMessage: true, agentId: 'g1', topicId: 't1' }), false);
    assert.equal(isEligibleSingleChatNotification({ agentId: 'a1', topicId: 'sidechat_123_abcd' }), false);
    assert.equal(isEligibleSingleChatNotification({ agentId: 'a1', topicId: 'topic_1' }), true);

    const context = { agentId: 'a1', topicId: 't1', agentName: 'Nova', topicTitle: '主话题' };
    assert.deepEqual(await notify({ status: 'cancelled', messageId: 'm-cancel', context, content: '被取消' }), { sent: false, reason: 'cancelled' });
    assert.deepEqual(await notify({ status: 'completed', messageId: 'm-side', context: { agentId: 'a1', topicId: 'sidechat_123_abcd' }, content: 'x' }), { sent: false, reason: 'ineligible' });
    assert.deepEqual(await notify({ status: 'completed', messageId: 'm-empty', context, content: '<think>只有思考</think>' }), { sent: false, reason: 'empty' });
    assert.deepEqual(await notify({ status: 'streaming', messageId: 'm-odd', context, content: 'x' }), { sent: false, reason: 'invalid-status' });
    assert.equal(sentPayloads.length, 0);

    await notify({ status: 'completed', messageId: 'm-ok', context, content: '第一遍完成', isActiveTopic: true });
    await notify({ status: 'failed', messageId: 'm-fail', context, error: new Error('HTTP 503') });
    await notify({ status: 'failed', messageId: 'm-fail2', context, error: null });
    assert.deepEqual(sentPayloads.map(payload => [payload.status, payload.summary, payload.isActiveTopic]), [
        ['completed', '第一遍完成', true], ['failed', 'HTTP 503', false], ['failed', '生成回复时发生错误', false],
    ]);
});

test('名称解析：按 context.agentId 反查原助手名与原话题名', async () => {
    const resolved = await resolveAgentAndTopicNames({
        context: { agentId: 'agent_nova', topicId: 'topic_99' },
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
