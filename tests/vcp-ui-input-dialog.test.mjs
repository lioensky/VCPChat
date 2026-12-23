import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

test('the confirm button in an InputDialog submits the value', async () => {
    const dom = new JSDOM('<!doctype html><html><body class="vcp-ui-scope"></body></html>', {
        url: 'https://vcpchat.local/', pretendToBeVisual: true,
    });
    const names = ['window', 'document', 'CustomEvent', 'Event', 'Node', 'HTMLElement', 'HTMLButtonElement', 'requestAnimationFrame'];
    const previous = names.map(name => globalThis[name]);
    names.forEach(name => { globalThis[name] = dom.window[name]; });
    try {
        const { default: VCPUI } = await import(`../modules/ui-system/vcp-ui.js?test=${Date.now()}`);
        const open = options => {
            const result = VCPUI.feedback.prompt({ title: '名称', confirmLabel: '确定', ...options });
            const root = dom.window.document.querySelector('.vcp-ui-dialog-host');
            return { result, root, input: root.querySelector('input'),
                confirm: [...root.querySelectorAll('button')].find(button => button.textContent.includes('确定')) };
        };
        const filled = open();
        filled.input.value = ' 新名字 ';
        filled.confirm.click();
        assert.equal(await filled.result, '新名字');

        const required = open({ required: true });
        required.confirm.click();
        assert.equal(required.root.querySelector('.vcp-ui-dialog-error').textContent, '此项不能为空');
        VCPUI.feedback.cancelAll();
        assert.equal(await required.result, null);
    } finally {
        names.forEach((name, index) => { globalThis[name] = previous[index]; });
        dom.window.close();
    }
});
