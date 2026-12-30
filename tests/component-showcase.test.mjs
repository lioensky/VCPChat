import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Script } from 'node:vm';
import { JSDOM } from 'jsdom';

test('component library mounts real examples and owns its preview and feedback', async t => {
    const dom = new JSDOM('<html data-ui-mode="next"><body data-vcp-theme="light"><div class="vcp-ui-scope"></div></body></html>', {
        url: 'https://vcpchat.local/', pretendToBeVisual: true,
    });
    const { window } = dom;
    const { document } = window;
    const require = createRequire(import.meta.url);
    window.VCPLifecycle = require('../modules/ui-system/lifecycle-scope.js');
    window.VCPContributions = require('../modules/ui-system/contribution-registry.js');
    for (const key of ['window', 'document', 'Node', 'Element', 'Event', 'CustomEvent', 'HTMLElement',
        'HTMLButtonElement', 'HTMLInputElement', 'HTMLSelectElement', 'Option', 'MutationObserver', 'getComputedStyle']) {
        globalThis[key] = window[key];
    }
    await import('../modules/ui-system/component-showcase.js');
    const { default: adapter } = await import('../modules/ui-system/webawesome-adapter.js');
    // JSDOM has no ElementInternals form association. Exercise the fallback
    // and the comparison renderer without booting the vendor runtime.
    const loader = t.mock.method(adapter, 'loadComponents', async () => { throw new Error('offline fixture'); });
    const warn = t.mock.method(console, 'warn', () => {});
    const { VCPUI } = window;
    const app = window.nextUiApps.get('ui-component-library');
    const container = document.querySelector('.vcp-ui-scope');
    const unmount = app.mount(container);
    t.after(async () => { await unmount(); window.close(); });
    const root = container.firstElementChild;
    const section = name => root.querySelector('[data-component="' + name.toLowerCase() + '"]');
    for (const { name, category } of VCPUI.manifest) {
        const entry = section(name);
        assert.equal(entry.parentElement.firstElementChild.dataset.categoryHeading, category, name);
        assert.ok(entry.querySelector('.vcp-ui-showcase-demo > :first-child').childElementCount, name);
        assert.match(entry.querySelector('code').textContent, /VCPUI\.create\(/, name);
    }
    for (const code of root.querySelectorAll('code')) {
        assert.doesNotThrow(() => new Script(code.textContent));
    }
    const click = (parent, label) => [...parent.querySelectorAll('button')].find(item => item.textContent.trim().endsWith(label)).click();
    let copied;
    Object.defineProperty(globalThis.navigator, 'clipboard', {
        configurable: true, value: { writeText: async value => { copied = value; } }
    });
    t.after(() => { delete globalThis.navigator.clipboard; });
    click(section('Button'), '复制代码');
    await Promise.resolve();
    assert.equal(copied, section('Button').querySelector('code').textContent);
    assert.match(copied, /create\('Button'/);
    await Promise.resolve();
    assert.equal(root.querySelector('.vcp-ui-wa-comparison').dataset.ready, 'error');
    assert.equal(warn.mock.calls.at(-1).arguments[1].message, 'offline fixture');
    warn.mock.restore();
    click(root, '深色');
    click(root, '紧凑');
    assert.equal(root.dataset.previewTheme, 'dark');
    assert.equal(root.dataset.density, 'compact');
    assert.equal(document.body.dataset.vcpTheme, 'light');
    assert.equal(container.dataset.density, undefined);
    const loading = section('IconButton').querySelector('[aria-busy="true"]');
    assert.ok(loading.disabled);
    const trigger = section('Tooltip').querySelector('button');
    trigger.focus();
    assert.equal(trigger.parentElement.dataset.state, 'open');
    trigger.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
    assert.equal(trigger.parentElement.dataset.state, 'closed');
    const field = section('Field').querySelector('input');
    assert.equal(field.getAttribute('aria-invalid'), 'true');
    field.value = 'name@example.com';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    assert.equal(field.getAttribute('aria-invalid'), 'false');
    const select = section('Select').querySelector('select');
    select.value = '浅色';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    click(section('Select'), '添加高对比度');
    assert.equal(select.value, '浅色');
    for (const [name, role] of [['Tabs', 'tab'], ['SegmentedControl', 'radio']]) {
        const items = section(name).querySelectorAll('[role="' + role + '"]:not(:disabled)');
        items[0].focus();
        items[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        assert.equal(document.activeElement, items[1]);
    }
    const shell = section('AppPageShell');
    for (const expected of ['true', 'false']) {
        click(shell, '切换内嵌模式');
        assert.equal(shell.querySelector('.vcp-ui-page-shell').dataset.embedded, expected);
        assert.equal(Boolean(shell.querySelector('.vcp-ui-window-controls')), expected === 'false');
    }
    const form = section('SettingsActionBar').querySelector('form');
    assert.equal(form.dispatchEvent(new Event('submit', { cancelable: true })), false);
    assert.equal(form.querySelector('footer').dataset.state, 'saving');
    assert.ok(form.querySelector('[type="submit"]').disabled);
    form.dispatchEvent(new CustomEvent('vcp-settings-save-result', { detail: { success: false } }));
    assert.equal(form.querySelector('footer').dataset.state, 'error');
    assert.equal(form.querySelector('[type="submit"]').disabled, false);
    click(section('InputDialog'), '输入项目名');
    const prompt = root.querySelector('.vcp-ui-dialog-form');
    prompt.requestSubmit();
    assert.equal(prompt.querySelector('input').getAttribute('aria-invalid'), 'true');
    prompt.querySelector('input').value = 'Test';
    prompt.requestSubmit();
    await Promise.resolve();
    assert.equal(section('InputDialog').querySelector('output').value, 'Test');
    // Settings rows keep the business input as the value owner and step it through the row.
    const fontSize = section('FontSizeRow');
    assert.deepEqual([...fontSize.querySelector('select').options].map(item => item.value), ['small', 'normal', 'large']);
    fontSize.querySelector('.vcp-uiux-font-size-row-arrow').click();
    assert.equal(fontSize.querySelector('select').value, 'large');
    assert.equal(fontSize.querySelector('.vcp-uiux-font-size-row-value').value, '16');
    const stepper = section('NumericStepperRow');
    stepper.querySelector('.vcp-uiux-numeric-stepper-row-arrow').click();
    assert.equal(stepper.querySelector('.vcp-uiux-numeric-stepper-row > input').value, '40');
    assert.equal(stepper.querySelector('.vcp-uiux-numeric-stepper-row-input').value, '40');
    assert.ok(section('ColorPair').querySelector('.vcp-uiux-color-pair input[type="text"]'));
    click(section('RiskConfirmation'), '查看风险提示');
    assert.equal(document.querySelector('.vcp-uiux-modal-root').dataset.previewTheme, 'dark');
    click(document.querySelector('.vcp-uiux-modal-root'), '取消');
    const search = root.querySelector('input[type="search"]');
    search.value = 'missing-component';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    assert.equal(root.querySelectorAll('.vcp-ui-showcase-section:not([hidden])').length, 0);
    assert.equal(root.querySelector('main > .vcp-ui-empty-state').hidden, false);
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const external = VCPUI.feedback.toast('other owner', { duration: 0 });
    click(section('Toast'), 'info');
    assert.ok(root.querySelector('.vcp-ui-toast'));
    VCPUI.feedback.setLoading(true, 'main');
    click(section('feedback.setLoading'), '模拟加载 1.2 秒');
    assert.equal(document.querySelectorAll('.vcp-ui-loading-layer:not([hidden])').length, 2);
    await unmount();
    assert.equal(container.childElementCount, 0);
    assert.equal(document.querySelectorAll('.vcp-ui-toast').length, 1);
    assert.equal(external.element.isConnected, true);
    assert.equal(document.querySelector('.vcp-ui-loading-label').textContent, 'main');
    VCPUI.feedback.setLoading(false);
    external.destroy();
    assert.equal(document.querySelector('link[data-webawesome-runtime-theme]'), null);
    assert.ok(!window.VCPLifecycle.diagnostics.snapshot().some(item => item.label === 'next:component-showcase'));

    loader.mock.mockImplementation(async () => {});
    window.customElements.define('wa-input', class extends window.HTMLElement {
        setCustomValidity(message) { this.validationMessage = message; }
    });
    window.VCPWebAwesome = { ...adapter, isDefined: () => true };
    const close = app.mount(container);
    await Promise.resolve();
    const comparison = container.querySelector('.vcp-ui-wa-comparison');
    assert.equal(comparison.dataset.ready, 'true');
    assert.equal(comparison.querySelectorAll('code').length, 10);
    for (const code of comparison.querySelectorAll('code')) new Script(code.textContent);
    assert.ok(comparison.querySelector('wa-input[aria-invalid="true"]').validationMessage);
    assert.ok(container.querySelector('[data-component="tooltip"] wa-button'));
    const waSelect = container.querySelector('[data-component="select"] wa-select');
    waSelect.value = '浅色';
    waSelect.dispatchEvent(new Event('change'));
    VCPUI.getController(waSelect).update({ disabled: true });
    assert.equal(waSelect.value, '浅色');
    await close();
    assert.equal(container.childElementCount, 0);
});

test('visually hidden inputs stay inside the scrolling preview', () => {
    const read = name => readFileSync(new URL('../styles/ui-system/' + name, import.meta.url), 'utf8');
    const rule = (css, selector) => css.slice(css.indexOf(selector)).match(/\{([^}]*)\}/)[1];
    // An absolutely positioned input without a positioned ancestor is laid out against the
    // window and adds a second page scrollbar below the preview.
    assert.match(rule(read('components.css'), '.vcp-ui-checkbox {'), /position:\s*relative/);
    const showcase = read('showcase.css');
    assert.match(rule(showcase, '.vcp-ui-showcase-body {'), /position:\s*relative/);
    assert.doesNotMatch(showcase, /!important/);
    const hidden = rule(showcase, ':is(.vcp-uiux-numeric-stepper-row > input, .vcp-uiux-font-size-row > select)');
    assert.match(hidden, /position:\s*absolute/);
    assert.match(hidden, /opacity:\s*0/);
});
