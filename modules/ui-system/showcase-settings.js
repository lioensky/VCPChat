import * as VCPUIUX from '../uiux/generated/index.js';
import VCPUI from './vcp-ui.js';

// These are the same mount points used by settings-bridge and settingsManager.
// Native inputs here are the business values the primitives enhance.
export function settingsExamples(add) {
    add('Select 增强', '保留原生表单值，动态添加选项。', (host, create, feedback, scope) => {
        const select = document.createElement('select');
        select.setAttribute('aria-label', '可用模型');
        select.add(new Option('默认模型', 'default'));
        host.append(select);
        const controller = VCPUI.enhance('Select', select);
        scope.own(() => controller.destroy(), 'select');
        const button = create('Button', { label: '添加模型', variant: 'outline' });
        button.element.onclick = () => {
            const value = String(select.options.length);
            select.add(new Option('模型 ' + value, value));
            select.value = value;
        };
        host.append(button.element);
    }, 'enhance');

    add('Input / Button', '设置入口使用的原生输入框和按钮增强', (host, create, feedback, scope) => {
        const input = document.createElement('input');
        const action = document.createElement('button');
        action.textContent = '清空';
        host.append(input, action);
        VCPUIUX.mountInput(input, { placeholder: '输入显示名称' }, scope);
        VCPUIUX.mountButton(action, { variant: 'outline', size: 'sm' }, scope);
        scope.listen(action, 'click', () => { input.value = ''; input.focus(); });
    });

    add('Toggle / Choice', '开关与互斥单选', (host, create, feedback, scope) => {
        const toggle = document.createElement('input');
        toggle.type = 'checkbox';
        toggle.setAttribute('aria-label', '自动同步');
        const choices = document.createElement('div');
        const group = 'sync-' + crypto.randomUUID();
        for (const value of ['启动时', '每小时', '每天']) {
            const label = document.createElement('label');
            const radio = document.createElement('input');
            Object.assign(radio, { type: 'radio', name: group, value, checked: value === '启动时' });
            label.append(radio, value);
            choices.append(label);
        }
        host.append('自动同步', toggle, choices);
        VCPUIUX.mountToggle(toggle, scope);
        VCPUIUX.mountChoice(choices, scope);
        scope.listen(toggle, 'change', () => { choices.hidden = !toggle.checked; });
        toggle.checked = true;
    });

    add('ColorPair', '选色器和文本双向同步，无效值失焦时恢复', (host, create, feedback, scope) => {
        const color = document.createElement('input');
        color.type = 'color';
        color.setAttribute('aria-label', '头像颜色');
        const text = document.createElement('input');
        text.setAttribute('type', 'text');
        text.setAttribute('aria-label', '十六进制颜色');
        host.append(color, text);
        VCPUIUX.mountColorPair(color, text, scope, {
            onInvalid: () => feedback.toast('已恢复上次有效颜色', { variant: 'warning' })
        });
    });

    add('Select / Menu', '设置菜单，包含不可选项', (host, create, feedback, scope) => {
        const select = document.createElement('select');
        for (const label of ['自动', '本地', '云端']) select.add(new Option(label, label));
        select.options[2].disabled = true;
        host.append(select);
        VCPUIUX.mountSelect(select, { label: '资源位置' }, scope);
    });

    add('LanguageRow', '语言菜单和当前选择', (host, create, feedback, scope) => {
        const row = VCPUIUX.mountLanguageRow(host, {
            title: '界面语言', activeId: 'zh',
            options: [{ id: 'zh', label: '简体中文' }, { id: 'en', label: 'English' }],
            onSelect: id => row.setActive(id)
        }, scope);
        return row.menu.list;
    });

    add('FontSizeRow', '字号步进和边界值，示例不会更改全局字号', (host, create, feedback, scope) => {
        const select = document.createElement('select');
        for (const value of ['small', 'normal', 'large']) select.add(new Option(value, value));
        select.value = 'normal';
        VCPUIUX.mountFontSizeRow(host, select, scope);
    });

    add('NumericStepperRow', '直接输入或悬停后使用箭头步进', (host, create, feedback, scope) => {
        const input = document.createElement('input');
        Object.assign(input, { type: 'number', min: '24', max: '64', step: '4', value: '36' });
        VCPUIUX.mountNumericStepperRow(host, input, { title: '头像大小', description: '24 到 64 像素，每次调整 4 像素' }, scope);
    });

    add('Range 滑杆', '外观设置的滑杆和实时读数', (host, create, feedback, scope) => {
        const input = document.createElement('input');
        input.type = 'range';
        input.setAttribute('aria-label', '透明度');
        const output = document.createElement('output');
        host.append(input, output);
        VCPUIUX.mountRange(input, { output, format: value => value + '%' }, scope);
    });

    add('DisclosureRow', '助手设置的展开与折叠', (host, create, feedback, scope) => {
        const icon = document.createElement('span');
        icon.className = 'vcp-ui-icon';
        icon.textContent = 'settings';
        const content = create('Switch', { label: '保留历史' });
        let open = false;
        const row = VCPUIUX.mountDisclosureRow(host, {
            title: '会话偏好', icon, expandable: true, expandOnRowClick: true,
            children: [content.element], onToggle: () => { open = !open; row.setOpen(open); }
        }, scope);
    });

    add('AgentModelPicker / PopupSelect', '搜索模型、切换选择或查看无匹配结果。数据仅来自本页。', (host, create, feedback, scope) => {
        VCPUIUX.mountAgentModelPicker(host, {
            label: '切换模型', selectedId: 'general', searchEnabled: true,
            options: async () => [
                { id: 'general', label: '通用模型' }, { id: 'code', label: '编程模型' },
                { id: 'offline', label: '离线模型', disabled: true }
            ],
            onSelect: option => { feedback.toast(option.label); return true; }
        }, scope);
    });

    add('StateDot', '连接状态 · 完成、进行中、警告与错误', (host, create, feedback, scope) => {
        for (const state of ['done', 'ongoing', 'warning', 'error']) {
            const line = document.createElement('div');
            const dot = document.createElement('span');
            line.append(dot, ' ' + state);
            host.append(line);
            VCPUIUX.mountStateDot(dot, { state }, scope);
        }
    });

    add('RiskConfirmation', '勾选确认后才允许继续', (host, create, feedback, scope) => {
        const button = create('Button', { label: '查看风险提示', variant: 'outline' });
        const dialog = VCPUIUX.mountRiskConfirmation({
            title: '替换配置', description: '此操作会覆盖同名配置。本示例不会写入文件。',
            open: false, acknowledged: false, acknowledgeLabel: '我已了解',
            cancelLabel: '取消', confirmLabel: '继续',
            onAcknowledgedChange: value => dialog.setAcknowledged(value),
            onCancel: () => dialog.setOpen(false),
            onConfirm: () => { dialog.setOpen(false); feedback.toast('已确认'); }
        }, scope);
        button.element.onclick = () => { dialog.setAcknowledged(false); dialog.setOpen(true); };
        host.append(button.element);
        return dialog.modal.root;
    });
}
