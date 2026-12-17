// schema/advanced-features — "高级功能" 分区（M2）。
// 依赖行：净化深度容器依赖 enableContextSanitizer（typed-field-owners
// 快照路径也按容器 id 直写其可见性，id 即锚点）。话题总结模型行为
// model-input-container 复合控件保留原生输入与 SettingsManager 兼容命令。
import { section, switchField, number, custom, text, textarea, disclosure } from './kernel.js';
import { buildFormIcon } from '../render/shared.js';

function buildModelPickerRow(doc, { rowId, inputId, buttonId, refreshButtonId, labelText, value = '', placeholder = '', hintText }) {
    const row = doc.createElement('div');
    row.className = 'vcp-settings-row';
    row.id = rowId;
    const label = doc.createElement('label');
    label.setAttribute('for', inputId);
    label.textContent = labelText;
    const controls = doc.createElement('div');
    controls.className = 'vcp-model-picker-controls';
    const container = doc.createElement('div');
    container.className = 'model-input-container';
    const input = doc.createElement('input');
    input.type = 'text';
    input.id = inputId;
    input.name = inputId;
    input.value = value;
    input.placeholder = placeholder;
    const button = doc.createElement('button');
    button.type = 'button';
    button.id = buttonId;
    button.className = 'small-button';
    button.title = '选择模型';
    // M5-c pass6：表单图标直出（原 form-icons pass 收编为 vcp-ui-icon 节点，
    // 由 lucide-adapter 统一渲染为下拉箭头）。
    button.append(buildFormIcon(doc, 'chevron-down'));
    container.append(input, button);
    controls.append(container);
    if (refreshButtonId) {
        const refreshButton = doc.createElement('button');
        refreshButton.type = 'button';
        refreshButton.id = refreshButtonId;
        refreshButton.className = 'small-button vcp-model-refresh-btn';
        refreshButton.title = '从服务器刷新模型列表';
        refreshButton.setAttribute('aria-label', '从服务器刷新模型列表');
        refreshButton.append(buildFormIcon(doc, 'list-restart'));
        controls.append(refreshButton);
    }
    const hint = doc.createElement('small');
    hint.setAttribute('data-vcp-style', '4');
    hint.textContent = hintText;
    row.append(label, controls, hint);
    return row;
}

function buildTopicSummaryModelRow(doc) {
    return buildModelPickerRow(doc, {
        rowId: 'topicSummaryModelContainer',
        inputId: 'topicSummaryModel',
        buttonId: 'openTopicSummaryModelSelectBtn',
        refreshButtonId: 'refreshTopicSummaryModelsBtn',
        labelText: '话题总结模型',
        value: 'gemini-2.5-flash-preview-05-20',
        placeholder: '默认: gemini-2.5-flash-preview-05-20',
        hintText: '用于自动生成话题摘要的模型',
    });
}

function buildMermaidRepairModelRow(doc) {
    return buildModelPickerRow(doc, {
        rowId: 'mermaidRepairModelContainer',
        inputId: 'mermaidRepairModel',
        buttonId: 'openMermaidRepairModelSelectBtn',
        refreshButtonId: 'refreshMermaidRepairModelsBtn',
        labelText: '图表修复模型',
        value: '',
        placeholder: '未选择（默认关闭图表 AI 修复）',
        hintText: '用于自动修复渲染失败的 Mermaid/Pele 图表；留空则仅使用本地轻量语法纠偏',
    });
}

export const advancedFeaturesSection = section('advanced-features', '高级功能', [
    disclosure('contextCompactionSettings', {
        title: '上下文智能压缩（仅单聊）',
        description: '保留完整聊天历史，仅向主 AI 发送最新快照及后续消息。发送前达到 Agent 上下文容量的估算 85% 时压缩；流式工具回执结束时达到估算容量，则立即按正常中止回复流程停止并压缩。',
        open: false,
        fields: [
            switchField('enableContextCompaction', {
                label: '开启上下文智能压缩',
                hint: '快照自动附带宿主审计：标识符保真与未决项延续，缺失时在压缩卡片与完成通知中点名。',
            }),
            text('contextCompactionModel', {
                label: '上下文压缩模型', hint: '填写模型 ID；使用当前 VCP 服务器和密钥。',
                when: ['enableContextCompaction'], save: { trim: true },
            }),
            text('contextCompactionFallbackModel', {
                label: '备用压缩模型', hint: '可留空；主模型请求失败时尝试一次。建议选择上下文更长、路由更稳定的模型 ID，使用同一 VCP 服务器和密钥。',
                when: ['enableContextCompaction'], save: { trim: true },
            }),
            textarea('contextCompactionPrompt', {
                label: '压缩提示词（引擎职责与输出规范）', defaultValue: '',
                placeholder: '留空使用默认压缩提示词',
                hint: '留空使用默认引擎职责与结构化快照输出规范。',
                when: ['enableContextCompaction'],
            }),
            textarea('contextCompactionSendPrompt', {
                label: '发送给压缩模型的提示词', defaultValue: '',
                placeholder: '留空使用默认发送提示词',
                hint: '留空使用默认提示词。占位符 {{conversation_history}} 注入带角色的原始历史数组；宿主已剥离日记。',
                when: ['enableContextCompaction'],
            }),
            textarea('contextCompactionMainPrompt', {
                label: '发送给主 AI 的提示词', defaultValue: '',
                placeholder: '留空使用默认接续提示词',
                hint: '留空使用默认提示词。占位符 {{context_checkpoint}} 为快照，{{latest_diaries}} 为宿主保留的最新日记原文。',
                when: ['enableContextCompaction'],
            }),
        ],
    }),
    switchField('enableDistributedServer', {
        label: '启用VCP分布式服务器',
        rowStyle: 33,
    }),
    switchField('enableVcpToolInjection', {
        label: '开启VCP工具信息注入上下文',
        rowStyle: 33,
    }),
    switchField('enableThoughtChainInjection', {
        label: '元思考注入 AI 上下文',
        labelTitle: '开启后，AI 的元思考内容（Thought Chain）将保留在上下文中，否则将被自动清理。',
        rowStyle: 33,
    }),
    switchField('enableAiMessageButtons', {
        label: '启用AI消息快捷按钮',
        labelTitle: '开启后，AI回复中的按钮将可以点击并自动发送消息',
        rowStyle: 33,
    }),
    // 发出后多久内按停止算发错，连同提问一起撤回、原话放回输入框；0 = 不撤回
    number('stopRetractSeconds', {
        label: '发出后撤回时限 (秒):',
        hint: '发出后这段时间内按停止，提问和回复一起撤回，原话放回输入框。设为 0 或清空则不撤回，默认 3 秒。',
        defaultValue: 3,
        step: 0.5,
        min: 0,
        max: 30,
        save: { parse: 'float', nanFallback: 3, min: 0, max: 30 }, // 不设 fallback：0 要留作“不撤回”
    }),
    switchField('enableContextSanitizer', {
        label: '上下文HTML标签转MD净化器',
        labelTitle: '开启后，在提交给AI的上下文中，较早的AI消息的HTML将被转换为Markdown以节省Token。',
    }),
    number('contextSanitizerDepth', {
        label: '净化初始深度:',
        hint: '例如: 设置为2，则从倒数第3条AI消息开始净化。设置为0，则净化所有AI消息。',
        min: 0,
        defaultValue: 2,
        groupId: 'contextSanitizerDepthContainer',
        rowStyle: 34,
        controlStyle: 19,
        hintStyle: 4,
        when: ['enableContextSanitizer'],
        save: { parse: 'int', fallback: 0 },
    }),
    switchField('agentMusicControl', {
        label: '启用Agent音乐控制',
        rowStyle: 35,
    }),
    switchField('enableDesktopTaskNotification', {
        label: '后台完成单聊回复时发送系统通知',
        labelTitle: '开启后，当单聊话题不在当前前台查看或主窗口位于后台时，回复完成或失败将发送系统桌面通知。',
        rowStyle: 35,
    }),
    // 旧 advancedDivider（<hr>，data-vcp-style=36）不再编译输出：行语义分隔
    // 由 canonical 行自带的 hairline 承担，投影 pass 本就挂载即删（M5-b）。
    custom('topicSummaryModelContainer', buildTopicSummaryModelRow, ['topicSummaryModel'], {
        saveMap: { topicSummaryModel: { trim: true } },
    }),
    custom('mermaidRepairModelContainer', buildMermaidRepairModelRow, ['mermaidRepairModel'], {
        saveMap: { mermaidRepairModel: { trim: true } },
    }),
    switchField('enableInputOptimization', {
        label: '开启输入优化',
        hint: '关闭后隐藏输入栏的魔法棒，保留已选模型。',
        checked: true,
    }),
    custom('inputOptimizationModelContainer', doc => buildModelPickerRow(doc, {
        rowId: 'inputOptimizationModelContainer',
        inputId: 'inputOptimizationModel',
        buttonId: 'openInputOptimizationModelSelectBtn',
        refreshButtonId: 'refreshInputOptimizationModelsBtn',
        labelText: '输入优化模型',
        placeholder: '未选择（关闭输入优化）',
        hintText: '点击输入栏魔法棒时，将草稿和已挂载的文档、图片交给选定模型；仅改写草稿，不发送消息。含图请选视觉模型。',
    }), ['inputOptimizationModel'], {
        saveMap: { inputOptimizationModel: { trim: true } },
    }),
    custom('musicLyricsTranslateModelContainer', doc => buildModelPickerRow(doc, {
        rowId: 'musicLyricsTranslateModelContainer',
        inputId: 'musicLyricsTranslateModel',
        buttonId: 'openMusicLyricsTranslateModelSelectBtn',
        refreshButtonId: 'refreshMusicLyricsTranslateModelsBtn',
        labelText: '外语歌词翻译模型',
        placeholder: '未选择（默认回退翻译模块）',
        hintText: 'VMusic 遇到无译文外语歌曲时调用；留空则自动继承「翻译模块 · 均衡模型」，仍为空时回退「话题总结模型」。',
    }), ['musicLyricsTranslateModel'], {
        saveMap: { musicLyricsTranslateModel: { trim: true } },
    }),
    custom('desktopWidgetModelContainer', doc => buildModelPickerRow(doc, {
        rowId: 'desktopWidgetModelContainer',
        inputId: 'desktopWidgetModel',
        buttonId: 'openDesktopWidgetModelSelectBtn',
        refreshButtonId: 'refreshDesktopWidgetModelsBtn',
        labelText: 'V桌面挂件默认模型',
        placeholder: '未选择（与 V桌面同步）',
        hintText: '供 V桌面 AI 小组件调用 vcpAPI.post 未显式传入 model 时使用；与 V桌面内部设置实时双向同源。',
    }), ['desktopWidgetModel'], {
        saveMap: { desktopWidgetModel: { trim: true } },
    }),
    custom('notificationBehaviorSettingsRow', buildNotificationBehaviorSettingsRow),
]);

function buildNotificationBehaviorSettingsRow(doc) {
    const row = doc.createElement('div');
    row.className = 'vcp-settings-row vcp-settings-action-row';
    row.id = 'notificationBehaviorSettingsRow';

    const copy = doc.createElement('div');
    copy.className = 'vcp-settings-action-row-text';
    const title = doc.createElement('div');
    title.className = 'vcp-settings-action-row-title';
    title.textContent = '通知栏与过滤设置';
    const desc = doc.createElement('div');
    desc.className = 'vcp-settings-action-row-description';
    desc.textContent = '管理通知折叠、悬浮通知过滤白名单与工具调用默认允许规则。';
    copy.append(title, desc);

    const actions = doc.createElement('div');
    actions.className = 'vcp-settings-action-row-actions';

    const toggleBtn = doc.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.id = 'globalSettingsNotificationFilterToggleBtn';
    toggleBtn.className = 'vcp-settings-action-pill';

    const openBtn = doc.createElement('button');
    openBtn.type = 'button';
    openBtn.id = 'openNotificationFilterSettingsFromGlobalBtn';
    openBtn.className = 'vcp-settings-action-pill';
    openBtn.textContent = '打开规则设置';

    const win = doc.defaultView;
    const readEnabled = state => {
        if (typeof state?.enabled === 'boolean') return state.enabled;
        try {
            return win?.filterManager?.isFilterEnabled?.() === true;
        } catch {
            return false;
        }
    };
    const syncToggleLabel = state => {
        const enabled = readEnabled(state);
        toggleBtn.setAttribute('aria-pressed', String(enabled));
        toggleBtn.textContent = enabled ? '过滤：已开启' : '过滤：已关闭';
    };
    syncToggleLabel();

    let unsubscribe = null;
    let everConnected = Boolean(toggleBtn.isConnected);
    let subscribed = false;
    if (typeof win?.filterManager?.subscribe === 'function') {
        unsubscribe = win.filterManager.subscribe(state => {
            if (!subscribed) {
                syncToggleLabel(state);
                return;
            }
            if (toggleBtn.isConnected) {
                everConnected = true;
            } else if (everConnected) {
                unsubscribe?.();
                unsubscribe = null;
                return;
            }
            syncToggleLabel(state);
        });
        subscribed = true;
        queueMicrotask(() => {
            if (toggleBtn.isConnected) everConnected = true;
        });
    }

    toggleBtn.addEventListener('click', async () => {
        if (toggleBtn.disabled) return;
        if (toggleBtn.isConnected) everConnected = true;
        toggleBtn.disabled = true;
        try {
            await win?.MainChatCommands?.toggleNotificationFilter?.();
        } catch (error) {
            win?.console?.warn?.('[Settings] 切换通知过滤状态失败:', error);
        } finally {
            toggleBtn.disabled = false;
            syncToggleLabel();
        }
    });
    openBtn.addEventListener('click', () => {
        win?.MainChatCommands?.openNotificationFilterSettings?.();
    });

    actions.append(toggleBtn, openBtn);
    row.append(copy, actions);
    return row;
}
