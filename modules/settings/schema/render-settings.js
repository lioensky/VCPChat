// schema/render-settings — "消息渲染" 分区（M1）。
// 流式开关（提示在包裹 div 内）、双 stepper 内联行、动画预设 select、
// 时长滑杆、自定义 CSS 行（含示例块）与动画预览组件。
import { section, switchField, select, range, custom, card, number } from './kernel.js';
import { buildStreamAnimationCustomExample, buildStreamAnimationPreview } from '../render/widgets.js';

const GPU_PREFERENCE_MODES = ['auto', 'high-performance', 'low-power'];
const STREAM_ANIMATION_PRESETS = ['slide-left', 'fade', 'rise', 'scale', 'none', 'custom'];

function buildStreamAnimationCustomRow(doc) {
    const row = doc.createElement('div');
    row.className = 'vcp-settings-row';
    row.id = 'streamAnimationCustomRow';
    row.hidden = true;
    const label = doc.createElement('label');
    label.setAttribute('for', 'streamAnimationCustomCss');
    label.textContent = '自定义动画 CSS:';
    const area = doc.createElement('textarea');
    area.id = 'streamAnimationCustomCss';
    area.name = 'streamAnimationCustomCss';
    area.setAttribute('rows', '4');
    area.setAttribute('spellcheck', 'false');
    area.placeholder = 'opacity: 0;\ntransform: translateY(12px) scale(0.98);';
    const note = doc.createElement('small');
    note.textContent = '填写动画元素进入前的初始状态，无需选择器或花括号。结束状态固定恢复为 opacity: 1、transform: none、filter: none。';
    row.append(label, area, note, buildStreamAnimationCustomExample(doc));
    const ownerWin = doc.defaultView;
    if (ownerWin?.VCPTextZoom) {
        ownerWin.VCPTextZoom.attach(area, {
            title: '自定义动画 CSS',
            mode: 'code'
        });
    }
    return row;
}

export const renderSettingsSection = section('render-settings', '消息渲染', [
    card('gpuRenderingSettingsCard', {
        cardKey: 'gpu-rendering',
        title: 'GPU 渲染加速',
        description: '选择双显卡设备上的图形与 WebGL 着色器渲染路由，影响主界面磨砂、VMusic 舞台与桌宠，修改后重启应用生效。',
        fields: [
            select('gpuPreference', {
                rowId: 'gpuPreferenceSettingsRow',
                groupRowClass: 'vcp-settings-row',
                languageRow: { title: '显卡调度策略', description: '双显卡笔记本默认走核显省电；插电推荐选高性能独显' },
                hintStyle: null,
                options: [
                    { value: 'auto', label: '跟随系统默认（省电核显）' },
                    { value: 'high-performance', label: '高性能独立显卡（满血丝滑）' },
                    { value: 'low-power', label: '低功耗集成显卡（续航优先）' },
                ],
                save: { allowed: GPU_PREFERENCE_MODES, fallback: 'auto' },
            }),
        ],
    }),
    card('smoothStreamingSettingsCard', {
        cardKey: 'smooth-streaming',
        title: '高级流式渲染',
        description: '对增量文本进行缓冲平滑输出，使输出节奏更加平稳。',
        fields: [
            switchField('enableSmoothStreaming', {
                label: '开启高级流式渲染',
                hint: '对增量文本进行缓冲，使输出节奏更加平滑。',
                hintInsideWrapper: true,
            }),
            number('minChunkBufferSize', {
                rowId: 'minChunkBufferSizeRow',
                min: 1,
                defaultValue: 16,
                save: { parse: 'int', fallback: 16 },
            }),
            number('smoothStreamIntervalMs', {
                rowId: 'smoothStreamIntervalMsRow',
                min: 1,
                defaultValue: 100,
                save: { parse: 'int', fallback: 100 },
            }),
        ],
    }),
    card('streamAnimationSettingsCard', {
        cardKey: 'stream-animation',
        title: '流式内容动效',
        description: '为新出现的段落、列表、代码块等内容选择进场动画。系统启用“减少动态效果”时会自动停用。',
        fields: [
            select('streamAnimationPreset', {
                rowId: 'streamAnimationSettingsRow',
                groupRowClass: 'vcp-settings-row',
                languageRow: { title: '动画预设', description: '消息内容进场动画样式' },
                hintStyle: null,
                options: [
                    { value: 'slide-left', label: '右侧滑入（经典）' },
                    { value: 'fade', label: '纯淡入' },
                    { value: 'rise', label: '柔和上浮' },
                    { value: 'scale', label: '轻微缩放' },
                    { value: 'none', label: '关闭动画' },
                    { value: 'custom', label: '自定义 CSS' },
                ],
                save: { allowed: STREAM_ANIMATION_PRESETS, fallback: 'slide-left' },
            }),
            range('streamAnimationDurationMs', {
                rowId: 'streamAnimationDurationRow',
                min: 100,
                max: 2000,
                step: 50,
                value: 500,
                outputId: 'streamAnimationDurationValue',
                outputFor: 'streamAnimationDurationMs',
                outputText: '500ms',
                save: { parse: 'float', nanFallback: 500, roundTo: 50, min: 100, max: 2000 },
            }),
            custom('streamAnimationCustomRow', buildStreamAnimationCustomRow, ['streamAnimationCustomCss'], {
                saveMap: { streamAnimationCustomCss: { falsy: '', slice: 4000 } },
            }),
            custom('streamAnimationPreview', buildStreamAnimationPreview),
        ],
    }),
    card('topicSwitchSettingsCard', {
        cardKey: 'topic-switch',
        title: '切换话题',
        description: '切换到另一个话题时的显示方式。',
        fields: [
            switchField('topicSwitchInstant', {
                label: '切话题直接显示',
                hint: '旧话题留在画面上，新话题的记录准备好后一次换上，不清空、不显示“加载中”。',
                hintInsideWrapper: true,
            }),
            switchField('topicResumeReading', {
                label: '回到上次离开的位置',
                hint: '按话题记住阅读位置；回来时直接停在原处。离开后有新消息或回复仍在生成时，照常显示最新内容。',
                hintInsideWrapper: true,
            }),
        ],
    }),
]);
