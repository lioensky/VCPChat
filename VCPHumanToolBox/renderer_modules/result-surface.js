// VCPHumanToolBox/renderer_modules/result-surface.js
// V6 超级渲染结果表面 + 多模态媒体画廊 + SQLite tcr-* 原始账本检视模态框
// 直接复用主仓 modules/renderer/documentContentSurface.js 与 modules/renderer/toolPayloadViewerCore.js

import { createDocumentContentSurface } from '../../modules/renderer/documentContentSurface.js';
import {
    formatDurationLabel,
    formatByteLabel,
    formatJsonInputText,
    splitTextIntoChunks
} from '../../modules/renderer/toolPayloadViewerCore.js';
import { showNotification } from './ui/canvas-handler.js';

function classifyPureJsonText(textContent, data) {
    if (typeof textContent !== 'string') return { isPureJson: false, parsed: null, sameAsData: false };
    const trimmed = textContent.trim();
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
        return { isPureJson: false, parsed: null, sameAsData: false };
    }
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed === null || typeof parsed !== 'object') {
            return { isPureJson: false, parsed: null, sameAsData: false };
        }
        let sameAsData = false;
        if (data !== null && data !== undefined && typeof data === 'object') {
            try {
                sameAsData = JSON.stringify(parsed) === JSON.stringify(data);
            } catch {
                sameAsData = false;
            }
        }
        return { isPureJson: true, parsed, sameAsData };
    } catch {
        return { isPureJson: false, parsed: null, sameAsData: false };
    }
}

function isNonEmptyStructuredData(data, renderedText) {
    if (data === null || data === undefined) return false;
    if (typeof data !== 'object') return false;
    if (Array.isArray(data)) return data.length > 0;
    const keys = Object.keys(data);
    if (keys.length === 0) return false;
    // 若 text 本身已经是该对象的完整 JSON，则不必重复折叠展示
    try {
        const pretty = JSON.stringify(data, null, 2);
        if (typeof renderedText === 'string' && renderedText.trim() === pretty.trim()) {
            return false;
        }
    } catch {
        return false;
    }
    return true;
}

/**
 * 渲染支持大体积零卡顿分块加载的 JSON/文本代码块（复用 toolPayloadViewerCore.splitTextIntoChunks）
 */
export function renderChunkedPayloadBox(doc, rawPayload, { title = '结构化载荷', openByDefault = false } = {}) {
    const formatted = typeof rawPayload === 'string' ? rawPayload : formatJsonInputText(rawPayload);
    const { totalLines, totalChars, chunks } = splitTextIntoChunks(formatted, {
        initialMaxLines: 120,
        stepMaxLines: 120,
        maxChunkChars: 24_576
    });

    const details = doc.createElement('details');
    details.className = 'ht-payload-drawer';
    details.open = Boolean(openByDefault);

    const summary = doc.createElement('summary');
    summary.className = 'ht-payload-summary';

    const titleSpan = doc.createElement('span');
    titleSpan.textContent = `${title} (${totalLines} 行 · ${formatByteLabel(totalChars)})`;

    const copyBtn = doc.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'ht-mini-pill-btn';
    copyBtn.textContent = '复制 JSON';
    copyBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
            await navigator.clipboard.writeText(formatted);
            copyBtn.textContent = '已复制 ✓';
            setTimeout(() => { copyBtn.textContent = '复制 JSON'; }, 1400);
        } catch {
            showNotification('复制失败', 'error');
        }
    });

    summary.append(titleSpan, copyBtn);
    details.appendChild(summary);

    const pre = doc.createElement('pre');
    pre.className = 'ht-payload-pre';
    let loadedIdx = 0;

    const appendNextChunk = () => {
        if (loadedIdx >= chunks.length) return;
        const chunk = chunks[loadedIdx++];
        const span = doc.createElement('span');
        span.textContent = (loadedIdx > 1 && !chunk.continuesPreviousLine ? '\n' : '') + chunk.text;
        pre.appendChild(span);
    };

    appendNextChunk();
    details.appendChild(pre);

    if (chunks.length > 1) {
        const moreBar = doc.createElement('div');
        moreBar.className = 'ht-payload-more-bar';
        const moreBtn = doc.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'ht-btn ht-btn-ghost ht-btn-sm';
        const updateMoreLabel = () => {
            const remain = chunks.length - loadedIdx;
            if (remain <= 0) {
                moreBar.remove();
            } else {
                moreBtn.textContent = `加载下一分块 (剩余 ${remain} 块)`;
            }
        };
        updateMoreLabel();
        moreBtn.addEventListener('click', () => {
            appendNextChunk();
            updateMoreLabel();
        });
        moreBar.appendChild(moreBtn);
        details.appendChild(moreBar);
    }

    return details;
}

/**
 * 打开全屏高清图片灯箱预览
 */
function openImageLightbox(doc, mediaUrl, caption = '') {
    const existing = doc.getElementById('ht-image-lightbox');
    if (existing) existing.remove();

    const overlay = doc.createElement('div');
    overlay.id = 'ht-image-lightbox';
    overlay.className = 'ht-modal-backdrop';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.8);backdrop-filter:blur(6px);';
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) overlay.remove();
    });

    const box = doc.createElement('div');
    box.className = 'ht-lightbox-box';
    box.style.cssText = 'position:relative;max-width:92vw;max-height:90vh;';

    const img = doc.createElement('img');
    img.src = mediaUrl;
    img.alt = caption || '预览大图';
    img.className = 'ht-lightbox-img';
    img.style.cssText = 'max-width:92vw;max-height:88vh;object-fit:contain;border-radius:10px;box-shadow:0 20px 50px rgba(0,0,0,0.6);';

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ht-modal-close-btn';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => overlay.remove());

    box.append(closeBtn, img);
    overlay.appendChild(box);
    doc.body.appendChild(overlay);
}

/**
 * 打开 SQLite tcr-* 原始执行账本检视模态框（全局供单工具甲板、执行账本页、工作流 SVG 拓扑节点共用）
 */
export function createPinToDesktopAction(api, getForm, buildSpec, notify) {
    if (typeof api?.htPinToDesktop !== 'function') return [];
    return [{ label: '📌 钉到桌面', className: 'ht-btn ht-btn-secondary', onClick: async () => {
        const f = getForm?.(); let args = {};
        try { args = await f.collectArgs(); } catch { args = f?.getRawSnapshot?.() || {}; }
        const res = await api.htPinToDesktop({ kind: 'vcp-widget', ...buildSpec(args), args });
        notify?.(res?.success ? `已钉到 VCP 桌面: ${res.title}` : `钉到桌面失败: ${res?.error || '未知错误'}`, res?.success ? 'success' : 'error');
    } }];
}

export async function openRecordInspectorModal(recordId, { api, onRefillArgs = null } = {}) {
    const doc = document;
    const cleanId = String(recordId || '').trim();
    if (!cleanId) return;

    const existing = doc.getElementById('ht-record-inspector-modal');
    if (existing) existing.remove();

    const backdrop = doc.createElement('div');
    backdrop.id = 'ht-record-inspector-modal';
    backdrop.className = 'ht-modal-backdrop';
    backdrop.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.75);backdrop-filter:blur(6px);';
    backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) backdrop.remove();
    });

    const dialog = doc.createElement('div');
    dialog.className = 'ht-modal-card ht-record-modal-card';
    dialog.style.cssText = 'max-width:min(820px,92vw);max-height:85vh;overflow:auto;background:#0f172a;color:#e2e8f0;border:1px solid rgba(148,163,184,0.25);border-radius:12px;padding:16px;';

    const header = doc.createElement('div');
    header.className = 'ht-modal-header';

    const title = doc.createElement('h3');
    title.className = 'ht-modal-title';
    title.textContent = `📜 工具调用账本详情 · ${cleanId}`;

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ht-modal-close-btn';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => backdrop.remove());

    header.append(title, closeBtn);

    const body = doc.createElement('div');
    body.className = 'ht-modal-body';
    body.textContent = '正在从后端 SQLite 账本加载详情…';

    dialog.append(header, body);
    backdrop.appendChild(dialog);
    doc.body.appendChild(backdrop);

    const onKeyDown = (e) => {
        if (e.key === 'Escape') {
            backdrop.remove();
            doc.removeEventListener('keydown', onKeyDown);
        }
    };
    doc.addEventListener('keydown', onKeyDown);

    try {
        const fetchRecordDetail = api?.htGetRecordDetail || api?.getRecordDetail;
        if (typeof fetchRecordDetail !== 'function') {
            throw new Error('当前环境未连接 htGetRecordDetail 接口');
        }
        const resp = await fetchRecordDetail(cleanId);
        if (!resp?.success || !resp.data) {
            throw new Error(resp?.error || '未找到该条记录');
        }
        const rec = resp.data.record || resp.data;
        body.replaceChildren();

        const metaGrid = doc.createElement('div');
        metaGrid.className = 'ht-record-meta-grid';
        const rawArgsObj = rec.callContent?.arguments ?? rec.callContent ?? rec.args ?? rec.input ?? rec.request ?? {};
        const detectedCmd = rec.command || rawArgsObj?.command || rawArgsObj?.action || '-';
        const metaPairs = [
            ['记录 ID', rec.id || cleanId],
            ['工具名称', rec.toolName || rec.tool_name || '-'],
            ['命令标识', detectedCmd],
            ['调用角色', rec.callerSignature || rec.caller || rec.maid || '-'],
            ['状态', rec.status || (rec.success ? 'success' : '-')],
            ['耗时', formatDurationLabel(rec.durationMs ?? rec.duration_ms) || '-'],
            ['来源', rec.sourceNode || rec.source || '-'],
            ['时间', rec.startedAt || rec.createdAt || rec.timestamp || '-']
        ];
        for (const [k, v] of metaPairs) {
            const cell = doc.createElement('div');
            cell.className = 'ht-record-meta-cell';
            const kSpan = doc.createElement('span');
            kSpan.className = 'ht-record-meta-key';
            kSpan.textContent = k;
            const vSpan = doc.createElement('span');
            vSpan.className = 'ht-record-meta-val';
            vSpan.textContent = String(v);
            cell.append(kSpan, vSpan);
            metaGrid.appendChild(cell);
        }
        body.appendChild(metaGrid);

        const inputArgs = rawArgsObj;
        if (typeof onRefillArgs === 'function' && inputArgs && typeof inputArgs === 'object') {
            const refillBar = doc.createElement('div');
            refillBar.className = 'ht-record-refill-bar';
            const refillBtn = doc.createElement('button');
            refillBtn.type = 'button';
            refillBtn.className = 'ht-btn ht-btn-secondary ht-btn-sm';
            refillBtn.textContent = '↩ 将此记录入参回填至当前表单';
            refillBtn.addEventListener('click', () => {
                onRefillArgs(inputArgs, rec);
                backdrop.remove();
            });
            refillBar.appendChild(refillBtn);
            body.appendChild(refillBar);
        }

        body.appendChild(renderChunkedPayloadBox(doc, inputArgs, {
            title: '📥 调用入参 (Arguments)',
            openByDefault: true
        }));

        const outputData = rec.returnContent ?? rec.result ?? rec.output ?? rec.response ?? rec.errorText ?? rec.error ?? '';
        body.appendChild(renderChunkedPayloadBox(doc, outputData, {
            title: '📤 原始回执 (Raw Output)',
            openByDefault: true
        }));
    } catch (err) {
        body.textContent = `加载记录失败: ${err.message}`;
    }
}

/**
 * 创建 V6 超级结果表面控制器
 */
export function createToolboxResultSurface(container, { api = null, onOpenRecord = null } = {}) {
    const doc = container.ownerDocument;
    container.replaceChildren();

    const wrapper = doc.createElement('section');
    wrapper.className = 'ht-result-surface ht-empty';

    const statusBar = doc.createElement('div');
    statusBar.className = 'ht-result-statusbar ht-hidden';

    const mediaGallery = doc.createElement('div');
    mediaGallery.className = 'ht-media-gallery ht-hidden';

    const docRoot = doc.createElement('div');
    docRoot.className = 'ht-doc-surface-root';

    const structuredHost = doc.createElement('div');
    structuredHost.className = 'ht-structured-host';

    wrapper.append(statusBar, mediaGallery, docRoot, structuredHost);
    container.appendChild(wrapper);

    const parser = globalThis.marked;
    const sanitize = (html, options) => {
        if (globalThis.DOMPurify?.sanitize) {
            return globalThis.DOMPurify.sanitize(html, options);
        }
        // 安全兜底：极端测试环境下若未加载 DOMPurify，退化为纯文本节点片段
        const tpl = doc.createElement('template');
        tpl.content.textContent = String(html || '');
        return tpl.content;
    };

    let docSurface = null;
    if (parser) {
        docSurface = createDocumentContentSurface({
            root: docRoot,
            parser,
            sanitize,
            animationIslands: 'on-demand'
        });
    }

    function showPlaceholder(message = '填写左侧参数并点击执行，结果将通过 V6 超级渲染引擎在此呈现。') {
        wrapper.className = 'ht-result-surface ht-empty';
        statusBar.classList.add('ht-hidden');
        mediaGallery.classList.add('ht-hidden');
        mediaGallery.replaceChildren();
        structuredHost.replaceChildren();
        if (docSurface) docSurface.clear();
        const placeholder = doc.createElement('div');
        placeholder.className = 'ht-result-placeholder';
        placeholder.textContent = message;
        docRoot.replaceChildren(placeholder);
    }

    function showLoading(label = '正在调度插件执行…') {
        wrapper.className = 'ht-result-surface ht-loading';
        statusBar.classList.remove('ht-hidden');
        statusBar.replaceChildren();
        const badge = doc.createElement('span');
        badge.className = 'ht-status-pill ht-status-running';
        badge.textContent = `⏳ ${label}`;
        statusBar.appendChild(badge);
        mediaGallery.classList.add('ht-hidden');
        mediaGallery.replaceChildren();
        structuredHost.replaceChildren();
        if (docSurface) docSurface.clear();
    }

    function renderMediaItems(mediaList = []) {
        mediaGallery.replaceChildren();
        if (!Array.isArray(mediaList) || mediaList.length === 0) {
            mediaGallery.classList.add('ht-hidden');
            return;
        }
        mediaGallery.classList.remove('ht-hidden');

        for (const item of mediaList) {
            if (!item || typeof item.url !== 'string' || !item.url.trim()) continue;
            const card = doc.createElement('div');
            card.className = `ht-media-card ht-media-${item.type || 'image'}`;

            if (item.type === 'audio') {
                const audio = doc.createElement('audio');
                audio.controls = true;
                audio.src = item.url;
                audio.className = 'ht-media-audio';
                card.appendChild(audio);
            } else if (item.type === 'video') {
                const video = doc.createElement('video');
                video.controls = true;
                video.src = item.url;
                video.className = 'ht-media-video';
                card.appendChild(video);
            } else {
                const img = doc.createElement('img');
                img.src = item.url;
                img.alt = item.alt || item.name || '生成图像';
                img.className = 'ht-media-img';
                img.loading = 'lazy';
                img.addEventListener('click', () => openImageLightbox(doc, item.url, item.alt || ''));
                card.appendChild(img);

                const toolbar = doc.createElement('div');
                toolbar.className = 'ht-media-toolbar';

                const zoomBtn = doc.createElement('button');
                zoomBtn.type = 'button';
                zoomBtn.className = 'ht-mini-pill-btn';
                zoomBtn.textContent = '🔍 放大';
                zoomBtn.addEventListener('click', () => openImageLightbox(doc, item.url, item.alt || ''));
                toolbar.appendChild(zoomBtn);

                if (typeof api?.htCopyImage === 'function') {
                    const copyImgBtn = doc.createElement('button');
                    copyImgBtn.type = 'button';
                    copyImgBtn.className = 'ht-mini-pill-btn';
                    copyImgBtn.textContent = '📋 复制图片';
                    copyImgBtn.addEventListener('click', async () => {
                        const res = await api.htCopyImage(item.url);
                        showNotification(res?.success ? '已复制图片到剪贴板' : `复制失败: ${res?.error || ''}`, res?.success ? 'success' : 'error');
                    });
                    toolbar.appendChild(copyImgBtn);
                }

                if (typeof api?.htSaveImageAs === 'function') {
                    const saveImgBtn = doc.createElement('button');
                    saveImgBtn.type = 'button';
                    saveImgBtn.className = 'ht-mini-pill-btn';
                    saveImgBtn.textContent = '💾 另存为';
                    saveImgBtn.addEventListener('click', async () => {
                        const res = await api.htSaveImageAs(item.url);
                        if (res?.success) showNotification(`已保存至 ${res.filePath}`, 'success');
                        else if (!res?.canceled) showNotification(`保存失败: ${res?.error || ''}`, 'error');
                    });
                    toolbar.appendChild(saveImgBtn);
                }

                card.appendChild(toolbar);
            }

            mediaGallery.appendChild(card);
        }
    }

    function renderEnvelope(envelope, { durationMs = null } = {}) {
        if (!envelope || typeof envelope !== 'object') {
            showPlaceholder('未收到可渲染的结果信封');
            return;
        }

        const isOk = Boolean(envelope.ok);
        wrapper.className = `ht-result-surface ${isOk ? 'ht-ok' : 'ht-err'}`;

        // 1. 顶栏状态与 tcr-* 账本溯源条
        statusBar.classList.remove('ht-hidden');
        statusBar.replaceChildren();

        const statusLeft = doc.createElement('div');
        statusLeft.className = 'ht-status-left';

        const statusBadge = doc.createElement('span');
        statusBadge.className = `ht-status-pill ${isOk ? 'ht-status-ok' : 'ht-status-err'}`;
        statusBadge.textContent = isOk
            ? '✅ 执行成功'
            : (envelope.status === 'rejected' ? '⛔ 策略拒绝' : '❌ 执行失败');
        statusLeft.appendChild(statusBadge);

        const durLabel = formatDurationLabel(durationMs ?? envelope.meta?.durationMs);
        if (durLabel) {
            const durPill = doc.createElement('span');
            durPill.className = 'ht-meta-chip';
            durPill.textContent = `⏱ ${durLabel}`;
            statusLeft.appendChild(durPill);
        }

        if (envelope.meta?.maid) {
            const maidPill = doc.createElement('span');
            maidPill.className = 'ht-meta-chip';
            maidPill.textContent = `👤 ${envelope.meta.maid}`;
            statusLeft.appendChild(maidPill);
        }

        if (envelope.meta?.approvalFeedback) {
            const fbPill = doc.createElement('span');
            fbPill.className = 'ht-meta-chip ht-meta-feedback';
            fbPill.textContent = `💬 ${envelope.meta.approvalFeedback}`;
            statusLeft.appendChild(fbPill);
        }

        const statusRight = doc.createElement('div');
        statusRight.className = 'ht-status-right';

        const tcrId = envelope.meta?.tcrId;
        if (tcrId) {
            const tcrBtn = doc.createElement('button');
            tcrBtn.type = 'button';
            tcrBtn.className = 'ht-tcr-pill-btn';
            tcrBtn.textContent = `📜 ${tcrId}`;
            tcrBtn.title = '点击查阅后端 SQLite 原始工具调用账本';
            tcrBtn.addEventListener('click', () => {
                if (typeof onOpenRecord === 'function') {
                    onOpenRecord(tcrId);
                } else {
                    openRecordInspectorModal(tcrId, { api });
                }
            });
            statusRight.appendChild(tcrBtn);
        }

        const textContent = typeof envelope.text === 'string' ? envelope.text : '';
        if (textContent) {
            const copyTextBtn = doc.createElement('button');
            copyTextBtn.type = 'button';
            copyTextBtn.className = 'ht-mini-pill-btn';
            copyTextBtn.textContent = '复制正文';
            copyTextBtn.addEventListener('click', async () => {
                try {
                    await navigator.clipboard.writeText(textContent);
                    copyTextBtn.textContent = '已复制 ✓';
                    setTimeout(() => { copyTextBtn.textContent = '复制正文'; }, 1400);
                } catch {
                    showNotification('复制失败', 'error');
                }
            });
            statusRight.appendChild(copyTextBtn);
        }

        statusBar.append(statusLeft, statusRight);

        // 2. 多模态媒体画廊
        renderMediaItems(envelope.media);

        // 3. V6 超级正文渲染 vs 结构化纯 JSON 分块直出（根治裸 JSON 被 CommonMark 4 空格代码块规则撕裂）
        const jsonCheck = classifyPureJsonText(textContent, envelope.data);
        const renderPureJsonAsPayloadDrawer = Boolean(
            jsonCheck.isPureJson && (jsonCheck.sameAsData || textContent.trim().length >= 16_384)
        );

        if (renderPureJsonAsPayloadDrawer) {
            if (docSurface) docSurface.clear();
            docRoot.replaceChildren();
        } else if (textContent.trim()) {
            const markdownSource = jsonCheck.isPureJson
                ? `\`\`\`json\n${JSON.stringify(jsonCheck.parsed, null, 2)}\n\`\`\``
                : textContent;
            if (docSurface) {
                const isCurrent = docSurface.mount(markdownSource, { role: 'assistant' });
                docSurface.renderDiagrams(isCurrent);
                docRoot.querySelectorAll('pre code').forEach(codeEl => docSurface.highlightCode(codeEl));
                docSurface.renderMath(isCurrent);
            } else {
                const pre = doc.createElement('pre');
                pre.className = 'ht-fallback-pre';
                pre.textContent = textContent;
                docRoot.replaceChildren(pre);
            }
        } else {
            if (docSurface) docSurface.clear();
            docRoot.replaceChildren();
        }

        // 4. 结构化 JSON 载荷折叠抽屉
        structuredHost.replaceChildren();
        if (renderPureJsonAsPayloadDrawer) {
            const targetPayload = (envelope.data !== null && envelope.data !== undefined && typeof envelope.data === 'object')
                ? envelope.data
                : jsonCheck.parsed;
            structuredHost.appendChild(renderChunkedPayloadBox(doc, targetPayload, {
                title: '📦 结构化 JSON 回执',
                openByDefault: true
            }));
        } else if (isNonEmptyStructuredData(envelope.data, textContent)) {
            structuredHost.appendChild(renderChunkedPayloadBox(doc, envelope.data, {
                title: '📦 查看结构化 JSON 载荷',
                openByDefault: !textContent.trim() && (!envelope.media || envelope.media.length === 0)
            }));
        }
    }

    function dispose() {
        docSurface?.dispose?.();
    }

    showPlaceholder();

    return {
        showPlaceholder,
        showLoading,
        renderEnvelope,
        dispose
    };
}
