import VCPUI from './vcp-ui.js';
import VCPWebAwesome from './webawesome-adapter.js';
import { register } from './next-ui-apps.js';
import { SEMANTIC_THEME_TOKENS } from '../uiux/generated/providers/theme.js';
import { mountWebAwesomeComparison } from './webawesome-comparison.js';
import { settingsExamples } from './showcase-settings.js';

const categories = {
    foundation: '基础', actions: '操作', forms: '表单', navigation: '导航',
    data: '数据', feedback: '反馈', application: '应用页面', settings: '业务设置', webawesome: 'WA 对照'
};

function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
}

function createIn(scope, name, options) {
    let release;
    const controller = VCPUI.create(name, name === 'Modal' ? {
        ...options,
        onClose(value) {
            release.forget();
            options.onClose?.(value);
        }
    } : options);
    release = scope.own(() => controller.destroy(), name);
    return controller;
}

// The displayed code comes from the function we execute. No eval or HTML interpolation.
function sourceOf(render) {
    const source = render.toString();
    const body = source.slice(source.indexOf('{') + 1, source.lastIndexOf('}'));
    const indent = body.match(/^\n( *)/)?.[1] || '';
    const lines = body.trimEnd().split('\n').slice(1).map(line => line.slice(indent.length));
    const setup = ['// host 为挂载节点，scope 为当前页面的 LifecycleScope'];
    if (body.includes('VCPUIUX.')) setup.push('// 主窗口使用 window.VCPUIUX，独立页面从 modules/uiux/generated/index.js 导入');
    if (body.includes('VCPWebAwesome.')) setup.push('// 在 await VCPWebAwesome.loadComponents() 后调用');
    if (/(?:^|[^.\w])create\(/.test(body)) setup.push('const create = (name, options) => {',
        '    const item = VCPUI.create(name, options);',
        '    scope.own(() => item.destroy(), name);', '    return item;', '};');
    if (/\bfeedback\./.test(body)) setup.push('const feedback = VCPUI.feedback.owner(scope);');
    const code = [...setup, ...lines].map(line => line ? '    ' + line : '');
    return ['function mountExample(host, scope) {', ...code, '}', 'mountExample(host, scope);'].join('\n');
}

function mountShowcase(container, context = {}) {
    const scope = context.scope?.child('next:component-showcase')
        || new window.VCPLifecycle.LifecycleScope('next:component-showcase');
    const create = createIn.bind(null, scope);
    const root = node('div', 'vcp-ui-showcase-root vcp-ui-scope');
    container.append(root);
    scope.own(() => root.remove(), 'showcase-root');
    scope.own(VCPWebAwesome.registerTheme(), 'showcase-wa-theme');
    root.dataset.waScope = 'true';
    const feedback = VCPUI.feedback.owner(scope, { container: root });
    const sidebar = node('aside', 'vcp-ui-showcase-sidebar');
    const nav = node('nav', 'vcp-ui-showcase-nav');
    nav.setAttribute('aria-label', '组件分类');
    const brand = node('div', 'vcp-ui-showcase-brand');
    brand.append(node('span', 'vcp-ui-icon', 'widgets'), node('strong', '', 'UI 组件库'));
    sidebar.append(brand, nav);
    const shell = node('div', 'vcp-ui-showcase-shell');
    const header = node('header', 'vcp-ui-showcase-header');
    const search = create('Input', { type: 'search', leadingIcon: 'search', placeholder: '搜索组件、用途或状态' });
    search.control.setAttribute('aria-label', '搜索组件');
    search.element.classList.add('vcp-ui-showcase-search');
    const tools = node('div', 'vcp-ui-showcase-tools');
    const content = node('main', 'vcp-ui-showcase-content');
    const summary = node('p', 'vcp-ui-showcase-result');
    summary.setAttribute('role', 'status');
    const empty = create('EmptyState', { icon: 'search', title: '没有匹配的组件', description: '换个关键词或清空搜索。' });
    header.append(search.element, tools);
    content.append(node('h1', '', 'UI 组件库'), summary, empty.element);
    const viewport = node('div', 'vcp-ui-showcase-body');
    viewport.append(content);
    shell.append(header, viewport);
    root.append(sidebar, shell);

    function control(label, options, value, apply) {
        const items = Object.entries(options).map(([key, text]) => ({ label: text, value: key }));
        const picker = create('SegmentedControl', { size: 'sm', label, items, value });
        tools.append(picker.element);
        scope.listen(picker.element, 'change', () => apply(picker.element.querySelector('[aria-checked="true"]').dataset.value));
        apply(value);
    }

    const themeRoots = [root];
    let mode;
    function applyTheme(value) {
        mode = value;
        const inherited = document.body.dataset.vcpTheme;
        const theme = mode !== 'auto' ? mode : ['light', 'dark'].includes(inherited)
            ? inherited : document.body.classList.contains('light-theme') ? 'light' : 'dark';
        for (const target of themeRoots) {
            target.dataset.previewTheme = theme;
            for (const [name, token] of Object.entries(SEMANTIC_THEME_TOKENS[theme])) {
                if (mode === 'auto' && inherited === theme) target.style.removeProperty(name);
                else target.style.setProperty(name, token);
            }
        }
        root.classList.toggle('wa-light', theme === 'light');
        root.classList.toggle('wa-dark', theme !== 'light');
    }
    control('预览主题', { auto: '跟随', light: '浅色', dark: '深色' }, 'auto', applyTheme);
    const observer = new MutationObserver(() => { if (mode === 'auto') applyTheme(mode); });
    observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-vcp-theme'] });
    scope.own(() => observer.disconnect(), 'showcase-theme');
    control('预览密度', { comfortable: '舒适', compact: '紧凑' }, VCPUI.getDensity(container),
        value => VCPUI.setDensity(root, value));

    const groups = new Map();
    for (const [id, label] of Object.entries(categories)) {
        const link = node('button', 'vcp-ui-showcase-nav-item', label);
        link.type = 'button';
        link.dataset.category = id;
        const group = node('div', 'vcp-ui-showcase-group');
        const heading = node('h2', 'vcp-ui-showcase-category', label);
        heading.dataset.categoryHeading = id;
        group.append(heading);
        nav.append(link);
        content.append(group);
        groups.set(id, { group, link, entries: [] });
        scope.listen(link, 'click', () => group.scrollIntoView({ block: 'start' }));
    }

    function updateNav() {
        const top = header.getBoundingClientRect().bottom;
        const visible = [...groups.values()].filter(item => !item.group.hidden);
        const active = viewport.scrollTop === 0 ? visible[0]
            : visible.filter(item => item.group.getBoundingClientRect().top <= top + 1).at(-1) || visible[0];
        for (const item of groups.values()) {
            item.link.classList.toggle('is-active', item === active);
            if (item === active) item.link.setAttribute('aria-current', 'location');
            else item.link.removeAttribute('aria-current');
        }
    }
    scope.listen(viewport, 'scroll', updateNav, { passive: true });

    function filter() {
        const query = search.getValue().trim().toLowerCase();
        let count = 0;
        for (const [id, { group, link, entries }] of groups) {
            const matches = entries.filter(({ element, keywords }) => {
                element.hidden = !keywords.includes(query) && !categories[id].includes(query);
                return !element.hidden;
            });
            link.hidden = group.hidden = !matches.length;
            count += matches.length;
        }
        summary.textContent = count + ' 组示例 · 悬停或按 Tab 查看焦点，展开代码可复制。预览只影响本页。';
        empty.element.hidden = count > 0;
        viewport.scrollTop = 0;
        updateNav();
    }

    function example(parent, render, layout = 'row') {
        const host = node('div', 'vcp-ui-showcase-' + layout);
        const details = node('details', 'vcp-ui-showcase-code');
        const title = node('summary', '', '调用代码');
        const code = node('code', '', sourceOf(render));
        const pre = node('pre');
        pre.append(code);
        const copy = create('Button', { label: '复制代码', icon: 'content_copy', size: 'sm', variant: 'outline' });
        const status = node('span', 'vcp-ui-showcase-result');
        status.setAttribute('role', 'status');
        scope.listen(copy.element, 'click', async () => {
            try {
                await navigator.clipboard.writeText(code.textContent);
                if (scope.active) status.textContent = '已复制';
            } catch {
                if (!scope.active) return;
                window.getSelection()?.selectAllChildren(code);
                status.textContent = '已选中代码，请手动复制';
            }
        });
        details.append(title, copy.element, status, pre);
        parent.append(host, details);
        // Some UIUX controls portal a menu or a dialog to document.body.
        const portal = render(host, create, feedback, scope);
        if (portal) {
            portal.classList.add('vcp-ui-scope');
            themeRoots.push(portal);
            applyTheme(mode);
        }
    }

    function section(name, description, render, layout, category, tag) {
        const meta = VCPUI.getComponentMeta(name);
        const { group, entries } = groups.get(category || meta.category);
        const element = node('section', 'vcp-ui-showcase-section');
        element.dataset.component = name.toLowerCase();
        const title = node('header', 'vcp-ui-showcase-section-title');
        const badge = create('Badge', {
            label: tag || (meta.status === 'stable' ? 'Stable' : 'Candidate'),
            variant: meta?.status === 'candidate' ? 'warning' : 'neutral'
        });
        const names = [name, ...(meta?.aliases || [])];
        title.append(node('h3', '', names.join(' / ')), badge.element);
        const demo = node('div', 'vcp-ui-showcase-demo');
        element.append(title, node('p', '', description), demo);
        group.append(element);
        if (render) example(demo, render, layout);
        entries.push({ element, keywords: [...names, description, tag || meta.status,
            demo.firstElementChild?.textContent || ''].join(' ').toLowerCase() });
        return demo;
    }

    section('Badge', '状态、数量与分类标记', (host, create) => {
        for (const variant of ['neutral', 'accent', 'success', 'warning', 'danger']) {
            host.append(create('Badge', { label: variant, variant }).element);
        }
    });

    section('Alert', '信息、成功、警告和错误。第一条可关闭。', (host, create) => {
        for (const [variant, message] of Object.entries({
            info: '已启用自动保存', success: '设置已同步', warning: '连接较慢', danger: '同步失败'
        })) {
            host.append(create('Alert', { variant, message, dismissible: variant === 'info' }).element);
        }
    }, 'stack');

    section('Card', '默认、描边与可选择卡片。点击或按空格切换选中态。', (host, create) => {
        for (const variant of ['default', 'outlined', 'interactive', 'selected']) {
            const interactive = ['interactive', 'selected'].includes(variant);
            const card = create('Card', { title: variant, variant, interactive });
            if (interactive) card.element.addEventListener('click', () => {
                const selected = card.element.dataset.variant !== 'selected';
                card.update({ title: selected ? '已选中' : '可选择', variant: selected ? 'selected' : 'interactive' });
            });
            host.append(card.element);
        }
    });

    section('EmptyState', '空态和下一步操作，仅创建本地示例。', (host, create) => {
        const add = create('Button', { label: '创建示例', icon: 'add', size: 'sm' });
        const empty = create('EmptyState', { title: '还没有项目', description: '创建后会出现在这里。', actions: [add] });
        const list = create('List', { items: [{ label: '示例项目', trailing: '点击移除', onClick: () => host.replaceChildren(empty.element) }] });
        add.element.onclick = () => host.replaceChildren(list.element);
        host.append(empty.element);
    });

    section('Divider', '水平、带标题和垂直分隔', (host, create) => {
        host.append(create('Divider').element, create('Divider', { label: '高级设置' }).element,
            '编辑', create('Divider', { orientation: 'vertical' }).element, '预览');
    });

    section('Skeleton', '加载占位 · 头像、文本、矩形', (host, create) => {
        host.append(create('Skeleton', { variant: 'circle' }).element,
            create('Skeleton', { lines: 3 }).element, create('Skeleton', { variant: 'rect' }).element);
    });

    section('Button', '六种层级、四种尺寸。点击普通按钮体验加载和恢复。', (host, create, feedback, scope) => {
        for (const variant of ['primary', 'secondary', 'outline', 'ghost', 'danger', 'link']) {
            const button = create('Button', { label: variant, variant });
            button.element.onclick = () => {
                button.update({ loading: true });
                scope.timeout(() => button.update({ loading: false }), 900);
            };
            host.append(button.element);
        }
        host.append(create('Divider', { label: '尺寸与状态' }).element);
        for (const size of ['sm', 'md', 'lg', 'xl']) {
            host.append(create('Button', { label: size, size, variant: 'secondary' }).element);
        }
        host.append(create('Button', { label: '处理中', loading: true }).element,
            create('Button', { label: '不可用', disabled: true }).element);
    });

    section('IconButton', '点击切换收藏。另有描边、危险、加载和禁用状态。', (host, create) => {
        const star = create('IconButton', { icon: 'favorite', label: '收藏', active: true });
        star.element.onclick = () => star.update({ active: star.element.dataset.state !== 'active' });
        host.append(star.element, create('IconButton', { icon: 'edit', label: '编辑', variant: 'secondary' }).element,
            create('IconButton', { icon: 'add', label: '添加', variant: 'outline', size: 'sm' }).element,
            create('IconButton', { icon: 'delete', label: '删除', variant: 'danger' }).element,
            create('IconButton', { icon: 'refresh', label: '同步中', loading: true }).element,
            create('IconButton', { icon: 'settings', label: '设置', disabled: true }).element);
    });

    section('Toolbar', '工具分组、分隔符与末端动作', (host, create, feedback) => {
        const undo = create('IconButton', { icon: 'undo', label: '撤销', disabled: true });
        const bold = create('IconButton', { icon: 'format_bold', label: '粗体', active: false });
        const save = create('Button', { label: '保存', size: 'sm' });
        bold.element.onclick = () => bold.update({ active: bold.element.dataset.state !== 'active' });
        save.element.onclick = () => feedback.toast('示例已保存', { variant: 'success' });
        host.append(create('Toolbar', { label: '编辑工具', start: [undo, 'separator', bold], end: [save] }).element);
    });

    section('SegmentedControl', '互斥视图，方向键跳过禁用项', (host, create) => {
        const picker = create('SegmentedControl', { label: '视图', items: [
            { label: '列表', value: 'list', icon: 'view_list' },
            { label: '表格', value: 'table', disabled: true },
            { label: '卡片', value: 'card', icon: 'grid_view' }
        ] });
        const result = document.createElement('output');
        picker.element.onchange = () => { result.value = picker.getValue(); };
        host.append(picker.element, result);
    });

    section('Input', '前后图标、聚焦、只读、格式错误和禁用', (host, create) => {
        const input = create('Input', { placeholder: '搜索话题', leadingIcon: 'search', size: 'lg' });
        const focus = create('Button', { label: '聚焦输入框', size: 'sm', variant: 'outline' });
        focus.element.onclick = () => input.focus();
        host.append(input.element, focus.element,
            create('Input', { value: '只读内容', readonly: true }).element,
            create('Input', { value: '格式错误', invalid: true, trailingIcon: 'error' }).element,
            create('Input', { placeholder: '不可用', disabled: true, size: 'sm' }).element);
    });

    section('Textarea', '多行输入、固定高度、校验错误、只读与禁用', (host, create) => {
        host.append(create('Textarea', { placeholder: '输入说明', rows: 3 }).element,
            create('Textarea', { value: '说明过短', rows: 3, invalid: true, resize: 'none' }).element,
            create('Textarea', { value: '历史版本', rows: 2, readonly: true }).element,
            create('Textarea', { placeholder: '不可用', rows: 2, disabled: true }).element);
    });

    section('Select', '占位、禁用选项、错误、禁用与动态更新', (host, create) => {
        const options = ['自动', '浅色', { label: '深色（不可用）', value: 'dark', disabled: true }];
        const select = create('Select', { placeholder: '选择模式', options });
        const add = create('Button', { label: '添加高对比度', variant: 'outline', size: 'sm' });
        add.element.onclick = () => {
            select.update({ options: [...options, '高对比度'] });
            add.update({ disabled: true });
        };
        host.append(select.element, add.element,
            create('Select', { placeholder: '必选', required: true, options, invalid: true }).element,
            create('Select', { options, value: '自动', disabled: true }).element);
    });

    section('Range', '拖动或用方向键微调，实时显示数值', (host, create) => {
        const result = document.createElement('output');
        result.value = '0.7';
        host.append(result, create('Range', { label: '温度', min: 0, max: 2, step: 0.1, value: 0.7,
            onInput: value => { result.value = value; } }).element,
            create('Range', { label: '禁用', value: 30, disabled: true }).element);
    });

    section('Checkbox', '未选、已选、混合与禁用', (host, create) => {
        host.append(create('Checkbox', { label: '同步' }).element,
            create('Checkbox', { label: '已启用', checked: true }).element,
            create('Checkbox', { label: '部分选择', indeterminate: true }).element,
            create('Checkbox', { label: '不可修改', checked: true, disabled: true }).element);
    });

    section('Switch', '即时设置 · 开、关和禁用', (host, create) => {
        host.append(create('Switch', { label: '自动保存', checked: true }).element,
            create('Switch', { label: '桌面通知', size: 'sm' }).element,
            create('Switch', { label: '不可修改', disabled: true }).element);
    });

    section('Field', '必填、帮助与校验。输入包含 @ 的地址消除错误。', (host, create) => {
        const control = create('Input', { value: 'name' });
        const field = create('Field', { label: '邮箱', control, required: true,
            helper: '用于接收通知', error: '缺少 @' });
        control.element.oninput = () => field.update({ error: control.getValue().includes('@') ? '' : '缺少 @' });
        host.append(field.element);
    });

    section('SettingsSection', '展开或收起真实设置字段', (host, create) => {
        const control = create('Switch', { label: '自动保存' });
        host.append(create('SettingsSection', { title: '编辑偏好', summary: '1 项配置',
            content: control.element, collapsed: false }).element);
    });

    section('SettingsActionBar', '编辑后保存或删除。清空名称再保存可查看失败状态。', (host, create, feedback, scope) => {
        const form = document.createElement('form');
        const input = create('Input', { value: '示例配置', placeholder: '输入配置名' });
        const bar = create('SettingsActionBar', { form, dangerLabel: '删除配置' });
        const status = document.createElement('output');
        status.value = '已保存';
        form.append(input.element, status, bar.element);
        host.append(form);
        form.oninput = () => { status.value = '未保存'; };
        function finish(deleting) {
            input.setDisabled(true);
            status.value = deleting ? '删除中…' : '保存中…';
            scope.timeout(() => {
                const success = deleting || Boolean(input.getValue().trim());
                if (deleting) input.setValue('');
                input.setDisabled(false);
                status.value = deleting ? '已删除' : success ? '已保存' : '保存失败，名称不能为空';
                const type = deleting ? 'vcp-settings-delete-result' : 'vcp-settings-save-result';
                form.dispatchEvent(new CustomEvent(type, { detail: { success } }));
            }, 900);
        }
        form.onsubmit = event => { event.preventDefault(); finish(false); };
        bar.element.querySelector('[data-variant="danger"]').onclick = () => finish(true);
    }, 'column');

    section('Tabs', '方向键、Home 和 End 切换标签，跳过禁用项', (host, create) => {
        const tabs = create('Tabs', { items: [
            { label: '概览', value: 'overview' }, { label: '活动', value: 'activity' },
            { label: '设置', value: 'settings', disabled: true }
        ] });
        const panel = document.createElement('output');
        const show = () => { panel.value = tabs.getValue() === 'overview' ? '共有 3 个项目' : '今天更新了 1 个项目'; };
        tabs.element.onchange = show;
        show();
        host.append(tabs.element, panel);
    }, 'column');

    section('List', '默认、选中、禁用和静态条目。点击切换助手。', (host, create) => {
        const items = ['默认助手', '开发助手', '归档助手'].map((label, index) => ({
            label, icon: 'person', selected: index === 0, disabled: index === 2,
            onClick: () => {
                items.forEach((item, i) => { item.selected = i === index; });
                list.update({ items });
            }
        }));
        items.push({ label: '共 3 位助手', interactive: false, trailing: '2 位可用' });
        const list = create('List', { items }); // ListItem 是同一工厂的别名
        host.append(list.element);
    });

    section('TableFrame', '在数据、加载和空态之间切换', (host, create) => {
        const columns = [{ key: 'name', label: '名称' }, { key: 'status', label: '状态' }];
        const rows = VCPUI.manifest.slice(0, 3);
        const table = create('TableFrame', { columns, rows });
        host.append(table.element);
        for (const label of ['数据', '加载', '空态']) {
            const button = create('Button', { label, size: 'sm', variant: 'outline' });
            button.element.onclick = () => table.update({ loading: label === '加载', rows: label === '空态' ? [] : rows });
            host.append(button.element);
        }
    });

    section('Pagination', '页码与前后翻页，单页时两端禁用', (host, create) => {
        host.append(create('Pagination', { page: 3, total: 128, pageSize: 10 }).element,
            create('Pagination', { total: 0 }).element);
    });

    section('ScrollArea', '滚动浏览清单，查看末端提示', (host, create) => {
        const items = VCPUI.manifest.map(item => ({ label: item.name, trailing: item.status, interactive: false }));
        const area = create('ScrollArea', { content: create('List', { items }).element, label: '组件清单', size: 'sm' });
        const top = create('Button', { label: '回到顶部', variant: 'outline', size: 'sm' });
        const bottom = create('Button', { label: '滚动到底部', variant: 'secondary', size: 'sm' });
        top.element.onclick = () => area.scrollToTop();
        bottom.element.onclick = () => area.scrollToBottom();
        host.append(area.element, top.element, bottom.element);
    });

    section('Tooltip', '悬停或聚焦按钮显示提示，按 Escape 关闭', (host, create) => {
        for (const placement of ['right', 'top', 'bottom', 'left']) {
            const trigger = create('Button', { label: placement, variant: 'outline', size: 'sm' });
            host.append(trigger.element);
            host.append(create('Tooltip', { trigger, placement, content: '操作提示' }).element);
        }
    });

    section('Modal', '三种尺寸，支持 Escape 关闭与焦点恢复', (host, create) => {
        for (const size of ['sm', 'md', 'lg']) {
            const trigger = create('Button', { label: size + ' 弹窗', variant: 'outline' });
            const close = create('Button', { label: '完成' });
            trigger.element.onclick = () => {
                const dialog = create('Modal', { title: '预览设置', size, content: '按 Tab 循环切换焦点。', actions: [close] });
                close.element.onclick = () => dialog.close(true);
                host.append(dialog.element);
            };
            host.append(trigger.element);
        }
    });

    section('Toast', '信息、成功、警告与错误通知。点击可提前关闭。', (host, create, feedback) => {
        for (const variant of ['info', 'success', 'warning', 'error']) {
            const button = create('Button', { label: variant, variant: 'secondary', size: 'sm' });
            button.element.onclick = () => feedback.toast(variant + ' 通知已触发', { variant });
            host.append(button.element);
        }
    });

    section('ConfirmDialog', '普通确认与危险操作，结果只在本页显示', (host, create, feedback) => {
        const result = document.createElement('output');
        for (const danger of [false, true]) {
            const label = danger ? '删除项目' : '保存项目';
            const button = create('Button', { label, variant: danger ? 'danger' : 'primary' });
            button.element.onclick = async () => {
                const ok = await feedback.confirm({ title: label, message: '确认执行示例操作？', danger });
                if (!feedback.disposed) result.value = ok ? '已确认' : '已取消';
            };
            host.append(button.element);
        }
        host.append(result);
    });

    section('InputDialog', '单行必填与多行输入，提交时校验长度', (host, create, feedback) => {
        const result = document.createElement('output');
        for (const multiline of [false, true]) {
            const title = multiline ? '输入说明' : '输入项目名';
            const button = create('Button', { label: title, variant: 'outline' });
            button.element.onclick = async () => {
                const value = await feedback.prompt({ title, multiline, required: true,
                    validate: text => text.length < 3 ? '至少输入 3 个字符' : '' });
                if (!feedback.disposed) result.value = value ?? '已取消';
            };
            host.append(button.element);
        }
        host.append(result);
    });

    section('AsyncBoundary', '内容、加载、出错和空态。出错后可重试。', (host, create, feedback, scope) => {
        const boundary = create('AsyncBoundary', {
            content: '数据已就绪', error: '服务器连接失败', empty: '没有可用数据',
            onRetry: () => {
                boundary.update({ status: 'loading' });
                scope.timeout(() => boundary.update({ status: 'idle' }), 800);
            }
        });
        host.append(boundary.element);
        for (const status of ['idle', 'loading', 'error', 'empty']) {
            const button = create('Button', { label: status, variant: 'secondary', size: 'sm' });
            button.element.onclick = () => boundary.update({ status });
            host.append(button.element);
        }
    });

    section('feedback.setLoading', '阻塞加载遮罩，关闭组件库时自动释放', (host, create, feedback, scope) => {
        const button = create('Button', { label: '模拟加载 1.2 秒', variant: 'secondary' });
        button.element.onclick = () => {
            feedback.setLoading(true, '正在同步组件状态');
            scope.timeout(() => feedback.setLoading(false), 1200);
        };
        host.append(button.element);
    }, 'row', 'feedback', 'API');

    section('AppPageShell', '切换独立与内嵌模式，窗口命令仅在预览区显示', (host, create) => {
        const toggle = create('Button', { label: '切换内嵌模式', size: 'sm' });
        const result = document.createElement('output');
        result.value = '独立窗口';
        const page = create('AppPageShell', {
            title: '项目', embedded: false, pin: false, content: result, actions: [toggle],
            onMinimize: () => { result.value = '最小化'; },
            onMaximize: () => { result.value = '最大化'; },
            onClose: () => { result.value = '关闭'; }
        });
        toggle.element.onclick = () => {
            const embedded = page.element.dataset.embedded !== 'true';
            page.update({ embedded });
            result.value = embedded ? '内嵌页面' : '独立窗口';
        };
        host.append(page.element);
    }, 'column');

    section('WindowControls', '窗口动作演示，不操作当前窗口', (host, create, feedback) => {
        host.append(create('WindowControls', {
            pin: false, onMinimize: () => feedback.toast('最小化'),
            onMaximize: () => feedback.toast('最大化'), onClose: () => feedback.toast('关闭')
        }).element);
    });

    section('创建助手', '创建弹窗的类型选择、名称校验和保存动作，不写入配置。', (host, create, feedback) => {
        const type = create('SegmentedControl', { label: '创建类型', items: [
            { label: '助手', value: 'agent' }, { label: '群组', value: 'group' }
        ] });
        const control = create('Input', { placeholder: '填写名称' });
        const field = create('Field', { label: '名称', control, required: true });
        const save = create('Button', { label: '创建' });
        save.element.onclick = () => {
            const name = control.getValue().trim();
            field.update({ error: name ? '' : '名称不能为空' });
            if (name) feedback.toast((type.getValue() === 'agent' ? '助手' : '群组') + ' · ' + name);
        };
        host.append(type.element, field.element, save.element);
    }, 'row', 'application', '组合');

    settingsExamples((name, description, render, tag = 'UIUX') =>
        section(name, description, render, 'column', 'settings', tag));
    const comparison = section('Web Awesome', 'Button、Input、Select、Tooltip、Dialog 的封装及适配器调用。预览使用项目自带的离线资源。',
        null, null, 'webawesome', 'WA');
    mountWebAwesomeComparison(comparison, { scope, example, create });
    scope.listen(search.element, 'input', filter);
    filter();
    return () => scope.dispose('component-showcase-unmounted');
}

const standaloneHost = document.getElementById('componentShowcaseWindow');
if (standaloneHost) {
    mountShowcase(standaloneHost);
} else {
    register({
        id: 'ui-component-library',
        title: 'UI 组件库',
        icon: 'widgets',
        kind: 'internal',
        mount: mountShowcase,
        openWindow: () => (window.chatAPI || window.electronAPI)?.desktopLaunchVchatApp?.('open-component-showcase-window'),
    });
}
