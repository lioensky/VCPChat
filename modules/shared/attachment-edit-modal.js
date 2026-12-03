// modules/shared/attachment-edit-modal.js
// VChat 附件安全编辑作用域选择弹窗与统一编辑/回写协调器（UMD：主窗、副屏与测试环境零依赖共享）

(function installVCPAttachmentEditModal(root, factory) {
    'use strict';
    const api = factory(root);
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.VCPAttachmentEditModal = api.modal;
        root.VCPAttachmentEditHelper = api.helper;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function createVCPAttachmentEditBundle(globalRoot) {
    'use strict';

    const STYLE_ID = 'vcp-attachment-edit-modal-styles';
    const commitSubscribers = new Set();
    const activeTopicProviders = new Set();
    let ipcBoundApis = new WeakSet();

    function ensureStyles(doc) {
        if (!doc || doc.getElementById(STYLE_ID)) return;
        const style = doc.createElement('style');
        style.id = STYLE_ID;
        style.textContent = [
            '.vcp-att-edit-overlay{position:fixed;inset:0;z-index:10060;display:flex;align-items:center;justify-content:center;padding:20px;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,0.48));backdrop-filter:blur(4px);}',
            '.vcp-att-edit-dialog{width:min(580px,96vw);max-height:84vh;display:flex;flex-direction:column;border-radius:18px;background:var(--dsw-alias-bg-layer-2,var(--secondary-bg,#1e1f26));color:var(--dsw-alias-label-primary,var(--primary-text,#f2f3f5));border:1px solid var(--border-color,rgba(255,255,255,0.12));box-shadow:0 18px 48px rgba(0,0,0,0.42);overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;}',
            '.vcp-att-edit-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 22px 12px;border-bottom:1px solid var(--border-color,rgba(255,255,255,0.08));}',
            '.vcp-att-edit-title-wrap{display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap;}',
            '.vcp-att-edit-title{margin:0;font-size:16px;font-weight:600;line-height:1.4;}',
            '.vcp-att-edit-badge{font-size:11.5px;font-weight:600;padding:2px 9px;border-radius:999px;background:rgba(92,225,230,0.14);color:#67e8f9;border:1px solid rgba(92,225,230,0.34);white-space:nowrap;}',
            '.vcp-att-edit-close{width:28px;height:28px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,var(--secondary-text,#9ca3af));cursor:pointer;font-size:18px;line-height:1;display:inline-flex;align-items:center;justify-content:center;flex:none;}',
            '.vcp-att-edit-close:hover{background:rgba(128,128,128,0.16);}',
            '.vcp-att-edit-body{padding:14px 22px 12px;overflow-y:auto;display:flex;flex-direction:column;gap:10px;}',
            '.vcp-att-edit-desc{margin:0;font-size:13px;line-height:1.62;color:var(--dsw-alias-label-secondary,var(--secondary-text,#b5bac1));}',
            '.vcp-att-edit-path{font-family:Consolas,"JetBrains Mono",monospace;font-size:11.8px;padding:7px 10px;border-radius:9px;background:var(--panel-bg,rgba(128,128,128,0.08));border:1px solid var(--border-color,rgba(128,128,128,0.18));word-break:break-all;line-height:1.45;}',
            '.vcp-att-edit-notice{padding:8px 12px;border-radius:10px;font-size:12.4px;line-height:1.55;background:rgba(255,159,67,0.12);border:1px solid rgba(255,159,67,0.36);color:#ffd29d;}',
            '.vcp-att-edit-details{border-radius:10px;border:1px solid var(--border-color,rgba(128,128,128,0.2));background:var(--panel-bg,rgba(128,128,128,0.06));padding:7px 11px;font-size:12.2px;}',
            '.vcp-att-edit-details summary{cursor:pointer;font-weight:600;color:var(--highlight-text,#ffb366);user-select:none;}',
            '.vcp-att-edit-ref-list{list-style:none;margin:8px 0 2px;padding:0;display:flex;flex-direction:column;gap:4px;max-height:150px;overflow-y:auto;}',
            '.vcp-att-edit-ref-item{display:flex;align-items:center;gap:6px;font-size:11.8px;color:var(--dsw-alias-label-secondary,var(--secondary-text,#b5bac1));}',
            '.vcp-att-edit-ref-current{font-size:10.5px;font-weight:600;padding:0 5px;border-radius:4px;background:rgba(255,159,67,0.18);color:#ffb366;}',
            '.vcp-att-edit-options{display:flex;flex-direction:column;gap:8px;}',
            '.vcp-att-edit-choice{text-align:left;width:100%;display:flex;align-items:flex-start;gap:11px;padding:11px 14px;border-radius:12px;border:1px solid var(--border-color,rgba(128,128,128,0.24));background:var(--panel-bg,rgba(128,128,128,0.06));color:inherit;cursor:pointer;transition:border-color 0.16s ease,background-color 0.16s ease,transform 0.12s ease;}',
            '.vcp-att-edit-choice:hover:not(:disabled){border-color:rgba(255,159,67,0.62);background:rgba(255,159,67,0.1);transform:translateY(-1px);}',
            '.vcp-att-edit-choice.is-primary{border-color:rgba(255,159,67,0.46);background:rgba(255,159,67,0.08);}',
            '.vcp-att-edit-choice:disabled{opacity:0.48;cursor:not-allowed;}',
            '.vcp-att-edit-choice-icon{font-size:16px;line-height:1.3;flex:none;}',
            '.vcp-att-edit-choice-body{display:flex;flex-direction:column;gap:2px;min-width:0;}',
            '.vcp-att-edit-choice-title{font-size:13.4px;font-weight:600;}',
            '.vcp-att-edit-choice-desc{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,var(--secondary-text,#9ca3af));}',
            '.vcp-att-edit-foot{display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:11px 22px 16px;border-top:1px solid var(--border-color,rgba(255,255,255,0.08));}',
            '.vcp-att-edit-cancel{border-radius:9px;padding:7px 16px;font-size:13px;font-weight:600;cursor:pointer;border:1px solid var(--border-color,rgba(128,128,128,0.3));background:transparent;color:inherit;}',
            '.vcp-att-edit-cancel:hover{background:rgba(128,128,128,0.14);}',
        ].join('\n');
        (doc.head || doc.documentElement).appendChild(style);
    }

    function shortHash(hash) {
        if (!hash || typeof hash !== 'string' || hash.length < 14) return hash || '';
        return `${hash.slice(0, 8)}...${hash.slice(-6)}`;
    }

    /**
     * 通用附件编辑作用域确认弹窗：
     * - kind === 'live': 实时引用（直改原磁盘文件 vs 另存为独立快照副本）
     * - kind === 'hash': 共享 Hash 快照（仅更新当前附件 vs 全局联动更新全部同源快照）
     * 返回 Promise<'live-direct' | 'cow-single' | 'cow-cascade' | null>
     */
    function promptAttachmentEditScope({
        kind = 'live',
        fileName = '未命名文件',
        resolvedPath = '',
        declaredHash = '',
        exists = true,
        driftedFromHash = false,
        references = null,
        currentScope = null,
        currentTargetKind = 'message',
        currentMessageId = null,
        currentAttachmentIndex = null,
        pendingExtraCount = 0,
        actionVerb = '编辑',
        document: docArg = null,
    } = {}) {
        const doc = docArg || globalRoot?.document;
        if (!doc || !doc.body) {
            return Promise.resolve(kind === 'live' ? (exists ? 'live-direct' : 'cow-single') : 'cow-single');
        }
        ensureStyles(doc);

        const persistedRefs = Array.isArray(references?.references) ? references.references : [];
        const totalPersisted = Number(references?.totalReferences) || 0;
        const totalTopics = Number(references?.totalTopics) || 0;
        const totalCount = Math.max(1, totalPersisted + (Number(pendingExtraCount) || 0));

        return new Promise((resolve) => {
            const previousFocus = doc.activeElement;
            const overlay = doc.createElement('div');
            overlay.className = 'vcp-att-edit-overlay';

            const dialog = doc.createElement('div');
            dialog.className = 'vcp-att-edit-dialog';
            dialog.setAttribute('role', 'dialog');
            dialog.setAttribute('aria-modal', 'true');
            const titleId = `vcp-att-edit-title-${Date.now()}`;
            dialog.setAttribute('aria-labelledby', titleId);

            const head = doc.createElement('div');
            head.className = 'vcp-att-edit-head';
            const titleWrap = doc.createElement('div');
            titleWrap.className = 'vcp-att-edit-title-wrap';
            const title = doc.createElement('h3');
            title.id = titleId;
            title.className = 'vcp-att-edit-title';
            title.textContent = kind === 'live'
                ? `${actionVerb}实时引用源文件`
                : `${actionVerb}共享快照附件 · 选择作用范围`;
            titleWrap.appendChild(title);

            if (totalTopics > 0 || totalCount > 1) {
                const badge = doc.createElement('span');
                badge.className = 'vcp-att-edit-badge';
                badge.textContent = totalTopics > 0
                    ? `共 ${totalTopics} 个话题 · ${totalCount} 处引用`
                    : `共 ${totalCount} 处引用`;
                titleWrap.appendChild(badge);
            }

            const closeBtn = doc.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'vcp-att-edit-close';
            closeBtn.setAttribute('aria-label', '取消');
            closeBtn.textContent = '×';
            head.append(titleWrap, closeBtn);

            const body = doc.createElement('div');
            body.className = 'vcp-att-edit-body';

            const desc = doc.createElement('p');
            desc.className = 'vcp-att-edit-desc';
            desc.textContent = kind === 'live'
                ? `附件「${fileName}」为磁盘源文件实时引用。请在打开外部程序前选择本次${actionVerb}的影响范围：`
                : `附件「${fileName}」${declaredHash ? ` (SHA-256: ${shortHash(declaredHash)})` : ''} 为内容寻址快照。保存后将自动重算新哈希并刷新 AI 提取文本缓存：`;
            body.appendChild(desc);

            if (resolvedPath && kind === 'live') {
                const pathBox = doc.createElement('div');
                pathBox.className = 'vcp-att-edit-path';
                pathBox.textContent = resolvedPath;
                body.appendChild(pathBox);
            }

            if (kind === 'live' && !exists) {
                const missingNote = doc.createElement('div');
                missingNote.className = 'vcp-att-edit-notice';
                missingNote.textContent = '原磁盘路径当前未找到该文件。你可以选择下方「另存为独立快照副本」基于历史快照继续编辑。';
                body.appendChild(missingNote);
            }

            if (kind === 'hash' && driftedFromHash) {
                const driftNote = doc.createElement('div');
                driftNote.className = 'vcp-att-edit-notice';
                driftNote.textContent = '检测到磁盘快照文件曾被直接修改过（内容与旧哈希不一致）。本次保存后将自动归正为新哈希并刷新关联提取文本缓存，不会删除旧文件。';
                body.appendChild(driftNote);
            }

            if (persistedRefs.length > 0) {
                const details = doc.createElement('details');
                details.className = 'vcp-att-edit-details';
                const summary = doc.createElement('summary');
                summary.textContent = references?.truncated
                    ? `查看引用位置明细（共 ${totalPersisted} 处，展示前 ${persistedRefs.length} 条）`
                    : `查看全部 ${persistedRefs.length} 处对话引用明细`;
                details.appendChild(summary);

                const msgRefCounts = new Map();
                for (const ref of persistedRefs) {
                    const k = `${ref.ownerId}::${ref.topicId}::${ref.messageId || ref.floorOrdinal || ''}`;
                    msgRefCounts.set(k, (msgRefCounts.get(k) || 0) + 1);
                }
                const ul = doc.createElement('ul');
                ul.className = 'vcp-att-edit-ref-list';
                for (const ref of persistedRefs) {
                    const li = doc.createElement('li');
                    li.className = 'vcp-att-edit-ref-item';
                    const isCurrent = Boolean(
                        currentTargetKind === 'message'
                        && currentScope
                        && currentMessageId
                        && ref.ownerId === currentScope.itemId
                        && ref.topicId === currentScope.topicId
                        && ref.messageId === currentMessageId
                        && (!Number.isInteger(currentAttachmentIndex) || ref.attachmentIndex === currentAttachmentIndex)
                    );
                    if (isCurrent) {
                        const cur = doc.createElement('span');
                        cur.className = 'vcp-att-edit-ref-current';
                        cur.textContent = '当前';
                        li.appendChild(cur);
                    }
                    const prefix = ref.ownerType === 'group' ? '群聊' : '助手';
                    const floorText = ref.floorOrdinal
                        ? ` · 第 #${ref.floorOrdinal} 楼`
                        : (ref.fromAdmissionQueue ? ' · 发送排队中' : '');
                    const countKey = `${ref.ownerId}::${ref.topicId}::${ref.messageId || ref.floorOrdinal || ''}`;
                    const slotText = (msgRefCounts.get(countKey) || 0) > 1 && Number.isInteger(ref.attachmentIndex)
                        ? ` · 附件 #${ref.attachmentIndex + 1}`
                        : '';
                    const textNode = doc.createTextNode(`${prefix} ${ref.ownerName} / 「${ref.topicTitle}」${floorText}${slotText}`);
                    li.appendChild(textNode);
                    ul.appendChild(li);
                }
                details.appendChild(ul);
                body.appendChild(details);
            }

            const optionsBox = doc.createElement('div');
            optionsBox.className = 'vcp-att-edit-options';

            const makeChoice = ({ value, icon, titleText, descText, primary = false, disabled = false }) => {
                const btn = doc.createElement('button');
                btn.type = 'button';
                btn.className = `vcp-att-edit-choice${primary ? ' is-primary' : ''}`;
                btn.dataset.editChoice = value;
                btn.disabled = disabled;

                const ic = doc.createElement('span');
                ic.className = 'vcp-att-edit-choice-icon';
                ic.textContent = icon;
                const b = doc.createElement('span');
                b.className = 'vcp-att-edit-choice-body';
                const t = doc.createElement('span');
                t.className = 'vcp-att-edit-choice-title';
                t.textContent = titleText;
                const d = doc.createElement('span');
                d.className = 'vcp-att-edit-choice-desc';
                d.textContent = descText;
                b.append(t, d);
                btn.append(ic, b);
                btn.addEventListener('click', () => finish(value));
                return btn;
            };

            if (kind === 'live') {
                optionsBox.appendChild(makeChoice({
                    value: 'live-direct',
                    icon: '⚡',
                    titleText: '直接编辑原磁盘文件（实时同步）',
                    descText: exists
                        ? '保存变动将直接写入原磁盘文件；所有实时引用该文件的历史与后续对话都会实时读到最新内容。'
                        : '原磁盘文件当前不存在，无法直接编辑原盘。',
                    primary: exists,
                    disabled: !exists,
                }));
                optionsBox.appendChild(makeChoice({
                    value: 'cow-single',
                    icon: '🗂️',
                    titleText: '另存为 VChat 独立快照副本后编辑（不影响原盘）',
                    descText: '仅将当前这一处附件脱离原盘转为独立内容寻址快照；原磁盘文件与其他引用它的对话保持不变。',
                    primary: !exists,
                }));
            } else {
                optionsBox.appendChild(makeChoice({
                    value: 'cow-single',
                    icon: '🔒',
                    titleText: '仅更新当前这一处附件（独立写时复制）',
                    descText: '保存后仅为当前附件生成独立的新哈希快照与最新提取文本；其他历史引用保持原样互不干扰。',
                    primary: true,
                }));
                optionsBox.appendChild(makeChoice({
                    value: 'cow-cascade',
                    icon: '🔄',
                    titleText: `全局联动更新全部 ${totalCount} 处同源快照（跨话题热同步）`,
                    descText: '保存后将所有引用此快照的对话楼层统一重绑至新哈希，并同步刷新它们的 AI 提取文本与预览图（已打开话题实时热生效）。',
                }));
            }
            body.appendChild(optionsBox);

            const foot = doc.createElement('div');
            foot.className = 'vcp-att-edit-foot';
            const cancelBtn = doc.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'vcp-att-edit-cancel';
            cancelBtn.textContent = '取消';
            foot.appendChild(cancelBtn);

            dialog.append(head, body, foot);
            overlay.appendChild(dialog);

            let settled = false;
            const onKeyDown = (event) => {
                if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    finish(null);
                }
            };

            function finish(choice) {
                if (settled) return;
                settled = true;
                doc.removeEventListener('keydown', onKeyDown, true);
                overlay.remove();
                try {
                    previousFocus?.focus?.();
                } catch {
                    // ignore
                }
                resolve(choice);
            }

            closeBtn.addEventListener('click', () => finish(null));
            cancelBtn.addEventListener('click', () => finish(null));
            overlay.addEventListener('click', (event) => {
                if (event.target === overlay) finish(null);
            });
            doc.addEventListener('keydown', onKeyDown, true);
            doc.body.appendChild(overlay);
        });
    }

    function ensureCommitListenerBound(electronAPI) {
        if (!electronAPI || typeof electronAPI.onAttachmentEditCommitted !== 'function') return;
        if (ipcBoundApis.has(electronAPI)) return;
        ipcBoundApis.add(electronAPI);
        electronAPI.onAttachmentEditCommitted((eventPayload) => {
            for (const listener of [...commitSubscribers]) {
                try {
                    Promise.resolve(listener(eventPayload)).catch(err => {
                        console.warn('[AttachmentEditHelper] Commit subscriber error:', err);
                    });
                } catch (err) {
                    console.warn('[AttachmentEditHelper] Commit subscriber sync error:', err);
                }
            }
        });
    }

    function subscribeEditCommitted(listener, electronAPI = null) {
        if (typeof listener !== 'function') return () => {};
        if (electronAPI) ensureCommitListenerBound(electronAPI);
        commitSubscribers.add(listener);
        return () => commitSubscribers.delete(listener);
    }

    function registerActiveTopicsProvider(provider) {
        if (typeof provider !== 'function') return () => {};
        activeTopicProviders.add(provider);
        return () => activeTopicProviders.delete(provider);
    }

    function collectActiveTopics(extraScope = null) {
        const list = [];
        const seen = new Set();
        const pushScope = (scope) => {
            if (!scope || !scope.itemId || !scope.topicId) return;
            const itemType = scope.itemType || 'agent';
            const key = `${itemType}::${scope.itemId}::${scope.topicId}`;
            if (seen.has(key)) return;
            seen.add(key);
            list.push({ itemType, itemId: scope.itemId, topicId: scope.topicId });
        };
        if (extraScope) pushScope(extraScope);
        for (const provider of [...activeTopicProviders]) {
            try {
                const supplied = provider();
                if (Array.isArray(supplied)) supplied.forEach(pushScope);
                else if (supplied) pushScope(supplied);
            } catch {
                // ignore provider failure
            }
        }
        return list;
    }

    function normalizeAttachmentInput(att) {
        if (!att || typeof att !== 'object') return {};
        const fm = att._fileManagerData && typeof att._fileManagerData === 'object' ? att._fileManagerData : {};
        return {
            ...att,
            name: att.originalName || att.name || att.file?.name || fm.name || '未命名文件',
            type: att.type || att.file?.type || fm.type || 'application/octet-stream',
            size: att.size ?? att.file?.size ?? fm.size ?? 0,
            src: att.src || att.localPath || att.internalPath || fm.internalPath || '',
            internalPath: att.internalPath || fm.internalPath || att.localPath || att.src || '',
            hash: att.hash || fm.hash || null,
            isLiveReference: att.isLiveReference === true || fm.isLiveReference === true,
            sourcePath: att.sourcePath || fm.sourcePath || '',
            _clientEditUid: att._clientEditUid || fm._clientEditUid || null,
            _fileManagerData: fm,
        };
    }

    async function openFileAttachment({
        attachment,
        targetKind = 'message', // 'composer' | 'side-composer' | 'message'
        messageId = null,
        attachmentIndex = 0,
        scope = null,
        electronAPI = null,
        uiHelper = null,
        doc = null,
        pendingExtraCount = 0,
    } = {}) {
        const api = electronAPI || globalRoot?.chatAPI || globalRoot?.electronAPI;
        const notify = (msg, type = 'info') => uiHelper?.showToastNotification?.(msg, type);
        const normalized = normalizeAttachmentInput(attachment);

        if (!api || typeof api.openAttachmentForEdit !== 'function') {
            if (normalized.src && normalized.src.startsWith('file://') && api?.sendOpenExternalLink) {
                api.sendOpenExternalLink(normalized.src);
                return { success: true, fallback: true };
            }
            notify('当前环境不支持打开编辑此附件', 'warning');
            return { success: false, error: '编辑通道不可用' };
        }

        ensureCommitListenerBound(api);

        let inspectResult = null;
        if (typeof api.queryAttachmentReferences === 'function') {
            try {
                inspectResult = await api.queryAttachmentReferences({
                    attachment: normalized,
                    currentScope: scope || null,
                    maxSamples: 20,
                });
            } catch (err) {
                console.warn('[AttachmentEditHelper] queryAttachmentReferences failed:', err);
            }
        }

        const state = inspectResult?.state || {
            isLiveReference: normalized.isLiveReference,
            resolvedPath: normalized.sourcePath || normalized.internalPath || normalized.src,
            exists: true,
            declaredHash: normalized.hash || '',
            driftedFromHash: false,
            isBlockedExecutable: false,
        };
        const references = inspectResult?.references || { totalTopics: 0, totalReferences: 0, references: [] };

        if (state.isBlockedExecutable) {
            notify('出于安全考虑，禁止直接运行可执行文件附件', 'warning');
            return { success: false, blocked: true };
        }

        let chosenMode = 'cow-single';
        if (state.isLiveReference) {
            // 实时引用：每次必弹二选一选择框
            chosenMode = await promptAttachmentEditScope({
                kind: 'live',
                fileName: normalized.name,
                resolvedPath: state.resolvedPath,
                exists: state.exists,
                references,
                currentScope: scope,
                currentTargetKind: targetKind,
                currentMessageId: messageId,
                currentAttachmentIndex: attachmentIndex,
                pendingExtraCount,
                document: doc,
            });
            if (!chosenMode) return { success: false, canceled: true };
        } else {
            const totalRefs = (Number(references.totalReferences) || 0) + (Number(pendingExtraCount) || 0);
            if (totalRefs >= 2 || state.driftedFromHash) {
                chosenMode = await promptAttachmentEditScope({
                    kind: 'hash',
                    fileName: normalized.name,
                    declaredHash: state.declaredHash,
                    driftedFromHash: state.driftedFromHash,
                    references,
                    currentScope: scope,
                    currentTargetKind: targetKind,
                    currentMessageId: messageId,
                    currentAttachmentIndex: attachmentIndex,
                    pendingExtraCount,
                    document: doc,
                });
                if (!chosenMode) return { success: false, canceled: true };
            }
        }

        const target = {
            targetKind,
            messageId: messageId || null,
            attachmentIndex,
            attachmentId: normalized.id || normalized._fileManagerData?.id || null,
            clientEditUid: normalized._clientEditUid || null,
            src: normalized.src,
            scope: scope || {},
        };

        const openRes = await api.openAttachmentForEdit({
            attachment: normalized,
            mode: chosenMode,
            target,
            activeTopics: collectActiveTopics(scope),
        });

        if (!openRes?.success) {
            notify(`无法打开附件「${normalized.name}」: ${openRes?.error || '未知错误'}`, 'error');
            return openRes || { success: false };
        }

        if (chosenMode === 'live-direct') {
            notify(`已打开原磁盘文件「${normalized.name}」，保存后将实时同步生效`, 'info');
        } else if (chosenMode === 'cow-cascade') {
            notify(`已打开独立编辑副本「${normalized.name}」，保存后将自动联动更新全部同源快照`, 'info');
        } else {
            notify(`已打开独立编辑副本「${normalized.name}」，保存后将自动更新此附件与上下文文本`, 'info');
        }
        return openRes;
    }

    function openImageAttachment({
        attachment,
        targetKind = 'message',
        messageId = null,
        attachmentIndex = 0,
        scope = null,
        theme = 'dark',
        electronAPI = null,
        uiHelper = null,
    } = {}) {
        const api = electronAPI || globalRoot?.chatAPI || globalRoot?.electronAPI;
        const normalized = normalizeAttachmentInput(attachment);
        if (!api || typeof api.openImageViewer !== 'function') {
            uiHelper?.showToastNotification?.('当前环境不支持打开图片查看器', 'warning');
            return false;
        }
        ensureCommitListenerBound(api);

        // 图片预览严格 0ms 零阻塞秒开：逆向引用计数延后至用户真正点击「将标注结果写回附件」时再懒查。
        api.openImageViewer({
            src: normalized.src,
            title: normalized.name,
            theme,
            editTarget: {
                targetKind,
                messageId: messageId || null,
                attachmentIndex,
                attachmentId: normalized.id || normalized._fileManagerData?.id || null,
                clientEditUid: normalized._clientEditUid || null,
                src: normalized.src,
                name: normalized.name,
                mimeType: normalized.type || 'image/png',
                oldHash: normalized.hash || '',
                scope: scope || {},
                activeTopics: collectActiveTopics(scope),
            },
        });
        return true;
    }

    return {
        modal: {
            promptAttachmentEditScope,
        },
        helper: {
            openFileAttachment,
            openImageAttachment,
            subscribeEditCommitted,
            registerActiveTopicsProvider,
            collectActiveTopics,
            ensureCommitListenerBound,
            promptAttachmentEditScope,
        },
    };
});