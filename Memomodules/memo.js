/* global dismissAssociationConfig, memoLinks */
/**
 * Memomodules/memo.js
 * VCP Agent 记忆管理中心逻辑
 */

// ========== 全局状态 ==========
const api = window.utilityAPI || window.electronAPI;

let apiAuthHeader = null;
let serverBaseUrl = '';
let memoUserName = '';
let currentFolder = '';
let allMemos = [];
let currentMemo = null; // 当前正在编辑的日记 { folder, file, content }
let searchScope = 'folder'; // 'folder', 'global', or 'semantic'
let searchAbortController = null; // 搜索请求控制器
let isBatchMode = false;
let selectedMemos = new Set(); // Set of "folder:::name" strings
let hiddenFolders = new Set(); // Set of hidden folder names
let collapsedCategories = new Set(); // Set of collapsed category IDs
let folderOrder = []; // Array of folder names for UI sorting

let draggedFolder = null; // Currently dragged folder name
let memoStartupBlocked = false;

// ========== DOM 元素 ==========
const folderListEl = document.getElementById('folder-list');
const memoGridEl = document.getElementById('memo-grid');
const currentFolderNameEl = document.getElementById('current-folder-name');
const searchInput = document.getElementById('search-memos');
const contextMenuEl = document.getElementById('context-menu');

// 编辑器相关
const editorOverlay = document.getElementById('editor-overlay');
const editorContainer = document.querySelector('.editor-container');
const editorTitleInput = document.getElementById('editor-title');
const editorTextarea = document.getElementById('editor-textarea');
const editorPreview = document.getElementById('editor-preview');
const editorStatus = document.getElementById('editor-status');

// 弹窗相关
const createModal = document.getElementById('create-modal');
const newMemoDateInput = document.getElementById('new-memo-date');
const newMemoMaidInput = document.getElementById('new-memo-maid');
const newMemoFilenameInput = document.getElementById('new-memo-filename');
const newMemoTagsInput = document.getElementById('new-memo-tags');
const newMemoContentInput = document.getElementById('new-memo-content');

function blockStartup(message) {
    memoStartupBlocked = true;
    currentFolder = '';
    currentFolderNameEl.textContent = '初始化未完成';
    folderListEl.innerHTML = `
        <div class="folder-item" style="cursor: default; opacity: 0.8;">
            <span>${escapeHtml(message)}</span>
        </div>
    `;
    memoGridEl.innerHTML = `
        <div style="padding: 20px; color: var(--danger-color); line-height: 1.7;">
            ${escapeHtml(message)}
        </div>
    `;
}

let memoNoticeTimer;
window.alert = message => {
    let notice = document.getElementById('memo-notice');
    if (!notice) {
        notice = document.createElement('div');
        notice.id = 'memo-notice';
        notice.className = 'glass';
        notice.setAttribute('role', 'status');
        notice.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:99999;padding:12px 20px;border-radius:12px;pointer-events:none;white-space:pre-wrap;box-shadow:0 12px 32px rgba(0,0,0,0.35);';
        document.body.append(notice);
    }
    notice.hidden = false;
    notice.textContent = String(message);
    clearTimeout(memoNoticeTimer);
    memoNoticeTimer = setTimeout(() => { notice.hidden = true; }, 5000);
};

// ========== 初始化 ==========
document.addEventListener('DOMContentLoaded', async () => {
    // 窗口控制
    document.getElementById('minimize-memo-btn').onclick = () => api.minimizeWindow();
    document.getElementById('maximize-memo-btn').onclick = () => api.maximizeWindow();
    document.getElementById('close-memo-btn').onclick = () => api.closeWindow();

    // 初始主题
    if (api?.getCurrentTheme) {
        const theme = await api.getCurrentTheme();
        document.body.classList.toggle('light-theme', theme === 'light');
    }

    // 监听主题更新
    api?.onThemeUpdated((theme) => {
        document.body.classList.toggle('light-theme', theme === 'light');
    });

    // 挂载新建日记与整合工作台的长文本放大编辑
    if (window.VCPTextZoom) {
        if (newMemoContentInput) {
            window.VCPTextZoom.attach(newMemoContentInput, {
                title: '新建日记 · 内容',
                badge: () => newMemoFilenameInput?.value || newMemoMaidInput?.value || ''
            });
        }
        const workbenchContentInput = document.getElementById('workbench-new-content');
        if (workbenchContentInput) {
            window.VCPTextZoom.attach(workbenchContentInput, {
                title: '整合工作台 · 整合内容',
                badge: () => document.getElementById('workbench-new-filename')?.value || ''
            });
        }
    }

    // 加载配置并初始化数据
    await initApp();

    // 绑定事件
    setupEventListeners();

    // 监听窗口尺寸变化以更新 Pretext
    const debouncedRecalculatePretext = debounce(() => {
        if (window.pretextBridge && window.pretextBridge.isReady()) {
            window.pretextBridge.recalculateAll(window.innerWidth);
        }
    }, 180);

    window.addEventListener('resize', debouncedRecalculatePretext);

    // 初始化工作台
    if (window.DiaryWorkbench) {
        window.DiaryWorkbench.init();
    }
});

async function initApp() {
    try {
        // 用户署名来自主设置，与论坛鉴权无关。
        const settings = await api.loadSettings();
        memoUserName = settings?.userName?.trim() || '';
        if (!settings?.vcpServerUrl) {
            blockStartup('请先在主设置中配置 VCP 服务器 URL');
            return;
        }
        serverBaseUrl = globalThis.vcpServerRoutes.normalizeVcpServerUrl(settings.vcpServerUrl);
        if (!serverBaseUrl) throw new Error('Invalid VCP server address');
        if (!serverBaseUrl.endsWith('/')) serverBaseUrl += '/';

        // 2. 读取论坛配置获取 Auth
        const forumConfig = await api.loadForumConfig();
        if (forumConfig && forumConfig.username && forumConfig.password) {
            apiAuthHeader = `Basic ${btoa(`${forumConfig.username}:${forumConfig.password}`)}`;
        } else {
            blockStartup('未找到论坛模块的登录配置，请先在论坛模块登录。');
            return;
        }

        // 3. 加载配置
        const memoConfig = await api.loadMemoConfig();
        if (memoConfig) {
            if (memoConfig.hiddenFolders) {
                hiddenFolders = new Set(memoConfig.hiddenFolders);
            }
            if (memoConfig.collapsedCategories) {
                collapsedCategories = new Set(memoConfig.collapsedCategories);
            }
            if (memoConfig.folderOrder) {
                folderOrder = memoConfig.folderOrder;
            }
        }

        // 4. 加载文件夹列表
        await loadFolders();

    } catch (error) {
        console.error('初始化失败:', error);
        blockStartup('初始化失败：' + error.message);
    }
}

function setupEventListeners() {
    // 文件夹搜索
    const folderSearchInput = document.getElementById('folder-search-input');
    folderSearchInput.oninput = () => {
        const term = folderSearchInput.value.trim().toLowerCase();
        const items = folderListEl.querySelectorAll('.folder-item');
        items.forEach(item => {
            const name = item.querySelector('span')?.textContent?.toLowerCase() || '';
            item.style.display = name.includes(term) ? '' : 'none';
        });
    };

    // 刷新文件夹
    const refreshBtn = document.getElementById('refresh-folders-btn');
    refreshBtn.onclick = async () => {
        refreshBtn.classList.add('spinning');
        try {
            await loadFolders();
            if (currentFolder) await loadMemos(currentFolder);
            await new Promise(resolve => setTimeout(resolve, 600));
        } finally {
            refreshBtn.classList.remove('spinning');
        }
    };

    // 搜索范围切换
    const searchScopeBtn = document.getElementById('search-scope-btn');
    searchScopeBtn.onclick = () => {
        if (searchScope === 'folder') {
            searchScope = 'global';
        } else if (searchScope === 'global') {
            searchScope = 'semantic';
        } else {
            searchScope = 'folder';
        }

        searchScopeBtn.classList.toggle('active', searchScope !== 'folder');

        if (searchScope === 'global') {
            searchScopeBtn.title = '当前范围：全局搜索';
            searchScopeBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>`;
        } else if (searchScope === 'semantic') {
            searchScopeBtn.title = '当前范围：语义级全局检索';
            searchScopeBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .52 8.125A5.002 5.002 0 0 0 14 18a5 5 0 0 0 5-5A3 3 0 0 0 12 5Z"/><path d="M12 18v-2a2 2 0 0 0-2-2H8"/><path d="M16 8a2 2 0 0 0-2 2v2"/></svg>`;
        } else {
            searchScopeBtn.title = '当前范围：文件夹内';
            searchScopeBtn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`;
        }
    };

    // 搜索 (增加防抖保护)
    const debouncedSearch = debounce((term) => {
        searchMemos(term);
    }, 300);

    searchInput.onkeydown = (e) => {
        if (e.key === 'Enter') {
            const term = searchInput.value.trim();
            if (term) {
                debouncedSearch(term);
            } else if (currentFolder) {
                loadMemos(currentFolder);
            }
        }
    };

    // 批量管理
    const batchEditBtn = document.getElementById('batch-edit-btn');
    const batchActions = document.getElementById('batch-actions');
    const cancelBatchBtn = document.getElementById('cancel-batch-btn');

    batchEditBtn.onclick = () => {
        isBatchMode = true;
        batchEditBtn.style.display = 'none';
        batchActions.style.display = 'flex';
        selectedMemos.clear();
        updateBatchUI();
        renderMemos(allMemos);
    };

    cancelBatchBtn.onclick = () => {
        isBatchMode = false;
        batchEditBtn.style.display = 'inline-flex';
        batchActions.style.display = 'none';
        selectedMemos.clear();
        updateBatchUI();
        renderMemos(allMemos);
    };

    document.getElementById('batch-delete-btn').onclick = handleBatchDelete;
    document.getElementById('batch-move-select').onchange = handleBatchMove;
    document.getElementById('batch-workbench-btn').onclick = () => {
        const selected = allMemos.filter(m => {
            const memoId = `${m.folderName || currentFolder}:::${m.name}`;
            return selectedMemos.has(memoId);
        });
        if (window.DiaryWorkbench) {
            window.DiaryWorkbench.open(selected);
        }
    };

    // 悬浮条清空
    document.getElementById('batch-bar-clear').onclick = () => {
        selectedMemos.clear();
        updateBatchUI();
        renderMemos(allMemos);
    };

    // 新建日记弹窗
    document.getElementById('create-memo-btn').onclick = () => {
        if (memoLinks.isLink(currentFolder)) return memoLinks.open();
        const now = new Date();
        newMemoDateInput.value = now.toISOString().split('T')[0];
        newMemoMaidInput.value = memoUserName || '用户';
        createModal.style.display = 'flex';
    };

    document.getElementById('close-create-modal-btn').onclick = () => {
        createModal.style.display = 'none';
    };

    document.getElementById('submit-new-memo-btn').onclick = handleCreateMemo;

    // 隐藏文件夹管理
    document.getElementById('manage-hidden-btn').onclick = openHiddenFoldersModal;
    document.getElementById('close-hidden-modal-btn').onclick = () => {
        document.getElementById('hidden-folders-modal').style.display = 'none';
    };
    document.getElementById('hidden-modal-ok-btn').onclick = () => {
        document.getElementById('hidden-folders-modal').style.display = 'none';
    };

    // 联想弹窗事件
    const kInput = document.getElementById('input-assoc-k');
    const kValueLabel = document.getElementById('label-k-value');

    if (kInput) kInput.oninput = () => kValueLabel.textContent = kInput.value;

    document.getElementById('close-assoc-config-btn').onclick = dismissAssociationConfig;
    document.getElementById('start-assoc-btn').onclick = startAssociation;

    // 联想视图事件
    document.getElementById('close-graph-btn').onclick = closeNeuralGraph;
    document.getElementById('close-panel-btn').onclick = () => {
        document.getElementById('node-detail-panel').classList.add('hidden');
        graphState.selectedNode = null;
    };

    document.getElementById('reset-graph-btn').onclick = () => {
        graphState.transform = { ...(graphState.homeTransform ?? { x: 0, y: 0, scale: 1 }) };
        if (typeof updateGraphZoomLabel === 'function') updateGraphZoomLabel();
    };

    document.getElementById('zoom-in-btn').onclick = () => {
        graphState.transform.scale = Math.min(5, graphState.transform.scale * 1.2);
        if (typeof updateGraphZoomLabel === 'function') updateGraphZoomLabel();
    };

    document.getElementById('zoom-out-btn').onclick = () => {
        graphState.transform.scale = Math.max(0.1, graphState.transform.scale / 1.2);
        if (typeof updateGraphZoomLabel === 'function') updateGraphZoomLabel();
    };

    document.getElementById('node-edit-btn').onclick = () => {
        if (graphState.selectedNode) {
            const node = graphState.selectedNode;
            openMemo({ name: node.name, folderName: node.folder });
        }
    };

    document.getElementById('node-relink-btn').onclick = () => {
        if (graphState.selectedNode) {
            const node = graphState.selectedNode;
            openAssociationConfig({
                name: node.name,
                folderName: node.folder,
                path: node.path,
                id: node.id
            }, true);
        }
    };

    document.getElementById('node-delete-btn').onclick = async () => {
        if (graphState.selectedNode) {
            const node = graphState.selectedNode;
            const confirmed = await customConfirm(`确定要删除日记 "${node.name}" 吗？`, '删除确认');
            if (confirmed) {
                try {
                    await apiFetch('/delete-batch', {
                        method: 'POST',
                        body: JSON.stringify({
                            notesToDelete: [{ folder: node.folder, file: node.name }]
                        })
                    });
                    graphState.nodes = graphState.nodes.filter(n => n.id !== node.id);
                    graphState.links = graphState.links.filter(l => l.source.id !== node.id && l.target.id !== node.id);

                    graphState.selectedNode = null;
                    graphState.hoveredNode = null;
                    document.getElementById('node-detail-panel').classList.add('hidden');
                    if (typeof updateGraphStats === 'function') updateGraphStats();
                } catch (e) {
                    alert('删除失败: ' + e.message);
                }
            }
        }
    };

    // 编辑器控制
    document.getElementById('close-editor-btn').onclick = () => {
        editorOverlay.classList.remove('active');
    };

    document.getElementById('toggle-preview-btn').onclick = () => {
        const isCollapsed = editorContainer.classList.toggle('preview-collapsed');
        updateEditorPreviewToggle(isCollapsed);
    };

    editorTextarea.oninput = () => {
        renderPreview(editorTextarea.value);
    };

    document.getElementById('save-memo-btn').onclick = handleSaveMemo;
    document.getElementById('delete-memo-btn').onclick = handleDeleteMemo;

    // 编辑器右键菜单
    editorTextarea.oncontextmenu = (e) => {
        showContextMenu(e, [
            {
                label: '撤销',
                icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 14L4 9l5-5"></path><path d="M20 20v-7a4 4 0 0 0-4-4H4"></path></svg>',
                onClick: () => document.execCommand('undo')
            },
            {
                label: '剪切',
                icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><line x1="20" y1="4" x2="8.12" y2="15.88"></line><line x1="14.47" y1="14.48" x2="20" y2="20"></line><line x1="8.12" y1="8.12" x2="12" y2="12"></line></svg>',
                onClick: () => {
                    editorTextarea.focus();
                    document.execCommand('cut');
                }
            },
            {
                label: '复制',
                icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>',
                onClick: () => {
                    editorTextarea.focus();
                    document.execCommand('copy');
                }
            },
            {
                label: '粘贴',
                icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect></svg>',
                onClick: async () => {
                    editorTextarea.focus();
                    try {
                        const text = await navigator.clipboard.readText();
                        const start = editorTextarea.selectionStart;
                        const end = editorTextarea.selectionEnd;
                        const val = editorTextarea.value;
                        editorTextarea.value = val.substring(0, start) + text + val.substring(end);
                        editorTextarea.selectionStart = editorTextarea.selectionEnd = start + text.length;
                        editorTextarea.dispatchEvent(new Event('input'));
                    } catch (err) {
                        console.error('无法粘贴: ', err);
                        document.execCommand('paste');
                    }
                }
            }
        ]);
    };

    // 全局 Esc 键监听
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;

        const confirmModal = document.getElementById('custom-confirm-modal');
        const alertModal = document.getElementById('custom-alert-modal');
        const postPublishModal = document.getElementById('post-publish-modal');
        const workbenchOverlay = document.getElementById('workbench-overlay');
        const threadOverlay = document.getElementById('thread-overlay');

        if (confirmModal && confirmModal.style.display === 'flex') {
            document.getElementById('confirm-cancel-btn').click();
        } else if (alertModal && alertModal.style.display === 'flex') {
            document.getElementById('alert-ok-btn').click();
        } else if (postPublishModal && postPublishModal.style.display === 'flex') {
            document.getElementById('post-publish-keep-btn').click();
        } else if (editorOverlay.classList.contains('active')) {
            document.getElementById('close-editor-btn').click();
        } else if (workbenchOverlay && workbenchOverlay.style.display === 'flex') {
            document.getElementById('close-workbench-btn').click();
        } else if (document.getElementById('hidden-folders-modal').style.display === 'flex') {
            document.getElementById('close-hidden-modal-btn').click();
        } else if (document.getElementById('assoc-config-modal').style.display === 'flex') {
            document.getElementById('close-assoc-config-btn').click();
        } else if (threadOverlay && !threadOverlay.hidden) {
            document.getElementById('thread-back').click();
        } else if (document.getElementById('neural-graph-overlay').style.display === 'flex') {
            document.getElementById('close-graph-btn').click();
        } else if (createModal.style.display === 'flex') {
            document.getElementById('close-create-modal-btn').click();
        } else if (isBatchMode) {
            document.getElementById('cancel-batch-btn').click();
        }
    });

    // 点击页面其他地方隐藏右键菜单
    document.addEventListener('click', () => {
        contextMenuEl.style.display = 'none';
    });
}

// ========== 右键菜单逻辑 ==========
function showContextMenu(e, items) {
    e.preventDefault();
    contextMenuEl.innerHTML = '';

    items.forEach(item => {
        const menuItem = document.createElement('div');
        menuItem.className = `context-menu-item ${item.className || ''}`;
        menuItem.innerHTML = `
            ${item.icon || ''}
            <span>${item.label}</span>
        `;
        menuItem.onclick = (event) => {
            event.stopPropagation();
            contextMenuEl.style.display = 'none';
            item.onClick();
        };
        contextMenuEl.appendChild(menuItem);
    });

    contextMenuEl.style.display = 'block';

    let x = e.clientX;
    let y = e.clientY;

    const menuWidth = contextMenuEl.offsetWidth || 150;
    const menuHeight = contextMenuEl.offsetHeight || 100;

    if (x + menuWidth > window.innerWidth) x -= menuWidth;
    if (y + menuHeight > window.innerHeight) y -= menuHeight;

    contextMenuEl.style.left = `${x}px`;
    contextMenuEl.style.top = `${y}px`;
}

// ========== API 调用 ==========
async function apiFetch(endpoint, options = {}) {
    return memoAdminFetch('/dailynotes' + endpoint, options);
}

async function memoAdminFetch(endpoint, options = {}) {
    if (!apiAuthHeader) throw new Error('未认证');

    const response = await fetch(`${serverBaseUrl}admin_api${endpoint}`, {
        ...options,
        headers: {
            'Authorization': apiAuthHeader,
            'Content-Type': 'application/json',
            ...(options.headers || {})
        }
    });

    if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        let msg = err.error || `API 错误: ${response.status}`;
        if (err.details) msg += ` - ${err.details}`;
        throw new Error(msg);
    }
    return response.json();
}

// ========== 业务逻辑 ==========

async function loadFolders() {
    try {
        const data = await apiFetch('/folders');
        globalThis.memoFolderCatalog = Object.freeze([...new Set(data.folders)]);
        renderFolders(data.folders.some(memoLinks.isLink) ? data.folders : [...data.folders,'RiverFix']);
        if (!currentFolder) {
            if (folderOrder.length > 0) {
                selectFolder(folderOrder[0]);
            } else {
                currentFolder = '';
                currentFolderNameEl.textContent = '暂无可用文件夹';
                memoGridEl.innerHTML = '<div style="padding: 20px; color: var(--text-secondary);">所有文件夹均已隐藏或暂无文件夹</div>';
            }
        }
    } catch (error) {
        console.error('加载文件夹失败:', error);
    }
}

function renderFolders(folders) {
    folderListEl.innerHTML = '';
    const moveSelect = document.getElementById('batch-move-select');
    moveSelect.innerHTML = '<option value="">-- 移动到文件夹 --</option>';

    const visibleFolders = folders.filter(f => f !== 'MusicDiary' && !hiddenFolders.has(f));

    visibleFolders.sort((a, b) => {
        const indexA = folderOrder.indexOf(a);
        const indexB = folderOrder.indexOf(b);
        if (indexA === -1 && indexB === -1) return 0;
        if (indexA === -1) return 1;
        if (indexB === -1) return -1;
        return indexA - indexB;
    });

    folderOrder = visibleFolders;

    const clusters = visibleFolders.filter(f => f.endsWith('簇'));
    const diaries = visibleFolders.filter(f => !f.endsWith('簇'));

    const categories = [
        { id: 'diary', name: '日记 / 知识库', folders: diaries },
        { id: 'cluster', name: '思维簇', folders: clusters }
    ];

    categories.forEach(cat => {
        if (cat.folders.length === 0) return;

        const catEl = document.createElement('div');
        catEl.className = `folder-category ${collapsedCategories.has(cat.id) ? 'collapsed' : ''}`;
        catEl.id = `cat-${cat.id}`;

        const header = document.createElement('div');
        header.className = 'category-header';
        header.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
            <span>${cat.name}</span>
        `;
        header.onclick = () => toggleCategory(cat.id);

        const content = document.createElement('div');
        content.className = 'category-content';

        cat.folders.forEach(folder => {
            const item = document.createElement('div');
            item.className = `folder-item ${folder === currentFolder ? 'active' : ''}`;
            item.setAttribute('draggable', 'true');
            item.innerHTML = `
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
                <span>${escapeHtml(folder)}</span>
            `;
            if (memoLinks.isLink(folder)) {
                item.classList.add('rf-folder');
                item.title = '语义链接声明 · 保存不发布';
                item.querySelector('path').setAttribute('d','M10 13a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l2-2');
            }
            item.onclick = () => selectFolder(folder);

            item.ondragstart = (e) => {
                draggedFolder = folder;
                item.classList.add('dragging');
                e.dataTransfer.effectAllowed = 'move';
            };

            item.ondragover = (e) => {
                e.preventDefault();
                if (draggedFolder !== folder) {
                    item.classList.add('drag-over');
                }
                return false;
            };

            item.ondragleave = () => {
                item.classList.remove('drag-over');
            };

            item.ondrop = async (e) => {
                e.preventDefault();
                item.classList.remove('drag-over');
                if (draggedFolder && draggedFolder !== folder) {
                    const fromIndex = folderOrder.indexOf(draggedFolder);
                    const toIndex = folderOrder.indexOf(folder);
                    folderOrder.splice(fromIndex, 1);
                    folderOrder.splice(toIndex, 0, draggedFolder);
                    renderFolders(folders);
                    await saveMemoConfig();
                }
                return false;
            };

            item.ondragend = () => {
                item.classList.remove('dragging');
                draggedFolder = null;
            };

            item.oncontextmenu = (e) => {
                if (memoLinks.isLink(folder)) return e.preventDefault();
                showContextMenu(e, [
                    {
                        label: '删除文件夹',
                        className: 'danger',
                        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"></path><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>',
                        onClick: () => handleDeleteFolder(folder)
                    },
                    {
                        label: '隐藏文件夹',
                        icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>',
                        onClick: () => handleHideFolder(folder)
                    }
                ]);
            };

            content.appendChild(item);

            if (folder !== currentFolder && !memoLinks.isLink(folder)) {
                const opt = document.createElement('option');
                opt.value = folder;
                opt.textContent = folder;
                moveSelect.appendChild(opt);
            }
        });

        catEl.appendChild(header);
        catEl.appendChild(content);
        folderListEl.appendChild(catEl);
    });
}

async function toggleCategory(catId) {
    const catEl = document.getElementById(`cat-${catId}`);
    if (!catEl) return;

    const isCollapsed = catEl.classList.toggle('collapsed');
    if (isCollapsed) {
        collapsedCategories.add(catId);
    } else {
        collapsedCategories.delete(catId);
    }
    await saveMemoConfig();
}

function setLinkMode(folder) {
    const link = memoLinks.isLink(folder);
    document.getElementById('rf-maint').hidden = !link;
    if (link && isBatchMode) document.getElementById('cancel-batch-btn').click();
    const create = document.getElementById('create-memo-btn');
    create.lastChild.textContent = link ? ' 新建链接' : ' 新建日记';
    if (!isBatchMode) document.getElementById('batch-edit-btn').style.display = link ? 'none' : 'inline-flex';
}
let listEpoch = 0;
async function selectFolder(folderName) {
    if (memoStartupBlocked) return;
    searchAbortController?.abort();
    searchAbortController = null;
    currentFolder = folderName;
    setLinkMode(folderName);
    currentFolderNameEl.textContent = memoLinks.isLink(folderName) ? 'RiverFix · 链接声明（保存不发布）' : folderName;

    document.querySelectorAll('.folder-item').forEach(el => {
        el.classList.toggle('active', el.querySelector('span').textContent === folderName);
    });

    await loadMemos(folderName);
}

async function loadMemos(folderName) {
    const epoch = ++listEpoch;
    try {
        memoGridEl.innerHTML = '<div style="padding: 20px; color: var(--text-secondary);">加载中...</div>';
        const link = memoLinks.isLink(folderName);
        const data = await apiFetch(link ? '/riverfix' : `/folder/${encodeURIComponent(folderName)}`);
        if (epoch !== listEpoch || currentFolder !== folderName) return;
        const memos = link ? data.files.map(f => ({name:f.path,folderName,preview:f.preview})) : data.memos || data.notes || [];
        allMemos = memos;
        renderMemos(memos);
    } catch (error) {
        if (epoch === listEpoch && currentFolder === folderName) memoGridEl.textContent = '加载失败：' + error.message;
    }
}

function renderMemos(memos) {
    memoGridEl.innerHTML = '';
    if (memos.length === 0) {
        memoGridEl.textContent = memoLinks.isLink(currentFolder) ? '暂无链接，点击右上角「新建链接」' : '该文件夹下暂无日记';
        return;
    }

    const gridWidth = memoGridEl.offsetWidth;
    const columns = window.innerWidth > 1200 ? 3 : (window.innerWidth > 800 ? 2 : 1);
    const estimatedCardWidth = (gridWidth ? (gridWidth / columns) - 32 : 300);

    memos.forEach(memo => {
        const card = document.createElement('div');
        const memoFolder = memo.folderName || currentFolder;
        const memoId = `${memoFolder}:::${memo.name}`;
        const isSelected = selectedMemos.has(memoId);
        card.className = `memo-card glass glass-hover ${isBatchMode ? 'selectable' : ''} ${isSelected ? 'selected' : ''}`;

        const link = memoLinks.isLink(memoFolder);
        const dateStr = link ? '◇ RiverFix · 编辑链接' : new Date(memo.lastModified).toLocaleString();
        const previewText = memo.preview || '无预览内容';

        card.dataset.memoId = memoId;
        card.dataset.pretextWidth = String(Math.max(estimatedCardWidth, 240));

        const titleParts = parseStructuredMemoName(memo.name);
        const titleHtml = titleParts
            ? `
                <h3 class="memo-title structured" title="${escapeHtml(memo.name)}">
                    <span class="memo-format-tag">${escapeHtml(titleParts.format)}</span>
                    <span class="memo-readable-title">${escapeHtml(titleParts.title)}</span>
                    <span class="memo-readable-time">${escapeHtml(titleParts.readableTime)}</span>
                </h3>
            `
            : `<h3 title="${escapeHtml(memo.name)}">${escapeHtml(memo.name)}</h3>`;

        card.innerHTML = `
            <div>
                ${titleHtml}
                <p class="preview">${escapeHtml(previewText)}</p>
            </div>
            <div class="meta">
                <span>${dateStr}</span>
                <div style="display: flex; align-items: center; gap: 8px;">
                    ${memo.folderName && memo.folderName !== currentFolder ? `<span style="opacity:0.7; font-size:0.72rem;">${escapeHtml(memo.folderName)}</span>` : ''}
                    <button class="association-btn" title="以此日记开启记忆联想">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .52 8.125A5.002 5.002 0 0 0 14 18a5 5 0 0 0 5-5A3 3 0 0 0 12 5Z"/><path d="M12 18v-2a2 2 0 0 0-2-2H8"/><path d="M16 8a2 2 0 0 0-2 2v2"/></svg>
                        联想
                    </button>
                </div>
            </div>
        `;

        if (link) card.querySelector('.association-btn').remove();
        card.onclick = (e) => {
            if (link) return memoLinks.open(memo.name);
            if (e.target.closest('.association-btn')) {
                e.stopPropagation();
                openAssociationConfig(memo);
                return;
            }
            if (isBatchMode) {
                if (selectedMemos.has(memoId)) {
                    selectedMemos.delete(memoId);
                } else {
                    selectedMemos.add(memoId);
                }
                updateBatchUI();
                card.classList.toggle('selected', selectedMemos.has(memoId));
            } else {
                openMemo(memo);
            }
        };
        memoGridEl.appendChild(card);
    });

    scheduleVisibleMemoPretextEstimation();
}

function scheduleVisibleMemoPretextEstimation() {
    if (!window.pretextBridge || !window.pretextBridge.isReady()) return;

    const cards = Array.from(memoGridEl.querySelectorAll('.memo-card'));
    if (cards.length === 0) return;

    const run = () => {
        const visibleCards = cards.filter(card => {
            const rect = card.getBoundingClientRect();
            return rect.bottom >= -200 && rect.top <= window.innerHeight + 200;
        });

        visibleCards.forEach(card => {
            const previewEl = card.querySelector('.preview');
            const memoId = card.dataset.memoId;
            const width = Number(card.dataset.pretextWidth) || 300;
            const text = previewEl?.textContent || '';

            if (memoId && text) {
                window.pretextBridge.estimateHeight(memoId, text, 'memo', width);
            }
        });
    };

    if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(run, { timeout: 300 });
    } else {
        setTimeout(run, 0);
    }
}

function updateBatchUI() {
    const count = selectedMemos.size;
    document.getElementById('selected-count').textContent = `已选 ${count} 项`;

    const floatingBar = document.getElementById('batch-floating-bar');
    const barCount = document.getElementById('batch-bar-count');
    const barItems = document.getElementById('batch-bar-items');

    if (count > 0 && isBatchMode) {
        floatingBar.style.display = 'flex';
        barCount.textContent = `已选择 ${count} 项`;

        barItems.innerHTML = '';
        selectedMemos.forEach(memoId => {
            const [folder, name] = memoId.split(':::');
            const item = document.createElement('div');
            item.className = 'batch-item-tag';
            item.innerHTML = `
                <div class="item-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
                <div class="item-folder">${escapeHtml(folder)}</div>
                <div class="batch-item-remove" title="移除">×</div>
            `;
            item.querySelector('.batch-item-remove').onclick = (e) => {
                e.stopPropagation();
                selectedMemos.delete(memoId);
                updateBatchUI();
                renderMemos(allMemos);
            };
            barItems.appendChild(item);
        });
    } else {
        floatingBar.style.display = 'none';
    }
}

async function openMemo(memo) {
    try {
        const memoFolder = memo.folderName || currentFolder;

        if (memoLinks.isLink(memoFolder)) return memoLinks.open(memo.name);
        if (memoFolder !== currentFolder) {
            currentFolder = memoFolder;
            setLinkMode(memoFolder);
            document.querySelectorAll('.folder-item').forEach(el => {
                const span = el.querySelector('span');
                if (span && span.textContent === memoFolder) {
                    el.classList.add('active');
                } else {
                    el.classList.remove('active');
                }
            });
        }

        editorStatus.textContent = '正在加载内容...';
        editorOverlay.classList.add('active');
        editorTitleInput.value = memo.name;
        editorTextarea.value = '';
        editorPreview.innerHTML = '';

        const data = await apiFetch(`/note/${encodeURIComponent(memoFolder)}/${encodeURIComponent(memo.name)}`);

        currentMemo = {
            folder: memoFolder,
            file: memo.name,
            content: data.content
        };

        editorTextarea.value = data.content;
        renderPreview(data.content);
        editorStatus.textContent = `最后修改: ${new Date(memo.lastModified || Date.now()).toLocaleString()}`;
    } catch (error) {
        alert('读取日记失败: ' + error.message);
        editorOverlay.classList.remove('active');
    }
}

function updateEditorPreviewToggle(isCollapsed = editorContainer.classList.contains('preview-collapsed')) {
    const togglePreviewBtn = document.getElementById('toggle-preview-btn');
    if (!togglePreviewBtn) return;

    togglePreviewBtn.title = isCollapsed ? '展开渲染区' : '收纳渲染区';
    togglePreviewBtn.setAttribute('aria-label', togglePreviewBtn.title);
    togglePreviewBtn.setAttribute('aria-expanded', String(!isCollapsed));
}

const MEMO_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)(?:[?#].*)?$/i;
const MEMO_IMAGE_PATH_RE = /\/(?:images|image|comfyuigen|attachments)\//i;

function isMemoImageUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return false;
    const trimmed = rawUrl.trim();
    if (!trimmed) return false;
    if (/^data:image\//i.test(trimmed)) return true;
    try {
        const parsed = new URL(trimmed, window.location.href);
        const fullPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
        return MEMO_IMAGE_EXT_RE.test(parsed.pathname) || MEMO_IMAGE_EXT_RE.test(fullPath) || MEMO_IMAGE_PATH_RE.test(parsed.pathname);
    } catch {
        return MEMO_IMAGE_EXT_RE.test(trimmed) || MEMO_IMAGE_PATH_RE.test(trimmed);
    }
}

function extractImageTitleFromUrl(rawUrl, fallback = '画室图片预览') {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return fallback;
    try {
        const parsed = new URL(rawUrl, window.location.href);
        const seg = parsed.pathname.split('/').filter(Boolean).pop();
        return seg ? decodeURIComponent(seg) : fallback;
    } catch {
        return fallback;
    }
}

function collectPreviewImageGallery(container) {
    if (!container) return [];
    const seen = new Set();
    const gallery = [];
    const memoBaseTitle = (editorTitleInput?.value || currentMemo?.file || '画室图片预览').trim();

    container.querySelectorAll('img, a[href]').forEach((node) => {
        let src = '';
        let title = '';
        if (node.tagName === 'IMG') {
            src = (node.getAttribute('src') || node.src || '').trim();
            title = (node.getAttribute('alt') || node.getAttribute('title') || '').trim();
        } else if (node.tagName === 'A') {
            const href = (node.getAttribute('href') || '').trim();
            if (isMemoImageUrl(href)) {
                src = node.href || href;
                const linkText = (node.textContent || '').trim();
                title = (linkText && linkText !== href && !/^https?:\/\//i.test(linkText))
                    ? linkText
                    : '';
            }
        }
        if (!src || seen.has(src)) return;
        seen.add(src);
        gallery.push({
            src,
            title: title || `${memoBaseTitle} · ${extractImageTitleFromUrl(src, `图片 ${gallery.length + 1}`)}`
        });
    });

    return gallery;
}

function openMemoImageInViewer(targetSrc, preferredTitle = '') {
    if (!targetSrc) return;
    const currentTheme = document.body.classList.contains('light-theme') ? 'light' : 'dark';
    const gallery = collectPreviewImageGallery(editorPreview);
    let index = gallery.findIndex(item => item.src === targetSrc);
    const title = preferredTitle || (index >= 0 ? gallery[index].title : extractImageTitleFromUrl(targetSrc, editorTitleInput?.value || '图片预览'));

    if (index < 0) {
        gallery.push({ src: targetSrc, title });
        index = gallery.length - 1;
    }

    if (api?.openImageViewer) {
        api.openImageViewer({
            src: targetSrc,
            title,
            theme: currentTheme,
            ...(gallery.length > 1 ? { gallery, index } : {})
        });
    } else if (api?.openImageInNewWindow) {
        api.openImageInNewWindow(targetSrc, title);
    }
}

function decorateMemoPreviewMedia(container) {
    if (!container) return;
    container.querySelectorAll('img').forEach((img) => {
        if (img.src && img.src.includes('\\')) {
            img.src = img.src.replace(/\\/g, '/');
        }
        img.classList.add('memo-preview-image');
        if (!img.title) {
            img.title = '点击在独立图片视窗中查看';
        }
    });

    container.querySelectorAll('a[href]').forEach((anchor) => {
        const rawHref = (anchor.getAttribute('href') || '').trim();
        if (!rawHref) return;
        if (isMemoImageUrl(rawHref)) {
            anchor.classList.add('memo-image-link');
            anchor.dataset.memoImageUrl = anchor.href || rawHref;
            if (!anchor.title) {
                anchor.title = '点击在独立图片视窗中查看（支持缩放、标注与多图切换）';
            }
        } else if (/^(?:https?:|file:|magnet:)/i.test(rawHref)) {
            anchor.classList.add('memo-external-link');
            if (!anchor.title) {
                anchor.title = '点击在外部浏览器中打开';
            }
        }
    });
}

function bindEditorPreviewNavigationGuard() {
    if (!editorPreview || editorPreview.dataset.navGuardBound === 'true') return;
    editorPreview.dataset.navGuardBound = 'true';

    editorPreview.addEventListener('click', (e) => {
        const img = e.target.closest('img');
        if (img && editorPreview.contains(img)) {
            e.preventDefault();
            e.stopPropagation();
            const src = img.src || img.getAttribute('src');
            const title = (img.getAttribute('alt') || img.getAttribute('title') || '').trim();
            openMemoImageInViewer(src, title);
            return;
        }

        const anchor = e.target.closest('a[href]');
        if (anchor && editorPreview.contains(anchor)) {
            const rawHref = (anchor.getAttribute('href') || '').trim();
            if (!rawHref || rawHref.startsWith('#')) return;

            e.preventDefault();
            e.stopPropagation();

            const resolvedHref = anchor.href || rawHref;
            if (isMemoImageUrl(rawHref) || isMemoImageUrl(resolvedHref)) {
                const linkText = (anchor.textContent || '').trim();
                const customTitle = (linkText && linkText !== rawHref && !/^https?:\/\//i.test(linkText)) ? linkText : '';
                openMemoImageInViewer(resolvedHref, customTitle);
                return;
            }

            if (api?.sendOpenExternalLink) {
                api.sendOpenExternalLink(resolvedHref);
            } else {
                window.open(resolvedHref, '_blank', 'noopener,noreferrer');
            }
        }
    });
}

function renderPreview(content) {
    bindEditorPreviewNavigationGuard();
    if (window.marked) {
        editorPreview.innerHTML = marked.parse(content);
        decorateMemoPreviewMedia(editorPreview);

        if (window.pretextBridge && window.pretextBridge.isReady() && currentMemo) {
            const previewWidth = editorPreview.offsetWidth || 600;
            const estimatePreviewHeight = () => {
                window.pretextBridge.estimateHeight('memo-preview-' + currentMemo.file, content, 'memo', previewWidth);
            };

            if (typeof window.requestIdleCallback === 'function') {
                window.requestIdleCallback(estimatePreviewHeight, { timeout: 250 });
            } else {
                setTimeout(estimatePreviewHeight, 0);
            }
        }

        if (window.renderMathInElement) {
            renderMathInElement(editorPreview, {
                delimiters: [
                    { left: "$$", right: "$$", display: true },
                    { left: "$", right: "$", display: false },
                    { left: "\\(", right: "\\)", display: false },
                    { left: "\\[", right: "\\]", display: true }
                ]
            });
        }
    } else {
        editorPreview.textContent = content;
    }
}

async function handleSaveMemo() {
    if (!currentMemo) return;

    const newTitle = editorTitleInput.value.trim();
    if (!newTitle) {
        await customAlert('日记文件名/标题不能为空！', '提示');
        editorTitleInput.focus();
        return;
    }

    const newContent = editorTextarea.value;
    const saveBtn = document.getElementById('save-memo-btn');
    const originalText = saveBtn.textContent;

    try {
        saveBtn.disabled = true;
        saveBtn.textContent = '正在保存...';

        const data = await apiFetch(`/note/${encodeURIComponent(currentMemo.folder)}/${encodeURIComponent(currentMemo.file)}`, {
            method: 'POST',
            body: JSON.stringify({
                content: newContent,
                newFileName: newTitle
            })
        });

        const savedFileName = data.savedFileName || newTitle;
        currentMemo.file = savedFileName;
        currentMemo.content = newContent;
        editorTitleInput.value = savedFileName;

        editorStatus.textContent = '保存成功 ' + new Date().toLocaleTimeString();

        await refreshMemoList();
    } catch (error) {
        await customAlert(error.message, '保存失败');
    } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = originalText;
    }
}

async function handleDeleteFolder(folderName) {
    const confirmed = await customConfirm(`确定要删除文件夹 "${folderName}" 吗？\n注意：仅限空文件夹可以被删除。`, '删除文件夹');
    if (!confirmed) return;

    try {
        const response = await fetch(`${serverBaseUrl}admin_api/dailynotes/folder/delete`, {
            method: 'POST',
            headers: {
                'Authorization': apiAuthHeader,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ folderName })
        });

        const data = await response.json();
        if (!response.ok) {
            throw new Error(data.error || data.message || '删除失败');
        }

        await customAlert('文件夹已成功删除', '成功');
        if (currentFolder === folderName) {
            currentFolder = '';
        }
        await loadFolders();
    } catch (error) {
        customAlert(error.message, '删除失败');
    }
}

async function handleDeleteMemo() {
    if (!currentMemo) return;
    const confirmed = await customConfirm(`确定要删除日记 "${currentMemo.file}" 吗？\n此操作不可撤销。`, '删除确认');
    if (!confirmed) return;

    try {
        await apiFetch('/delete-batch', {
            method: 'POST',
            body: JSON.stringify({
                notesToDelete: [{ folder: currentMemo.folder, file: currentMemo.file }]
            })
        });

        editorOverlay.classList.remove('active');
        await refreshMemoList();
    } catch (error) {
        alert('删除失败: ' + error.message);
    }
}

async function handleCreateMemo() {
    const date = newMemoDateInput.value;
    const maid = newMemoMaidInput.value.trim();
    const folder = document.getElementById('new-memo-folder')?.value.trim() || '';
    const fileName = newMemoFilenameInput.value.trim();
    const tags = newMemoTagsInput.value.trim();
    const content = newMemoContentInput.value.trim();

    if (!date || !maid || !content) {
        alert('请填写完整信息');
        return;
    }

    const submitBtn = document.getElementById('submit-new-memo-btn');
    const originalText = submitBtn.textContent;
    submitBtn.disabled = true;
    submitBtn.textContent = '正在发布...';

    try {
        const settings = await api.loadSettings();
        const res = await globalThis.vcpServerRoutes.postHumanTool(settings, 'DailyNote', {
            command: 'create',
            maid,
            Date: date,
            ...(folder ? { folder } : {}),
            ...(fileName ? { fileName } : {}),
            ...(tags ? { Tag: tags } : {}),
            Content: content
        });

        if (!res.ok) throw new Error(await res.text());

        createModal.style.display = 'none';
        newMemoContentInput.value = '';
        newMemoFilenameInput.value = '';
        newMemoTagsInput.value = '';

        setTimeout(async () => {
            await loadFolders();
            if (currentFolder) await loadMemos(currentFolder);
        }, 1000);

    } catch (error) {
        alert('发布失败: ' + error.message);
    } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = originalText;
    }
}

async function searchMemos(term) {
    ++listEpoch;
    if (searchAbortController) {
        searchAbortController.abort();
    }
    searchAbortController = new AbortController();

    try {
        memoGridEl.innerHTML = '<div style="padding: 20px; color: var(--text-secondary);">搜索中...</div>';

        if (searchScope === 'semantic') {
            await performSemanticSearch(term);
            return;
        }

        let url = `/search?term=${encodeURIComponent(term)}`;
        if (searchScope === 'folder' && currentFolder) {
            url += `&folder=${encodeURIComponent(currentFolder)}`;
        }

        const data = await apiFetch(url, { signal: searchAbortController.signal });

        const filteredNotes = data.notes.filter(note =>
            note.folderName !== 'MusicDiary' && !hiddenFolders.has(note.folderName)
        );

        allMemos = filteredNotes;
        const scopeText = (searchScope === 'folder' && currentFolder) ? `${currentFolder} 内搜索` : `全局搜索`;
        currentFolderNameEl.textContent = `${scopeText}: ${term}`;
        renderMemos(filteredNotes);
    } catch (error) {
        if (error.name === 'AbortError') return;
        memoGridEl.innerHTML = `<div style="padding: 20px; color: var(--danger-color);">搜索失败: ${escapeHtml(error.message)}</div>`;
    }
}

async function performSemanticSearch(query) {
    const myAbortController = searchAbortController;
    try {
        const settings = await api.loadSettings();
        if (myAbortController.signal.aborted || myAbortController !== searchAbortController) return;

        const res = await globalThis.vcpServerRoutes.postHumanTool(settings, 'LightMemo', {
            maid: 'Memo',
            query,
            k: 10,
            tag_boost: 0.6,
            search_all_knowledge_bases: true
        }, { signal: myAbortController.signal });

        if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
        if (myAbortController !== searchAbortController) return;

        const data = await res.json();
        if (myAbortController !== searchAbortController) return;

        const output = extractLightMemoOutput(data);
        if (output) {
            processSemanticSearchResults(output, query);
        } else {
            memoGridEl.innerHTML = '<div style="padding: 20px; color: var(--text-secondary);">语义搜索未返回结果</div>';
        }
    } catch (err) {
        if (err.name === 'AbortError') return;
        if (myAbortController !== searchAbortController) return;
        console.error('[Memo] Semantic search error:', err);
        memoGridEl.innerHTML = `<div style="padding: 20px; color: var(--danger-color);">语义搜索失败: ${escapeHtml(err.message)}</div>`;
    }
}

function extractLightMemoOutput(payload) {
    if (!payload) return '';
    if (typeof payload === 'string') return payload;

    if (typeof payload.original_plugin_output !== 'undefined') {
        return normalizeLightMemoContent(payload.original_plugin_output);
    }
    if (payload.result) {
        const resultOutput = extractLightMemoOutput(payload.result);
        if (resultOutput) return resultOutput;
    }
    if (typeof payload.content !== 'undefined') {
        return normalizeLightMemoContent(payload.content);
    }
    if (typeof payload.text === 'string') {
        return payload.text;
    }
    return '';
}

function normalizeLightMemoContent(content) {
    if (content == null) return '';
    if (typeof content === 'string') {
        try {
            const parsedContent = JSON.parse(content);
            const nestedOutput = extractLightMemoOutput(parsedContent);
            return nestedOutput || content;
        } catch (e) {
            return content;
        }
    }
    if (Array.isArray(content)) {
        return content
            .map(item => {
                if (typeof item === 'string') return item;
                if (item && typeof item.text === 'string') return item.text;
                return extractLightMemoOutput(item);
            })
            .filter(Boolean)
            .join('\n');
    }
    if (typeof content === 'object') {
        return extractLightMemoOutput(content);
    }
    return String(content);
}

function processSemanticSearchResults(output, query) {
    const resultByMemo = new Map();
    const normalizedOutput = String(output || '').replace(/\r\n?/g, '\n');
    const sections = normalizedOutput.split(/(?=^---\s*\(来源\s*[:：])/gm);

    sections.forEach(section => {
        const sourceMatch = section.match(
            /^---\s*\(来源\s*[:：]\s*(.+?)(?:[,，]\s*相关(?:性)?\s*[:：]|\)\s*$)/m
        );
        const pathMatch = section.match(/^\s*\[路径\s*[:：]\s*(.+?)\]\s*$/m);
        if (!pathMatch) return;

        const pathInfo = parseSemanticMemoPath(pathMatch[1]);
        if (!pathInfo.fileName) return;

        const sourceFolder = sourceMatch ? sourceMatch[1].trim() : '';
        const folderName = sourceFolder || pathInfo.parentFolder;
        if (!folderName || folderName === 'MusicDiary' || hiddenFolders.has(folderName)) {
            return;
        }

        const contentLines = [];
        for (const rawLine of section.split('\n')) {
            const line = rawLine.trim();
            if (!line) continue;
            if (/^---\s*\(来源\s*[:：]/.test(line)) continue;
            if (/^\[路径\s*[:：]/.test(line)) continue;
            if (/^\[(?:TagMemo|RiverMemo)\b/i.test(line)) continue;
            if (/^Tag\s*[：:]/i.test(line)) continue;
            if (/^\[---/.test(line) || /^---+$/.test(line)) continue;

            contentLines.push(line);
            if (contentLines.join(' ').length >= 150) break;
        }

        const memoKey = `${folderName}:::${pathInfo.fileName}`;
        const preview = contentLines.join(' ').substring(0, 150);
        const existing = resultByMemo.get(memoKey);

        if (!existing || preview.length > existing.preview.length) {
            resultByMemo.set(memoKey, {
                name: pathInfo.fileName,
                folderName,
                preview: preview || existing?.preview || '语义匹配片段...',
                lastModified: Date.now(),
                path: pathInfo.normalizedPath
            });
        }
    });

    const results = Array.from(resultByMemo.values());
    allMemos = results;
    currentFolderNameEl.textContent = `语义级全局检索: ${query}`;

    if (results.length === 0) {
        memoGridEl.innerHTML = '<div style="padding: 20px; color: var(--text-secondary);">语义搜索返回了内容，但未识别到可打开的日记路径</div>';
        return;
    }

    renderMemos(results);
}

function parseSemanticMemoPath(rawPath) {
    let normalizedPath = String(rawPath || '').trim();
    normalizedPath = normalizedPath
        .replace(/^file:(?:\/\/\/|\/\/)?/i, '')
        .replace(/[?#].*$/, '');

    try {
        normalizedPath = decodeURIComponent(normalizedPath);
    } catch (error) {
        console.warn('[Memo] Semantic result contains an invalid encoded path:', rawPath);
    }

    normalizedPath = normalizedPath
        .replace(/\\/g, '/')
        .replace(/\/+/g, '/')
        .replace(/^\/(?=[A-Za-z]:\/)/, '')
        .replace(/\/$/, '');

    const parts = normalizedPath.split('/').filter(Boolean);
    const fileName = parts.pop() || '';
    const parentFolder = parts.pop() || '';

    return { normalizedPath, fileName, parentFolder };
}

async function handleBatchDelete() {
    if (selectedMemos.size === 0) return;
    const confirmed = await customConfirm(`确定要批量删除选中的 ${selectedMemos.size} 项日记吗？\n此操作不可撤销！`, '批量删除确认');
    if (!confirmed) return;

    try {
        const notesToDelete = Array.from(selectedMemos).map(memoId => {
            const [folder, file] = memoId.split(':::');
            return { folder, file };
        });

        await apiFetch('/delete-batch', {
            method: 'POST',
            body: JSON.stringify({ notesToDelete })
        });

        selectedMemos.clear();
        document.getElementById('cancel-batch-btn').click();
        await refreshMemoList();
    } catch (error) {
        alert('批量删除失败: ' + error.message);
    }
}

async function handleBatchMove(e) {
    const targetFolder = e.target.value;
    if (!targetFolder || selectedMemos.size === 0) return;

    const confirmed = await customConfirm(`确定要将选中的 ${selectedMemos.size} 项日记移动到 "${targetFolder}" 吗？`, '批量移动确认');
    if (!confirmed) {
        e.target.value = '';
        return;
    }

    try {
        const sourceNotes = Array.from(selectedMemos).map(memoId => {
            const [folder, file] = memoId.split(':::');
            return { folder, file };
        });

        await apiFetch('/move', {
            method: 'POST',
            body: JSON.stringify({ sourceNotes, targetFolder })
        });

        selectedMemos.clear();
        document.getElementById('cancel-batch-btn').click();
        await refreshMemoList();
        await loadFolders();
    } catch (error) {
        alert('批量移动失败: ' + error.message);
    } finally {
        e.target.value = '';
    }
}

async function handleHideFolder(folderName) {
    const confirmed = await customConfirm(`确定要隐藏文件夹 "${folderName}" 吗？\n隐藏后将不会在列表中显示，也不会被检索到。`, '隐藏文件夹');
    if (!confirmed) return;

    hiddenFolders.add(folderName);
    await saveMemoConfig();

    if (currentFolder === folderName) {
        currentFolder = '';
        memoGridEl.innerHTML = '';
        currentFolderNameEl.textContent = '请选择文件夹';
    }
    await loadFolders();
}

async function saveMemoConfig() {
    try {
        await api.saveMemoConfig({
            hiddenFolders: Array.from(hiddenFolders),
            collapsedCategories: Array.from(collapsedCategories),
            folderOrder: folderOrder
        });
    } catch (error) {
        console.error('保存记忆中心配置失败:', error);
    }
}

function openHiddenFoldersModal() {
    const modal = document.getElementById('hidden-folders-modal');
    const listEl = document.getElementById('hidden-folders-list');
    listEl.innerHTML = '';

    if (hiddenFolders.size === 0) {
        listEl.innerHTML = '<div style="padding: 24px; text-align: center; color: var(--text-secondary);">暂无隐藏的文件夹</div>';
    } else {
        hiddenFolders.forEach(folder => {
            const item = document.createElement('div');
            item.className = 'folder-item';
            item.style.justifyContent = 'space-between';
            item.innerHTML = `
                <div style="display: flex; align-items: center; gap: 10px; min-width: 0;">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="width: 17px; height: 17px; flex-shrink: 0;"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
                    <span>${escapeHtml(folder)}</span>
                </div>
                <button class="glass-btn sm">取消隐藏</button>
            `;
            item.querySelector('button').onclick = async () => {
                hiddenFolders.delete(folder);
                await saveMemoConfig();
                openHiddenFoldersModal();
                await loadFolders();
            };
            listEl.appendChild(item);
        });
    }

    modal.style.display = 'flex';
}

async function refreshMemoList() {
    if (memoStartupBlocked) return;
    const term = searchInput.value.trim();
    if (term) {
        await searchMemos(term);
    } else if (currentFolder) {
        await loadMemos(currentFolder);
    }
}

// ========== 自定义弹窗函数 ==========
function customConfirm(message, title = '确认操作') {
    return new Promise((resolve) => {
        const modal = document.getElementById('custom-confirm-modal');
        const titleEl = document.getElementById('confirm-title');
        const messageEl = document.getElementById('confirm-message');
        const okBtn = document.getElementById('confirm-ok-btn');
        const cancelBtn = document.getElementById('confirm-cancel-btn');

        titleEl.textContent = title;
        messageEl.textContent = message;
        modal.style.display = 'flex';

        const handleOk = () => {
            modal.style.display = 'none';
            cleanup();
            resolve(true);
        };

        const handleCancel = () => {
            modal.style.display = 'none';
            cleanup();
            resolve(false);
        };

        const cleanup = () => {
            okBtn.removeEventListener('click', handleOk);
            cancelBtn.removeEventListener('click', handleCancel);
            modal.removeEventListener('click', handleModalClick);
        };

        const handleModalClick = (e) => {
            if (e.target === modal) handleCancel();
        };

        okBtn.addEventListener('click', handleOk);
        cancelBtn.addEventListener('click', handleCancel);
        modal.addEventListener('click', handleModalClick);
    });
}

function customAlert(message, title = '提示') {
    return new Promise((resolve) => {
        const modal = document.getElementById('custom-alert-modal');
        const titleEl = document.getElementById('alert-title');
        const messageEl = document.getElementById('alert-message');
        const okBtn = document.getElementById('alert-ok-btn');

        titleEl.textContent = title;
        messageEl.textContent = message;
        modal.style.display = 'flex';

        const handleOk = () => {
            modal.style.display = 'none';
            cleanup();
            resolve();
        };

        const cleanup = () => {
            okBtn.removeEventListener('click', handleOk);
            modal.removeEventListener('click', handleModalClick);
        };

        const handleModalClick = (e) => {
            if (e.target === modal) handleOk();
        };

        okBtn.addEventListener('click', handleOk);
        modal.addEventListener('click', handleModalClick);
    });
}

// ========== 工具函数 ==========
function parseStructuredMemoName(fileName) {
    if (typeof fileName !== 'string') return null;

    const extMatch = fileName.match(/\.([^.]+)$/);
    const formatFromExt = extMatch?.[1] || '';
    const withoutExt = fileName.replace(/\.[^.]+$/, '');

    const match = withoutExt.match(/^(\d{4})[-_](\d{2})[-_](\d{2})[-_](\d{2})[-_](\d{2})[-_](\d{2})[-_]+(.+)$/);
    if (!match) return null;

    const [, year, month, day, hour, minute, second, rawRest] = match;
    const date = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
    if (
        Number.isNaN(date.getTime()) ||
        date.getFullYear() !== Number(year) ||
        date.getMonth() !== Number(month) - 1 ||
        date.getDate() !== Number(day) ||
        date.getHours() !== Number(hour) ||
        date.getMinutes() !== Number(minute) ||
        date.getSeconds() !== Number(second)
    ) {
        return null;
    }

    let rawTitle = rawRest;
    let format = formatFromExt;

    const titleTailMatch = rawRest.match(/^(.+)[-_]([A-Za-z0-9]{2,8})$/);
    if (titleTailMatch && !formatFromExt) {
        rawTitle = titleTailMatch[1];
        format = titleTailMatch[2];
    }

    if (!format) return null;

    const title = rawTitle.replace(/[-_]+/g, ' ').trim();
    if (!title) return null;

    return {
        format: format.toUpperCase(),
        title,
        readableTime: `${year}-${month}-${day} ${hour}:${minute}`
    };
}

function escapeHtml(str) {
    if (typeof str !== 'string') return str;
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function debounce(func, wait) {
    let timeout;
    return function(...args) {
        clearTimeout(timeout);
        timeout = setTimeout(() => func.apply(this, args), wait);
    };
}
