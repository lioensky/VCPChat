'use strict';
// Run with the repository Electron executable, not with node --test.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, ipcMain } = require('electron');
const { initializeTopicLibrary } = require('../../modules/ipc/topicLibraryHandlers');
const { HistoryMutationQueue } = require('../../modules/services/historyMutationQueue');
const { createTopicArchiveHost } = require('../../modules/services/topicArchiveHost');
const { getArchiveFence } = require('../../VCPDistributedServer/Plugin/VCPMobileSync/sync/archiveFence');
const AgentConfigManager = require('../../modules/utils/agentConfigManager');
const { ChatDataServiceFacade } = require('../../modules/services/chatDataService');

async function main() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vchat-topic-library-smoke-'));
    let cds;
    try {
        app.setPath('userData', root);
        await app.whenReady();
        const agentDir = path.join(root, 'Agents');
        const groupDir = path.join(root, 'AgentGroups');
        const userDataDir = path.join(root, 'UserData');
        const historyQueue = new HistoryMutationQueue({ userDataDir });
        const scope = { itemType: 'agent', itemId: 'a' };
        const topicId = 't';
        await fs.mkdir(path.join(agentDir, scope.itemId), { recursive: true });
        await fs.writeFile(path.join(agentDir, scope.itemId, 'config.json'), JSON.stringify({ name: 'Smoke agent', topics: [{ id: topicId, name: 'Smoke topic' }] }));
        const history = historyQueue.getHistoryPath(scope.itemId, topicId);
        await fs.mkdir(path.dirname(history), { recursive: true });
        await fs.writeFile(history, JSON.stringify([{ role: 'assistant', id: 'm1', agentId: scope.itemId, content: 'Verified in a native window', timestamp: 1 }]));
        if (process.env.VCPCHAT_ARCHIVE_TEST_CDS) {
            cds = new ChatDataServiceFacade({ appDataPath: root, binaryPath: path.resolve(process.env.VCPCHAT_ARCHIVE_TEST_CDS),
                requireTopicArchive: true, tantivyEnabled: false });
            assert.ok(await cds.startShadowMode());
            assert.equal(cds.lifecycle.handshake.topicArchiveV1, true);
            await cds.client.reconcile();
            assert.equal((await cds.client.status()).messages, 1);
        }
        const mainWindow = new BrowserWindow({ show: false });
        await mainWindow.loadURL('about:blank');
        const agentConfigManager = new AgentConfigManager(agentDir);
        const fence = getArchiveFence(root);
        const archiveHost = createTopicArchiveHost({ agentDir, groupDir, historyQueue, agentConfigManager,
            runGroupConfigOperation: () => assert.fail('unexpected group operation'),
            admission: { withIdleTopic: (_scope, operation) => operation() },
            withExclusiveSync: (target, operation) => fence.withExclusiveArchive(target, operation),
        });
        initializeTopicLibrary({ getMainWindow: () => mainWindow, agentDir, groupDir, historyQueue,
            agentConfigManager, archiveHost, statePath: path.join(root, 'batch.json'), jev: {
                getStatus: async () => ({ configured: true }),
                decide: async (state, questions) => {
                    assert.match(state.summary, /Verified in a native window/);
                    assert.doesNotMatch(state.summary, /Smoke topic/);
                    assert.equal(questions.topic_classification.criteria.category_1, '开发测试');
                    return { answers: { topic_classification: { choice: 'category_1' } } };
                },
            } });
        ipcMain.emit('open-topic-library', { sender: mainWindow.webContents, senderFrame: mainWindow.webContents.mainFrame }, scope);
        const win = BrowserWindow.getAllWindows().find(item => item !== mainWindow);
        assert.ok(win, 'independent window registered');
        const run = script => win.webContents.executeJavaScript(script);
        async function expect(script) {
            for (let i = 0; i < 150; i++) {
                if (await run(script)) return;
                await delay(40);
            }
            throw new Error(`Native window did not reach ${script}: ${await run('document.body.innerText')}`);
        }
        await expect("document.querySelector('.card')?.textContent.includes('尚无摘要')");
        await assert.rejects(fs.stat(path.join(path.dirname(history), 'outline.json')), { code: 'ENOENT' });
        await run("document.getElementById('select-page').click(); document.getElementById('generate').click();");
        await expect("document.querySelector('.card')?.textContent.includes('Verified in a native window')");
        await expect("document.getElementById('batch-status').textContent.includes('完成')");
        assert.equal(JSON.parse(await fs.readFile(path.join(path.dirname(history), 'outline.json'), 'utf8')).rows[0].id, 'm1');
        await expect("!document.getElementById('category-save').disabled");
        await run("document.getElementById('category-name').value = '开发测试'; document.getElementById('category-form').requestSubmit();");
        await expect("document.querySelector('#category-edit [data-category]')?.textContent === '开发测试' && !document.getElementById('category-assign').disabled");
        await run(`const edit = document.getElementById('category-edit'); edit.selectedIndex = 1;
            edit.dispatchEvent(new Event('change')); document.getElementById('category-assign').click();`);
        await expect("document.querySelector('.category-badge')?.textContent === '开发测试'");
        const config = JSON.parse(await fs.readFile(path.join(agentDir, scope.itemId, 'config.json'), 'utf8'));
        assert.equal(config.topics[0].categoryId, config.topicCategories[0].id);
        await expect(`(() => {
            const row = document.getElementById('category-filter');
            return !row.hasAttribute('popover') && row.getBoundingClientRect().top >= row.previousElementSibling.getBoundingClientRect().bottom
                && [...row.querySelectorAll('label')].map(label => label.textContent).join() === '未分类,开发测试';
        })()`);
        await expect(`(() => {
            const bar = document.getElementById('distribution-bar');
            const legend = document.getElementById('distribution-legend');
            return document.getElementById('distribution-scope').textContent === '活跃话题 · 全部 1 条'
                && bar.clientWidth > 0 && bar.children.length === 1 && Math.abs(bar.firstElementChild.getBoundingClientRect().width - bar.clientWidth) < 1
                && [...legend.querySelectorAll('.distribution-count')].map(node => node.textContent).join() === '1,0';
        })()`);
        await run(`document.querySelector('#category-filter-choices input[value=""]').click()`);
        await expect("document.getElementById('status').textContent === '没有匹配的话题'");
        assert.equal(await run("document.getElementById('distribution-scope').textContent"), '活跃话题 · 全部 1 条');
        await run("document.querySelector('#category-filter-choices label:last-child input').click()");
        await expect("document.querySelector('.category-badge')?.textContent === '开发测试' && document.querySelectorAll('#category-filter-choices input:checked').length === 2");
        await run("document.getElementById('category-filter-clear').click()");
        await expect("document.getElementById('category-filter-clear').disabled && !document.querySelector('#category-filter-choices input:checked') && document.querySelector('[data-topic=t]')");
        await run("document.getElementById('select-page').click()");
        await agentConfigManager.updateAgentConfig(scope.itemId, latest => ({ ...latest,
            topics: [...latest.topics, ...Array.from({ length: 25 }, (_, i) => ({ id: `extra${i}`, name: `Extra ${i}` }))] }));
        await run(`const sort = document.getElementById('sort'); sort.value = 'manual'; sort.dispatchEvent(new Event('change'));
            const size = document.getElementById('page-size'); size.value = '25'; size.dispatchEvent(new Event('change'));`);
        await expect("document.getElementById('page').textContent === '1 / 2' && !document.getElementById('mark-source').disabled");
        await run("document.getElementById('mark-source').click(); document.getElementById('next').click();");
        await expect("document.getElementById('page').textContent === '2 / 2'");
        await agentConfigManager.updateAgentConfig(scope.itemId, latest => ({ ...latest,
            topics: [...latest.topics, { id: 'late', name: 'Concurrent topic' }] }));
        await run("document.querySelector('[data-topic=extra24]').click(); document.getElementById('move-after').click();");
        await expect("!document.getElementById('order-source').textContent && document.querySelector('[data-topic=late]')");
        const latest = await agentConfigManager.readAgentConfig(scope.itemId);
        assert.deepEqual(latest.topics.slice(-3).map(row => row.id), ['extra24', topicId, 'late']);
        await run("document.getElementById('clear-selection').click(); document.querySelector('[data-topic=t]').click(); document.getElementById('jev-overwrite').click(); document.getElementById('jev-preview').click();");
        await expect("document.getElementById('jev-dialog').open && document.getElementById('jev-counts').textContent.includes('就绪 1')");
        await run("document.getElementById('jev-ready').click()");
        await expect("document.getElementById('jev-status').textContent.includes('已分类 1')");
        const result = await agentConfigManager.readAgentConfig(scope.itemId);
        assert.ok(result.topics.find(row => row.id === topicId).categoryJobId);
        await expect(`(() => {
            const bar = document.getElementById('distribution-bar');
            if (bar.children.length !== 2) return false;
            const [first, second] = bar.children;
            const a = first.getBoundingClientRect(), b = second.getBoundingClientRect();
            return b.left - a.right >= 2 && parseFloat(getComputedStyle(first).borderRadius) > 0
                && parseFloat(getComputedStyle(second).borderRadius) > 0 && Math.abs(a.width - 26 * b.width) < 1;
        })()`);
        const visibleActions = prefix => `Array.from(document.querySelectorAll('#${prefix}-section .task-actions button'))
            .filter(button => getComputedStyle(button).display !== 'none').map(button => button.id).join() === '${prefix}-acknowledge'`;
        await expect(visibleActions('batch'));
        await expect(visibleActions('jev'));
        await run("document.getElementById('jev-acknowledge').click()");
        await expect("getComputedStyle(document.getElementById('jev-section')).display === 'none'");
        assert.equal(await run('window.topicLibrary.classificationStatus()'), null);
        await assert.rejects(fs.stat(path.join(root, 'classification-batch.json')), { code: 'ENOENT' });
        assert.deepEqual(await agentConfigManager.readAgentConfig(scope.itemId), result);
        await expect(visibleActions('batch'));
        await run("document.getElementById('batch-acknowledge').click()");
        await expect("getComputedStyle(document.getElementById('batch-section')).display === 'none'");
        assert.equal(await run('window.topicLibrary.batchStatus()'), null);
        await assert.rejects(fs.stat(path.join(root, 'batch.json')), { code: 'ENOENT' });
        await expect("document.querySelector('.category-badge')?.textContent === '开发测试'");
        assert.equal(JSON.parse(await fs.readFile(path.join(path.dirname(history), 'outline.json'), 'utf8')).rows[0].id, 'm1');
        const historyBytes = await fs.readFile(history, 'utf8');
        const archivePath = path.join(userDataDir, scope.itemId, 'archived-topics', topicId, 'history.json');
        await run("window.confirm = () => true; document.getElementById('archive-move').click()");
        await expect("document.getElementById('archive-result').textContent.includes('归档成功 1 项')");
        await assert.rejects(fs.stat(history), { code: 'ENOENT' });
        assert.equal(await fs.readFile(archivePath, 'utf8'), historyBytes);
        if (cds) {
            await cds.client.reconcile();
            assert.equal((await cds.client.status()).messages, 1, 'archiving must not tombstone the indexed message');
        }
        await run("const loc = document.getElementById('location'); loc.value = 'archive'; loc.dispatchEvent(new Event('change'));");
        await expect("document.querySelector('.card')?.textContent.includes('Verified in a native window')");
        await run("document.querySelector('.card').click(); document.getElementById('select-page').click()");
        await expect("document.getElementById('preview').textContent.includes('Verified in a native window')");
        await run("document.getElementById('archive-move').click()");
        await expect("document.getElementById('archive-result').textContent.includes('恢复成功 1 项')");
        assert.equal(await fs.readFile(history, 'utf8'), historyBytes);
        await assert.rejects(fs.stat(archivePath), { code: 'ENOENT' });
        if (cds) {
            await cds.client.reconcile();
            assert.equal((await cds.client.status()).messages, 1, 'restore must retain the original live message');
        }
        const locScript = `value => { const el = document.getElementById('location'); el.value = value; el.dispatchEvent(new Event('change')); }`;
        await run(`(() => { (${locScript})('active'); const size = document.getElementById('page-size'); size.value = '50'; size.dispatchEvent(new Event('change')); })()`);
        await expect("document.querySelector('[data-topic=t]') !== null");
        await run("document.querySelector('[data-topic=t]').click(); document.getElementById('archive-move').click()");
        await expect("!document.querySelector('[data-topic=t]')");
        await assert.rejects(win.webContents.executeJavaScript(`window.topicLibrary.moveArchive(${JSON.stringify({ ...scope, topicIds: [topicId], action: 'purge' })})`));
        const ownerDir = path.join(userDataDir, scope.itemId, 'topics');
        const childOf = async (id, parentTopicId) => {
            const child = path.join(ownerDir, id);
            await fs.mkdir(child, { recursive: true });
            await fs.writeFile(path.join(child, 'sidechat-child.json'), JSON.stringify({ schemaVersion: 1, ephemeral: true,
                agentId: scope.itemId, topicId: id, parentTopicId }));
            return child;
        };
        const targetChild = await childOf('sidechat_1_aa', topicId);
        const unrelatedChild = await childOf('sidechat_1_bb', 'late');
        await run(`(${locScript})('archive')`);
        await expect("document.querySelector('[data-topic=t]') !== null");
        await run("window.confirm = () => true; document.getElementById('select-page').click(); document.getElementById('archive-purge').click()");
        await expect("document.getElementById('archive-result').textContent.includes('永久删除成功 1 项')");
        await assert.rejects(fs.stat(archivePath), { code: 'ENOENT' });
        assert.deepEqual((await agentConfigManager.readAgentConfig(scope.itemId)).archivedTopics, []);
        await assert.rejects(fs.stat(targetChild), { code: 'ENOENT' });
        assert.ok((await fs.stat(unrelatedChild)).isDirectory());
        if (cds) {
            await cds.client.reconcile();
            assert.equal((await cds.client.status()).messages, 0, 'permanent deletion removes live indexed messages');
            process.stdout.write('Real CDS archive and purge reconciliation passed\n');
        }
        process.stdout.write('Topic library native Electron smoke passed\n');
    } finally {
        for (const win of BrowserWindow.getAllWindows()) win.destroy();
        await cds?.stop();
        await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    }
}
app.on('window-all-closed', () => {});
main().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
