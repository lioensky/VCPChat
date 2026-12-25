import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const HLJS_BUNDLE = fs.readFileSync(path.join(ROOT_DIR, 'vendor/highlight.min.js'), 'utf8');
const MARKDOWN_LANG_SCRIPT = fs.readFileSync(path.join(ROOT_DIR, 'modules/renderer/hljsMarkdownLanguage.js'), 'utf8');
const { registerHljsMarkdownLanguage } = require('../modules/renderer/hljsMarkdownLanguage.js');

function createBrowserRealm({ exposeCommonJs = false } = {}) {
    const realm = vm.createContext({ window: {}, self: {}, globalThis: {} });
    realm.window = realm;
    realm.self = realm;
    realm.globalThis = realm;
    if (exposeCommonJs) {
        realm.module = { exports: {} };
        realm.exports = realm.module.exports;
    }
    vm.runInContext(HLJS_BUNDLE, realm);
    return realm;
}

test('loading hljsMarkdownLanguage.js after highlight.min.js auto-registers revised markdown grammar', () => {
    const sample = [
        '### 标本 2：老项目核心大函数瘦身 vs “见好就收”（antigravity-gateway）',
        '- **Python 入口评估停手**：`gateway.py` 有 5,367 行，看着很丑，但实查发现单测里绑了 **117 处 `monkeypatch.setattr` + 17 处 `mock.patch` + 8 处 `__file__` 路径依赖**，跨文件拆包收益为负，果断评估停手不动。',
        '',
        '### 标本 3：审查膨胀出“重型装甲”后主动砍回单核（VCP 目录改名无损对账）',
        '- 正文内容。',
    ].join('\n');

    for (const exposeCommonJs of [false, true]) {
        const realm = createBrowserRealm({ exposeCommonJs });

        // 加载修订版前，复现 highlight.js 11.9.0 原生缺陷
        const beforeHtml = realm.hljs.highlight(sample, { language: 'markdown' }).value;
        assert.doesNotMatch(beforeHtml, /<span class="hljs-section">### 标本 3/);

        // 模拟浏览器 <script src="...hljsMarkdownLanguage.js"> 加载（含 nodeIntegration 环境）
        vm.runInContext(MARKDOWN_LANG_SCRIPT, realm);

        const afterHtml = realm.hljs.highlight(sample, { language: 'markdown' }).value;
        assert.match(afterHtml, /<span class="hljs-section">### 标本 2：老项目核心大函数瘦身 vs “见好就收”（antigravity-gateway）<\/span>/);
        assert.match(afterHtml, /<span class="hljs-code">`__file__`<\/span>/);
        assert.match(afterHtml, /<span class="hljs-section">### 标本 3：审查膨胀出“重型装甲”后主动砍回单核（VCP 目录改名无损对账）<\/span>/);

        for (const alias of ['md', 'mkdown', 'mkd']) {
            const aliasHtml = realm.hljs.highlight(sample, { language: alias }).value;
            assert.match(aliasHtml, /<span class="hljs-section">### 标本 3/, `alias ${alias} should highlight heading`);
        }
    }
});

test('revised markdown grammar protects inline code, paragraph boundaries, and preserves upstream features', () => {
    const realm = createBrowserRealm();
    vm.runInContext(MARKDOWN_LANG_SCRIPT, realm);
    const { hljs } = realm;

    // 1. 粗体内的双反引号、三反引号与 HTML 标签代码不被拆解或被 xml 抢占
    const doubleBacktickHtml = hljs.highlight(
        '**双反引号 `` `__file__` ``、三反引号 ```__name__``` 与 `<script>` XSS**\n\n### 下一节',
        { language: 'markdown' }
    ).value;
    assert.match(doubleBacktickHtml, /<span class="hljs-code">`` `__file__` ``<\/span>/);
    assert.match(doubleBacktickHtml, /<span class="hljs-code">```__name__```<\/span>/);
    assert.match(doubleBacktickHtml, /<span class="hljs-code">`&lt;script&gt;`<\/span>/);
    assert.match(doubleBacktickHtml, /<span class="hljs-section">### 下一节<\/span>/);

    // 1b. 孤立单反引号不咬断后续双反引号，且支持双反引号包裹单反引号
    const mixedBacktickHtml = hljs.highlight(
        '**孤立 ` 后跟 ``a_b``**\n**双反引号包裹单反引号 `` ` ``**',
        { language: 'markdown' }
    ).value;
    assert.match(mixedBacktickHtml, /<span class="hljs-code">``a_b``<\/span>/);
    assert.match(mixedBacktickHtml, /<span class="hljs-code">`` ` ``<\/span>/);
    assert.doesNotMatch(mixedBacktickHtml, /hljs-emphasis/);

    // 2. 顶层双反引号代码、孤立反引号、单反引号内含双反引号与三反引号围栏代码块互不干扰
    const fenceHtml = hljs.highlight(
        '顶层 `` `a_b` `` 与孤立 ` 后跟 ``c_d``\n单反引号内含双反引号 `x``y` 代码\n\n```js\nconst a_b = 1;\n```\n\n### 围栏后标题',
        { language: 'markdown' }
    ).value;
    assert.match(fenceHtml, /<span class="hljs-code">`` `a_b` ``<\/span>/);
    assert.match(fenceHtml, /<span class="hljs-code">``c_d``<\/span>/);
    assert.match(fenceHtml, /<span class="hljs-code">`x``y`<\/span>/);
    assert.match(fenceHtml, /<span class="hljs-code">```js\nconst a_b = 1;\n```<\/span>/);
    assert.match(fenceHtml, /<span class="hljs-section">### 围栏后标题<\/span>/);

    // 3. ATX / Setext 标题与引用块中的行内代码均受保护
    const headingAndQuoteHtml = hljs.highlight(
        '### 修复 `__file__` 问题\n\nSetext `__init__` 标题\n=====\n\n> 注意 `__main__` 路径\n\n### 尾节',
        { language: 'markdown' }
    ).value;
    assert.match(headingAndQuoteHtml, /<span class="hljs-section">### 修复 <span class="hljs-code">`__file__`<\/span> 问题<\/span>/);
    assert.match(headingAndQuoteHtml, /<span class="hljs-section">Setext <span class="hljs-code">`__init__`<\/span> 标题\n=====<\/span>/);
    assert.match(headingAndQuoteHtml, /<span class="hljs-quote">&gt; 注意 <span class="hljs-code">`__main__`<\/span> 路径<\/span>/);
    assert.match(headingAndQuoteHtml, /<span class="hljs-section">### 尾节<\/span>/);

    // 4. 未闭合下划线与星号在空行或紧邻 ATX 标题（含空标题、排除 4 空格缩进）边界收口
    const unclosedHtml = hljs.highlight(
        '**foo_bar** ok\n\n### 段落隔离标题\n\n**unclosed bold\n### 无空行紧邻标题\n\n**a _unclosed\n##\n### 空标题后\n\n**颜色 #fff\n#abc 仍属粗体**\n\n**缩进\n    ### 非标题**',
        { language: 'markdown' }
    ).value;
    assert.match(unclosedHtml, /<span class="hljs-section">### 段落隔离标题<\/span>/);
    assert.match(unclosedHtml, /<span class="hljs-section">### 无空行紧邻标题<\/span>/);
    assert.match(unclosedHtml, /<span class="hljs-section">##<\/span>/);
    assert.match(unclosedHtml, /<span class="hljs-section">### 空标题后<\/span>/);
    assert.match(unclosedHtml, /<span class="hljs-strong">\*\*颜色 #fff\n#abc 仍属粗体\*\*<\/span>/);
    assert.match(unclosedHtml, /<span class="hljs-strong">\*\*缩进\n {4}### 非标题\*\*<\/span>/);

    // 5. 保留官方原版所有核心语法：嵌套强调、列表、链接、引用链接、行内 HTML、缩进代码
    const upstreamHtml = hljs.highlight(
        [
            '*foo **bar** baz*',
            '**foo _bar_ baz**',
            '**line 1',
            'line 2**',
            '',
            '- 列表项 [VCP](https://example.com) <kbd>Esc</kbd>',
            '[ref]: https://example.org',
            '',
            '    indented_code()',
        ].join('\n'),
        { language: 'markdown' }
    ).value;
    assert.match(upstreamHtml, /<span class="hljs-emphasis">\*foo <span class="hljs-strong">\*\*bar\*\*<\/span> baz\*<\/span>/);
    assert.match(upstreamHtml, /<span class="hljs-strong">\*\*foo <span class="hljs-emphasis">_bar_<\/span> baz\*\*<\/span>/);
    assert.match(upstreamHtml, /<span class="hljs-strong">\*\*line 1\nline 2\*\*<\/span>/);
    assert.match(upstreamHtml, /<span class="hljs-bullet">-<\/span>/);
    assert.match(upstreamHtml, /<span class="hljs-string">VCP<\/span>\]\(<span class="hljs-link">https:\/\/example\.com<\/span>\)/);
    assert.match(upstreamHtml, /\[<span class="hljs-symbol">ref<\/span>\]: <span class="hljs-link">https:\/\/example\.org<\/span>/);
    assert.match(upstreamHtml, /<span class="hljs-code"> {4}indented_code\(\)<\/span>/);
});

test('registerHljsMarkdownLanguage is idempotent and safe for invalid inputs', () => {
    assert.equal(registerHljsMarkdownLanguage(null), null);
    assert.equal(registerHljsMarkdownLanguage(undefined), undefined);

    const mockHljs = { highlightElement() {} };
    assert.equal(registerHljsMarkdownLanguage(mockHljs), mockHljs);

    const realm = createBrowserRealm();
    let registerCalls = 0;
    const origRegister = realm.hljs.registerLanguage.bind(realm.hljs);
    realm.hljs.registerLanguage = (...args) => {
        registerCalls += 1;
        return origRegister(...args);
    };

    registerHljsMarkdownLanguage(realm.hljs);
    registerHljsMarkdownLanguage(realm.hljs);
    registerHljsMarkdownLanguage(realm.hljs);
    assert.equal(registerCalls, 1);
});

test('every HTML entrypoint loading highlight.min.js immediately loads hljsMarkdownLanguage.js with matching defer mode', () => {
    const htmlEntrypoints = [
        'main.html',
        'modules/text-viewer.html',
        'Voicechatmodules/voicechat.html',
        'Desktopmodules/desktop.html',
        'Notemodules/notes.html',
        'Forummodules/forum.html',
    ];

    for (const relHtmlPath of htmlEntrypoints) {
        const absHtmlPath = path.join(ROOT_DIR, relHtmlPath);
        const html = fs.readFileSync(absHtmlPath, 'utf8');
        const match = html.match(
            /<script(\s+defer)?\s+src="([^"]*vendor\/highlight\.min\.js)"><\/script>\s*\r?\n\s*<script(\s+defer)?\s+src="([^"]*hljsMarkdownLanguage\.js)"><\/script>/
        );
        assert.ok(match, `${relHtmlPath} must load hljsMarkdownLanguage.js immediately after vendor/highlight.min.js`);
        assert.equal(
            Boolean(match[1]),
            Boolean(match[3]),
            `${relHtmlPath} must keep matching defer attribute between highlight.min.js and hljsMarkdownLanguage.js`
        );
        const resolvedScript = path.resolve(path.dirname(absHtmlPath), match[4]);
        assert.equal(
            resolvedScript,
            path.join(ROOT_DIR, 'modules/renderer/hljsMarkdownLanguage.js'),
            `${relHtmlPath} script path ${match[4]} must resolve to modules/renderer/hljsMarkdownLanguage.js`
        );
    }
});
