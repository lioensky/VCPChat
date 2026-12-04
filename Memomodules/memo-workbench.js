/**
 * Memomodules/memo-workbench.js
 * 日记工作台逻辑模块 - 负责多日记整合与参考阅读
 */

const memoWorkbenchApi = window.utilityAPI || window.electronAPI;

function escapeHtmlWb(str) {
    if (typeof str !== 'string') return str;
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

const DiaryWorkbench = {
    selectedMemos: [], // 存储选中的日记对象 { name, folder, preview, lastModified, content? }
    isPreviewMode: false,

    // 初始化工作台
    init() {
        this.overlay = document.getElementById('workbench-overlay');
        this.referenceGrid = document.getElementById('workbench-reference-grid');
        this.countTag = document.getElementById('workbench-count-tag');

        // 编辑器元素
        this.newDateInput = document.getElementById('workbench-new-date');
        this.newFolderInput = document.getElementById('workbench-new-folder');
        this.newFilenameInput = document.getElementById('workbench-new-filename');
        this.newTagsInput = document.getElementById('workbench-new-tags');
        this.newContentInput = document.getElementById('workbench-new-content');
        this.charCountEl = document.getElementById('workbench-char-count');
        this.previewToggleBtn = document.getElementById('workbench-preview-toggle');
        this.previewPane = document.getElementById('workbench-preview-pane');

        // 绑定关闭按钮
        const closeBtn = document.getElementById('close-workbench-btn');
        if (closeBtn) closeBtn.onclick = () => this.close();

        // 绑定发布按钮
        const submitBtn = document.getElementById('workbench-submit-btn');
        if (submitBtn) submitBtn.onclick = () => this.handleCreateIntegratedMemo();

        // 绑定完整阅读按钮
        const fullReadBtn = document.getElementById('workbench-fullread-btn');
        if (fullReadBtn) fullReadBtn.onclick = () => this.handleFullRead();

        // 绑定清空引用按钮
        const clearRefsBtn = document.getElementById('workbench-clear-refs-btn');
        if (clearRefsBtn) {
            clearRefsBtn.onclick = () => {
                if (!this.selectedMemos.length) return;
                this.selectedMemos = [];
                this.renderReferences();
            };
        }

        // 字数统计与实时预览
        if (this.newContentInput) {
            this.newContentInput.addEventListener('input', () => {
                this.updateCharCount();
                if (this.isPreviewMode) this.renderMarkdownPreview();
            });
        }

        if (this.previewToggleBtn) {
            this.previewToggleBtn.onclick = () => {
                this.setPreviewMode(!this.isPreviewMode);
            };
        }

        this.updateCharCount();
        this.renderReferences();
        console.log('[Workbench] Module initialized');
    },

    updateCharCount() {
        if (!this.charCountEl || !this.newContentInput) return;
        const len = this.newContentInput.value.trim().length;
        this.charCountEl.textContent = `${len} 字`;
    },

    setPreviewMode(enabled) {
        this.isPreviewMode = Boolean(enabled);
        if (!this.newContentInput || !this.previewPane || !this.previewToggleBtn) return;

        this.newContentInput.hidden = this.isPreviewMode;
        this.previewPane.hidden = !this.isPreviewMode;
        this.previewToggleBtn.classList.toggle('primary', this.isPreviewMode);
        this.previewToggleBtn.textContent = this.isPreviewMode ? '返回编辑' : '预览渲染';

        if (this.isPreviewMode) {
            this.renderMarkdownPreview();
        }
    },

    renderMarkdownPreview() {
        if (!this.previewPane || !this.newContentInput) return;
        const raw = this.newContentInput.value || '';
        if (!raw.trim()) {
            this.previewPane.innerHTML = '<p class="small-text">暂无内容可预览</p>';
            return;
        }
        if (window.marked) {
            this.previewPane.innerHTML = window.marked.parse(raw);
            if (window.renderMathInElement) {
                window.renderMathInElement(this.previewPane, {
                    delimiters: [
                        { left: '$$', right: '$$', display: true },
                        { left: '$', right: '$', display: false },
                        { left: '\\(', right: '\\)', display: false },
                        { left: '\\[', right: '\\]', display: true }
                    ]
                });
            }
        } else {
            this.previewPane.textContent = raw;
        }
    },

    insertReferenceCitation(memo) {
        if (!this.newContentInput) return;
        if (this.isPreviewMode) this.setPreviewMode(false);
        const snippet = `> 参考来源：${memo.folder}/${memo.name}\n`;
        const el = this.newContentInput;
        const start = el.selectionStart ?? el.value.length;
        const end = el.selectionEnd ?? el.value.length;
        const prefix = start > 0 && !el.value.slice(0, start).endsWith('\n') ? '\n' : '';
        el.value = el.value.slice(0, start) + prefix + snippet + el.value.slice(end);
        const cursor = start + prefix.length + snippet.length;
        el.focus();
        el.setSelectionRange(cursor, cursor);
        this.updateCharCount();
    },

    // 打开工作台并加载日记
    async open(memos) {
        if (!memos || memos.length === 0) {
            alert('请先选择至少一篇日记');
            return;
        }
        document.getElementById('wb-writing').click();
        await this.addMemos(memos);
        this.overlay.style.display = 'flex';
    },

    // 追加日记到工作台 (不重复添加)
    async addMemos(memos) {
        if (!memos || memos.length === 0) return;

        const newMemos = memos.map(m => ({
            name: m.name,
            folder: m.folderName || m.folder || currentFolder,
            preview: m.preview || (m.chunks ? m.chunks[0] : ''),
            lastModified: m.lastModified || Date.now()
        }));

        newMemos.forEach(newMemo => {
            const exists = this.selectedMemos.some(m => m.name === newMemo.name && m.folder === newMemo.folder);
            if (!exists) {
                this.selectedMemos.push(newMemo);
            }
        });

        if (!this.newDateInput.value && !this.newContentInput.value) {
            const now = new Date();
            this.newDateInput.value = now.toISOString().split('T')[0];

            if (forumConfig) {
                this.newFolderInput.value = forumConfig.replyUsername || forumConfig.username || '整合记忆';
            } else {
                this.newFolderInput.value = '整合记忆';
            }
        }

        if (this.overlay && (this.overlay.style.display === 'flex' || this.selectedMemos.length > 0)) {
            await this.renderReferences();
        }
    },

    // 关闭工作台
    close() {
        this.overlay.style.display = 'none';
    },

    // 渲染参考日记卡片
    async renderReferences() {
        if (!this.referenceGrid || !this.countTag) return;
        this.referenceGrid.innerHTML = '';
        this.countTag.textContent = `共引用 ${this.selectedMemos.length} 篇日记`;

        const clearRefsBtn = document.getElementById('workbench-clear-refs-btn');
        if (clearRefsBtn) clearRefsBtn.disabled = this.selectedMemos.length === 0;

        if (this.selectedMemos.length === 0) {
            this.referenceGrid.innerHTML = `
                <div class="workbench-empty-state">
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" opacity="0.6"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>
                    <div>当前还没有引用参考资料</div>
                    <div class="small-text">可从主列表批量选择、神经图谱节点或脉络时间线挂入日记</div>
                </div>
            `;
            return;
        }

        for (const memo of this.selectedMemos) {
            const card = document.createElement('div');
            card.className = 'workbench-memo-card';

            const dateStr = new Date(memo.lastModified).toLocaleString();
            const parsed = typeof parseStructuredMemoName === 'function' ? parseStructuredMemoName(memo.name) : null;
            const displayTitle = parsed ? parsed.title : memo.name;

            card.innerHTML = `
                <div class="card-header">
                    <span class="wb-folder-pill" title="${escapeHtmlWb(memo.folder)}">${escapeHtmlWb(memo.folder)}</span>
                    <div class="card-actions">
                        <button type="button" class="icon-btn cite-ref-btn" title="插入引用到正文">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>
                        </button>
                        <button type="button" class="icon-btn edit-ref-btn" title="打开编辑器查看/修改原文">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
                        </button>
                        <button type="button" class="icon-btn remove-ref-btn" title="从工作台移除">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                        </button>
                    </div>
                </div>
                <div class="card-body">
                    <h4 title="${escapeHtmlWb(memo.name)}">${escapeHtmlWb(displayTitle)}</h4>
                    <p class="preview">${escapeHtmlWb(memo.preview || '点击卡片查看全文...')}</p>
                </div>
                <div class="card-footer">
                    <span>${parsed ? escapeHtmlWb(parsed.readableTime) : dateStr}</span>
                    <span>点击查看全文</span>
                </div>
            `;

            card.querySelector('.cite-ref-btn').onclick = (e) => {
                e.stopPropagation();
                this.insertReferenceCitation(memo);
            };

            card.querySelector('.remove-ref-btn').onclick = (e) => {
                e.stopPropagation();
                this.selectedMemos = this.selectedMemos.filter(m => !(m.name === memo.name && m.folder === memo.folder));
                this.renderReferences();
            };

            card.querySelector('.edit-ref-btn').onclick = (e) => {
                e.stopPropagation();
                if (typeof openMemo === 'function') {
                    openMemo({ name: memo.name, folderName: memo.folder, lastModified: memo.lastModified });
                }
            };

            card.onclick = () => {
                if (typeof openMemo === 'function') {
                    openMemo({ name: memo.name, folderName: memo.folder, lastModified: memo.lastModified });
                }
            };

            this.referenceGrid.appendChild(card);
        }
    },

    // 发布整合后的新日记
    async handleCreateIntegratedMemo() {
        const date = this.newDateInput.value;
        const folder = this.newFolderInput.value.trim();
        const fileName = this.newFilenameInput.value.trim();
        const tags = this.newTagsInput.value.trim();
        const content = this.newContentInput.value.trim();

        if (!date || !folder || !content) {
            alert('请填写完整信息');
            return;
        }

        const submitBtn = document.getElementById('workbench-submit-btn');
        const originalText = submitBtn.textContent;
        const referencedMemos = [...this.selectedMemos];
        submitBtn.disabled = true;
        submitBtn.textContent = '正在发布...';

        try {
            const settings = await memoWorkbenchApi.loadSettings();
            const res = await globalThis.vcpServerRoutes.postHumanTool(settings, 'DailyNote', {
                command: 'create',
                maid: folder,
                Date: date,
                ...(fileName ? { fileName } : {}),
                ...(tags ? { Tag: tags } : {}),
                Content: content
            });

            if (!res.ok) throw new Error(await res.text());

            const action = referencedMemos.length ? await this.showPostPublishDialog(referencedMemos.length) : 'keep';

            if (action === 'archive') {
                await this.handleArchiveOldMemos(referencedMemos);
            } else if (action === 'delete') {
                await this.handleDeleteOldMemos(referencedMemos);
            }

            this.selectedMemos = this.selectedMemos.filter(memo => !referencedMemos.includes(memo));
            await this.renderReferences();
            if (this.newContentInput.value.trim() === content) {
                this.newContentInput.value = '';
                this.newTagsInput.value = '';
                this.newFilenameInput.value = '';
                this.newDateInput.value = '';
                this.updateCharCount();
                if (this.isPreviewMode) this.setPreviewMode(false);
            }
            this.close();

            if (typeof loadFolders === 'function') {
                setTimeout(async () => {
                    await loadFolders();
                    if (currentFolder) await loadMemos(currentFolder);
                }, 1000);
            }
        } catch (error) {
            alert('发布失败: ' + error.message);
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = originalText;
        }
    },

    // 显示发布后旧日记处理弹窗，返回 'keep' | 'archive' | 'delete'
    showPostPublishDialog(count) {
        return new Promise((resolve) => {
            const modal = document.getElementById('post-publish-modal');
            const countEl = document.getElementById('post-publish-count');
            const keepBtn = document.getElementById('post-publish-keep-btn');
            const archiveBtn = document.getElementById('post-publish-archive-btn');
            const deleteBtn = document.getElementById('post-publish-delete-btn');

            countEl.textContent = count;
            modal.style.display = 'flex';

            const cleanup = () => {
                modal.style.display = 'none';
                keepBtn.removeEventListener('click', onKeep);
                archiveBtn.removeEventListener('click', onArchive);
                deleteBtn.removeEventListener('click', onDelete);
            };

            const onKeep = () => { cleanup(); resolve('keep'); };
            const onArchive = () => { cleanup(); resolve('archive'); };
            const onDelete = () => { cleanup(); resolve('delete'); };

            keepBtn.addEventListener('click', onKeep);
            archiveBtn.addEventListener('click', onArchive);
            deleteBtn.addEventListener('click', onDelete);
        });
    },

    // 归档旧日记：移动到「已整理」文件夹
    async handleArchiveOldMemos(memos) {
        if (!memos || memos.length === 0) return;
        try {
            const sourceNotes = memos.map(m => ({ folder: m.folder, file: m.name }));
            await apiFetch('/move', {
                method: 'POST',
                body: JSON.stringify({
                    sourceNotes,
                    targetFolder: '已整理'
                })
            });
            console.log(`[Workbench] ${memos.length} 篇日记已归档到「已整理」`);
        } catch (error) {
            console.error('[Workbench] 归档失败:', error);
            alert('归档旧日记失败: ' + error.message);
        }
    },

    // 完整阅读：加载所有引用日记的全文，用 text-viewer 展示
    async handleFullRead() {
        if (this.selectedMemos.length === 0) {
            alert('工作台中没有引用的日记');
            return;
        }

        const fullReadBtn = document.getElementById('workbench-fullread-btn');
        const originalHtml = fullReadBtn.innerHTML;
        fullReadBtn.disabled = true;
        fullReadBtn.textContent = '加载中...';

        try {
            const sections = [];
            const pathList = [];

            for (const memo of this.selectedMemos) {
                const path = `${memo.folder}/${memo.name}`;
                pathList.push(path);

                try {
                    const data = await apiFetch(`/note/${encodeURIComponent(memo.folder)}/${encodeURIComponent(memo.name)}`);
                    sections.push(`${'═'.repeat(60)}\n📁 ${path}\n${'═'.repeat(60)}\n\n${data.content}\n`);
                } catch (err) {
                    sections.push(`${'═'.repeat(60)}\n📁 ${path}\n${'═'.repeat(60)}\n\n⚠️ 加载失败: ${err.message}\n`);
                }
            }

            const header = `# 工作台引用日记 — 完整阅读\n\n共 ${this.selectedMemos.length} 篇日记\n\n## 📋 路径索引\n\n${pathList.map((p, i) => `${i + 1}. \`${p}\``).join('\n')}\n\n---\n\n`;
            const fullText = header + sections.join('\n');

            if (memoWorkbenchApi.openTextInNewWindow) {
                const theme = await memoWorkbenchApi.getCurrentTheme?.() || 'dark';
                await memoWorkbenchApi.openTextInNewWindow(fullText, `工作台完整阅读 (${this.selectedMemos.length} 篇)`, theme);
            } else {
                await navigator.clipboard.writeText(fullText);
                alert('阅读器不可用，已将全部内容复制到剪贴板');
            }
        } catch (error) {
            console.error('[Workbench] 完整阅读失败:', error);
            alert('完整阅读失败: ' + error.message);
        } finally {
            fullReadBtn.disabled = false;
            fullReadBtn.innerHTML = originalHtml;
        }
    },

    // 删除旧日记
    async handleDeleteOldMemos(memos) {
        if (!memos || memos.length === 0) return;
        try {
            const notesToDelete = memos.map(m => ({ folder: m.folder, file: m.name }));
            await apiFetch('/delete-batch', {
                method: 'POST',
                body: JSON.stringify({ notesToDelete })
            });
            console.log(`[Workbench] ${memos.length} 篇旧日记已删除`);
        } catch (error) {
            console.error('[Workbench] 删除失败:', error);
            alert('删除旧日记失败: ' + error.message);
        }
    }
};

// 暴露给全局
window.DiaryWorkbench = DiaryWorkbench;
