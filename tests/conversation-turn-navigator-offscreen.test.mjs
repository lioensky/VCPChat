import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createOffscreenDomWindow } from '../modules/renderer/offscreenDomWindow.js';
import { readMessagePreviewText } from '../modules/renderer/messagePreviewText.js';
import {
    buildTurnNavigatorItems, collectTurnEntries, createConversationTurnNavigator,
} from '../modules/ui-system/conversation-turn-navigator.js';

const wait = () => new Promise(resolve => setTimeout(resolve, 240));

function fixture() {
    const dom = new JSDOM('<main><div class="chat-messages-container"><div id="chatMessages"></div></div></main>', { pretendToBeVisual: true });
    const doc = dom.window.document;
    const root = doc.getElementById('chatMessages');
    const scroller = root.parentElement;
    Object.defineProperty(scroller, 'clientWidth', { value: 900 });
    Object.defineProperty(scroller, 'clientHeight', { value: 600 });
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600 });
    const items = ['user', 'assistant', 'user', 'assistant'].map((role, i) => {
        const item = doc.createElement('article');
        item.className = `message-item ${role}`;
        item.dataset.messageId = `m${i}`;
        item.innerHTML = `<div class="md-content">${['问一', '答一', '问二', '答二'][i]}</div>`;
        item.getBoundingClientRect = () => ({ top: -6000, bottom: -5500, height: 500 });
        item.firstChild.getBoundingClientRect = () => ({ height: 400 });
        root.append(item);
        return item;
    });
    let restores = 0;
    let failRestore = false;
    const owner = createOffscreenDomWindow({
        batchSize: 10,
        canEvict: () => true,
        // Resource cleanup can change the body; snapshot must precede it.
        evict: item => item.firstChild.replaceChildren(),
        restore: async item => {
            restores++;
            if (failRestore) throw new Error('controlled preview restore failure');
            item.firstChild.textContent = `恢复${item.dataset.messageId}`;
        },
    });
    owner.initialize(scroller);
    const navigators = [];
    return {
        dom, doc, root, items, owner,
        get restores() { return restores; },
        set failRestore(value) { failRestore = value; },
        navigator() {
            const navigator = createConversationTurnNavigator({ document: doc, messagesRoot: root });
            navigators.push(navigator);
            navigator.mount();
            return navigator;
        },
        async evict() { items.forEach(owner.observe); await owner.check(); },
        close() { navigators.forEach(nav => nav.dispose()); owner.destroy(); dom.window.close(); },
    };
}

test('mounted navigator keeps question/answer previews after observed eviction; hover never restores bodies', async () => {
    const f = fixture();
    try {
        const navigator = f.navigator();
        const before = navigator.getItems();
        await f.evict();
        await wait(); // actual MutationObserver + debounce, not a manual dirty override
        assert.deepEqual(navigator.getItems(), before);
        assert.equal(f.owner.getStats().cold, 4);
        f.items.forEach(item => assert.equal(item.firstChild.childNodes.length, 0));
        f.doc.querySelector('.vcp-turn-nav-item').dispatchEvent(new f.dom.window.Event('pointerenter'));
        await wait();
        assert.equal(f.doc.querySelector('.vcp-turn-nav-card-user').textContent, '问一');
        assert.equal(f.doc.querySelector('.vcp-turn-nav-card-assistant').textContent, '答一');
        assert.equal(f.restores, 0);
        assert.equal(f.owner.getStats().cold, 4);
    } finally { f.close(); }
});

test('navigator mounted after eviction reads bounded snapshots with unchanged filtering/paragraph/truncation semantics', async () => {
    const f = fixture();
    try {
        f.items[0].firstChild.innerHTML = '  问 <b>一</b><details>隐藏</details><style>css</style><script>script</script>';
        f.items[1].firstChild.innerHTML = '<span class="thinking-indicator">思考中</span><div class="vcp-tool-use-bubble">工具参数</div>'
            + `${'甲'.repeat(220)}\n\n乙\n\n第三段${'长'.repeat(10000)}`;
        const before = buildTurnNavigatorItems(collectTurnEntries(f.root));
        await f.evict();
        const navigator = f.navigator();
        assert.deepEqual(navigator.getItems(), before);
        assert.equal(before[0].assistantPreview.length, 220);
        f.items.forEach(item => assert.ok(readMessagePreviewText(item).length <= 223));
        assert.equal(f.restores, 0);
    } finally { f.close(); }
});

test('preview skips leading decoration, preserves literal code and stops before the third paragraph', () => {
    const f = fixture();
    try {
        const body = f.items[0].firstChild;
        body.innerHTML = '<style>.card { color: red }</style><div style="color:red">'
            + '<details>hidden</details><span> 标</span><b>题\n</b><i> \n</i>'
            + '<code>&lt;div&gt; .card { color: red }</code>\n\n<span>tail</span></div>';
        const tail = body.lastChild.lastChild;
        tail.matches = () => { throw new Error('walked past paragraph budget'); };
        body.cloneNode = () => { throw new Error('cloned preview body'); };
        assert.equal(readMessagePreviewText(f.items[0]), '标题\n\n<div> .card { color: red }');
    } finally { f.close(); }
});

test('mounted preview stops walking after its character budget', () => {
    const f = fixture();
    try {
        const body = f.items[0].firstChild;
        body.innerHTML = `${'甲'.repeat(4096)}<span>tail</span>`;
        body.lastChild.matches = () => { throw new Error('walked past character budget'); };
        assert.equal(readMessagePreviewText(f.items[0]), '甲'.repeat(223));
    } finally { f.close(); }
});

test('restoration, edits and repeated eviction use current text, including clearing a previous answer', async () => {
    const f = fixture();
    try {
        const navigator = f.navigator();
        await f.evict();
        await wait();
        await f.owner.restoreAll();
        await wait();
        assert.equal(navigator.getItems()[0].assistantPreview, '恢复m1');
        f.items[0].firstChild.textContent = '编辑后的提问';
        f.items[1].firstChild.textContent = '';
        await wait();
        assert.equal(navigator.getItems()[0].userPreview, '编辑后的提问');
        assert.equal(navigator.getItems()[0].assistantPreviewKind, 'empty');
        // Scroll resumes cold scheduling after explicit restoreAll suspension.
        f.root.parentElement.dispatchEvent(new f.dom.window.Event('scroll'));
        await f.owner.check();
        await wait();
        assert.equal(navigator.getItems()[0].userPreview, '编辑后的提问');
        assert.equal(navigator.getItems()[0].assistantPreviewKind, 'empty');
        assert.equal(f.items[0].firstChild.childNodes.length, 0);
    } finally { f.close(); }
});

test('failed restoration retains preview; unobserve releases it and same-ID replacement cannot inherit it', async () => {
    const f = fixture();
    try {
        await f.evict();
        f.failRestore = true;
        await f.owner.restoreAll();
        assert.equal(readMessagePreviewText(f.items[1]), '答一');
        const replacement = f.items[1].cloneNode(true);
        assert.equal(readMessagePreviewText(replacement), '', 'snapshot belongs to a body instance, not ID or attributes');
        f.owner.unobserve(f.items[1]);
        // Reintroducing only the marker must not resurrect the released snapshot.
        f.items[1].dataset.vcpDomEvicted = 'true';
        assert.equal(readMessagePreviewText(f.items[1]), '');
        f.owner.destroy();
        assert.equal(readMessagePreviewText(f.items[0]), '');
    } finally { f.close(); }
});

test('independent roots with the same message IDs never share previews', async () => {
    const a = fixture();
    const b = fixture();
    try {
        b.items[1].firstChild.textContent = '另一个窗口的回答';
        await a.evict();
        await b.evict();
        assert.equal(a.navigator().getItems()[0].assistantPreview, '答一');
        assert.equal(b.navigator().getItems()[0].assistantPreview, '另一个窗口的回答');
    } finally { a.close(); b.close(); }
});

test('outline displays snapshot before refresh and discards cross-topic refresh', async () => {
    const f = fixture(); let topic = 'a', finish;
    const rows = text => [{id:'m0', role:'user', text}];
    const nav = createConversationTurnNavigator({ document:f.doc, messagesRoot:f.root,
        outlineScope:()=>['owner',topic], readOutline: async (_,id,mode) => mode === 'snapshot'
            ? { rows:rows(id), stale:id==='a' } : new Promise(resolve=>{finish=resolve;}) });
    try {
        nav.mount(); await wait(); assert.equal(nav.getItems()[0].userPreview,'a');
        topic='b'; nav.refresh(); await wait(); finish({rows:rows('late')}); await wait();
        assert.equal(nav.getItems()[0].userPreview,'b');
        f.root.prepend(f.items[2]); nav.refresh(); assert.equal(nav.getItems()[0].key,'m2');
    } finally { nav.dispose(); f.close(); }
});

test('complete outline renders all bars before DOM and waits for the exact question', async () => {
    const f = fixture();
    const scrolls = [];
    let released = 0;
    Object.defineProperty(f.root.parentElement, 'scrollHeight', { value: 2500 });
    f.root.parentElement.scrollTo = options => scrolls.push(options);
    const mountQuestion = i => {
        const item = f.doc.createElement('article');
        item.className = 'message-item user';
        item.dataset.messageId = `q${i}`;
        item.textContent = `问题 ${i}`;
        item.getBoundingClientRect = () => ({ top: i * 24, height: 24 });
        f.root.append(item);
    };
    f.root.replaceChildren();
    for (let i = 0; i < 10; i++) mountQuestion(i);
    const rows = Array.from({ length: 100 }, (_, i) => ({ id: `q${i}`, index: i, role: 'user', text: `问题 ${i}` }));
    const nav = createConversationTurnNavigator({ document: f.doc, messagesRoot: f.root,
        outlineScope: () => ['owner', 'topic'], readOutline: async () => ({ version: 1, rows }),
        releaseFollow: () => { released++; } });
    try {
        nav.mount();
        await wait();
        const target = f.doc.querySelector('[data-turn-key="q79"]');
        assert.equal(f.doc.querySelectorAll('.vcp-turn-nav-item').length, 100);
        assert.equal(nav.getItems()[79].userPreview, '问题 79');
        target.dispatchEvent(new f.dom.window.Event('pointerenter'));
        await wait();
        assert.match(f.doc.querySelector('.vcp-turn-nav-card-user').textContent, /问题 79/);
        nav.jumpTo(79, 'auto');
        mountQuestion(78);
        nav.refresh();
        assert.equal(scrolls.length, 0);
        mountQuestion(79);
        nav.refresh();
        assert.equal(scrolls.length, 1);
        assert.equal(released, 1, 'a deferred jump releases bottom-follow even near the temporary bottom');
        assert.ok(scrolls[0].top > 1800);
        assert.equal(f.doc.querySelector('[data-turn-key="q79"]'), target);
        assert.equal(f.doc.querySelectorAll('.vcp-turn-nav-item').length, 100);
    } finally { nav.dispose(); f.close(); }
});