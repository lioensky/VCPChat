import puppeteer from 'puppeteer';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HistoryMutationQueue } from '../modules/services/historyMutationQueue.js';
import { createTurnBookmarks } from '../modules/services/turnBookmarks.js';

const root = await mkdtemp(join(tmpdir(), 'turn-marks-'));
const queue = new HistoryMutationQueue({ userDataDir: root });
const store = createTurnBookmarks(queue);
const dir = join(root, 'test', 'topics', 'one');
const disk = async () => JSON.parse(await readFile(join(dir, 'bookmarks.json'), 'utf8'));

const browser = await puppeteer.launch({headless:true});
try {
    const page = await browser.newPage();
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'history.json'), '[]');
    await page.exposeFunction('readMarks', scope => store.read(scope));
    await page.exposeFunction('writeMark', (scope, id, color) => store.set(scope, id, color));
    await page.setRequestInterception(true);
    page.on('request', async req => {
        const {origin,pathname} = new URL(req.url());
        if (origin !== 'https://turn.test') return req.abort();
        if (pathname === '/') return req.respond({contentType:'text/html',body:`<!doctype html>
            <link rel="stylesheet" href="/styles/ui-system/turn-navigator.css">
            <main style="position:relative"><div class="chat-messages-container" style="height:500px">
            <div id="chatMessages"><div class="message-item user" data-message-id="a">A</div>
            <div class="message-item user" data-message-id="b">B</div></div></div></main>
            <script type="module">
            import {createConversationTurnNavigator} from '/modules/ui-system/conversation-turn-navigator.js';
            createConversationTurnNavigator({outlineScope:()=>['test','one'], bookmarkIO: {
                type: () => 'agent', read: async scope => {
                    const data = await window.readMarks(scope);
                    window.ready = true;
                    return data;
                }, write: window.writeMark, error: console.error
            }}).mount();
            window.events=[];
            for (const name of ['blur','pointerdown','click','contextmenu']) window.addEventListener(name,e=>events.push(name+':'+(e.target.title||e.target.className||'window')),true);
            </script>`});
        if (!/^\/(modules|styles)\/[\w./-]+\.(js|css)$/.test(pathname)) return req.abort();
        const body = await readFile(new URL('..'+pathname,import.meta.url));
        return req.respond({contentType:pathname.endsWith('.css')?'text/css':'text/javascript',body});
    });
    page.on('pageerror', e => console.error(e.message));
    await page.goto('https://turn.test/');
    const a = '[data-turn-key="a"]', b = '[data-turn-key="b"]';
    const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));
    await page.waitForFunction(() => window.ready);
    const checkColor = (sel, expected) => page.waitForFunction((selector, rgb) => {
        const bar = document.querySelector(selector)?.firstChild;
        if (!bar) return false;
        const color = getComputedStyle(bar).backgroundColor;
        return color === rgb || color === rgb.replace('rgb(', 'rgba(').replace(')', ', 1)');
    }, { timeout: 3000 }, sel, expected);
    async function pick(n, rgb) {
        await page.keyboard.down('Shift');
        await page.click(a,{button:'right'});
        await page.keyboard.up('Shift');
        await page.click(`.vcp-turn-palette button:nth-child(${n})`);
        await checkColor(a, rgb);
        const state = await page.evaluate(sel=>({
            events:window.events.splice(0), color:getComputedStyle(document.querySelector(sel).firstChild).backgroundColor,
            saved:localStorage.getItem('vcp.turnMarks.v1:last')
        }),a);
        console.log(state);
        assert.equal(state.saved, (await disk()).marks.a.color);
    }
    await pick(6,'rgb(187, 145, 255)');
    await pick(1,'rgb(255, 100, 124)');
    const width = sel => page.$eval(sel, el => el.firstChild.getBoundingClientRect().width);
    await page.mouse.move(500, 400);
    await wait(250);
    const normal = await width(b);
    assert.equal(normal, 8);
    assert.equal(await width(a), normal);
    assert.notEqual(await page.$eval(a, el => getComputedStyle(el.firstChild).boxShadow), 'none');
    await page.hover(a);
    await wait(250);
    const hovered = await width(a);
    assert.ok(hovered > normal);
    await page.mouse.move(500, 400);
    await wait(250);
    assert.equal(await width(a), normal);
    console.log('PASS: glow, idle width, hover, restore', { normal, hovered });
    await page.click(b,{button:'right'});
    await page.waitForSelector('[data-turn-key="b"] .is-marked');
    assert.deepEqual(await disk(), { version: 1, marks: { a: { color: '#ff647c' }, b: { color: '#ff647c' } } });
    await page.reload();
    await wait(250);
    for (const sel of [a,b]) await checkColor(sel, 'rgb(255, 100, 124)');
    console.log('PASS: recolor, quick mark, reload');
} finally {
    await browser.close();
    await queue.dispose();
    await rm(root, { recursive: true, force: true });
}