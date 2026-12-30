// The adapter owns lazy imports from vendor/webawesome-runtime/dist-cdn/components/
// and the shared theme lease. VCPUI itself can already be backed by WA.
import VCPWebAwesome from './webawesome-adapter.js';
import { WEB_AWESOME_VERSION } from './webawesome-runtime-manifest.js';

const samples = [
    ['Button', (host, create) => {
        host.append(create('Button', { label: '保存', size: 'sm' }).element,
            create('Button', { label: '处理中', loading: true, size: 'sm' }).element,
            create('Button', { label: '不可用', disabled: true, size: 'sm' }).element);
    }, (host) => {
        host.append(VCPWebAwesome.create('button', { variant: 'brand', size: 's' }, '保存'),
            VCPWebAwesome.create('button', { loading: true, size: 's' }, '处理中'),
            VCPWebAwesome.create('button', { disabled: true, size: 's' }, '不可用'));
    }],
    ['Input', (host, create) => {
        host.append(create('Input', { placeholder: '搜索组件' }).element,
            create('Input', { value: '格式错误', invalid: true }).element,
            create('Input', { placeholder: '不可用', disabled: true }).element);
    }, (host) => {
        const invalid = VCPWebAwesome.create('input', { value: '格式错误', 'aria-invalid': 'true' });
        invalid.setCustomValidity('格式错误');
        host.append(VCPWebAwesome.create('input', { placeholder: '搜索组件' }), invalid,
            VCPWebAwesome.create('input', { placeholder: '不可用', disabled: true }));
    }],
    ['Select', (host, create) => {
        const options = ['自动', '浅色', '深色'];
        for (const disabled of [false, true]) {
            host.append(create('Select', { options, value: '自动', disabled }).element);
        }
    }, (host) => {
        for (const disabled of [false, true]) {
            const options = ['自动', '浅色', '深色'].map(value => VCPWebAwesome.create('option', { value }, value));
            host.append(VCPWebAwesome.create('select', { value: '自动', disabled }, options));
        }
    }],
    ['Tooltip', (host, create) => {
        const trigger = create('Button', { label: '查看提示', variant: 'outline' });
        host.append(trigger.element);
        host.append(create('Tooltip', { trigger, content: '操作说明' }).element);
    }, (host) => {
        const id = 'tip-' + crypto.randomUUID();
        host.append(VCPWebAwesome.create('button', { id, appearance: 'outlined' }, '查看提示'),
            VCPWebAwesome.create('tooltip', { for: id }, '操作说明'));
    }],
    ['Dialog', (host, create) => {
        const button = create('Button', { label: '打开对话框', variant: 'outline' });
        button.element.onclick = () => {
            const modal = create('Modal', { title: '确认设置', content: '按 Escape 关闭。' });
            host.append(modal.element);
        };
        host.append(button.element);
    }, (host) => {
        const button = VCPWebAwesome.create('button', { appearance: 'outlined' }, '打开对话框');
        const dialog = VCPWebAwesome.create('dialog', { label: '确认设置' }, '按 Escape 关闭。');
        button.onclick = () => { dialog.open = true; };
        host.append(button, dialog);
    }]
];

export function mountWebAwesomeComparison(host, { scope, example, create }) {
    const root = document.createElement('div');
    root.className = 'vcp-ui-wa-comparison';
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = '正在加载 Web Awesome ' + WEB_AWESOME_VERSION;
    root.append(status);
    host.append(root);
    const panels = samples.map(([name, vcp, wa]) => {
        const grid = document.createElement('div');
        grid.className = 'vcp-ui-wa-grid';
        const column = label => {
            const panel = document.createElement('article');
            panel.className = 'vcp-ui-wa-sample';
            const heading = document.createElement('h4');
            heading.textContent = name + ' · ' + label;
            panel.append(heading);
            grid.append(panel);
            return panel;
        };
        root.append(grid);
        example(column('VCPUI'), vcp);
        return [column('Web Awesome'), wa];
    });
    VCPWebAwesome.loadComponents().then(() => {
        if (!scope.active) return;
        for (const [panel, render] of panels) example(panel, render);
        status.textContent = 'Web Awesome ' + WEB_AWESOME_VERSION + ' · 右列调用前请先 await VCPWebAwesome.loadComponents()';
        root.dataset.ready = 'true';
    }).catch(error => {
        if (!scope.active) return;
        root.dataset.ready = 'error';
        status.replaceChildren(create('Alert', { variant: 'danger', title: 'Web Awesome 对照加载失败',
            message: '请检查离线资源。其他示例仍可使用。' }).element);
        console.warn('[Showcase] Web Awesome', error);
    });
}
