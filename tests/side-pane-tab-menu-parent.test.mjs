import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createSidePaneController } from '../modules/ui-system/side-pane/side-pane-controller.js';

test('a tab menu left open closes when the conversation changes, so "close all" cannot close the new tabs', async t => {
    const { window } = new JSDOM(`<aside><div class="side-pane-tabs"></div><div class="side-pane-content-container"></div>
        <div id="sidePaneTabContextMenu" role="menu" hidden>${['close-tab', 'close-others', 'close-all'].map(a => `<button role="menuitem" data-action="${a}">${a}</button>`).join('')}</div></aside>`);
    const doc = window.document, root = doc.querySelector('aside'), menu = doc.getElementById('sidePaneTabContextMenu');
    const controller = createSidePaneController({
        root, tabListElement: root.querySelector('.side-pane-tabs'), contentContainer: root.querySelector('.side-pane-content-container'),
        providers: { probe: { mountTab: () => ({ dispose() {} }) } },
    });
    t.after(async () => { await controller.dispose(); window.close(); });
    const parent = topicId => ({ itemId: 'agent', itemType: 'agent', topicId });
    const open = async id => controller.openTab({ id, kind: 'probe', title: id, closable: true, scopeMode: 'topic', parent: parent(id) });
    controller.setParent(parent('two'));
    await open('two');
    controller.setParent(parent('one'));
    await open('one');
    const tab = [...doc.querySelectorAll('[role="tab"]')].find(node => node.textContent.includes('one'));
    tab.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    assert.equal(menu.hidden, false);

    controller.setParent(parent('two'));
    const menuStayedOpen = !menu.hidden;
    if (menuStayedOpen) menu.querySelector('[data-action="close-all"]').click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(controller.getSnapshot().tabs.map(tab => tab.id).filter(id => ['one', 'two'].includes(id)).sort(), ['one', 'two']);
    assert.equal(menuStayedOpen, false);
});
