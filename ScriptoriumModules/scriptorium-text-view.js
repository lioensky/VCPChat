// 文坊中的文本与代码文件（主进程 modules/scriptorium/viewFiles）。
// .txt 和常见代码文件原位打开、编辑并保存回原文件。语言由扩展名决定（modules/scriptorium/fileTypes.js），
// 代码高亮只在需要时载入对应的 CodeMirror 模式。显示在文档区域的位置上（ScriptoriumFileViews.registerOverlay）；
// 文件被外部修改时自动刷新，两边都修改过时在栏头询问保留哪一边。
(() => {
    'use strict';
    const UI = window.ScriptoriumFileViews;
    const Types = window.ScriptoriumFileTypes;
    if (!UI?.on || !Types) return;
    const { make, button, setText } = UI;
    const api = () => window.scriptoriumAPI;
    const session = () => window.ScriptoriumFileSession;
    const isText = (file) => Types.kindOf(file) === 'text';
    const isPlainTextForBubble = (filePath) => {
        const raw = String(filePath || '').trim();
        if (!raw) return false;
        const base = raw.split(/[\\/]/).pop() || '';
        const dotIdx = base.lastIndexOf('.');
        if (dotIdx <= 0) return isText(raw);
        return /\.(txt|text|log)$/i.test(base);
    };
    const norm = (value) => String(value || '').replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
    const same = (a, b) => Boolean(a && b) && norm(a) === norm(b);
    const dirOf = (filePath) => {
        const normalized = String(filePath || '').replace(/[\\/]+$/, '');
        const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
        return idx > 0 ? normalized.slice(0, idx) : '';
    };
    const welcomeShown = () => document.getElementById('welcome-state')?.hidden === false;
    const MAX_BUBBLE_CHARS = 20 * 1024 * 1024;
    const MIN_FONT_PX = 10;
    const MAX_FONT_PX = 36;
    const MAX_TEXT_HIGHLIGHTS = 1500;

    let file = null; // { filePath, name, eol, bom, encoding, mtime, generation, saving, readOnly, rawText }
    let generation = 0;
    let clean = 0;
    let editor = null;
    let loading = false;
    let bubbleMode = false;
    let bubbleZoom = 100;
    let tempFontPx = null;
    let savedScroll = null;
    let textMatchIndex = -1;
    let lastTextQuery = '';
    let textFindMarks = [];
    let findDebounceTimer = 0;
    const loadedModes = new Map();

    const work = make('div', 'scriptorium-text-work');
    work.hidden = true;
    work.setAttribute('aria-label', '文本');
    const head = make('div', 'scriptorium-pane-head');
    const label = make('span', 'scriptorium-pane-label', '<span></span><small></small>');
    const conflict = make('span', 'scriptorium-file-conflict');
    conflict.hidden = true;
    conflict.append(make('span', '', '文件已在别处修改'),
        button('scriptorium-file-button', '', '使用文件中的版本', () => void reload({ discard: true })),
        button('scriptorium-file-button', '', '保留我的修改', () => void save({ force: true })));
    const fontBtn = button('scriptorium-file-button scriptorium-text-font-btn', '', '', () => applyTempFontPx(null));
    fontBtn.hidden = true;
    const bubbleBtn = button('scriptorium-file-button', '用 VCP 气泡阅读排版查看当前纯文本（不创建临时文件）', '气泡阅读', () => void toggleBubbleMode());
    bubbleBtn.hidden = true;
    bubbleBtn.setAttribute('aria-pressed', 'false');
    const saveAsMdBtn = button('scriptorium-file-button', '另存为 Markdown 文件 (.md)', '另存为 .md', () => void saveAsMarkdown());
    saveAsMdBtn.hidden = true;
    const foldNote = make('small', 'scriptorium-text-note');
    foldNote.hidden = true;
    head.append(label, foldNote, make('span', 'grow'), conflict, fontBtn, bubbleBtn, saveAsMdBtn);

    const findBar = make('div', 'scriptorium-text-findbar');
    findBar.hidden = true;
    const findInput = make('input');
    findInput.type = 'search';
    findInput.placeholder = '在文本中查找…';
    findInput.setAttribute('aria-label', '在文本中查找');
    const findCount = make('span', 'scriptorium-text-find-count');
    findCount.hidden = true;
    const findPrevBtn = button('scriptorium-file-button', '上一个 (Shift+Enter)', '↑', () => stepFind(true));
    const findNextBtn = button('scriptorium-file-button', '下一个 (Enter)', '↓', () => stepFind(false));
    const findCloseBtn = button('scriptorium-file-button', '关闭查找 (Esc)', '×', () => closeFind());
    findBar.append(findInput, findCount, findPrevBtn, findNextBtn, findCloseBtn);

    const bodyStage = make('div', 'scriptorium-text-stage');
    const host = make('div', 'scriptorium-pane-body scriptorium-text-source source-editor-shell');
    const bubbleFrame = document.createElement('iframe');
    bubbleFrame.className = 'scriptorium-text-bubble-frame';
    bubbleFrame.title = '纯文本 VCP 气泡阅读';
    bubbleFrame.hidden = true;
    bodyStage.append(host, bubbleFrame);
    work.append(head, findBar, bodyStage);
    const workspace = document.getElementById('document-workspace');
    (workspace?.parentElement || document.body).append(work);

    const bubbleBridge = window.ScriptoriumBubbleBridge?.createEmbeddedBridge?.({
        frame: bubbleFrame,
        loadAppearance: () => api()?.loadViewerAppearance?.(),
        onOpenFind: () => { if (file && bubbleMode) openFind(); },
        onZoomStep: (delta) => {
            if (!file || !bubbleMode || !delta) return;
            bubbleZoom = Math.max(50, Math.min(200, Math.round((bubbleZoom + delta) / 5) * 5));
            bubbleBridge?.postZoom?.(bubbleZoom);
        },
        onLink: async (href) => {
            if (!file || !api()?.markdownOpenLink) return;
            try {
                const res = await api().markdownOpenLink({ href, dir: dirOf(file.filePath) });
                if (res?.kind === 'markdown') await session()?.openPath?.(res.path);
                else if (res?.kind === 'web-page') {
                    const page = window.ScriptoriumWebPage;
                    if (page?.open) await page.open(res.path, { hash: res.hash });
                    else await session()?.openPath?.(res.path);
                } else if (res?.kind === 'missing') {
                    UI.toast(`找不到这个文件：${res.path}`);
                } else if (res?.kind === 'revealed') {
                    UI.toast('该文件不是 Markdown 或网页，已在资源管理器中显示。');
                }
            } catch (error) {
                UI.toast(`未能打开这个链接：${error.message}`);
            }
        },
    }) || null;

    function readBaseFontPx() {
        const raw = getComputedStyle(document.documentElement).getPropertyValue('--scriptorium-fs-code');
        const parsed = Number.parseFloat(raw);
        return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 12;
    }

    function syncFontButton() {
        const active = Boolean(file && !bubbleMode);
        fontBtn.hidden = !active;
        if (!active) return;
        const base = readBaseFontPx();
        const shown = tempFontPx ?? base;
        fontBtn.textContent = `${shown}px`;
        fontBtn.dataset.overridden = tempFontPx !== null ? 'true' : 'false';
        fontBtn.title = tempFontPx !== null
            ? `当前临时字号 ${shown}px（仅本次打开有效，点击恢复默认 ${base}px；可用 Ctrl+滚轮 调整）`
            : `当前文本字号 ${shown}px（跟随设置「源码、Diff 与代码文件」，可用 Ctrl+滚轮 临时调整）`;
    }

    function applyTempFontPx(nextPx) {
        if (nextPx === null || nextPx === undefined) {
            tempFontPx = null;
            host.style.removeProperty('--scriptorium-fs-code');
        } else {
            const clamped = Math.max(MIN_FONT_PX, Math.min(MAX_FONT_PX, Math.round(nextPx)));
            tempFontPx = clamped;
            host.style.setProperty('--scriptorium-fs-code', `${clamped}px`);
        }
        syncFontButton();
        refresh();
    }

    function currentText() {
        if (!file) return '';
        if (file.readOnly && typeof file.rawText === 'string') return file.rawText;
        return editor?.getValue() ?? file.rawText ?? '';
    }

    function clearTextFindMarks() {
        if (!textFindMarks.length) return;
        const marks = textFindMarks;
        textFindMarks = [];
        if (editor) {
            editor.operation(() => {
                marks.forEach((mark) => mark.clear());
            });
        }
    }

    function updateFindCount(currentOneBased, total) {
        const hasQuery = Boolean(String(findInput.value || ''));
        if (bubbleMode || !hasQuery) {
            findCount.hidden = true;
            findCount.textContent = '';
            return;
        }
        findCount.hidden = false;
        findCount.textContent = total > 0 ? `${currentOneBased} / ${total}` : '0 / 0';
    }

    function applyTextSearch(query, { jump = false, backward = false, scrollToActive = true } = {}) {
        if (!file || bubbleMode || !editor) return;
        const needle = String(query || '').toLowerCase();
        if (!needle) {
            lastTextQuery = '';
            textMatchIndex = -1;
            clearTextFindMarks();
            updateFindCount(0, 0);
            return;
        }
        if (needle !== lastTextQuery) {
            lastTextQuery = needle;
            textMatchIndex = -1;
        }
        const doc = editor.getDoc();
        const lineCount = doc.lineCount();
        const matches = [];
        const needleLen = needle.length;
        for (let lineNo = 0; lineNo < lineCount; lineNo += 1) {
            const lineText = doc.getLine(lineNo).toLowerCase();
            let fromIdx = 0;
            while (fromIdx <= lineText.length - needleLen) {
                const hit = lineText.indexOf(needle, fromIdx);
                if (hit < 0) break;
                matches.push({
                    from: { line: lineNo, ch: hit },
                    to: { line: lineNo, ch: hit + needleLen },
                });
                fromIdx = hit + needleLen;
            }
        }
        if (!matches.length) {
            textMatchIndex = -1;
            clearTextFindMarks();
            updateFindCount(0, 0);
            return;
        }

        if (jump) {
            if (textMatchIndex < 0) {
                textMatchIndex = backward ? matches.length - 1 : 0;
            } else {
                textMatchIndex = (textMatchIndex + (backward ? -1 : 1) + matches.length) % matches.length;
            }
        } else if (textMatchIndex < 0 || textMatchIndex >= matches.length) {
            const cursor = doc.getCursor('from');
            const firstAfter = matches.findIndex((m) => (
                m.from.line > cursor.line
                || (m.from.line === cursor.line && m.from.ch >= cursor.ch)
            ));
            textMatchIndex = firstAfter >= 0 ? firstAfter : 0;
        }

        const activeIdx = textMatchIndex;
        editor.operation(() => {
            textFindMarks.forEach((mark) => mark.clear());
            textFindMarks = [];
            const limit = Math.min(matches.length, MAX_TEXT_HIGHLIGHTS);
            for (let i = 0; i < limit; i += 1) {
                const m = matches[i];
                const cls = i === activeIdx
                    ? 'scriptorium-text-find-match scriptorium-text-find-current'
                    : 'scriptorium-text-find-match';
                textFindMarks.push(doc.markText(m.from, m.to, { className: cls }));
            }
            if (activeIdx >= limit) {
                const m = matches[activeIdx];
                textFindMarks.push(doc.markText(m.from, m.to, {
                    className: 'scriptorium-text-find-match scriptorium-text-find-current',
                }));
            }
        });

        const active = matches[activeIdx];
        if (scrollToActive && active) {
            editor.setSelection(active.from, active.to, { scroll: false });
            editor.scrollIntoView({ from: active.from, to: active.to }, 80);
        }
        updateFindCount(activeIdx + 1, matches.length);
    }

    function openFind() {
        if (!file) return;
        const placeholder = bubbleMode ? '在气泡阅读中查找…' : '在文本中查找…';
        findInput.placeholder = placeholder;
        findInput.setAttribute('aria-label', placeholder);
        if (!bubbleMode && editor) {
            const sel = String(editor.getSelection() || '');
            if (sel && !sel.includes('\n') && !findInput.value) {
                findInput.value = sel;
            }
        }
        findBar.hidden = false;
        if (!bubbleMode && findInput.value) {
            applyTextSearch(findInput.value, { jump: false });
        } else {
            updateFindCount(0, 0);
        }
        findInput.focus();
        findInput.select();
    }

    function closeFind({ restoreFocus = true } = {}) {
        clearTimeout(findDebounceTimer);
        const wasOpen = !findBar.hidden;
        findBar.hidden = true;
        findCount.hidden = true;
        findCount.textContent = '';
        clearTextFindMarks();
        lastTextQuery = '';
        textMatchIndex = -1;
        if (bubbleMode) {
            bubbleBridge?.postFind?.('', false);
        } else if (wasOpen && restoreFocus && file) {
            editor?.focus?.();
        }
    }

    function stepFind(backward = false) {
        if (!file) return;
        clearTimeout(findDebounceTimer);
        if (bubbleMode) {
            bubbleBridge?.postFind?.(String(findInput.value || ''), backward);
            findInput.focus();
            return;
        }
        applyTextSearch(findInput.value, { jump: true, backward });
        findInput.focus();
    }

    findInput.addEventListener('input', () => {
        if (!file || bubbleMode) return;
        clearTimeout(findDebounceTimer);
        findDebounceTimer = setTimeout(() => {
            applyTextSearch(findInput.value, { jump: false });
        }, 60);
    });

    findInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            stepFind(event.shiftKey);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeFind();
        }
    });

    function syncBubbleButtons() {
        const supported = Boolean(file && bubbleBridge && isPlainTextForBubble(file.filePath));
        bubbleBtn.hidden = !supported;
        saveAsMdBtn.hidden = !Boolean(file && isPlainTextForBubble(file.filePath));
        bubbleBtn.classList.toggle('active', Boolean(supported && bubbleMode));
        bubbleBtn.setAttribute('aria-pressed', String(Boolean(supported && bubbleMode)));
        syncFontButton();
    }

    async function renderBubble() {
        if (!file || !bubbleBridge) return;
        const text = currentText();
        if (text.length > MAX_BUBBLE_CHARS) {
            UI.toast('文档超过 20 MB，暂不通过气泡阅读打开。');
            exitBubbleMode();
            return;
        }
        await bubbleBridge.render({
            text,
            zoom: bubbleZoom,
        });
    }

    function exitBubbleMode() {
        if (!bubbleMode && bubbleFrame.hidden) return;
        bubbleMode = false;
        closeFind({ restoreFocus: false });
        bubbleFrame.hidden = true;
        host.hidden = false;
        bubbleBridge?.clear?.();
        syncBubbleButtons();
        refresh();
        if (savedScroll && editor) {
            const pos = savedScroll;
            savedScroll = null;
            requestAnimationFrame(() => editor?.scrollTo?.(pos.left, pos.top));
        }
    }

    async function toggleBubbleMode() {
        if (!file || !bubbleBridge || !isPlainTextForBubble(file.filePath)) return;
        if (bubbleMode) {
            exitBubbleMode();
            return;
        }
        const text = currentText();
        if (text.length > MAX_BUBBLE_CHARS) {
            UI.toast('文档超过 20 MB，暂不通过气泡阅读打开。');
            return;
        }
        closeFind({ restoreFocus: false });
        savedScroll = editor?.getScrollInfo?.() || null;
        bubbleMode = true;
        host.hidden = true;
        bubbleFrame.hidden = false;
        syncBubbleButtons();
        await renderBubble();
    }

    async function saveAsMarkdown() {
        if (!file || !api()?.view) return;
        try {
            const res = await api().view('save-as-markdown', {
                sourcePath: file.filePath,
                content: currentText(),
            });
            if (!res?.success) {
                if (!res?.canceled && res?.error) UI.toast(`另存为 Markdown 失败：${res.error}`, 'error', 4500);
                return;
            }
            if (!res.filePath) return;
            window.dispatchEvent(new CustomEvent('scriptorium:library-directory-changed', {
                detail: { dirPath: res.parentDir },
            }));
            await session()?.openPath?.(res.filePath);
        } catch (error) {
            UI.toast(`另存为 Markdown 失败：${error.message}`, 'error', 4500);
        }
    }

    function ensureEditor() {
        if (editor || !window.CodeMirror) return editor;
        editor = window.CodeMirror(host, { value: '', theme: 'material-darker', lineNumbers: true, indentUnit: 4, tabSize: 4, indentWithTabs: false,
            autoCloseBrackets: true, viewportMargin: 20 });
        editor.on('change', () => {
            if (loading || !file) return;
            if (!findBar.hidden && !bubbleMode && findInput.value) {
                applyTextSearch(findInput.value, { jump: false, scrollToActive: false });
            }
            UI.sync?.();
        });
        return editor;
    }
    const dirty = () => Boolean(file && editor && !editor.isClean(clean));
    function setSource(text, { keepView = false } = {}) {
        const cm = ensureEditor();
        if (!cm) return;
        const cursor = keepView ? cm.getCursor() : null;
        const scroll = keepView ? cm.getScrollInfo() : null;
        loading = true;
        textFindMarks = [];
        cm.setValue(text);
        cm.clearHistory();
        loading = false;
        clean = cm.changeGeneration();
        if (cursor) cm.setCursor(cursor);
        if (scroll) cm.scrollTo(scroll.left, scroll.top);
    }
    // 刚显示时刷新两次：第一次在下一帧，此时行号栏的偏移有时仍按显示前计算（行号压住每行开头），稍后再刷新一次。
    let refreshTimer = 0;
    const refreshNow = () => { try { editor?.refresh(); } catch (_) { /* 视图隐藏中 */ } };
    const refresh = () => {
        requestAnimationFrame(refreshNow);
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(refreshNow, 250);
    };

    // CodeMirror 难以处理单行数百 KB 的文件（例如压成一行的 5 MB JSON，打开需数秒，每输入一个字都会卡顿）。
    // 这类文件展开后只读显示：JSON 格式化，其他按固定宽度折行。文件本身不变。
    const LONG_LINE = 200000;
    const FOLD_AT = 2000;
    function hasLongLine(text) {
        for (let at = 0; at < text.length;) {
            const next = text.indexOf('\n', at);
            const end = next < 0 ? text.length : next;
            if (end - at >= LONG_LINE) return true;
            at = end + 1;
        }
        return false;
    }
    function unfolded(text, path) {
        if (!hasLongLine(text)) return null;
        if (/\.json$/i.test(path)) {
            try { return { text: JSON.stringify(JSON.parse(text), null, 2), note: '单行 JSON 已展开显示，只读' }; } catch (_) { /* 不是有效的 JSON，按折行处理 */ }
        }
        return { text: text.replace(new RegExp(`[^\\n]{${FOLD_AT}}`, 'g'), '$&\n'), note: '含有超长的行，已折行显示，只读' };
    }
    function showFile(result) {
        file.rawText = String(result.text || '');
        const shown = unfolded(result.text, result.filePath);
        file.readOnly = Boolean(shown);
        setText(foldNote, shown?.note || '');
        foldNote.hidden = !shown;
        setSource(shown?.text ?? result.text, { keepView: false });
        editor?.setOption('readOnly', Boolean(shown));
        if (!shown) detectIndent();
    }
    // 缩进按文件本身的写法设置（两个空格、四个空格或 Tab）。
    function detectIndent() {
        if (!editor) return;
        let tabs = 0;
        let twos = 0;
        let fours = 0;
        for (let line = 0, last = Math.min(editor.lineCount(), 400); line < last; line += 1) {
            const lead = /^(\t+| +)\S/.exec(editor.getLine(line))?.[1];
            if (!lead) continue;
            if (lead[0] === '\t') tabs += 1;
            else if (lead.length % 4 === 2) twos += 1;
            else if (lead.length % 4 === 0) fours += 1;
        }
        const useTabs = tabs > twos + fours;
        const unit = !useTabs && twos * 3 >= fours && twos > 0 ? 2 : 4;
        editor.setOption('indentWithTabs', useTabs);
        editor.setOption('indentUnit', unit);
        editor.setOption('tabSize', unit);
    }

    // 只载入用到的语言模式（javascript、css、xml 页面已载入）。script 为数组时按顺序载入（PHP 需要先有 htmlmixed 和 clike）。
    async function loadMode(script) {
        if (Array.isArray(script)) {
            for (const item of script) await loadMode(item);
            return;
        }
        if (!script || window.CodeMirror?.modes?.[script]) return;
        if (!loadedModes.has(script)) {
            loadedModes.set(script, new Promise((resolve) => {
                const tag = document.createElement('script');
                tag.src = `../node_modules/codemirror/mode/${script}/${script}.js`;
                tag.onload = resolve;
                tag.onerror = resolve; // 载入失败时按纯文本显示，不影响打开
                document.head.append(tag);
            }));
        }
        return loadedModes.get(script);
    }
    async function applyLanguage(path) {
        const language = Types.languageOf(path);
        setText(label.firstElementChild, language.name);
        editor?.setOption('lineWrapping', !language.script);
        await loadMode(language.script);
        if (file && same(file.filePath, path)) editor?.setOption('mode', language.mode);
    }

    function enter() {
        document.body.classList.add('scriptorium-text-mode');
        work.hidden = false;
        setText(label.lastElementChild, { gb18030: 'GB18030', 'utf-16le': 'UTF-16', 'utf-16be': 'UTF-16' }[file.encoding] || '');
        syncBubbleButtons();
        UI.sync?.();
    }
    function leave() {
        if (!file) return;
        exitBubbleMode();
        closeFind({ restoreFocus: false });
        findInput.value = '';
        tempFontPx = null;
        host.style.removeProperty('--scriptorium-fs-code');
        file = null;
        savedScroll = null;
        document.body.classList.remove('scriptorium-text-mode');
        work.hidden = true;
        conflict.hidden = true;
        syncBubbleButtons();
        void api()?.view?.('watch', { file: null }).catch(() => {});
        UI.sync?.();
    }
    async function read(path) {
        try {
            return await api().view('read', { file: path });
        } catch (error) {
            return { success: false, error: error.message };
        }
    }
    async function open(path) {
        if (!isText(path)) return false;
        if (file && same(file.filePath, path)) return true;
        const result = await read(path);
        if (!result?.success) {
            UI.toast(`未能打开这个文件：${result?.error || '读取失败'}`, 'error', 5000);
            return false;
        }
        exitBubbleMode();
        closeFind({ restoreFocus: false });
        findInput.value = '';
        tempFontPx = null;
        host.style.removeProperty('--scriptorium-fs-code');
        file = { filePath: result.filePath, name: result.name, eol: result.eol, bom: result.bom, encoding: result.encoding, mtime: result.mtime,
            generation: ++generation, saving: false };
        conflict.hidden = true;
        enter();
        showFile(result);
        await applyLanguage(result.filePath);
        void api().view('watch', { file: result.filePath }).catch(() => {});
        UI.sync?.();
        refresh();
        return true;
    }
    function route(path) {
        if (isText(path)) return open(path);
        if (!file) return null;
        const behind = session()?.current?.();
        leave();
        const stale = /\.(md|markdown)$/i.test(String(path)) && !behind?.dirty;
        if (behind && !welcomeShown() && same(behind.filePath, path) && !stale) return Promise.resolve(true);
        return null;
    }

    async function save({ force = false } = {}) {
        if (!file || !editor) return false;
        if (!dirty() && !force) return true;
        const target = file;
        const text = editor.getValue();
        const generationAtSave = editor.changeGeneration();
        target.saving = true;
        UI.sync?.();
        let result;
        try {
            result = await api().view('save', { file: target.filePath, text, mtime: target.mtime, eol: target.eol, bom: target.bom, encoding: target.encoding, force });
        } catch (error) {
            result = { success: false, error: error.message };
        }
        target.saving = false;
        if (file !== target) return Boolean(result?.success);
        if (result?.conflict) {
            conflict.hidden = false;
            UI.sync?.();
            return false;
        }
        if (!result?.success) {
            UI.toast(`未能保存：${result?.error || '写入失败'}`, 'error', 5000);
            UI.sync?.();
            return false;
        }
        file.mtime = result.mtime;
        clean = generationAtSave;
        conflict.hidden = true;
        UI.sync?.();
        return true;
    }
    async function reload({ discard = false } = {}) {
        if (!file || (dirty() && !discard)) return;
        const result = await read(file.filePath);
        if (!file || !result?.success) {
            if (result && !result.success) UI.toast(`未能重新读取：${result.error || ''}`, 'error', 5000);
            return;
        }
        Object.assign(file, { mtime: result.mtime, eol: result.eol, bom: result.bom, encoding: result.encoding });
        conflict.hidden = true;
        if (file.readOnly || hasLongLine(result.text)) showFile(result);
        else {
            file.rawText = String(result.text || '');
            setSource(result.text, { keepView: true });
        }
        if (bubbleMode) void renderBubble();
        else if (!findBar.hidden && findInput.value) {
            applyTextSearch(findInput.value, { jump: false, scrollToActive: false });
        }
        UI.sync?.();
    }
    api()?.onViewChanged?.((payload) => {
        if (!file || !same(payload?.file, file.filePath) || Math.abs(Number(payload.mtime) - file.mtime) <= 1) return;
        if (dirty()) {
            conflict.hidden = false;
            return;
        }
        void reload();
    });
    UI.on('disk-check', () => { if (file) void api()?.view?.('check').catch(() => {}); });

    // 打开文本时，撤销、重做不能作用到后面的文稿上（保存与 Ctrl+F 由 scriptorium-file-views.js 统一分发）。
    window.addEventListener('keydown', (event) => {
        if (!file) return;
        if (document.querySelector('.scriptorium-dlg-scrim:not([hidden])')) return;
        const unsaved = document.getElementById('unsaved-dialog');
        if (unsaved && !unsaved.hidden) return;
        const modifier = event.ctrlKey || event.metaKey;
        const key = event.key.toLowerCase();
        if (!findBar.hidden && event.key === 'Escape' && !document.querySelector('.scriptorium-menu')) {
            event.preventDefault();
            event.stopImmediatePropagation();
            closeFind();
            return;
        }
        if (!modifier || event.altKey) return;
        if (['z', 'y'].includes(key) && !work.contains(event.target)) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    }, true);
    work.addEventListener('keydown', (event) => {
        if ((event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) event.stopPropagation();
    });
    work.addEventListener('wheel', (event) => {
        if (!file || bubbleMode || !(event.ctrlKey || event.metaKey) || event.altKey) return;
        if (Math.abs(event.deltaY) < 0.01) return;
        event.preventDefault();
        event.stopPropagation();
        const step = event.deltaY < 0 ? 1 : -1;
        const current = tempFontPx ?? readBaseFontPx();
        applyTempFontPx(current + step);
    }, { passive: false, capture: true });
    if (window.ResizeObserver) new ResizeObserver(() => { if (file) refresh(); }).observe(host);
    window.addEventListener('scriptorium:appearance-applied', () => {
        if (!file) return;
        syncFontButton();
        refresh();
    });

    UI.on('start', () => {
        session()?.subscribe?.((event) => {
            if (file && event?.type === 'document-replaced' && !UI.replacedByLastOpen()) setTimeout(leave, 0);
        });
    });

    const view = Object.freeze({
        claims: isText,
        open,
        route,
        leave,
        find: () => openFind(),
        save: () => save(),
        reload: () => reload({ discard: true }),
        active: () => Boolean(file),
        // 供 Agent 读取（scriptorium-file-agent.js）：当前内容（含未保存的修改）与截图范围。
        agent: Object.freeze({ text: () => editor?.getValue() ?? '', source: () => editor?.getValue() ?? '', surface: () => work }),
        doc: () => (file ? Object.freeze({ kind: 'text', filePath: file.filePath, name: file.name, generation: file.generation,
            dirty: dirty(), saving: file.saving, readOnly: Boolean(file.readOnly), revision: 0 }) : null),
        _state: () => ({
            file: file && { ...file },
            dirty: dirty(),
            language: file ? Types.languageOf(file.filePath).name : '',
            mode: editor?.getOption('mode') ?? null,
            tempFontPx,
        }),
    });
    window.ScriptoriumTextView = view;
    UI.registerOverlay?.(view);
})();
