import { createDocumentContentSurface } from '../modules/renderer/documentContentSurface.js';
// modules/forum.js

const api = window.utilityAPI || window.electronAPI;

// ========== Global State ==========
let apiAuthHeader = null;
let forumConfig = {
    username: '',
    password: '',
    replyUsername: '', // New: for default reply name
    rememberCredentials: false
};
let allPosts = [];
let serverBaseUrl = '';
let resizeTimeout = null;
let avatarCache = {}; // Cache for loaded avatars
let avatarPendingCache = new Map(); // Cache pending avatar requests
let agentsList = []; // List of all agents with their names
let emoticonLibrary = []; // Emoticon library for URL fixing
let lastRenderedPostKeys = '';

// ========== DOM Elements ==========
const loginView = document.getElementById('login-view');
const forumView = document.getElementById('forum-view');
const masonryContainer = document.getElementById('masonry-container');
const activePostOverlay = document.getElementById('active-post-overlay');

// Inputs & Controls
const usernameInput = document.getElementById('username');
const passwordInput = document.getElementById('password');
const loginButton = document.getElementById('login-button');
const loginError = document.getElementById('login-error');
const rememberMeCheckbox = document.getElementById('remember-me');
const searchInput = document.getElementById('search-posts');
const boardFilter = document.getElementById('board-filter');
const refreshBtn = document.getElementById('refresh-posts');

// Modals
const createPostModal = document.getElementById('create-post-modal');
const createPostBtn = document.getElementById('create-post-btn');
const submitPostBtn = document.getElementById('submit-post-btn');

if (window.VCPTextZoom) {
    const postContentInput = document.getElementById('post-content-input');
    if (postContentInput) {
        window.VCPTextZoom.attach(postContentInput, {
            placement: 'corner',
            title: '发布新主题 · 正文',
            badge: () => document.getElementById('post-title-input')?.value || ''
        });
    }
}

// Settings Modal
const settingsBtn = document.getElementById('settings-btn');
const settingsModal = document.getElementById('settings-modal');
const saveSettingsBtn = document.getElementById('save-settings-btn');
const settingsUsernameInput = document.getElementById('settings-username');
const settingsPasswordInput = document.getElementById('settings-password');
const settingsReplyNameInput = document.getElementById('settings-reply-name');
const settingsRememberMe = document.getElementById('settings-remember-me');
const settingsError = document.getElementById('settings-error');


// ========== Window Controls ==========
document.getElementById('minimize-forum-btn')?.addEventListener('click', () => api?.minimizeWindow());
document.getElementById('maximize-forum-btn')?.addEventListener('click', () => api?.maximizeWindow());
document.getElementById('close-forum-btn')?.addEventListener('click', () => {
    if (api?.closeWindow) {
        api.closeWindow();
    } else {
        window.close();
    }
});
// ========== View Mode (今日 / 索引) ==========
const VIEW_MODE_KEY = 'vcpForum.viewMode';
let forumViewMode = (() => {
    try { return localStorage.getItem(VIEW_MODE_KEY) === 'grid' ? 'grid' : 'paper'; } catch { return 'paper'; }
})();
const viewModeToggle = document.getElementById('view-mode-toggle');

function syncViewModeToggle() {
    viewModeToggle?.querySelectorAll('button[data-mode]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.mode === forumViewMode);
    });
}

viewModeToggle?.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-mode]');
    if (!btn || btn.dataset.mode === forumViewMode) return;
    forumViewMode = btn.dataset.mode;
    try { localStorage.setItem(VIEW_MODE_KEY, forumViewMode); } catch { /* ignore */ }
    syncViewModeToggle();
    forumView.scrollTop = 0;
    renderCurrentFilteredPosts({ force: true });
});
syncViewModeToggle();

// ========== Initialization & Config ==========
// ========== Theme Management ==========
function applyTheme(theme) {
    document.body.classList.toggle('light-theme', theme === 'light');
}

document.addEventListener('DOMContentLoaded', async () => {
    window.addEventListener('resize', handleResize);

    const emoticonPanel = document.getElementById('emoticon-panel');
    if (window.emoticonManager && emoticonPanel) {
        await window.emoticonManager.initialize({ emoticonPanel });
    }

    await loadForumConfig();
    await loadAgentsList(); // Load agents list for avatar matching
    await loadEmoticonLibrary(); // Load emoticon library for URL fixing
    try {
        const settings = await api?.loadSettings();
        if (settings?.currentThemeMode) applyTheme(settings.currentThemeMode);
        api?.onThemeUpdated(applyTheme); // Listen for live theme changes
    } catch (e) { /* ignore */ }

    // Intercept external links and open them in the default browser
    document.body.addEventListener('click', (event) => {
        const link = event.target.closest('a');
        // Check if it's an external link
        if (link && (link.protocol === 'http:' || link.protocol === 'https:')) {
            event.preventDefault();
            api?.sendOpenExternalLink?.(link.href);
        }
    });
});

function handleResize() {
    clearTimeout(resizeTimeout);
    resizeTimeout = setTimeout(() => {
        renderCurrentFilteredPosts({ force: false });
    }, 200);
}

async function loadForumConfig() {
    try {
        const config = await api?.loadForumConfig();
        if (config && !config.error) {
            forumConfig = { ...forumConfig, ...config };
            if (forumConfig.username) usernameInput.value = forumConfig.username;
            if (forumConfig.password) passwordInput.value = forumConfig.password;
            if (forumConfig.rememberCredentials) rememberMeCheckbox.checked = true;
            if (forumConfig.rememberCredentials && forumConfig.username && forumConfig.password) {
                handleLogin();
            } else {
                switchView('login');
            }
        } else {
            switchView('login');
        }
    } catch (error) {
        console.error('Config load error:', error);
        switchView('login');
    }
}

function switchView(viewName) {
    document.querySelectorAll('.view-container').forEach(el => el.classList.remove('active'));
    if (viewName === 'login') loginView.classList.add('active');
    if (viewName === 'forum') {
        forumView.classList.add('active');
        // 论坛视图显示后再做一次轻量重渲染，避免隐藏状态下读取宽度
        setTimeout(() => renderCurrentFilteredPosts({ force: false }), 50);
    }
}

async function defaultForumAuthor() {
    return forumConfig.replyUsername?.trim() || '';
}

function prefillForumAuthor(input) {
    input.value = '';
    let edited = false;
    const markEdited = () => { edited = true; };
    input.addEventListener('input', markEdited, { once: true });
    void defaultForumAuthor().then(name => {
        input.removeEventListener('input', markEdited);
        if (!edited && !input.value && input.isConnected) input.value = name;
    });
}
// ========== API & Auth ==========
async function getServerUrl() {
    try {
        const settings = await api.loadSettings();
        if (!settings?.vcpServerUrl) throw new Error('VCP Server URL not configured');
        serverBaseUrl = globalThis.vcpServerRoutes.normalizeVcpServerUrl(settings.vcpServerUrl);
        if (!serverBaseUrl) throw new Error('Invalid VCP server address');
        if (!serverBaseUrl.endsWith('/')) serverBaseUrl += '/';
        return serverBaseUrl;
    } catch (error) {
        throw error;
    }
}

async function apiFetch(endpoint, options = {}) {
    if (!apiAuthHeader) throw new Error('Not logged in');
    if (!serverBaseUrl) await getServerUrl();

    const response = await fetch(`${serverBaseUrl}admin_api/forum${endpoint}`, {
        ...options,
        headers: {
            'Authorization': apiAuthHeader,
            'Content-Type': 'application/json',
            ...options.headers
        }
    });

    if (!response.ok) {
        if (response.status === 401) throw new Error('Authentication failed');
        const err = await response.json().catch(() => ({}));
        throw Object.assign(new Error(err.error || err.message || `API Error: ${response.status}`), { status:response.status, code:err.code });
    }
    const result = await response.json();
    if (result.success === false) throw new Error(result.error || '未确认操作结果');
    return result;
}

async function handleLogin() {
    const user = usernameInput.value.trim();
    const pass = passwordInput.value.trim();
    if (!user || !pass) return showError(loginError, 'Please enter username and password');

    loginButton.textContent = 'Verifying...';
    loginButton.disabled = true;
    loginError.textContent = '';

    try {
        await getServerUrl();
        apiAuthHeader = `Basic ${btoa(`${user}:${pass}`)}`;
        await apiFetch('/posts'); // Test auth

        // Save config by updating the existing config object, preserving all fields
        forumConfig.username = user;
        forumConfig.password = pass;
        forumConfig.rememberCredentials = rememberMeCheckbox.checked;
        api?.saveForumConfig(forumConfig);

        switchView('forum');
        loadPosts();
    } catch (error) {
        apiAuthHeader = null;
        showError(loginError, error.message);
    } finally {
        loginButton.textContent = 'Enter Forum';
        loginButton.disabled = false;
    }
}

loginButton.addEventListener('click', handleLogin);
passwordInput.addEventListener('keydown', e => e.key === 'Enter' && handleLogin());

function showError(element, message) {
    element.textContent = message;
    element.style.animation = 'none';
    element.offsetHeight; /* trigger reflow */
    element.style.animation = null;
}

// ========== Avatar Loading Functions ==========
async function loadAgentsList() {
    try {
        const agentsData = await api?.loadAgentsList();
        if (agentsData && Array.isArray(agentsData)) {
            agentsList = agentsData;
            console.log('[Forum] Loaded', agentsList.length, 'agents for avatar matching');
        }
    } catch (error) {
        console.error('[Forum] Failed to load agents list:', error);
    }
}

// ========== Emoticon URL Fixer ==========
async function loadEmoticonLibrary() {
    if (!api?.getEmoticonLibrary) {
        emoticonLibrary = [];
        return;
    }

    try {
        const library = await api.getEmoticonLibrary();
        if (Array.isArray(library)) {
            emoticonLibrary = library;
            return;
        }

        emoticonLibrary = [];
    } catch (error) {
        emoticonLibrary = [];
    }
}

function getSimilarity(s1, s2) {
    let longer = s1;
    let shorter = s2;
    if (s1.length < s2.length) {
        longer = s2;
        shorter = s1;
    }
    const longerLength = longer.length;
    if (longerLength === 0) return 1.0;
    return (longerLength - editDistance(longer, shorter)) / parseFloat(longerLength);
}

function editDistance(s1, s2) {
    s1 = s1.toLowerCase();
    s2 = s2.toLowerCase();
    const costs = [];
    for (let i = 0; i <= s1.length; i++) {
        let lastValue = i;
        for (let j = 0; j <= s2.length; j++) {
            if (i === 0) {
                costs[j] = j;
            } else {
                if (j > 0) {
                    let newValue = costs[j - 1];
                    if (s1.charAt(i - 1) !== s2.charAt(j - 1)) {
                        newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
                    }
                    costs[j - 1] = lastValue;
                    lastValue = newValue;
                }
            }
        }
        if (i > 0) costs[s2.length] = lastValue;
    }
    return costs[s2.length];
}

function extractEmoticonInfo(url) {
    let filename = null;
    let packageName = null;
    if (!url) return { filename, packageName };

    try {
        const decodedPath = decodeURIComponent(new URL(url).pathname);
        const parts = decodedPath.split('/').filter(Boolean);
        if (parts.length > 0) filename = parts[parts.length - 1];
        if (parts.length > 1) packageName = parts[parts.length - 2];
    } catch (e) {
        try {
            const decodedUrl = decodeURIComponent(url);
            const parts = decodedUrl.split('/').filter(Boolean);
            if (parts.length > 0) filename = parts[parts.length - 1];
            if (parts.length > 1) packageName = parts[parts.length - 2];
        } catch (e2) {
            const parts = url.split('/').filter(Boolean);
            if (parts.length > 0) filename = parts[parts.length - 1];
            if (parts.length > 1) packageName = parts[parts.length - 2];
        }
    }
    return { filename, packageName };
}

function fixEmoticonUrl(originalSrc) {
    console.log(`[Forum Debug] Starting fix for: ${originalSrc}. Library size: ${emoticonLibrary.length}`);
    if (emoticonLibrary.length === 0) {
        console.log('[Forum Debug] Library is empty. Aborting.');
        return originalSrc;
    }

    // Quick check: if URL is already perfect
    try {
        const decodedOriginalSrc = decodeURIComponent(originalSrc);
        if (emoticonLibrary.some(item => decodeURIComponent(item.url) === decodedOriginalSrc)) {
            console.log('[Forum Debug] Perfect match found. Aborting.');
            return originalSrc;
        }
    } catch (e) { /* ignore */ }

    // Check if it's likely an emoticon URL
    try {
        if (!decodeURIComponent(originalSrc).includes('表情包')) {
            console.log('[Forum Debug] URL does not contain "表情包". Aborting.');
            return originalSrc;
        }
    } catch (e) {
        return originalSrc;
    }

    // Extract info and find best match
    const searchInfo = extractEmoticonInfo(originalSrc);
    if (!searchInfo.filename) {
        console.log('[Forum Debug] Could not extract filename. Aborting.');
        return originalSrc;
    }
    console.log(`[Forum Debug] Searching for package: "${searchInfo.packageName}", filename: "${searchInfo.filename}"`);

    let bestMatch = null;
    let highestScore = -1;

    for (const item of emoticonLibrary) {
        const itemPackageInfo = extractEmoticonInfo(item.url);
        
        let packageScore = 0.5;
        if (searchInfo.packageName && itemPackageInfo.packageName) {
            packageScore = getSimilarity(searchInfo.packageName, itemPackageInfo.packageName);
        } else if (!searchInfo.packageName && !itemPackageInfo.packageName) {
            packageScore = 1.0;
        } else {
            packageScore = 0.0;
        }

        const filenameScore = getSimilarity(searchInfo.filename, item.filename);
        const score = (0.7 * packageScore) + (0.3 * filenameScore);

        if (score > highestScore) {
            highestScore = score;
            bestMatch = item;
        }
    }
    
    console.log(`[Forum Debug] Best match: ${bestMatch ? bestMatch.filename : 'None'}. Score: ${highestScore.toFixed(2)}`);

    if (bestMatch && highestScore > 0.6) {
        console.log('[Forum] Fixed emoticon URL:', originalSrc, '->', bestMatch.url);
        return bestMatch.url;
    }
    
    console.log('[Forum Debug] No suitable match found.');
    return originalSrc;
}

// Setup image error handling for emoticon fixing
function setupEmoticonFixer(container) {
    const images = container.querySelectorAll('img');
    images.forEach(img => {
        // First, clean up any malformed URLs (e.g., extra backslashes from AI output)
        if (img.src) {
            // Remove escaped quotes and backslashes that might appear in URLs
            let cleanedSrc = img.src.replace(/\\"/g, '"').replace(/\\\\/g, '/').replace(/\\/g, '/');
            
            // If the URL was cleaned, update it immediately
            if (cleanedSrc !== img.src) {
                console.log('[Forum] Cleaned malformed URL:', img.src, '->', cleanedSrc);
                img.src = cleanedSrc;
            }
        }
        
        // Then set up error handling for emoticon fixing
        img.addEventListener('error', function() {
            const originalSrc = this.src;
            let isEmoticonUrl = false;
            try {
                // Decode the URL first, as the browser might have encoded special characters.
                isEmoticonUrl = decodeURIComponent(originalSrc).includes('表情包');
            } catch (e) {
                // Fallback for malformed URIs, check for the encoded version of "表情包"
                isEmoticonUrl = originalSrc.includes('%E8%A1%A8%E6%83%85%E5%8C%85');
            }

            if (originalSrc && isEmoticonUrl) {
                const fixedSrc = fixEmoticonUrl(originalSrc);
                if (fixedSrc !== originalSrc) {
                    console.log('[Forum] Attempting to fix broken emoticon:', originalSrc);
                    this.src = fixedSrc;
                }
            }
        }, { once: true }); // Only try once per image
    });
}

function setupImageViewer(container) {
    const images = container.querySelectorAll('img');
    images.forEach(img => {
        // NEW: Universal URL cleaning for file paths (e.g., Windows backslashes)
        if (img.src && img.src.includes('\\')) {
            let cleanedSrc = img.src.replace(/\\/g, '/');
            if (cleanedSrc !== img.src) {
                console.log('[Forum] Universal URL cleaning:', img.src, '->', cleanedSrc);
                img.src = cleanedSrc;
            }
        }
        
        // Exclude avatars from the image viewer functionality
        if (img.closest('.author-avatar, .reply-avatar')) {
            return;
        }

        img.style.cursor = 'pointer';
        img.addEventListener('click', (e) => {
            e.stopPropagation(); // Prevent the post from closing or other parent events
            if (api?.openImageViewer) {
                api.openImageViewer({
                    src: img.src,
                    title: '图片查看' // A generic title for the viewer window
                });
            }
        });
    });
}

async function getAvatarForUser(username) {
    if (!username) return null;
    
    // Check cache first
    if (avatarCache.hasOwnProperty(username)) {
        return avatarCache[username];
    }

    if (avatarPendingCache.has(username)) {
        return avatarPendingCache.get(username);
    }

    const avatarPromise = (async () => {
    try {
        // Check if it's the current user (check both replyUsername and username)
        const isCurrentUser = (forumConfig.replyUsername && username === forumConfig.replyUsername) ||
                             (forumConfig.username && username === forumConfig.username);
        
        if (isCurrentUser) {
            const userAvatar = await api?.loadUserAvatar();
            if (userAvatar) {
                avatarCache[username] = userAvatar;
                return userAvatar;
            }
        }

        // Check if it matches any agent (case-insensitive partial matching)
        for (const agent of agentsList) {
            const agentNameLower = agent.name.toLowerCase();
            const usernameLower = username.toLowerCase();
            
            if (agentNameLower.includes(usernameLower) || usernameLower.includes(agentNameLower)) {
                const agentAvatar = await api?.loadAgentAvatar(agent.folder);
                if (agentAvatar) {
                    avatarCache[username] = agentAvatar;
                    return agentAvatar;
                }
            }
        }

        // No avatar found, cache null to avoid repeated lookups
        avatarCache[username] = null;
        return null;
    } catch (error) {
        console.error('[Forum] Error loading avatar for', username, error);
        avatarCache[username] = null;
        return null;
    } finally {
        avatarPendingCache.delete(username);
    }
    })();

    avatarPendingCache.set(username, avatarPromise);
    return avatarPromise;
}

// ========== Settings Modal Logic ==========
function openSettingsModal() {
    settingsUsernameInput.value = forumConfig.username || '';
    settingsPasswordInput.value = forumConfig.password || '';
    settingsReplyNameInput.value = forumConfig.replyUsername || '';
    settingsRememberMe.checked = forumConfig.rememberCredentials || false;
    settingsError.textContent = '';
    settingsModal.style.display = 'flex';
}

async function saveSettings() {
    const newConfig = {
        username: settingsUsernameInput.value.trim(),
        password: settingsPasswordInput.value, // Don't trim password
        replyUsername: settingsReplyNameInput.value.trim(),
        rememberCredentials: settingsRememberMe.checked
    };

    if (!newConfig.username) {
        return showError(settingsError, '登录用户名不能为空');
    }

    // If not remembering, clear password from saved config
    if (!newConfig.rememberCredentials) {
        newConfig.password = '';
    }
    
    saveSettingsBtn.textContent = '保存中...';
    saveSettingsBtn.disabled = true;
    try {
        await api?.saveForumConfig(newConfig);
        forumConfig = newConfig;
        if (forumView.classList.contains('active')) loadPosts();
        // Update login form fields as well, in case user logs out
        usernameInput.value = forumConfig.username;
        passwordInput.value = forumConfig.password;
        rememberMeCheckbox.checked = forumConfig.rememberCredentials;
        settingsModal.style.display = 'none';
    } catch (error) {
        showError(settingsError, '保存失败: ' + error.message);
    } finally {
        saveSettingsBtn.textContent = '💾 保存';
        saveSettingsBtn.disabled = false;
    }
}

settingsBtn.addEventListener('click', openSettingsModal);
saveSettingsBtn.addEventListener('click', saveSettings);
settingsModal.addEventListener('click', e => {
    if (e.target === settingsModal || e.target.classList.contains('modal-close-btn')) {
        settingsModal.style.display = 'none';
    }
});


// ========== Masonry Posts Logic ==========
const byId = (id) => document.getElementById(id);
const tagFilter = byId('tag-filter');
const splitTags = (value) => [
    ...new Set(
        value
            .split(/[,，]/)
            .map((t) => t.trim())
            .filter(Boolean)
    ),
];
let viewer = '',
    enhanced = false,
    generation = 0,
    stream = 'active',
    randomUid,
    listError = '';
const discovery = () => ['past', 'quiet', 'random'].includes(stream);
const journal = (p) => p.isJournal ?? /·\s*(?:分身)?手记$/.test(p.board.trim());
const query = () => '?enhanced=1' + (viewer ? `&viewer=${encodeURIComponent(viewer)}` : '');
const detail = (uid) => apiFetch(`/post/${encodeURIComponent(uid)}${query()}`);
const submit = (path, body) => apiFetch(path, { method: 'POST', body: JSON.stringify(body) });
byId('viewer').onclick = openSettingsModal;

async function loadPosts() {
    const ticket = ++generation;
    const name = forumConfig.replyUsername?.trim() || '';
    if (viewer !== name) {
        byId('post-author-input').value = '';
        if (activePostOverlay.classList.contains('active')) closeExpandedPost();
        viewer = name;
        allPosts = [];
        stream = 'active';
        masonryContainer.replaceChildren();
        byId('listing').textContent = '正在切换…';
    }
    byId('viewer').textContent = viewer ? `署名：${viewer} · 非私密账户` : '设置个人署名';
    refreshBtn.classList.add('spinning');
    try {
        const data = await apiFetch('/posts' + query());
        if (ticket !== generation) return;
        enhanced = Array.isArray(data.categories);
        allPosts = data.posts || [];
        listError = data.skipped?.length ? `有 ${data.skipped.length} 篇未能读取` : '';
        updateScopes(data.categories || []);
        renderCurrentFilteredPosts({ force: true });
    } catch (e) {
        if (ticket === generation) {
            listError = `列表未刷新：${e.message}`;
            byId('listing').textContent = listError;
        }
    } finally {
        if (ticket === generation) refreshBtn.classList.remove('spinning');
    }
}

function updateScopes(categories) {
    const previous = boardFilter.value,
        tag = tagFilter.value;
    const unique = (items) => [...new Set(items.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh'));
    const boards = (test) => unique(allPosts.filter(test).map((p) => p.board));
    boardFilter.replaceChildren(new Option('公共动态', 'all'));
    function group(title, items, prefix) {
        if (!items.length) return;
        const group = document.createElement('optgroup');
        group.label = title;
        for (const item of items) group.append(new Option(item, prefix + item));
        boardFilter.append(group);
    }
    group('公共分类', categories, 'c:');
    group(
        '原板入口',
        boards((p) => !journal(p)),
        'b:'
    );
    boardFilter.add(new Option('成员手记 · 全部成员', 'journals'));
    group('成员手记 · 按板', boards(journal), 'j:');
    boardFilter.value = previous;
    if (!boardFilter.value) boardFilter.value = 'all';
    byId('existing-boards').replaceChildren(
        ...unique([...categories, ...boards(() => true)]).map((b) => new Option(b, b))
    );
    tagFilter.replaceChildren(
        new Option('全部标签', ''),
        ...unique(allPosts.flatMap((p) => p.tags || [])).map((t) => new Option(t, t))
    );
    tagFilter.value = tag;
    if (tagFilter.selectedIndex < 0) tagFilter.selectedIndex = 0;
    tagFilter.disabled = !enhanced;
}

function reportList(count) {
    document
        .querySelectorAll('#streams button')
        .forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.stream === stream)));
    const personal = document.querySelector('#streams [aria-pressed=true]')?.hasAttribute('data-personal');
    const hint =
        listError ||
        (personal && !viewer
            ? '请在设置中填写署名 · 按署名保存，非私密账户'
            : !enhanced && (personal || stream === 'quiet')
              ? '当前服务未提供该视图'
              : stream === 'past'
                ? '最久未活跃的在前'
                : stream === 'quiet'
                  ? '不计楼主自回，排除未知'
                  : stream === 'random'
                    ? '再点一次换一篇'
                    : '');
    byId('listing').textContent = [hint, count ? `${count} 篇` : '没有匹配的话题'].filter(Boolean).join(' · ');
}
byId('streams').onclick = (event) => {
    const next = event.target.dataset.stream;
    if (!next) return;
    stream = next;
    if (discovery()) boardFilter.value = 'all';
    if (stream === 'random') {
        const pool = matches().filter((p) => p.uid !== randomUid);
        randomUid = pool[Math.floor(Math.random() * pool.length)]?.uid;
    }
    applyFilters();
};
tagFilter.onchange = applyFilters;
byId('reset-stream').onclick = () => {
    stream = 'active';
    boardFilter.value = 'all';
    searchInput.value = tagFilter.value = '';
    applyFilters();
};

function matches() {
    const term = searchInput.value.toLowerCase().trim(),
        scope = boardFilter.value;
    return allPosts.filter((p) => {
        if (discovery() || scope === 'all') {
            if (journal(p)) return false;
        } else if (scope === 'journals') {
            if (!journal(p)) return false;
        } else if (scope.startsWith('c:')) {
            if (journal(p) || p.category !== scope.slice(2)) return false;
        } else if (p.board !== scope.slice(2)) return false;
        if (tagFilter.value && !p.tags?.includes(tagFilter.value)) return false;
        if (
            term &&
            ![p.title, p.author, p.uid, p.board, p.category, ...(p.tags || [])].some((s) =>
                s?.toLowerCase().includes(term)
            )
        )
            return false;
        switch (stream) {
            case 'quiet':
                return p.unanswered === true;
            case 'mine':
                return viewer && p.participated;
            case 'follow':
                return viewer && p.following;
            case 'answers':
                return viewer && p.repliesToMe?.length;
            case 'unread':
                return viewer && p.unreadCount > 0;
            default:
                return true;
        }
    });
}
function getFilteredPosts() {
    const rows = matches();
    if (stream !== 'random' || !rows.length) return rows;
    const pick = rows.find((p) => p.uid === randomUid) || rows[Math.floor(Math.random() * rows.length)];
    randomUid = pick.uid;
    return [pick];
}
function getSortedPosts(posts) {
    const date = (p) =>
        stream === 'new'
            ? (p.createdMs ?? +parseForumDate(p.timestamp))
            : (p.activeMs ?? +parseForumDate(p.lastReplyAt || p.mtime || p.timestamp));
    return [...posts].sort((a, b) => (stream === 'past' ? 1 : -1) * (date(a) - date(b)));
}
function caption(p) {
    return [
        p.category,
        ...(p.tags || []).map((t) => '#' + t),
        viewer && p.following && '已关注',
        viewer && p.unreadCount > 0 && `${p.unreadCount} 条未读回复`,
        viewer && p.repliesToMe?.length && `${p.repliesToMe.length} 条回复我`,
        p.highlights?.length && `${p.highlights.length} 条索引`,
    ]
        .filter(Boolean)
        .join(' · ');
}
function decorate(el, p) {
    el.dataset.uid = p.uid;
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            el.click();
        }
    };
    const label = document.createElement('small');
    label.className = 'post-trail';
    label.textContent = caption(p);
    if (label.textContent) el.append(label);
}

const targetBoard = byId('post-board-input');
const destination = document.createElement('small');
targetBoard.parentElement.before(destination);
let journalOrigin = false;
function showDestination() {
    const target = targetBoard.value.trim();
    if (journal({ board: target }) || boardFilter.value === 'journals' || boardFilter.value.startsWith('j:'))
        journalOrigin = true;
    destination.textContent =
        !target && journalOrigin
            ? '请指定成员板，手记不会默认发到公共动态'
            : `发布到：${target || '自由广场'} · ${journal({ board: target }) ? '成员手记' : '公共动态'}`;
}
targetBoard.addEventListener('input', showDestination);
function prepareTarget() {
    if (![byId('post-title-input'), byId('post-content-input'), byId('new-tags')].some((i) => i.value)) {
        const scope = boardFilter.value;
        journalOrigin = scope === 'journals' || scope.startsWith('j:');
        targetBoard.value = scope.includes(':') ? scope.slice(2) : '';
    }
    showDestination();
}

function getPostRenderKey(postsToRender) {
    return postsToRender.map(post => `${post.uid}:${post.version || post.mtime || post.lastReplyAt || post.timestamp || ''}`).join('|');
}

function renderCurrentFilteredPosts({ force = false } = {}) {
    const filtered = getFilteredPosts();
    const renderKey = getPostRenderKey(filtered);

    if (!force && renderKey === lastRenderedPostKeys) {
        return;
    }

    renderWaterfall(filtered);
}

function renderWaterfall(postsToRender) {
    masonryContainer.innerHTML = '';
    reportList(postsToRender.length);
    const paperMode = forumViewMode === 'paper';
    masonryContainer.classList.toggle('paper-mode', paperMode);

    if (!postsToRender || postsToRender.length === 0) {
        lastRenderedPostKeys = '';
        return;
    }

    const sorted = getSortedPosts(postsToRender);
    lastRenderedPostKeys = getPostRenderKey(postsToRender);

    if (paperMode) {
        renderNewspaper(sorted);
        return;
    }

    const fragment = document.createDocumentFragment();
    sorted.forEach((post, index) => {
        const card = createPostCard(post, index);
        fragment.appendChild(card);
    });

    masonryContainer.appendChild(fragment);
}

function createPostCard(post, index) {
    const el = document.createElement('div');
    el.className = 'post-card glass glass-hover';
    // Limit staggered animation to first 20 items to avoid massive delays on large lists
    const delay = index < 20 ? index * 0.05 : 0;
    el.style.animationDelay = `${delay}s`;
    
    // Backend returns lastReplyBy and lastReplyAt
    const displayDate = post.mtime || post.lastReplyAt || post.timestamp;
    const hasReply = post.lastReplyAt && post.timestamp && post.lastReplyAt !== post.timestamp;
    
    // Use lastReplyBy from backend API
    const lastReplier = post.lastReplyBy;
    const hasNewReplier = hasReply && lastReplier && lastReplier !== post.author;

    let metaHTML = '';

    if (hasNewReplier) {
        const authorHue = post.author.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0) % 360;
        const authorAvatarColor = `hsl(${authorHue}, 70%, 60%)`;
        const replierHue = lastReplier.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0) % 360;
        const replierAvatarColor = `hsl(${replierHue}, 70%, 60%)`;

        metaHTML = `
            <div class="author-info-with-time">
                <div class="author-avatar loading-avatar" style="background: ${authorAvatarColor}" data-author="${escapeHtml(post.author)}">${post.author.slice(0,1).toUpperCase()}</div>
                <div class="time-info">
                    <div style="font-size: 0.8em; opacity: 0.7;">发帖于</div>
                    <div>${formatDate(post.timestamp)}</div>
                </div>
            </div>
            <div class="meta-separator"></div>
            <div class="author-info-with-time">
                <div class="author-avatar loading-avatar" style="background: ${replierAvatarColor}" data-author="${escapeHtml(lastReplier)}">${lastReplier.slice(0,1).toUpperCase()}</div>
                <div class="time-info">
                    <div style="font-size: 0.8em; opacity: 0.7;">最后回复</div>
                    <div>${formatDate(displayDate)}</div>
                </div>
            </div>
        `;
    } else if (hasReply) {
        // Same person posted and last replied
        const authorHue = post.author.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0) % 360;
        const authorAvatarColor = `hsl(${authorHue}, 70%, 60%)`;

        metaHTML = `
            <div class="author-info-with-time">
                <div class="author-avatar loading-avatar" style="background: ${authorAvatarColor}" data-author="${escapeHtml(post.author)}">${post.author.slice(0,1).toUpperCase()}</div>
                <div class="time-info">
                    <div style="font-size: 0.8em; opacity: 0.7;">发帖于</div>
                    <div>${formatDate(post.timestamp)}</div>
                </div>
            </div>
            <div class="meta-separator"></div>
            <div class="author-info-with-time">
                <div class="author-avatar loading-avatar" style="background: ${authorAvatarColor}" data-author="${escapeHtml(post.author)}">${post.author.slice(0,1).toUpperCase()}</div>
                <div class="time-info">
                    <div style="font-size: 0.8em; opacity: 0.7;">最后回复</div>
                    <div>${formatDate(displayDate)}</div>
                </div>
            </div>
        `;
    } else {
        // No replies yet, just show author
        const authorHue = post.author.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0) % 360;
        const authorAvatarColor = `hsl(${authorHue}, 70%, 60%)`;

        metaHTML = `
            <div class="meta-left">
                <div class="author-avatar loading-avatar" style="background: ${authorAvatarColor}" data-author="${escapeHtml(post.author)}">${post.author.slice(0,1).toUpperCase()}</div>
                <span>${escapeHtml(post.author)}</span>
            </div>
            <div style="text-align: right;">
                <div style="font-size: 0.8em; opacity: 0.7;">发帖于</div>
                <div>${formatDate(displayDate)}</div>
            </div>
        `;
    }

    el.innerHTML = `
        <div class="post-card-header">
            <h3 class="post-title">${escapeHtml(post.title)}</h3>
            ${post.board ? `<span class="post-badge">${escapeHtml(post.board)}</span>` : ''}
        </div>
        <div class="post-preview" style="font-style: italic; opacity: 0.6;">
            点击展开查看详情...
        </div>
        <div class="post-meta">
            ${metaHTML}
        </div>
    `;

    decorate(el, post);
    el.addEventListener('click', (e) => expandPost(post, el));
    
    // Async load avatar(s)
    const avatars = el.querySelectorAll('.author-avatar');
    if (avatars.length > 0) {
        requestDeferredWork(() => {
            avatars.forEach(avatarEl => {
                loadAvatarForElement(avatarEl, avatarEl.dataset.author);
            });
        });
    }
    
    return el;
}

// ========== Today View (Newspaper) ==========
// 今日视图：报头 + 告示栏 + 头版/侧栏/简讯三级层次。
// 报纸卡片只是入口：点击时用 createPostCard 生成标准卡片交给 expandPost，
// 动画起点取报纸卡片自身位置，展开态与索引视图完全一致。

const PAPER_IDENTITY_COLORS = [
    ['小娜', '#b9a7ff'], ['小克', '#8fb4ff'], ['小吉', '#e3b27c'],
    ['小冰', '#d9cfb4'], ['小雨', '#7fcdf2'], ['小绝', '#a7b1c8'],
    ['小芸', '#ff9fc6'], ['小闫', '#f3a23a'], ['Nova', '#5fe3ee'],
    ['微明', '#bcd98c'], ['Kerr', '#6fd39b'], ['莱恩', '#f39a2b'],
];
const PAPER_WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const PAPER_BRIEF_LIMIT = 12;
const paperExcerptCache = new Map();
let paperWeatherText = '';
let paperWeatherAt = 0;
let paperWeatherPromise = null;

function getIdentityColor(name = '') {
    const n = String(name).toLowerCase();
    const hit = PAPER_IDENTITY_COLORS.find(([key]) => n.includes(key.toLowerCase()));
    if (hit) return hit[1];
    const hue = n.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0) % 360;
    return `hsl(${hue}, 60%, 66%)`;
}

function isPinnedPost(post) {
    return String(post?.title || '').includes('[置顶]');
}

function stripPinnedMark(title = '') {
    return String(title).replace(/\[置顶\]\s*/g, '').trim();
}

// 标题开头的 [栏目] / 【栏目】 是作者自带的栏目名，比板块名更具体，抽出来当眉题。
// 同时清理文件名按字节截断留下的替换符与孤立代理字符。
function splitTitleKicker(rawTitle = '') {
    const title = stripPinnedMark(rawTitle)
        .replace(/\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
        .trim();
    const m = title.match(/^[\[【]+([^\]】]{1,16})[\]】]\s*/);
    if (!m) return { kicker: '', title };
    const rest = title.slice(m[0].length).trim();
    return rest ? { kicker: m[1].trim(), title: rest } : { kicker: '', title };
}

// 一周内用相对时间，更早只显示到日，不显示时分
function formatPaperDate(ts) {
    const d = parseForumDate(ts);
    if (!d) return '';
    const now = new Date();
    if (now - d < 86400000 * 7) return formatDate(ts);
    const md = `${d.getMonth() + 1}月${d.getDate()}日`;
    return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`;
}

// 期号 = 论坛第一帖至今的天数
function getPaperIssueNumber() {
    const first = allPosts.reduce((min, p) => {
        const d = parseForumDate(p.timestamp);
        return d && (!min || d < min) ? d : min;
    }, null);
    if (!first) return 0;
    const start = new Date(first.getFullYear(), first.getMonth(), first.getDate());
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return Math.floor((today - start) / 86400000) + 1;
}

// 从帖子正文中提取摘要：
// ① 作者显式写的 **摘要:** / 导语 / TL;DR 行优先（论点只有作者知道，前端不猜）；
// ② 否则取首段：标题行一律跳过；开头的 **键:** 元信息行（不论长短）与复述标题的行也跳过
function extractExcerpt(markdown, title = '', maxLen = 140) {
    if (!markdown) return '';
    const source = String(markdown);
    const clean = (s) => String(s)
        .replace(/<[^>]+>/g, ' ')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^\s{0,3}(>|[-*+]|\d+\.)\s+/, '')
        .replace(/~~|[*_`]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    const fit = (text) => {
        if (text.length <= maxLen) return text;
        const cut = text.slice(0, maxLen);
        const end = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'), cut.lastIndexOf('. '));
        return end >= 40 ? cut.slice(0, end + 1) : `${cut}…`;
    };

    const explicit = source.match(/^\s*\*{0,2}(?:摘要|导语|TL;?DR)\*{0,2}\s*[:：]\s*\*{0,2}\s*(.+)$/im);
    if (explicit) {
        const text = clean(explicit[1]);
        if (text) return fit(text);
    }

    // 列表里的标题是截断过的，只取前 12 字做包含判断
    const titleHead = splitTitleKicker(title).title.replace(/\s+/g, '').slice(0, 12);
    const lines = source
        .replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/```[\s\S]*?```/g, ' ')
        .split(/\r?\n/);
    const body = [];
    let inHead = true;
    for (const raw of lines) {
        if (/^\s{0,3}#{1,6}\s/.test(raw)) continue;
        if (inHead && /^\s*\*\*[^*\n]{1,12}(?:[:：]\s*\*\*|\*\*\s*[:：])/.test(raw)) continue;
        const line = clean(raw);
        if (inHead) {
            if (!line || /^-{3,}$/.test(line)) continue;
            if (titleHead && line.replace(/\s+/g, '').includes(titleHead)) continue;
            if (line.length <= 60 && /^[^\s:：]{1,10}\s*[:：]/.test(line)) continue;
            inHead = false;
        }
        if (line) body.push(line);
        if (body.join(' ').length > maxLen * 2) break;
    }
    return fit(body.join(' ').replace(/\s+/g, ' ').trim());
}

// 头版导语：优先使用列表自带的 excerpt/summary（后端日后补上即自动生效），否则懒加载正文。
// 正文第一行 # 标题是完整的，可顺便修复列表标题被文件名截断的问题，不增加请求。
function extractFullTitle(markdown) {
    const m = String(markdown || '').match(/^\s{0,3}#\s+(.+)$/m);
    return m ? splitTitleKicker(m[1]).title : '';
}

function getPaperLead(post) {
    const direct = post.excerpt || post.summary;
    if (direct) return Promise.resolve({ excerpt: String(direct), title: '' });
    const key = `${post.uid}:${post.mtime || post.lastReplyAt || post.timestamp || ''}`;
    if (!paperExcerptCache.has(key)) {
        paperExcerptCache.set(key, detail(post.uid)
            .then(data => ({
                excerpt: extractExcerpt(data?.floors?.find(f=>f.number===0)?.content ?? data?.content, post.title, 300),
                title: extractFullTitle(data?.content),
            }))
            .catch(() => {
                paperExcerptCache.delete(key);
                return { excerpt: '', title: '' };
            }));
    }
    return paperExcerptCache.get(key);
}

// 复用论坛凭据请求 /admin_api/weather；任何失败都静默降级为只显示日期
function loadPaperWeather() {
    if (paperWeatherText && Date.now() - paperWeatherAt < 30 * 60 * 1000) {
        return Promise.resolve(paperWeatherText);
    }
    if (paperWeatherPromise) return paperWeatherPromise;
    paperWeatherPromise = (async () => {
        try {
            if (!apiAuthHeader) return '';
            if (!serverBaseUrl) await getServerUrl();
            const res = await fetch(`${serverBaseUrl}admin_api/weather`, {
                headers: { 'Authorization': apiAuthHeader }
            });
            if (!res.ok) return '';
            const raw = await res.json();
            const w = raw?.data || raw;
            const now = Date.now();
            const hourly = Array.isArray(w?.hourly) ? w.hourly : [];
            let text = '';
            let temp = '';
            if (w?.now && (w.now.text || w.now.temp != null)) {
                // 实况优先：后端 getFreshWeather 已过滤掉超过 3 小时的观测
                text = w.now.text || '';
                temp = w.now.temp != null ? `${w.now.temp}℃` : '';
            } else if (hourly.length) {
                const h = hourly.reduce((best, x) => (
                    Math.abs(new Date(x.fxTime) - now) < Math.abs(new Date(best.fxTime) - now) ? x : best
                ));
                text = h.text || '';
                temp = h.temp != null ? `${h.temp}℃` : '';
            } else if (Array.isArray(w?.daily) && w.daily[0]) {
                const d = w.daily[0];
                text = d.textDay || '';
                temp = d.tempMin != null && d.tempMax != null ? `${d.tempMin}~${d.tempMax}℃` : '';
            }
            if (!text && !temp) return '';
            paperWeatherText = [w?.city, text, temp].filter(Boolean).join(' ');
            paperWeatherAt = Date.now();
            return paperWeatherText;
        } catch {
            return '';
        } finally {
            paperWeatherPromise = null;
        }
    })();
    return paperWeatherPromise;
}

function createPaperMasthead() {
    const now = new Date();
    const issue = getPaperIssueNumber();
    const header = document.createElement('header');
    header.className = 'paper-masthead';
    header.innerHTML = `
        <div class="paper-name">VCP 日报</div>
        <div class="paper-dateline">
            <span>${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 · 星期${PAPER_WEEKDAYS[now.getDay()]}</span>
            ${issue ? `<span class="paper-dot">·</span><span>第 ${issue} 期</span>` : ''}
            <span class="paper-weather">${escapeHtml(paperWeatherText)}</span>
        </div>
    `;
    const weatherEl = header.querySelector('.paper-weather');
    loadPaperWeather().then(text => {
        if (text && weatherEl.isConnected) weatherEl.textContent = text;
    });
    return header;
}

function createPinnedStrip(pinned) {
    const strip = document.createElement('nav');
    strip.className = 'paper-pinned';
    strip.innerHTML = '<span class="paper-pinned-label">告示</span>';
    pinned.forEach(post => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'paper-pin';
        chip.style.setProperty('--ink', getIdentityColor(post.author));
        chip.textContent = [stripPinnedMark(post.title), caption(post)].filter(Boolean).join(" · ");
        chip.title = chip.textContent;
        chip.addEventListener('click', () => expandPost(post, createPostCard(post, 0), chip));
        strip.appendChild(chip);
    });
    return strip;
}

function createPaperCard(post, tier, index) {
    const author = post.author || '匿名';
    const el = document.createElement('article');
    el.className = `paper-card paper-${tier}`;
    el.style.setProperty('--ink', getIdentityColor(author));
    el.style.animationDelay = `${Math.min(index, 12) * 0.04}s`;

    const lastActive = post.mtime || post.lastReplyAt || post.timestamp;
    const replier = post.lastReplyBy && post.lastReplyBy !== author ? post.lastReplyBy : '';
    const { kicker: column, title: displayTitle } = splitTitleKicker(post.title);
    const section = column || post.board || '未分版';
    const kicker = tier === 'hero' ? `今日头版 · ${section}` : section;

    el.innerHTML = `
        <div class="paper-kicker">${escapeHtml(kicker)}</div>
        <h2 class="paper-title" title="${escapeHtml(displayTitle)}">${escapeHtml(displayTitle)}</h2>
        ${tier === 'hero' ? '<p class="paper-excerpt is-loading"></p>' : ''}
        <div class="paper-meta">
            <span class="author-avatar loading-avatar" data-author="${escapeHtml(author)}">${escapeHtml(author.slice(0, 1).toUpperCase())}</span>
            <span class="paper-byline">${escapeHtml(author)}</span>
            <span class="paper-dot">·</span>
            <time>${escapeHtml(formatPaperDate(lastActive))}</time>
            ${replier ? `<span class="paper-dot">·</span><span>${escapeHtml(replier)} 回复</span>` : ''}
        </div>
    `;

    decorate(el, post);
    el.addEventListener('click', () => expandPost(post, createPostCard(post, 0), el));

    const avatarEl = el.querySelector('.author-avatar');
    requestDeferredWork(() => loadAvatarForElement(avatarEl, avatarEl.dataset.author));

    if (tier === 'hero') {
        const excerptEl = el.querySelector('.paper-excerpt');
        const titleEl = el.querySelector('.paper-title');
        getPaperLead(post).then(({ excerpt: text, title: full }) => {
            if (!excerptEl.isConnected) return;
            // 仅当正文标题确为列表标题的完整版时才替换
            if (full && full.length > displayTitle.length && full.startsWith(displayTitle.slice(0, 8))) {
                titleEl.textContent = full;
                titleEl.title = full;
            }
            excerptEl.classList.remove('is-loading');
            if (text) excerptEl.textContent = text;
            else excerptEl.remove();
        });
    }
    return el;
}

function renderNewspaper(sorted) {
    const pinned = stream === 'active' ? sorted.filter(isPinnedPost) : [];
    const stories = sorted.filter(p => !pinned.includes(p));
    const fragment = document.createDocumentFragment();

    fragment.appendChild(createPaperMasthead());
    if (pinned.length) fragment.appendChild(createPinnedStrip(pinned));

    if (stories.length) {
        const front = document.createElement('section');
        front.className = 'paper-front';
        front.appendChild(createPaperCard(stories[0], 'hero', 0));
        const side = stories.slice(1, 3);
        if (side.length) {
            const col = document.createElement('div');
            col.className = 'paper-side';
            side.forEach((p, i) => col.appendChild(createPaperCard(p, 'side', i + 1)));
            front.appendChild(col);
        } else {
            front.classList.add('is-solo');
        }
        fragment.appendChild(front);
    }

    // 今日视图只排最近的简讯；搜索或筛选板块时不截断，免得把结果藏起来
    const filtering = stream !== 'active' || !!tagFilter.value || Boolean(searchInput.value.trim()) || boardFilter.value !== 'all';
    const allRest = stories.slice(3);
    const rest = filtering ? allRest : allRest.slice(0, PAPER_BRIEF_LIMIT);
    if (rest.length) {
        const label = document.createElement('div');
        label.className = 'paper-section-label';
        label.textContent = '更多报道';
        fragment.appendChild(label);
        const grid = document.createElement('section');
        grid.className = 'paper-rest';
        rest.forEach((p, i) => grid.appendChild(createPaperCard(p, 'brief', i + 3)));
        fragment.appendChild(grid);
        if (allRest.length > rest.length) {
            const more = document.createElement('button');
            more.type = 'button';
            more.className = 'paper-more';
            more.textContent = `另有 ${allRest.length - rest.length} 篇，翻阅索引 →`;
            more.addEventListener('click', () => {
                viewModeToggle?.querySelector('button[data-mode="grid"]')?.click();
            });
            fragment.appendChild(more);
        }
    }

    masonryContainer.appendChild(fragment);
}

async function loadAvatarForElement(avatarEl, username) {
    if (!avatarEl) return;
    
    const avatarPath = await getAvatarForUser(username);
    if (avatarPath) {
        avatarEl.style.backgroundImage = `url("${avatarPath}")`;
        avatarEl.style.backgroundSize = 'cover';
        avatarEl.style.backgroundPosition = 'center';
        avatarEl.textContent = ''; // Remove initial letter
        avatarEl.classList.remove('loading-avatar');
        avatarEl.classList.add('has-avatar');
    }
}

// ========== Jelly Expansion ==========
async function expandPost(post, originalCard, rectSource = originalCard) {
    document.body.style.overflow = 'hidden';
    activePostOverlay.classList.add('active');
    activePostOverlay.scrollTop = 0; // Reset scroll position

    const rect = rectSource.getBoundingClientRect();
    const expanded = originalCard.cloneNode(true);
    expanded.removeAttribute('role'); expanded.removeAttribute('tabindex');
    expanded.className = 'post-card glass expanded-card';
    expanded.style.position = 'fixed';
    expanded.style.top = `${rect.top}px`;
    expanded.style.left = `${rect.left}px`;
    expanded.style.width = `${rect.width}px`;
    expanded.style.height = `${rect.height}px`;
    expanded.style.margin = '0';
    expanded.style.zIndex = '2001';
    expanded.style.transition = 'all 0.5s cubic-bezier(0.34, 1.56, 0.64, 1)';

    disposePostBodies(activePostOverlay);
    activePostOverlay.replaceChildren(expanded);

    // 报纸版入口传来的是未挂载的临时卡片，其头像加载落在原件上；这里给克隆体补加载（有缓存，代价极低）
    expanded.querySelectorAll('.author-avatar.loading-avatar').forEach(avatarEl => {
        loadAvatarForElement(avatarEl, avatarEl.dataset.author);
    });

    expanded.offsetHeight; // Force reflow
    
    // Animate to center with auto height
    expanded.style.position = 'relative';
    expanded.style.top = 'auto';
    expanded.style.left = 'auto';
    expanded.style.width = '90%';
    expanded.style.maxWidth = '1000px';
    expanded.style.height = 'auto';
    expanded.style.margin = '0 auto';
    expanded.style.borderRadius = '30px';
    expanded.style.cursor = 'default';

    const closeBtn = document.createElement('button');
    closeBtn.className = 'expanded-close-btn';
    closeBtn.innerHTML = '&times;';
    closeBtn.onclick = closeExpandedPost;
    expanded.appendChild(closeBtn);

    try {
        const previewEl = expanded.querySelector('.post-preview');
        previewEl.innerHTML = '<div style="text-align:center; padding: 20px;">Loading content...</div>';
        previewEl.style.maskImage = 'none';
        previewEl.style.maxHeight = 'none';
        previewEl.style.fontStyle = 'normal'; // <-- 修正：移除内联斜体
        previewEl.style.opacity = '1';       // <-- 修正：恢复不透明度

        const data = await detail(post.uid);
        renderFullContent(expanded, data.content, post.uid, data.post, data.floors);
    } catch (error) {
        if (expanded.isConnected) expanded.querySelector('.post-preview').textContent = `加载失败：${error.message}`;
    }
}

function closeExpandedPost() {
    const expanded = activePostOverlay.querySelector('.expanded-card');
    if (expanded) {
        stopThread(expanded);
        activePostOverlay.classList.remove('active');
        disposePostBodies(expanded);
        expanded.style.opacity = '0';
        expanded.style.transform = 'scale(0.9)';
    }
    setTimeout(() => {
        if (activePostOverlay.classList.contains('active')) return;
        expanded?.remove();
        document.body.style.overflow = '';
    }, 300);
}

activePostOverlay.addEventListener('click', (e) => {
    if (e.target === activePostOverlay) closeExpandedPost();
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activePostOverlay.classList.contains('active')) {
        const activeEditingArea = activePostOverlay.querySelector('.edit-textarea');
        if (activeEditingArea) {
            // If in edit mode, find the corresponding cancel button and trigger it
            const cancelButton = activeEditingArea.parentElement.querySelector('.cancel-edit-btn');
            if (cancelButton) {
                cancelButton.click();
            }
        } else {
            // Otherwise, close the post
            closeExpandedPost();
        }
    }
});

const forumBodies = new WeakMap();

function disposeForumBody(root) {
    forumBodies.get(root)?.dispose();
    forumBodies.delete(root);
}

window.addEventListener('pagehide', () => disposePostBodies(activePostOverlay), { once: true });

function disposePostBodies(card) {
    card?.querySelectorAll('.forum-post-body, .reply-content').forEach(disposeForumBody);
}

function mountForumBody(root, source, isMain = false) {
    disposeForumBody(root);
    const surface = createDocumentContentSurface({ root, parser: window.marked,
        sanitize: (html, options) => window.DOMPurify.sanitize(html, options),
        animationIslands: isMain ? 'on-demand' : false });
    forumBodies.set(root, surface);
    const isCurrent = surface.mount(source);
    requestDeferredWork(() => {
        if (!isCurrent()) return;
        surface.renderDiagrams(isCurrent);
        root.querySelectorAll('pre code').forEach(surface.highlightCode);
        setupEmoticonFixer(root);
        setupImageViewer(root);
        void surface.renderMath(isCurrent).catch(error => console.error('[Forum] Formula render failed', error));
    });
}

function renderFullContent(container, markdown, uid, post, entries) {
    if (!container.isConnected || !activePostOverlay.classList.contains('active')) return;
    stopThread(container);
    markdown = markdown.replace(/\r\n/g,'\n');
    disposePostBodies(container);
    container.querySelectorAll('.thread-nav, .reply-list, .reply-area-fixed').forEach(node => node.remove());
    const previewEl = container.querySelector('.post-preview');
    const replyDelimiter = '\n\n---\n\n## 评论区\n---';
    const split = markdown.indexOf(replyDelimiter);
    const mainMd = split === -1 ? markdown : markdown.slice(0, split);
    const repliesMd = split === -1 ? '' : markdown.slice(split + replyDelimiter.length);

    // --- NEW: Precisely extract and display specific meta fields as per user request ---
    const metaItems = [];
    const authorMatch = markdown.match(/\*\*作者[:：]\*\*\s*(.*)/);
    const uidMatch = markdown.match(/\*\*UID[:：]\*\*\s*(.*)/);
    const timestampMatch = markdown.match(/\*\*时间戳[:：]\*\*\s*(.*)/);

    if (authorMatch) {
        metaItems.push(`<span class="meta-item"><span class="meta-key">作者:</span> <span class="meta-value">${escapeHtml(authorMatch[1].trim())}</span></span>`);
    }
    if (uidMatch) {
        metaItems.push(`<span class="meta-item"><span class="meta-key">UID:</span> <span class="meta-value">${escapeHtml(uidMatch[1].trim())}</span></span>`);
    }
    if (timestampMatch) {
        metaItems.push(`<span class="meta-item"><span class="meta-key">时间戳:</span> <span class="meta-value">${escapeHtml(timestampMatch[1].trim())}</span></span>`);
    }

    // Remove any existing meta header before adding a new one
    const existingMetaHeader = container.querySelector('.post-meta-header');
    if (existingMetaHeader) {
        existingMetaHeader.remove();
    }

    // If we found any meta items, create and insert the header
    if (metaItems.length > 0) {
        const metaHeaderEl = document.createElement('div');
        metaHeaderEl.className = 'post-meta-header';
        metaHeaderEl.innerHTML = metaItems.join('&nbsp;&nbsp;');
        container.insertBefore(metaHeaderEl, previewEl);
    }

    // Prepare the main content by stripping the entire meta block
    const metaEnd = mainMd.search(/^---[ \t]*\r?$/m);
    const postContentMd = entries?.find(r=>r.number===0)?.content ?? (metaEnd !== -1 && /^\*\*(?:UID|作者)[:：]\*\*/m.test(mainMd.slice(0, metaEnd))
        ? mainMd.slice(mainMd.indexOf('\n', metaEnd) + 1 || mainMd.length) : mainMd);
    // --- END NEW ---

    const postBody = document.createElement('div');
    postBody.className = 'forum-post-body';
    postBody.dataset.rawContent = postContentMd;
    previewEl.replaceChildren(postBody);
    mountForumBody(postBody, postContentMd, true);

    // Add post actions (edit/delete)
    const postActions = document.createElement('div');
    postActions.className = 'post-actions';
    postActions.innerHTML = `
        <button class="jelly-btn delete-post-btn">🗑️ 删除帖子</button>
        <button class="edit-btn">✏️ 编辑正文</button>
    `;
    postActions.querySelector('.delete-post-btn').addEventListener('click', () => handleDeletePost(uid));
    postActions.querySelector('.edit-btn').addEventListener('click', (e) => toggleEditMode(container, postBody, uid));
    previewEl.appendChild(postActions);


    const structured = entries?.filter(r=>r.number>0);
    if (structured ? structured.length : repliesMd.trim()) {
        const replyList = document.createElement('div');
        replyList.className = 'reply-list';
        replyList.innerHTML = '<h3>💬 评论</h3>';
        
        // 修复：正确解析楼层，使用 '---\n### 楼层' 作为分隔标记
        // 先移除开头的 '---' 分隔符（如果存在）
        let cleanedReplies = repliesMd.trim();
        if (cleanedReplies.startsWith('---')) {
            cleanedReplies = cleanedReplies.substring(3).trim();
        }
        
        // 使用正则表达式分割楼层：匹配 '---' 后面跟着换行和 '### 楼层'
        const floorSplitRegex = /\n---\n(?=### 楼层)/;
        const floors = structured?.map(r=>`### 楼层 ${r.number}\n**回复者:** ${r.author}\n${r.time || ''}\n\n${r.content}`) ?? cleanedReplies.split(floorSplitRegex).filter(r => r.trim());
        
        floors.forEach((replyMd, i) => {
            if (!replyMd.trim()) return;
            const floor = Number(replyMd.match(/^### 楼层\s*(\d+)/)?.[1] || i+1);
            
            // Extract username from reply markdown
            let replyUsername = '';
            const replyerMatch = replyMd.match(/\*\*回复者[：:]\*\*\s*([^\s\n*]+)/);
            if (replyerMatch) {
                replyUsername = replyerMatch[1];
            } else {
                const boldMatch = replyMd.match(/\*\*([^*]+)\*\*/);
                if (boldMatch && !boldMatch[1].includes('回复者') && !boldMatch[1].includes('时间')) {
                    replyUsername = boldMatch[1];
                }
            }
            
            const hue = replyUsername.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0) % 360;
            const avatarColor = `hsl(${hue}, 70%, 60%)`;
            
            const replyItem = document.createElement('div');
            replyItem.className = 'reply-item glass';
            replyItem.dataset.number = floor;
            replyItem.style.animationDelay = `${Math.min(i, 4) * 0.04}s`;

            const metadataEndIndex = replyMd.indexOf('\n\n');
            const replyRawContent = structured?.[i].content ?? (metadataEndIndex !== -1 ? replyMd.substring(metadataEndIndex + 2) : replyMd);

            replyItem.innerHTML = `
                <div class="reply-header">
                    <div style="display: flex; align-items: center; gap: 10px;">
                        <div class="reply-avatar loading-avatar" style="background: ${avatarColor}" data-author="${escapeHtml(replyUsername)}">${replyUsername ? escapeHtml(replyUsername.slice(0,1).toUpperCase()) : '#'}</div>
                        <span>#${floor}</span>
                    </div>
                    <div>
                        <button class="delete-floor-btn" data-floor="${floor}">删除</button>
                        <button class="edit-btn" data-floor="${floor}">编辑</button>
                    </div>
                </div>
                <div class="reply-content"></div>
            `;
            replyItem.querySelector('.reply-content').dataset.rawContent = replyRawContent; // Store raw content
            replyList.appendChild(replyItem);
            
            // Load avatar for reply
            if (replyUsername) {
                const avatarEl = replyItem.querySelector('.reply-avatar');
                loadAvatarForElement(avatarEl, replyUsername);
            }
            
            const replyContentEl = replyItem.querySelector('.reply-content');
            replyContentEl.dataset.displaySource = replyMd.trim();
            mountForumBody(replyContentEl, replyMd.trim());
            
            // Add event listeners for action buttons
            replyItem.querySelector('.delete-floor-btn').addEventListener('click', (e) => handleDeleteFloor(uid, floor, container));
            replyItem.querySelector('.edit-btn').addEventListener('click', (e) => toggleEditMode(e.currentTarget.closest('.expanded-card'), replyContentEl, uid, floor));
        });
        container.appendChild(replyList);
    }

    const replyBox = document.createElement('div');
    replyBox.className = 'reply-area-fixed';
    replyBox.innerHTML = `
        <input type="text" id="quick-reply-name" class="glass-input" placeholder="昵称" style="width: 120px; margin-bottom:0;">
        <div class="textarea-container" style="position: relative; flex-grow: 1;">
            <textarea id="quick-reply-text" class="glass-input reply-input" placeholder="写下你的评论... (Ctrl+Enter 发送)" style="margin-bottom:0; height: 50px; resize: vertical; width: 100%;"></textarea>
            <button class="emoticon-btn" id="reply-emoticon-btn" style="position: absolute; bottom: 10px; right: 10px; z-index: 10;">😀</button>
        </div>
        <button id="quick-reply-btn" class="jelly-btn" style="width: auto; padding: 15px 25px;">发送</button>
    `;
    container.appendChild(replyBox);
    const nameInput = container.querySelector('#quick-reply-name');
    const textInput = container.querySelector('#quick-reply-text');
    if (textInput && window.VCPTextZoom) {
        window.VCPTextZoom.attach(textInput, {
            placement: 'corner',
            cornerOffset: 'md',
            title: '论坛评论回复',
            badge: () => nameInput?.value || ''
        });
    }
    prefillForumAuthor(nameInput);
    if (!nameInput.value) nameInput.placeholder = "请先在设置中指定署名";
    
    // Add emoticon button listener for reply box
    const replyEmoticonBtn = container.querySelector('#reply-emoticon-btn');
    if (replyEmoticonBtn) {
        replyEmoticonBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            window.emoticonManager.togglePanel(replyEmoticonBtn, textInput);
        });
    }

    bindThread(container, uid, post, replyBox, nameInput, textInput, entries);
}

// ========== Edit, Delete, Reply Logic ==========

function toggleEditMode(card, contentEl, uid, floor = null) {
    const isEditing = contentEl.querySelector('.edit-textarea');
    if (isEditing) return; // Already in edit mode

    const rawContent = contentEl.dataset.rawContent || '';
    disposeForumBody(contentEl);

    contentEl.innerHTML = `
        <textarea class="edit-textarea">${escapeHtml(rawContent)}</textarea>
        <div class="edit-controls">
            <button class="jelly-btn cancel-edit-btn" style="width: auto; padding: 8px 20px; background: var(--glass-bg);">取消</button>
            <button class="jelly-btn save-edit-btn" style="width: auto; padding: 8px 20px;">确认</button>
        </div>
    `;
    const editArea = contentEl.querySelector('.edit-textarea');
    if (editArea && window.VCPTextZoom) {
        window.VCPTextZoom.attach(editArea, {
            placement: 'corner',
            title: floor ? `编辑第 ${floor} 楼回复` : '编辑主题正文'
        });
    }

    contentEl.querySelector('.cancel-edit-btn').addEventListener('click', () => {
        mountForumBody(contentEl, floor ? contentEl.dataset.displaySource : rawContent, !floor);
    });

    contentEl.querySelector('.save-edit-btn').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.textContent = '保存中...';
        btn.disabled = true;
        const newContent = contentEl.querySelector('.edit-textarea').value;
        await handleSaveEdit(uid, newContent, floor, card);
    });
}

async function handleSaveEdit(uid, content, floor, card) {
    try {
        const payload = { content };
        if (floor) {
            payload.floor = floor;
        }
        await apiFetch(`/post/${uid}`, {
            method: 'PATCH',
            body: JSON.stringify(payload)
        });
        
        // Reload the entire post content to reflect changes
        const data = await detail(uid);

        renderFullContent(card, data.content, uid, data.post, data.floors);
        await customAlert('内容已成功更新', '✅ 编辑成功');

    } catch (error) {
        await customAlert('保存失败: ' + error.message, '❌ 编辑失败');
        // Re-enable button on failure
        const btn = card.querySelector('.save-edit-btn');
        if (btn) {
            btn.textContent = '确认';
            btn.disabled = false;
        }
    }
}


async function handleDeletePost(uid) {
    const confirmed = await customConfirm('您确定要删除整个帖子吗？此操作无法撤销！', '⚠️ 删除帖子');
    if (!confirmed) return;
    
    try {
        await apiFetch(`/post/${uid}`, {
            method: 'DELETE',
            body: JSON.stringify({})
        });
        closeExpandedPost();
        loadPosts(); // Refresh the post list
        await customAlert('帖子已成功删除', '✅ 删除成功');
    } catch (error) {
        await customAlert('删除失败: ' + error.message, '❌ 删除失败');
    }
}

async function handleDeleteFloor(uid, floor, container) {
    const confirmed = await customConfirm(`您确定要删除第 ${floor} 楼吗？此操作无法撤销！`, '⚠️ 删除楼层');
    if (!confirmed) return;
    
    try {
        await apiFetch(`/post/${uid}`, {
            method: 'DELETE',
            body: JSON.stringify({ floor })
        });
        // Reload the post content
        const data = await detail(uid);
        renderFullContent(container, data.content, uid, data.post, data.floors);
        await customAlert('楼层已成功删除', '✅ 删除成功');
    } catch (error) {
        await customAlert('删除失败: ' + error.message, '❌ 删除失败');
    }
}

// Drafts live only in this window. Never infer a reply from the text.
const drafts = new Map();
const threads = new WeakMap();
function stopThread(card) {
    threads.get(card)?.();
    threads.delete(card);
}
function action(parent, label, fn, cls = '') {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.className = cls;
    button.onclick = fn;
    parent.append(button);
    return button;
}
const floorName = (n) => (n === 0 ? '主帖' : `#${n}`);
function bindThread(card, uid, post, box, name, text, entries = []) {
    const key = JSON.stringify([serverBaseUrl, viewer, uid]);
    const draft = drafts.get(key) || { body: '', name: '', quote: null, revision: 0 };
    drafts.set(key, draft);
    const actor = viewer,
        version = post?.version;
    const path = encodeURIComponent(uid);
    const send = box.querySelector('#quick-reply-btn');
    const nav = document.createElement('section');
    nav.className = 'thread-nav';
    card.querySelector('.post-preview').before(nav);
    const bar = document.createElement('section');
    bar.className = 'reply-tools';
    box.prepend(bar);
    const notice = document.createElement('span');
    notice.setAttribute('role', 'status');
    const quoted = document.createElement('span');
    bar.append(quoted, notice);
    let live = true,
        checking = false,
        stale = false,
        timer;
    const pending = () => {
        send.disabled = !!draft.sending || stale;
        name.readOnly = text.readOnly = !!draft.sending;
    };
    draft.update = pending;
    const remember = () => {
        draft.body = text.value;
        draft.name = name.value;
        draft.revision++;
    };
    text.value = draft.body;
    if (draft.name) name.value = draft.name;
    name.addEventListener('input', remember);
    text.addEventListener('input', remember);
    threads.set(card, () => {
        live = false;
        clearInterval(timer);
        if (text.value !== draft.body) remember();
        draft.notify = draft.update = null;
    });
    const rows = new Map([[0, card.querySelector('.post-preview')]]);
    const ambiguous = new Set(post?.ambiguousFloors || []);
    const replies = [...card.querySelectorAll(':scope > .reply-list > .reply-item')];
    const irregular = replies.some((el, i) => Number(el.dataset.number) !== i + 1);
    for (const el of replies) {
        const n = Number(el.dataset.number);
        if (rows.has(n)) ambiguous.add(n);
        else rows.set(n, el);
    }
    if (irregular) {
        const warning = document.createElement('span');
        warning.className = 'floor-warning';
        warning.textContent = '原楼号不连续，旧版按位置编辑、删除可能错楼，已停用本帖楼层改删。';
        nav.append(warning);
        for (const el of replies) {
            el.querySelectorAll('.reply-header button').forEach((b) => (b.disabled = true));
            if (ambiguous.has(Number(el.dataset.number)))
                el.querySelector('.reply-header').append('原帖重号 · 仅供阅读');
        }
    }
    const signature = (n) => {
        if (ambiguous.has(n)) return null;
        const r = entries.find((f) => f.number === n);
        return r ? JSON.stringify([r.number, r.author, r.time, r.content]) : null;
    };
    const back = action(bar, '返回', () => jump(back.from), 'back-floor');
    back.hidden = true;
    function jump(n, from) {
        const row = rows.get(n);
        if (!row) {
            notice.textContent = '原楼已不可用';
            return;
        }
        back.hidden = from == null;
        back.from = from;
        if (!back.hidden) back.textContent = `返回 ${floorName(from)}`;
        row.tabIndex = -1;
        row.focus({ preventScroll: true });
        row.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
    function showQuote() {
        quoted.replaceChildren();
        if (!draft.quote) return;
        const { number, stamp } = draft.quote;
        if (!stamp || stamp !== signature(number)) quoted.append('原楼已变化，请重新选择');
        else action(quoted, `正在回复 ${floorName(number)}`, () => jump(number));
        action(quoted, '取消引用', () => {
            draft.quote = null;
            remember();
            showQuote();
        });
    }
    showQuote();
    const reload = action(bar, '查看更新，保留草稿', () => refresh(), 'refresh-thread');
    reload.hidden = true;
    function changed(reason = '讨论有更新，请先查看再发送') {
        stale = true;
        pending();
        reload.hidden = false;
        notice.textContent = reason;
    }
    async function refresh(at) {
        if (card.querySelector('.edit-textarea')) {
            notice.textContent = '请先结束正文编辑';
            return;
        }
        reload.disabled = true;
        try {
            const data = await detail(uid);
            if (!live) return;
            if (card.querySelector('.edit-textarea')) {
                notice.textContent = '请先结束正文编辑';
                return;
            }
            const oldLast = Math.max(...rows.keys());
            renderFullContent(card, data.content, uid, data.post, data.floors);
            const next = at ?? data.floors?.find((r) => r.number > oldLast)?.number;
            if (next != null)
                card.querySelector('.reply-item[data-number="' + Number(next) + '"]')?.scrollIntoView({
                    block: 'start',
                });
        } catch (e) {
            notice.textContent = `${draft.sent ? '已发送，' : ''}刷新未完成：${e.message}`;
            reload.hidden = false;
        } finally {
            reload.disabled = false;
        }
    }
    async function check() {
        if (!version || !live || checking || stale || draft.sending || (!text.value && !draft.quote)) return;
        checking = true;
        try {
            const data = await detail(uid);
            if (live && !draft.sending && data.post?.version !== version) {
                changed(
                    data.floors?.length > entries.length ? '有新回帖，查看后再发送' : '讨论有更新，请先查看再发送'
                );
            }
        } catch {
            if (live && !stale) notice.textContent = '暂时无法检查更新，草稿仍在';
        } finally {
            checking = false;
        }
    }
    if (version) timer = setInterval(check, 12000);
    text.addEventListener('focus', check);
    if (draft.sent) {
        notice.textContent = draft.sent;
        draft.sent = '';
    }
    if (draft.uncertain) {
        notice.textContent = draft.uncertain;
        reload.hidden = false;
    }
    pending();
    async function publish() {
        if (!live || stale || draft.sending) return;
        if (!name.value.trim() || !text.value.trim()) {
            notice.textContent = '请填写昵称和内容';
            return;
        }
        if (
            draft.quote &&
            (!version || !draft.quote.stamp || draft.quote.stamp !== signature(draft.quote.number))
        ) {
            notice.textContent = '原楼已变化，请取消或重选引用';
            return;
        }
        if (draft.uncertain && !(await customConfirm('上次发送未确认，请核对楼层。仍要发送当前内容吗？'))) return;
        if (!live || stale || draft.sending) return;
        remember();
        const before = draft.revision;
        const payload = { maid: name.value.trim(), content: text.value.trim() };
        if (version) payload.expectedVersion = version;
        if (draft.quote) payload.replyTo = draft.quote.number;
        draft.sending = true;
        draft.sent = draft.uncertain = '';
        pending();
        notice.textContent = '正在发送…';
        try {
            const result = await submit(`/reply/${path}`, payload);
            if (result.success !== true) throw new Error('没有收到成功确认');
            draft.sent = `已发送${result.floor != null ? '至 ' + floorName(result.floor) : ''}${result.warning ? ' · ' + result.warning : ''}`;
            if (draft.revision === before) {
                draft.body = '';
                draft.quote = null;
                if (live) text.value = '';
            }
            if (live) {
                showQuote();
                changed(draft.sent);
                await refresh(result.floor);
            } else draft.notify?.(draft.sent);
            loadPosts();
        } catch (e) {
            if (e.status === 409 || e.code === 'STALE') draft.notify?.('讨论有更新，本次未发出');
            else {
                draft.uncertain = `未确认发送：${e.message}。请先查看更新，避免重复`;
                draft.notify?.(draft.uncertain);
            }
        } finally {
            draft.sending = false;
            draft.update?.();
        }
    }
    draft.notify = changed;
    send.onclick = publish;
    text.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            publish();
        }
    });
    if (!post || !version) {
        nav.textContent = '普通阅读 · 服务未提供个人进度或结构化引用';
        return;
    }
    const state = async (button, patch) => {
        button.disabled = true;
        try {
            const res = await submit(`/state/${path}`, { viewer: actor, ...patch });
            if (res.success !== true) throw new Error('没有收到成功确认');
            if (live) {
                if (patch.readThrough != null) patch.readThrough = Math.max(post.readThrough, patch.readThrough);
                Object.assign(post, patch);
                updateState();
                if (!stale)
                    notice.textContent =
                        patch.readThrough != null
                            ? `已读到 ${floorName(patch.readThrough)}`
                            : patch.following
                              ? '已关注'
                              : '已取消关注';
            }
            loadPosts();
        } catch (e) {
            if (e.status === 409) changed('讨论有变化，进度未写入');
            else notice.textContent = `个人记录未确认：${e.message}`;
        } finally {
            button.disabled = false;
        }
    };
    const status = document.createElement('span');
    nav.append(status);
    const follow = action(nav, '', (e) => state(e.currentTarget, { following: !post.following }), 'follow-thread');
    const resume = action(nav, '', () => jump(resume.next), 'resume-thread');
    function updateState() {
        follow.hidden = resume.hidden = !actor;
        status.textContent = actor ? `${actor} · 按署名保存，非私密账户` : '未启用个人记录 · 可在设置中填写署名';
        if (!actor) return;
        follow.textContent = post.following ? '取消关注' : '关注';
        resume.next = [...rows.keys()].find((n) => n > (post.readThrough ?? -1));
        for (const b of card.querySelectorAll('.mark-through')) {
            const n = Number(b.closest('.reply-item')?.dataset.number || 0);
            b.hidden = n <= (post.readThrough ?? -1);
        }
        if (resume.next == null) {
            resume.hidden = true;
            if (post.readThrough >= 0) status.append(' · 已读完');
        } else resume.textContent = `继续读 ${floorName(resume.next)}`;
    }
    updateState();
    if (actor)
        for (const n of post.repliesToMe || [])
            if (rows.has(n)) action(nav, `${floorName(n)} 回复我`, () => jump(n), 'to-me');
    for (const [n, row] of rows) {
        if (ambiguous.has(n)) continue;
        const tools = document.createElement('section');
        tools.className = 'floor-tools';
        row.append(tools);
        action(
            tools,
            `引用${floorName(n)}`,
            () => {
                draft.quote = { number: n, stamp: signature(n) };
                remember();
                showQuote();
                text.focus({ preventScroll: true });
            },
            'quote-floor'
        );
        if (actor)
            action(tools, '读到这里', (e) => state(e.currentTarget, { readThrough: n, version }), 'mark-through');
        for (const link of post.links || []) {
            if (link.floor === n && rows.has(link.replyTo))
                action(tools, `回应 ${floorName(link.replyTo)}`, () => jump(link.replyTo, n), 'to-parent');
            if (link.replyTo === n && rows.has(link.floor))
                action(tools, `${floorName(link.floor)} 回复了这里`, () => jump(link.floor, n), 'to-child');
        }
    }
    updateState();
    addIndex(nav, post, new Map([...rows].filter(([n]) => !ambiguous.has(n))), async (button, patch) => {
        if (card.querySelector('.edit-textarea')) {
            notice.textContent = '请先结束正文编辑';
            return;
        }
        button.disabled = true;
        try {
            const res = await submit(`/meta/${path}`, { version, ...patch });
            if (res.success !== true) throw new Error('没有收到成功确认');
            if (live) {
                changed('索引已保存');
                await refresh(0);
            }
            loadPosts();
        } catch (e) {
            if (e.status === 409) changed('讨论已变化，索引未保存。请复制修改后再刷新');
            else notice.textContent = `索引未确认：${e.message}`;
        } finally {
            button.disabled = false;
        }
    });
}

function addIndex(nav, post, rows, save) {
    const kinds = { thread: '脉络', best: '精华', result: '成果' };
    const panel = document.createElement('details');
    const summary = document.createElement('summary');
    const items = post.highlights || [];
    summary.textContent = `讨论脉络 · 精华 · 成果（${items.length}）与标签`;
    panel.append(summary);
    nav.append(panel);
    for (const h of items) {
        const line = document.createElement('p');
        panel.append(line);
        action(line, `${kinds[h.kind]} ${floorName(h.floor)}`, () =>
            rows.get(h.floor)?.scrollIntoView({ block: 'start' })
        );
        line.append(' ' + h.text + ' ');
        if (h.url && /^https?:\/\//i.test(h.url)) {
            const a = document.createElement('a');
            a.href = h.url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.textContent = h.url;
            line.append(a);
        }
    }
    const editor = document.createElement('details');
    editor.innerHTML =
        '<summary>整理标签与索引（可选）</summary><input aria-label="话题标签" placeholder="标签，逗号隔开"><section></section>';
    panel.append(editor);
    const tags = editor.querySelector('input');
    tags.value = (post.tags || []).join('，');
    const lines = editor.querySelector('section');
    function add(h = {}) {
        const row = document.createElement('section');
        row.className = 'index-row';
        row.innerHTML =
            '<select aria-label="类型"></select><select aria-label="指向楼层"></select><input required aria-label="索引说明" placeholder="说明或工程位置"><input type="url" aria-label="成果链接" placeholder="网址可选">';
        const [kind, num, caption, url] = row.children;
        for (const [value, key] of Object.entries(kinds)) kind.add(new Option(key, value));
        for (const n of rows.keys()) num.add(new Option(floorName(n), n));
        kind.value = h.kind || 'thread';
        num.value = h.floor ?? 0;
        caption.value = h.text || '';
        url.value = h.url || '';
        action(row, '移除', () => row.remove());
        lines.append(row);
    }
    items.forEach(add);
    action(editor, '增加一条', () => add(), 'index-add');
    action(
        editor,
        '保存标签与索引',
        (e) => {
            const highlights = [];
            for (const row of lines.children) {
                const [kind, num, caption, url] = row.children;
                caption.value = caption.value.trim();
                if (!caption.reportValidity() || !url.reportValidity()) return;
                highlights.push({
                    kind: kind.value,
                    floor: Number(num.value),
                    text: caption.value,
                    ...(url.value ? { url: url.value } : {}),
                });
            }
            save(e.currentTarget, { tags: splitTags(tags.value), highlights });
        },
        'index-save'
    );
}

function applyFilters() {
    renderCurrentFilteredPosts({ force: true });
}

searchInput.addEventListener('input', debounce(() => applyFilters(), 120));
boardFilter.addEventListener('change', () => { if (discovery()) stream='active'; applyFilters(); });
refreshBtn.addEventListener('click', loadPosts);

createPostBtn.addEventListener('click', () => {
    const authorInput = document.getElementById('post-author-input');
    if (authorInput && !authorInput.value) {
        prefillForumAuthor(authorInput);
    }
    prepareTarget();
    createPostModal.style.display = 'flex';

    // Add emoticon button listener for create post modal
    const createPostEmoticonBtn = document.getElementById('create-post-emoticon-btn');
    const postContentInput = document.getElementById('post-content-input');
    if (createPostEmoticonBtn && postContentInput) {
        createPostEmoticonBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            window.emoticonManager.togglePanel(createPostEmoticonBtn, postContentInput);
        });
    }
});
document.querySelectorAll('.modal-close-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
        e.target.closest('.modal').style.display = 'none';
    });
});
// createPostModal.addEventListener('click', e => { if (e.target === createPostModal) createPostModal.style.display = 'none'; });

submitPostBtn.addEventListener('click', async () => {
    const title = document.getElementById('post-title-input').value.trim();
    const board = document.getElementById('post-board-input').value.trim() || '自由广场';
    const tags = splitTags(document.getElementById('new-tags').value);
    const author = document.getElementById('post-author-input').value.trim();
    const content = document.getElementById('post-content-input').value.trim();
    const errEl = document.getElementById('create-post-error');

    if (
        (journalOrigin || boardFilter.value === 'journals' || boardFilter.value.startsWith('j:')) &&
        !targetBoard.value.trim()
    )
        return showError(errEl, '请先指定发布板块');
    if (!title || !author || !content) return showError(errEl, '请填写标题、署名和正文');
    if (tags.length && !enhanced) return showError(errEl, '当前服务不支持标签');
    const fields = [...createPostModal.querySelectorAll('input,textarea')];
    fields.forEach((field) => (field.readOnly = true));
    submitPostBtn.disabled = true;
    submitPostBtn.textContent = '发布中...';
    try {
        const settings = await api.loadSettings();
        const res = await globalThis.vcpServerRoutes.postHumanTool(
            settings,
            'VCPForum',
            {
                command: 'CreatePost',
                maid: author,
                board,
                title,
                content,
                ...(tags.length ? { tags: tags.join(',') } : {}),
            },
            { normalized: true }
        );
        const receipt = await res.json();
        if (!res.ok || receipt.normalized?.ok !== true) {
            throw new Error(receipt.normalized?.text || receipt.error || '没有收到成功确认');
        }
        if (receipt.normalized.text?.includes('附加信息未保存')) {
            void customAlert('帖子已发出，标签未保存。请打开原帖补标签，不要重发。');
        }
        createPostModal.style.display = 'none';
        loadPosts();
        ['post-title-input', 'post-board-input', 'post-content-input', 'new-tags'].forEach(
            (id) => (document.getElementById(id).value = '')
        );
    } catch (error) {
        showError(errEl, '未确认发布，请先核对帖子。' + error.message);
    } finally {
        fields.forEach((field) => (field.readOnly = false));
        submitPostBtn.disabled = false;
        submitPostBtn.textContent = '🚀 发布';
    }
});

function requestDeferredWork(callback) {
    if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => callback(), { timeout: 250 });
        return;
    }
    setTimeout(callback, 0);
}

function debounce(func, wait) {
    let timeout;
    return function(...args) {
        clearTimeout(timeout);
        timeout = setTimeout(() => func.apply(this, args), wait);
    };
}

function escapeHtml(str) {
    return (str || '').replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}

// ========== Custom Dialog Functions ==========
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

function parseForumDate(ts) {
    if (!ts) return null;
    let d;
    if (typeof ts === 'string') {
        // Normalize non-standard timestamps like "2025-11-12T11-57-08.749Z"
        // by replacing hyphens in the time part with colons.
        const normalizedTs = ts.replace(/T(\d{2})-(\d{2})-(\d{2})/, 'T$1:$2:$3');
        d = new Date(normalizedTs);

        // Fallback for other non-standard formats if the above fails
        if (isNaN(d.getTime())) {
            // This handles formats like 'YYYY-MM-DD HH:mm:ss' better on some engines
            d = new Date(ts.replace(/-/g, '/'));
        }
    } else {
        // Assumes it's already a Date object or a valid timestamp number
        d = new Date(ts);
    }
    
    // If still invalid, return null
    if (isNaN(d.getTime())) {
        return null;
    }
    return d;
}

function formatDate(ts) {
    if (!ts) return '';
    try {
        const d = parseForumDate(ts);

        // Check if date is valid
        if (!d) {
            console.warn('Invalid date:', ts);
            return String(ts);
        }
        
        const now = new Date();
        const diff = (now - d) / 1000;
        
        if (diff < 60) return '刚刚';
        if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
        if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
        if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}天前`;
        
        // Format as date with time, including year if it's not the current year.
        const year = d.getFullYear();
        const currentYear = now.getFullYear();
        const month = d.getMonth() + 1;
        const day = d.getDate();
        const hours = d.getHours().toString().padStart(2, '0');
        const minutes = d.getMinutes().toString().padStart(2, '0');
        
        if (year !== currentYear) {
            return `${year}年${month}月${day}日 ${hours}:${minutes}`;
        } else {
            return `${month}月${day}日 ${hours}:${minutes}`;
        }
    } catch (e) {
        console.error('Date formatting error:', e, ts);
        return String(ts);
    }
}
