const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');
const { createNewsFeed } = require('../modules/services/newsFeed');
const root = path.resolve(__dirname, '..');
const tick = () => new Promise(resolve => setImmediate(resolve));
function page(file) {
    const mainFrame = { url: pathToFileURL(path.join(root, file)).href };
    return { senderFrame: mainFrame, sender: { mainFrame, isDestroyed: () => false } };
}
const a = { title: '<b>新闻</b>', source: '甲', url: 'https://example.org/a' };
const b = { title: '测试', source: '乙', url: 'https://example.org/b' };

test('新闻：仅允许两个顶层页面，合流请求，过滤无效原文与多余字段', async () => {
    let calls = 0;
    const read = createNewsFeed(root, async () => ({ apiBaseUrl: 'https://example.org', username: 'user', password: 'demo' }), async url => {
        calls++;
        assert.equal(url, 'https://example.org/admin_api/dailyhot');
        return Response.json({ success: true, data: [{...a, extra: 1}, null, {...b, url: 'file:///x'}, b] });
    });
    assert.ok(read(page('other.html')).error);
    const chat = page('main.html');
    assert.ok(read({ ...chat, senderFrame: {...chat.senderFrame} }).error);
    const one = read(chat);
    assert.equal(one, read(page('Newsmodules/news.html')));
    assert.deepEqual(await one, { data: [a,b] });
    assert.equal(calls, 1);
    await read(chat);
    assert.equal(calls, 2);
});

test('新闻：总览交错、翻页、筛选、原文、浮窗和失败保留', async () => {
    const { mountNewsPanel } = await import('../Newsmodules/panel.js');
    const { window } = new JSDOM('<main></main>');
    const host = window.document.querySelector('main');
    const get = sel => host.querySelector(sel);
    const items = () => [...host.querySelectorAll('.news-story')];
    let opened, action;
    const api = {
        newsDailyHot: async () => ({ data: [a, ...Array(48).fill({...a,title:'第二条'}), b] }),
        desktopLaunchVchatApp: async name => { action = name; return { success: true }; },
        newsOpenArticle: async url => { opened = 'popup:' + url; return true; },
    };
    const view = mountNewsPanel(host, api, false, url => { opened = url; return true; });
    await tick();
    assert.equal(items().length, 48);
    assert.equal(get('.news-story b'), null);
    assert.match(items()[1].textContent, /乙/);
    get('.news-more').click();
    assert.equal(items().length, 50);
    get('select').value = '甲';
    get('select').dispatchEvent(new window.Event('change'));
    get('input').value = '新闻';
    get('input').dispatchEvent(new window.Event('input'));
    assert.equal(items().length, 1);
    get('.news-story').click();
    assert.equal(opened, a.url);
    get('.news-head button:last-child').click();
    assert.equal(action, 'open-news-window');
    api.newsDailyHot = async () => { throw Error(); };
    get('button').click();
    await tick();
    assert.match(get('[role=status]').textContent, /保留/);
    assert.equal(items().length, 1);
    view.dispose();
    assert.equal(host.childElementCount, 0);
    api.newsDailyHot = async () => ({ data: [a] });
    const popup = mountNewsPanel(host, api, true);
    assert.equal(host.querySelectorAll('.news-head button').length, 1);
    await tick();
    get('.news-story').click();
    await tick();
    assert.equal(opened, 'popup:' + a.url);
    assert.ok(get('.news-story').classList.contains('is-read'));
    popup.dispose();
    await tick();
    window.close();
});
