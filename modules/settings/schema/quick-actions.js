// schema/quick-actions — "快捷操作" 分区的设置项清单（M0 试点）。
// 文案、默认值与依赖子句逐字对齐原静态标记（main.html），控件锚点
// （id/name/容器 id）不变，保存链（handleSaveGlobalSettings）与
// typed-field-owners 的恢复/可见性直写路径按 id 命中原控件。
import { section, textarea, number, switchField, select, disclosure } from './kernel.js';

const ASSISTANT_MIDDLE_CLICK_MODES = ['topic-popover', 'topics-tab', 'disabled'];
const ASSISTANT_TOPIC_WHEEL_ZONES = ['anchor', 'header', 'alt', 'off'];

export const quickActionsSection = section('quick-actions', '快捷操作', [
    textarea('continueWritingPrompt', {
        label: '心流锁续写默认提示词',
        hint: '提示：心流锁心跳默认使用此提示词；在输入框为空时，中键点击输入框或使用 Ctrl/Command+D 也会使用此提示词进行单次续写。中键点击话题顶部 Agent 名称可自动进入或退出心流锁（Ctrl/Command+G 同效）；入锁时不立即续写。',
        placeholder: '默认: [系统提示:] 请继续。若当前已无值得继续推进的任务或话题，请输出 [[Flowlock::Stop]] 关闭心流锁心跳。',
        rows: 2,
        spellcheck: false,
        stacked: true,
        textareaStyle: 38,
        defaultValue: '[系统提示:] 请继续。若当前已无值得继续推进的任务或话题，请输出 [[Flowlock::Stop]] 关闭心流锁心跳。',
        save: { trim: true, falsy: '[系统提示:] 请继续。若当前已无值得继续推进的任务或话题，请输出 [[Flowlock::Stop]] 关闭心流锁心跳。' },
    }),
    number('flowlockContinueDelay', {
        label: '心流锁续写延迟 (秒):',
        hint: '提示：AI完成一次续写后，等待指定秒数再开始下一次续写。',
        min: 1,
        max: 300,
        step: 1,
        defaultValue: 5,
        save: { parse: 'int', fallback: 5 },
    }),
    switchField('enableMiddleClickQuickAction', {
        label: '启用在聊天气泡中的中键快捷功能',
    }),
    select('middleClickQuickAction', {
        groupId: 'middleClickQuickActionContainer',
        languageRow: { title: '中键快速执行功能', description: '按住中键从快捷环直接执行所选功能' },
        hint: '提示：启用后，中键按下消息气泡，1 秒内松开将快速执行选中的右键菜单功能',
        hidden: true,
        when: ['enableMiddleClickQuickAction'],
        options: [
            { value: '', label: '请选择要快速执行的功能' },
            { value: 'edit', label: '编辑消息' },
            { value: 'copy', label: '复制文本' },
            { value: 'createBranch', label: '创建分支' },
            { value: 'forward', label: '转发消息' },
            { value: 'readAloud', label: '朗读气泡' },
            { value: 'readMode', label: '阅读模式' },
            { value: 'regenerate', label: '重新回复' },
            { value: 'delete', label: '删除消息' },
        ],
    }),
    switchField('enableRegenerateConfirmation', {
        label: '重新回复保险机制',
        labelTitle: '开启后，当重新回复的消息不是最后一条时会显示确认对话框',
        rowId: 'regenerateConfirmationContainer',
        when: ['enableMiddleClickQuickAction', 'middleClickQuickAction=regenerate'],
    }),
    switchField('enableMiddleClickAdvanced', {
        label: '启用高级中键快捷环选择',
        rowId: 'middleClickAdvancedToggleRow',
        when: ['enableMiddleClickQuickAction'],
    }),
    number('middleClickAdvancedDelay', {
        label: '快捷环出现延迟 (毫秒):',
        groupId: 'middleClickAdvancedSettings',
        hint: '提示：中键按下后不松开，延迟若干时间 (1000-5000ms) 后出现快捷环选择界面，按住鼠标移动到相关功能后松开即可完成快速设置。',
        min: 1000,
        max: 5000,
        step: 100,
        defaultValue: 1000,
        when: ['enableMiddleClickQuickAction', 'enableMiddleClickAdvanced'],
        save: { parse: 'int', fallback: 1000, min: 1000 },
    }),
    disclosure('assistantListGestureSettings', {
        title: '助手列表快捷手势',
        description: '配置侧栏助手与群组列表的鼠标操作方式。',
        fields: [
            switchField('enableAssistantMergeToGroup', {
                label: '左键叠合建群 / 入群',
                hint: '拖动助手叠合到其他助手或群组上，松开后弹出建群或入群确认。',
                hintInsideWrapper: true,
                checked: true,
                save: { present: true },
            }),
            switchField('enableAssistantRightDragSwap', {
                label: '右键拖拽对调位置',
                hint: '按住右键拖动可互换两项位置；轻点保留原有右键菜单。',
                hintInsideWrapper: true,
                checked: true,
                save: { present: true },
            }),
            select('assistantMiddleClickMode', {
                rowId: 'assistantMiddleClickModeRow',
                groupRowClass: 'vcp-settings-row',
                languageRow: {
                    title: '中键动作模式',
                    description: '选中对应助手并弹出极简话题视窗，或切换至话题栏（中键禁拖动）',
                },
                hintStyle: null,
                options: [
                    { value: 'topic-popover', label: '极简话题小视窗' },
                    { value: 'topics-tab', label: '旧版切话题栏' },
                    { value: 'disabled', label: '禁用' },
                ],
                save: { allowed: ASSISTANT_MIDDLE_CLICK_MODES, fallback: 'topic-popover' },
            }),
            select('assistantTopicWheelZone', {
                rowId: 'assistantTopicWheelZoneRow',
                groupRowClass: 'vcp-settings-row',
                when: ['assistantMiddleClickMode=topic-popover'],
                languageRow: {
                    title: '中键滚轮速切对话触发区',
                    description: '选择滚轮在哪个区域直接切换对话，其余区域仅浏览列表',
                },
                hintStyle: null,
                options: [
                    { value: 'anchor', label: '原助手卡片' },
                    { value: 'header', label: '视窗顶栏' },
                    { value: 'alt', label: 'Alt + 滚轮' },
                    { value: 'off', label: '仅点击切换' },
                ],
                save: { allowed: ASSISTANT_TOPIC_WHEEL_ZONES, fallback: 'anchor' },
            }),
        ],
    }),
]);
