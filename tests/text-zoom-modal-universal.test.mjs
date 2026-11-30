import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');
const textZoomSource = fs.readFileSync(path.join(root, 'modules/shared/text-zoom-modal.js'), 'utf8');

function createSandbox(html = '<!doctype html><html><body></body></html>') {
    const dom = new JSDOM(html, {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only'
    });
    dom.window.eval(textZoomSource);
    return { dom, window: dom.window, document: dom.window.document, VCPTextZoom: dom.window.VCPTextZoom };
}

test('VCPTextZoom: 标题行自动升级布局、双向 input 同步与变更时补发 change 事件', () => {
    const { dom, window, document, VCPTextZoom } = createSandbox(`
        <!doctype html><html><body>
            <div class="form-group">
                <label for="demo-ta">提示词模板</label>
                <textarea id="demo-ta">初始内容</textarea>
            </div>
        </body></html>
    `);

    const ta = document.getElementById('demo-ta');
    const handle = VCPTextZoom.attach(ta, { badge: '每日巡航' });
    assert.ok(handle.button, '应自动生成放大触发按钮');
    assert.ok(document.querySelector('.vcp-text-zoom-label-row'), '前置 label 应升级为左右两端对齐的标题行');

    let inputCount = 0;
    let changeCount = 0;
    ta.addEventListener('input', () => { inputCount++; });
    ta.addEventListener('change', () => { changeCount++; });

    handle.button.click();
    const modal = document.getElementById('vcp-text-zoom-modal');
    assert.ok(modal, '点击触发按钮应挂载放大模态窗');
    assert.ok(modal.querySelector('#vcp-text-zoom-title').textContent.includes('提示词模板'), '应自动提取关联 label 文本作为标题');
    assert.equal(modal.querySelector('.vcp-text-zoom-badge').textContent, '每日巡航');

    const editor = modal.querySelector('.vcp-text-zoom-editor');
    editor.value = '第一行更新\n第二行更新';
    editor.dispatchEvent(new window.Event('input'));

    assert.equal(ta.value, '第一行更新\n第二行更新');
    assert.equal(inputCount, 1);
    assert.equal(changeCount, 0, '未关闭前不应提前派发 change');

    modal.querySelector('.vcp-text-zoom-btn-confirm').click();
    assert.equal(document.getElementById('vcp-text-zoom-modal'), null);
    assert.equal(changeCount, 1, '内容发生实质改变并在关闭时应补发一次冒泡 change 事件');

    // 未修改内容直接打开再关闭不应误发 change
    handle.button.click();
    document.querySelector('.vcp-text-zoom-close').click();
    assert.equal(changeCount, 1, '无修改关闭不应重复派发 change');

    dom.window.close();
});

test('VCPTextZoom: smart 双击防选词冲突 — 选中单词时不误弹窗，Alt+双击、空框双击与 Ctrl+Shift+E 正常唤起', () => {
    const { dom, window, document, VCPTextZoom } = createSandbox(`
        <!doctype html><html><body>
            <textarea id="smart-ta">hello world</textarea>
        </body></html>
    `);

    const ta = document.getElementById('smart-ta');
    VCPTextZoom.attach(ta, { placement: 'corner' });

    // 模拟用户普通双击选中了单词 "hello" (selectionStart=0, selectionEnd=5)
    ta.setSelectionRange(0, 5);
    ta.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    assert.equal(document.getElementById('vcp-text-zoom-modal'), null, '普通双击选词时严禁误弹出放大窗打断用户');

    // 模拟按住 Alt 双击 -> 立即打开并保留当前选区
    ta.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, altKey: true }));
    assert.ok(document.getElementById('vcp-text-zoom-modal'), 'Alt+双击应无条件唤起放大窗');
    VCPTextZoom.closeAll(document);

    // 模拟 Ctrl+Shift+E 键盘快捷键打开
    ta.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'E', ctrlKey: true, shiftKey: true, bubbles: true }));
    assert.ok(document.getElementById('vcp-text-zoom-modal'), 'Ctrl+Shift+E 应唤起放大窗');
    VCPTextZoom.closeAll(document);

    // 模拟空输入框直接双击 -> 立即打开
    ta.value = '';
    ta.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    assert.ok(document.getElementById('vcp-text-zoom-modal'), '空框双击无选词冲突，应直接唤起放大窗');

    dom.window.close();
});

test('VCPTextZoom: Escape 与 Ctrl+Enter 捕获级隔离 — 不误关父级弹窗、不误触发底层直接发送', () => {
    const { dom, window, document, VCPTextZoom } = createSandbox(`
        <!doctype html><html><body>
            <div id="parent-modal" class="active">
                <textarea id="reply-ta">评论草稿</textarea>
            </div>
        </body></html>
    `);

    const parentModal = document.getElementById('parent-modal');
    const ta = document.getElementById('reply-ta');

    let parentEscTriggered = false;
    let prematureSubmitTriggered = false;

    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') parentEscTriggered = true;
    });
    ta.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.key === 'Enter') prematureSubmitTriggered = true;
    });

    VCPTextZoom.open(ta, { title: '论坛评论' });
    const modal = document.getElementById('vcp-text-zoom-modal');
    const editor = modal.querySelector('.vcp-text-zoom-editor');

    // 在大屏编辑器内按 Ctrl+Enter：只关闭放大窗，不触发底层提交
    editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    assert.equal(document.getElementById('vcp-text-zoom-modal'), null, 'Ctrl+Enter 应完成并关闭放大窗');
    assert.equal(prematureSubmitTriggered, false, 'Ctrl+Enter 不得泄漏到底层触发直接发送');

    // 重新打开并按 Escape：只关闭放大窗，不穿透关闭父级弹窗
    VCPTextZoom.open(ta, { title: '论坛评论' });
    const escEvt = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    window.dispatchEvent(escEvt);
    assert.equal(document.getElementById('vcp-text-zoom-modal'), null, 'Escape 应关闭放大窗');
    assert.equal(parentEscTriggered, false, '捕获级拦截应阻止父级窗口收到 Escape');
    assert.ok(parentModal.classList.contains('active'), '父级模态窗应安然保持打开');

    dom.window.close();
});

test('VCPTextZoom: JSON 与代码模式支持实时语法状态校验、一键格式化与 Tab/Shift+Tab 缩进', () => {
    const { dom, window, document, VCPTextZoom } = createSandbox(`
        <!doctype html><html><body>
            <textarea id="json-ta">{"a":1,"b":[2,3]}</textarea>
        </body></html>
    `);

    const ta = document.getElementById('json-ta');
    VCPTextZoom.open(ta, { title: '手绘图标源码', mode: 'json' });

    const modal = document.getElementById('vcp-text-zoom-modal');
    const editor = modal.querySelector('.vcp-text-zoom-editor');
    const status = modal.querySelector('.vcp-text-zoom-status');
    const formatBtn = modal.querySelector('.vcp-zoom-format-btn');

    assert.ok(status.classList.contains('is-valid'), '合法 JSON 应显示有效状态');
    formatBtn.click();
    assert.ok(editor.value.includes('\n  "a": 1'), '点击格式化 JSON 应美化缩进');
    assert.equal(ta.value, editor.value, '格式化结果应同步回原输入框');

    // 输入非法 JSON 验证即时告警
    editor.value = '{"broken": }';
    editor.dispatchEvent(new window.Event('input'));
    assert.ok(status.classList.contains('is-invalid'), '非法 JSON 应即时切换为错误提示状态');

    // 验证 Tab 插入 4 空格缩进
    editor.value = 'const x = 1;';
    editor.setSelectionRange(0, 0);
    editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    assert.equal(editor.value, '    const x = 1;', '代码/JSON 模式下按 Tab 应插入 4 空格缩进');

    // 验证 Shift+Tab 反向退格缩进
    editor.setSelectionRange(4, 4);
    editor.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    assert.equal(editor.value, 'const x = 1;', 'Shift+Tab 应移除行首缩进');

    dom.window.close();
});

test('VCPTextZoom: 竞态自毁看门狗 — 当源 textarea 从 DOM 被移除时自动关闭放大模态窗防孤儿残留', async () => {
    const { dom, document, VCPTextZoom } = createSandbox(`
        <!doctype html><html><body>
            <div id="host"><textarea id="ephemeral-ta">临时节点</textarea></div>
        </body></html>
    `);

    const host = document.getElementById('host');
    const ta = document.getElementById('ephemeral-ta');
    VCPTextZoom.open(ta, { title: '动态卡片' });
    assert.ok(document.getElementById('vcp-text-zoom-modal'), '放大模态窗已打开');

    // 模拟后台轮询刷新或父弹窗直接销毁内部 DOM
    host.innerHTML = '';
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(document.getElementById('vcp-text-zoom-modal'), null, '源节点脱离 DOM 后看门狗应自动销毁放大模态窗');
    dom.window.close();
});

test('全景页面接线核验：六大子应用及主界面扩展入口均已正确引入共享样式与脚本', () => {
    const pages = [
        'main.html',
        'Memomodules/memo.html',
        'Forummodules/forum.html',
        'Loommodules/manager.html',
        'VCPHumanToolBox/index.html',
        'Agenttaskmodules/task.html',
        'ProjectForgemodules/projectforge.html',
        'PluginManagerModules/plugin-manager.html',
        'ScriptoriumModules/scriptorium.html'
    ];

    for (const rel of pages) {
        const html = fs.readFileSync(path.join(root, rel), 'utf8');
        assert.match(html, /text-zoom-modal\.css/, `${rel} 应引入共享样式 text-zoom-modal.css`);
        assert.match(html, /text-zoom-modal\.js/, `${rel} 应引入共享脚本 text-zoom-modal.js`);
    }
});

test('实机几何与特异度防冲突：论坛矮评论框避让 Emoji、积木块独立包裹紧贴右缘、#tool-form 特异度压制', () => {
    const cssSource = fs.readFileSync(path.join(root, 'styles/components/text-zoom-modal.css'), 'utf8');
    const forumSource = fs.readFileSync(path.join(root, 'Forummodules/forum.js'), 'utf8');

    // 1. #tool-form 特异度压制：确保选择器包含 #tool-form 以击败 #tool-form button (1,0,1)
    assert.match(cssSource, /button\.vcp-text-zoom-trigger:is\(#tool-form \*/, '触发按钮选择器应具备压过 #tool-form button 的 ID 级特异度');

    // 2. 论坛 50px 矮评论框应开启 cornerOffset: 'md' 避让右下角 Emoji 按钮
    assert.match(forumSource, /placement:\s*'corner',\s*cornerOffset:\s*'md',\s*title:\s*'论坛评论回复'/, '论坛快捷评论框应配置 md 右偏移避让 Emoji');

    // 3. 积木块 .variant-item-edit 内的 textarea 应生成自身紧贴的 .vcp-text-zoom-corner-host，无论右侧有无删除按钮均贴合自身右内缘
    const { dom, document, VCPTextZoom } = createSandbox(`
        <!doctype html><html><body>
            <div class="variant-item-edit">
                <textarea class="variant-content-input">条目1</textarea>
                <button class="remove-variant-btn">×</button>
            </div>
        </body></html>
    `);
    const ta = document.querySelector('.variant-content-input');
    const handle = VCPTextZoom.attach(ta, { placement: 'corner' });
    assert.ok(ta.parentElement.classList.contains('vcp-text-zoom-corner-host'), '积木块 textarea 应拥有独立紧贴的 corner-host 包裹层');
    assert.equal(handle.button.classList.contains('offset-right-sm'), false, '独立包裹层内无需再额外左偏 32px');
    dom.window.close();
});
