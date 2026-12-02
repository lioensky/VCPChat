import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binary = path.join(root, 'node_modules/electron/dist', process.platform === 'darwin'
    ? 'Electron.app/Contents/MacOS/Electron' : process.platform === 'win32' ? 'electron.exe' : 'electron');
const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vchat-topic-library-desktop-'));
const appData = path.join(testRoot, 'AppData');
const snapshot = path.join(testRoot, 'before');
const owner = 'archive-desktop-owner';
const topic = 'archive-desktop-topic';
const timeout = 45_000;
const { readOutline } = createRequire(import.meta.url)('../modules/services/topicOutline');
const settings = path.join(appData, 'settings.json');
const config = path.join(appData, 'Agents', owner, 'config.json');
const historyAt = location => path.join(appData, 'UserData', owner, location, topic, 'history.json');
const active = historyAt('topics');
const archive = historyAt('archived-topics');
const history = JSON.stringify([{ id: 'archive-fixture-message', timestamp: 1, role: 'user', content: 'archive fixture history' }]);
const put = async (file, data) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, data); };
const netServer = net.createServer().listen(0, '127.0.0.1');
await once(netServer, 'listening');
const { port } = netServer.address();
await new Promise(resolve => netServer.close(resolve));
let child, exited, browser, logs = '';
try {
    await put(config, JSON.stringify({ id: owner, name: 'Archive fixture', topics: [{ id: topic, createdAt: 1, name: 'Archive fixture topic' }] }));
    await put(active, history);
    await fs.cp(appData, snapshot, { recursive: true });
    const longOwner = 'archive-long-owner';
    const longTopic = 'archive-long-topic';
    const longHistory = path.join(appData, 'UserData', longOwner, 'topics', longTopic, 'history.json');
    const readCorrespondence = 'facet-read-correspondence';
    const unreadCorrespondence = 'facet-unread-correspondence';
    await put(path.join(appData, 'Agents', longOwner, 'config.json'), JSON.stringify({ id: longOwner, name: 'Long transcript fixture',
        topics: [{ id: longTopic, name: 'Long transcript' }, { id: readCorrespondence, name: '新话题 00:45:00' }, { id: unreadCorrespondence, name: 'New dispatch' }] }));
    for (const [id, replied] of [[readCorrespondence, true], [unreadCorrespondence, false]]) {
        const messages = [{ id: `${id}-1`, role: 'assistant', content: 'Dispatch', timestamp: 1 }];
        if (replied) messages.push({ id: `${id}-2`, role: 'user', content: 'Reply', timestamp: 2 });
        await put(path.join(appData, 'UserData', longOwner, 'topics', id, 'history.json'), JSON.stringify(messages));
    }
    await put(longHistory, JSON.stringify(Array.from({ length: 160 }, (_, i) => ({ id: `long-floor-${i}`, role: 'user', timestamp: i + 1,
        content: `Long transcript floor ${i}\n\n${'A separate paragraph for scroll geometry. '.repeat(8)}` }))));
    await readOutline(longHistory);
    const groupId = 'archive-recovery-group';
    const groupTopic = 'archive-recovery-topic';
    const groupConfig = path.join(appData, 'AgentGroups', groupId, 'config.json');
    const groupUserDir = path.join(appData, 'UserData', groupId);
    const groupJournal = path.join(groupUserDir, 'topic-archive-intents', `${groupTopic}.json`);
    await put(groupConfig, JSON.stringify({ id: groupId, name: 'Recovery fixture', mode: 'sequential', members: [],
        topics: [{ id: groupTopic, name: 'Interrupted group move' }] }));
    await put(path.join(groupUserDir, 'archived-topics', groupTopic, 'history.json'), history);
    await put(groupJournal, JSON.stringify({ version: 1, id: 'fixture-interrupted-group-move', action: 'archive',
        scope: { itemType: 'group', itemId: groupId, topicId: groupTopic }, from: 'active', to: 'archive', time: 1, neighbors: {} }));
    await put(settings, JSON.stringify({ uiMode: 'classic', enableDistributedServer: false,
        assistantEnabled: false, ChatDataServiceTantivyEnabled: false }));
    child = spawn(binary, ['.', `--remote-debugging-port=${port}`], {
        cwd: root, env: { ...process.env, VCPCHAT_APP_DATA_DIR: appData, VCPCHAT_E2E_TEST: '1' },
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    exited = once(child, 'exit');
    for (const stream of [child.stdout, child.stderr]) stream.on('data', value => { logs = `${logs}${value}`.slice(-18000); });
    const endpoint = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && child.exitCode === null) {
        if (await fetch(`${endpoint}/json/version`).then(r => r.ok, () => false)) break;
        await delay(100);
    }
    browser = await puppeteer.connect({ browserURL: endpoint, protocolTimeout: timeout });
    const mainTarget = await browser.waitForTarget(target => target.url().includes('/main.html'), { timeout });
    const main = await mainTarget.page();
    const topicSelector = `[data-topic-id="${topic}"][data-item-id="${owner}"]`;
    const click = (page, selector) => page.$eval(selector, element => element.click());
    await main.waitForFunction(() => document.documentElement.dataset.vcpRendererReady === 'true', { timeout });
    await main.waitForSelector(`#agentList > [data-item-id="${owner}"]`, { timeout });
    await click(main, `#agentList > [data-item-id="${owner}"]`);
    await main.waitForFunction(() => document.querySelector('#chatMessages')?.textContent.includes('archive fixture history'), { timeout });
    await click(main, '.sidebar-tab-button[data-tab="topics"]');
    await main.waitForSelector(topicSelector, { timeout });
    assert.equal(await main.$('#openTopicLibraryBtn'), null);
    await click(main, '#appTrayMoreBtn');
    await main.waitForSelector('#appTrayDrawerGrid button[title="话题库"]', { timeout });
    await click(main, '#appTrayDrawerGrid button[title="话题库"]');
    const library = await (await browser.waitForTarget(target => target.url().includes('/TopicLibrarymodules/index.html'), { timeout })).page();
    await library.evaluate(() => { window.confirm = () => true; });
    for (const mode of ['light', 'dark']) {
        await main.evaluate(value => (window.chatAPI || window.electronAPI).setThemeMode(value), mode);
        await library.waitForFunction(value => {
            const style = getComputedStyle(document.body);
            const color = style.getPropertyValue('--primary-bg').trim();
            const computed = document.createElement('canvas').getContext('2d');
            computed.fillStyle = color;
            const expected = computed.fillStyle;
            computed.fillStyle = style.backgroundColor;
            return document.body.classList.contains('light-theme') === (value === 'light')
                && !!color && computed.fillStyle === expected && style.colorScheme === value;
        }, { timeout }, mode);
    }
    await library.waitForSelector(`[data-topic="${topic}"]`, { timeout });
    await click(library, '#select-page');
    await click(library, '#generate');
    await library.waitForFunction(() => document.querySelector('.card')?.textContent.includes('archive fixture history'), { timeout });
    await library.waitForFunction(() => !document.querySelector('#category-save').disabled, { timeout });
    await library.evaluate(() => {
        document.querySelector('#category-name').value = '双窗验证';
        document.querySelector('#category-form').requestSubmit();
    });
    await library.waitForFunction(() => document.querySelector('#category-edit option[data-category]')?.textContent === '双窗验证', { timeout });
    const category = await library.$eval('#category-edit option[data-category]', option => option.value);
    const openMarker = async selector => {
        await main.waitForSelector(selector, { timeout });
        await main.$eval(selector, row => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 24, clientY: 100 })));
        await main.$$eval('#topicContextMenu .context-menu-item', items => items.find(item => item.textContent.includes('颜色标记与备注')).click());
        await main.waitForSelector('#topicMarkerModal.active #topicMarkerCategory', { timeout });
    };
    const categorySelect = '#topicMarkerCategory';
    await main.bringToFront();
    await click(main, '.sidebar-tab-button[data-tab="topics"]');
    await openMarker(topicSelector);
    assert.deepEqual(await main.$$eval(`${categorySelect} option`, options => options.map(option => option.textContent)), ['未分类', '双窗验证']);
    assert.equal(await main.$eval(categorySelect, select => getComputedStyle(select).appearance), 'base-select');
    await main.focus(categorySelect);
    await main.keyboard.press('Space');
    await main.waitForSelector(`${categorySelect}:open`, { timeout });
    assert.equal(await main.$eval(`${categorySelect} option:last-child`, el => getComputedStyle(el, '::before').backgroundColor), 'rgb(110, 156, 235)');
    await main.keyboard.press('End');
    await main.keyboard.press('Enter');
    await main.waitForFunction(selector => document.querySelector(selector)?.value, { timeout }, categorySelect);
    await click(main, '.topic-marker-category-controls button');
    await main.waitForFunction(() => document.querySelector('.topic-marker-preview-badge')?.textContent === '双窗验证', { timeout });
    await click(main, '.topic-marker-modal-close');
    await openMarker(topicSelector);
    assert.equal(await main.$eval(categorySelect, el => el.value), category);
    await click(main, '.topic-marker-modal-close');
    await library.waitForFunction(() => document.querySelector('.category-badge')?.textContent === '双窗验证', { timeout });
    await library.bringToFront();
    await library.waitForSelector('#category-filter-choices label:last-child input', { visible: true, timeout });
    assert.ok(await library.$eval('#category-filter', row => {
        const secondary = row.previousElementSibling.getBoundingClientRect();
        const box = row.getBoundingClientRect();
        return !row.hasAttribute('popover') && box.top >= secondary.bottom && box.height > 0;
    }), 'category chips are always visible below the secondary filters');
    const unclassified = '#category-filter-choices input[value=""]';
    await click(library, unclassified);
    await library.waitForFunction(() => document.querySelector('#status').textContent === '没有匹配的话题', { timeout });
    await click(library, '#category-filter-choices label:last-child input');
    await library.waitForSelector(`[data-topic="${topic}"]`, { timeout });
    assert.equal((await library.$$('#category-filter-choices input:checked')).length, 2);
    await click(library, '#category-filter-clear');
    assert.equal((await library.$$('#category-filter-choices input:checked')).length, 0);
    assert.equal(await library.$eval('#category-filter-clear', button => button.disabled), true);
    await library.keyboard.press('Escape');
    await library.waitForSelector(unclassified, { visible: true, timeout });
    await main.bringToFront();
    await main.waitForFunction(() => [...document.querySelectorAll('#topicCategoryPopover label')]
        .some(node => node.textContent.trim() === '双窗验证'), { timeout });
    await click(main, '#nextUiManageTopicsBtn');
    await main.waitForSelector('#topicCategoryPopover:popover-open', { timeout });
    assert.deepEqual(await main.$$eval('#topicCategoryPopover label', rows => rows.map(row => row.textContent)),
        ['置顶话题', '待续话题', '未读话题', '通讯话题', '无标题', '未分类', '双窗验证']);
    assert.ok(await main.$eval('#topicCategoryPopover', panel => {
        const bounds = panel.getBoundingClientRect();
        const header = panel.parentElement.getBoundingClientRect();
        return Math.abs(bounds.left - header.left - 8) < 1 && Math.abs(header.right - bounds.right - 8) < 1;
    }), 'category popover leaves 8px on each side');
    const facet = label => `#topicCategoryPopover fieldset:first-child label:nth-of-type(${['置顶话题', '待续话题', '未读话题', '通讯话题', '无标题'].indexOf(label) + 1}) input`;
    const correspondence = facet('通讯话题');
    const namedCategory = '#topicCategoryPopover fieldset:last-child label:last-of-type input';
    await click(main, namedCategory);
    await main.waitForSelector(topicSelector, { timeout });
    await click(main, correspondence);
    await main.waitForFunction(selector => !document.querySelector(selector) && document.querySelector('#nextUiManageTopicsBtn').classList.contains('has-category-filter') && !document.querySelector('#topicList [aria-busy="true"]'), { timeout }, topicSelector);
    await click(main, correspondence);
    await main.waitForSelector(topicSelector, { timeout });
    await click(main, namedCategory);
    await main.$eval('#nextUiManageTopicsBtn', button => button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    assert.equal(await main.$('#topicCategoryPopover:popover-open'), null);
    assert.equal(await main.$eval('#nextUiManageTopicsBtn', button => button.getAttribute('aria-pressed')), 'true');
    await click(main, '#nextUiExitTopicManageBtn');
    await library.waitForSelector('#select-page:not(:disabled)', { timeout });
    await click(library, '#select-page');
    await library.waitForSelector('#archive-move:not(:disabled)', { timeout });
    await library.bringToFront();
    await library.evaluate(() => {
        window.confirm = () => true;
        document.querySelector('#archive-move').click();
    });
    await library.waitForFunction(() => {
        const status = document.querySelector('#archive-result').textContent;
        return status && status !== '正在归档…';
    }, { timeout });
    assert.match(await library.$eval('#archive-result', el => el.textContent), /归档成功 1 项/);
    await assert.rejects(fs.stat(groupJournal), { code: 'ENOENT' });
    assert.equal(JSON.parse(await fs.readFile(groupConfig, 'utf8')).archivedTopics[0].id, groupTopic);
    await main.waitForFunction(selector => !document.querySelector(selector) && document.body.innerText.includes('没有活跃话题'), { timeout }, topicSelector);
    assert.equal(await fs.readFile(archive, 'utf8'), history);
    await assert.rejects(fs.stat(active), { code: 'ENOENT' });
    await library.select('#location', 'archive');
    await library.waitForSelector(`[data-topic="${topic}"]`, { timeout });
    await click(library, '#select-page');
    await click(library, '#archive-move');
    await library.waitForFunction(() => document.querySelector('#archive-result').textContent.includes('恢复成功 1 项'), { timeout });
    await main.waitForSelector(topicSelector, { timeout });
    await click(main, topicSelector);
    await main.waitForFunction(() => document.querySelector('#chatMessages')?.textContent.includes('archive fixture history'), { timeout });
    assert.equal(await fs.readFile(active, 'utf8'), history);
    await assert.rejects(fs.stat(archive), { code: 'ENOENT' });
    const groupValue = await library.$eval('#owner', select => [...select.options].find(option => option.textContent.includes('Recovery fixture'))?.value);
    assert.notEqual(groupValue, undefined);
    await library.select('#owner', groupValue);
    await library.select('#location', 'archive');
    await library.waitForSelector(`[data-topic="${groupTopic}"]`, { timeout });
    assert.equal(await library.$(`[data-topic="${topic}"]`), null);
    assert.equal(await library.$('#category-edit option[data-category]'), null);
    await click(library, `[data-topic="${groupTopic}"] + button.card`);
    await library.waitForFunction(() => document.querySelector('#preview')?.textContent.includes('archive fixture history'), { timeout });
    assert.ok(await library.$('#reader:modal'));
    await library.keyboard.press('Escape');
    await click(library, '#range-open');
    await click(library, '#days button');
    await click(library, '#month-next');
    await click(library, '#days button');
    assert.ok(await library.$eval('#draft-until', el => !!el.value));
    await click(library, '#range-cancel');
    assert.equal(await library.$eval('#date-from', el => el.value), '');
    await assert.rejects(fs.stat(path.join(groupUserDir, 'archived-topics', groupTopic, 'outline.json')), { code: 'ENOENT' });
    await click(library, '#select-page');
    await click(library, '#archive-move');
    await library.waitForFunction(() => document.querySelector('#archive-result').textContent.includes('恢复成功 1 项'), { timeout });
    assert.equal(await fs.readFile(path.join(groupUserDir, 'topics', groupTopic, 'history.json'), 'utf8'), history);
    assert.equal(JSON.parse(await fs.readFile(groupConfig, 'utf8')).topics[0].id, groupTopic);
    assert.equal(JSON.parse(await fs.readFile(config, 'utf8')).topics[0].categoryId, category);
    console.log('PASS: real desktop plus topic library, default CDS, isolated groups, category/boot replay/archive/empty/restore');
    await click(main, '.sidebar-tab-button[data-tab="agents"]');
    await click(main, `#agentList > [data-item-id="${longOwner}"]`);
    const floor = 'long-floor-78';
    const floorBar = `.vcp-turn-nav-item[data-turn-key="${floor}"]`;
    await main.waitForSelector(floorBar, { timeout });
    await click(main, floorBar);
    const floorInView = id => {
        const row = document.querySelector(`#chatMessages .message-item[data-message-id="${id}"]`);
        const scroller = row?.closest('.chat-messages-container');
        const top = row?.getBoundingClientRect().top;
        const bounds = scroller?.getBoundingClientRect();
        return !!bounds && top >= bounds.top - 4 && top < bounds.top + 100;
    };
    await main.waitForFunction(floorInView, { timeout }, floor);
    await main.waitForSelector('#chatMessages [data-message-id="long-floor-0"]', { timeout });
    await delay(350);
    assert.equal(await main.evaluate(floorInView, floor), true, 'last history batch must not pull an explicit jump back to bottom');
    console.log('PASS: 160-floor real renderer jumps to the exact middle floor and survives the final batch');
    await click(main, '.sidebar-tab-button[data-tab="topics"]');
    await main.waitForSelector(`[data-topic-id="${longTopic}"]`, { timeout });
    await openMarker(`[data-topic-id="${longTopic}"]`);
    assert.deepEqual(await main.$$eval(`${categorySelect} option`, options => options.map(option => option.textContent)), ['未分类']);
    assert.match(await main.$eval('.topic-marker-category [role="status"]', el => el.textContent), /还没有分类/);
    await click(main, '.topic-marker-modal-close');
    console.log('PASS: themed native category picker uses the selected Agent inventory and updates both windows');
    await click(main, '#nextUiManageTopicsBtn');
    await main.waitForSelector('#topicCategoryPopover:popover-open', { timeout });
    const unread = facet('未读话题');
    await click(main, unread);
    const rowsAre = ids => JSON.stringify([...document.querySelectorAll('#topicList [data-topic-id]')].map(row => row.dataset.topicId).sort()) === JSON.stringify(ids.sort());
    await main.waitForFunction(rowsAre, { timeout }, [unreadCorrespondence]);
    await click(main, correspondence);
    await main.waitForFunction(rowsAre, { timeout }, [readCorrespondence, unreadCorrespondence]);
    await click(main, unread);
    await main.waitForFunction(rowsAre, { timeout }, [readCorrespondence, unreadCorrespondence]);
    const untitled = facet('无标题');
    await click(main, untitled);
    await main.waitForFunction(rowsAre, { timeout }, [readCorrespondence, unreadCorrespondence]);
    await click(main, correspondence);
    await main.waitForFunction(rowsAre, { timeout }, [readCorrespondence]);
    await click(main, untitled);
    await main.waitForSelector(`[data-topic-id="${longTopic}"]`, { timeout });
    await click(main, '#nextUiManageTopicsBtn');
    const setState = async (id, label) => {
        await main.$eval(`[data-topic-id="${id}"]`, row => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
        await main.$$eval('#topicContextMenu .context-menu-item', (items, text) => items.find(item => item.textContent.trim() === text).click(), label);
    };
    await setState(unreadCorrespondence, '置顶话题');
    await main.waitForFunction(id => document.querySelector('#topicList [data-topic-id]')?.dataset.topicId === id && !!document.querySelector('#topicList .topic-position-icon'), { timeout }, unreadCorrespondence);
    await setState(readCorrespondence, '标记为待续');
    await main.waitForFunction(id => {
        const title = document.querySelector(`[data-topic-id="${id}"] .topic-title-display.is-pending-topic`);
        return title && getComputedStyle(title).textDecorationLine.includes('underline');
    }, { timeout }, readCorrespondence);
    await click(main, '#nextUiManageTopicsBtn');
    await main.waitForSelector('#topicCategoryPopover:popover-open', { timeout });
    await click(main, facet('待续话题'));
    await main.waitForFunction(rowsAre, { timeout }, [readCorrespondence]);
    await click(main, facet('置顶话题'));
    await main.waitForFunction(rowsAre, { timeout }, [readCorrespondence, unreadCorrespondence]);
    console.log('PASS: sidebar status filters, top pin and pending underline');
    await browser.close();
    browser = null;
    const stop = await Promise.race([exited, delay(12000, null, { ref: false })]);
    assert.deepEqual(stop, [0, null], 'desktop and managed CDS must exit before rollback');
    assert.ok((await fs.stat(path.join(appData, 'databases', 'chat_data.sqlite3'))).isFile());
    const displaced = path.join(testRoot, 'after');
    await fs.rename(appData, displaced);
    await fs.cp(snapshot, appData, { recursive: true });
    assert.deepEqual(await fs.readFile(config), await fs.readFile(path.join(snapshot, 'Agents', owner, 'config.json')));
    assert.equal(await fs.readFile(active, 'utf8'), history);
    for (const entry of [archive, groupConfig, path.join(appData, 'databases'), path.join(appData, 'topic-library')]) {
        await assert.rejects(fs.stat(entry), { code: 'ENOENT' });
    }
    assert.ok((await fs.stat(path.join(displaced, 'databases', 'chat_data.sqlite3'))).isFile());
    console.log('PASS: isolated AppData rollback restores pre-test bytes and retains the post-test copy');
} catch (error) {
    console.error(logs);
    throw error;
} finally {
    if (browser) await browser.close().catch(() => {});
    if (child && child.exitCode === null && child.signalCode === null) {
        await Promise.race([exited, delay(3500)]);
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited.catch(() => {});
    }
    await fs.rm(testRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
