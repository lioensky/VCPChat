'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function makeElement() {
    return {
        hidden: true,
        textContent: '',
        title: '',
        listeners: {},
        addEventListener(type, listener) {
            (this.listeners[type] ||= []).push(listener);
        },
        click() {
            for (const listener of this.listeners.click || []) {
                listener();
            }
        },
    };
}

function createHarness() {
    const elements = {
        'unsaved-dialog': makeElement(),
        'unsaved-dialog-message': makeElement(),
        'unsaved-document-name': makeElement(),
        'unsaved-cancel-btn': makeElement(),
        'unsaved-discard-btn': makeElement(),
        'unsaved-save-btn': makeElement(),
        'document-workspace': makeElement(),
        'welcome-state': makeElement(),
        'loading-state': makeElement(),
    };
    const rootDir = path.resolve(__dirname, '..');
    const context = {
        window: null,
        document: {
            body: { classList: { add() {}, remove() {} } },
            createElement: () => makeElement(),
        },
        console,
        setTimeout,
        clearTimeout,
    };
    context.window = context;
    vm.createContext(context);

    for (const relPath of [
        'ScriptoriumModules/vdoc-core.js',
        'ScriptoriumModules/scriptorium-document-store.js',
        'ScriptoriumModules/scriptorium-session.js',
    ]) {
        const fullPath = path.join(rootDir, relPath);
        vm.runInContext(fs.readFileSync(fullPath, 'utf8'), context, {
            filename: fullPath,
        });
    }

    const store = context.ScriptoriumDocumentStore.createDocumentStore({
        core: context.VDocCore,
    });

    let overlayActive = false;
    let chooseOpenCount = 0;
    context.ScriptoriumFileViews = {
        overlay: () => (overlayActive ? { active: () => true } : null),
    };

    const session = context.ScriptoriumSession.createSessionController({
        core: context.VDocCore,
        documentPort: store,
        containerModule: {
            unpack: async () => ({}),
            pack: async () => new Uint8Array(),
        },
        historyPort: {
            finalize() {},
            reset() {},
            capture() {},
        },
        persistencePort: {
            chooseOpen: async () => {
                chooseOpenCount += 1;
                return { success: false };
            },
            readPath: async () => ({ success: false }),
            listRecent: async () => [],
        },
        elements,
    });
    session.bind();

    return {
        core: context.VDocCore,
        store,
        session,
        elements,
        setOverlayActive(active) {
            overlayActive = active;
        },
        getChooseOpenCount() {
            return chooseOpenCount;
        },
    };
}

test('showHome 舍弃修改后清除 dirty，再次打开不再重复弹出未保存提示', async () => {
    const h = createHarness();
    h.store.replaceDocument(
        h.core.createDocument({ title: '导入文稿' }),
        { name: '导入文稿.vdocx', dirty: true }
    );
    assert.equal(h.store.status().dirty, true);

    const homePromise = h.session.showHome();
    await Promise.resolve();
    assert.equal(h.elements['unsaved-dialog'].hidden, false);
    h.elements['unsaved-discard-btn'].click();
    assert.equal(await homePromise, true);
    assert.equal(h.store.status().dirty, false);

    const openPromise = h.session.open();
    await Promise.resolve();
    assert.equal(h.elements['unsaved-dialog'].hidden, true);
    await openPromise;
    assert.equal(h.getChooseOpenCount(), 1);
});

test('showHome 取消时不清除 dirty，仍留在当前文稿', async () => {
    const h = createHarness();
    h.store.replaceDocument(
        h.core.createDocument({ title: '草稿' }),
        { name: '草稿.vdocx', dirty: true }
    );

    const homePromise = h.session.showHome();
    await Promise.resolve();
    h.elements['unsaved-cancel-btn'].click();
    assert.equal(await homePromise, false);
    assert.equal(h.store.status().dirty, true);
});

test('open 舍弃修改但选框取消时保留 dirty；若打开为文件覆盖层则清除底层 dirty', async () => {
    const h = createHarness();
    h.store.replaceDocument(
        h.core.createDocument({ title: '待替换' }),
        { name: '待替换.vdocx', dirty: true }
    );

    const cancelDialogPromise = h.session.open();
    await Promise.resolve();
    h.elements['unsaved-discard-btn'].click();
    await cancelDialogPromise;
    assert.equal(h.store.status().dirty, true);

    h.setOverlayActive(true);
    const overlayOpenPromise = h.session.open();
    await Promise.resolve();
    h.elements['unsaved-discard-btn'].click();
    await overlayOpenPromise;
    assert.equal(h.store.status().dirty, false);
});
