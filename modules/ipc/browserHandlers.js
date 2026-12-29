// modules/ipc/browserHandlers.js
// 侧栏「浏览器」标签的主进程部分。页面本身由渲染进程里的 <webview> 承载，这里只负责把它关进笼子：
// - 只允许固定的 persist 分区，并强制去掉 preload / Node 集成，开启沙箱与上下文隔离；
// - 只放行 http / https / about 地址，其它协议（file: 本地页、data: 钓鱼页、vcp:// 等自定义协议）一律拦截；
//   子资源请求同样拦掉 file:——本地页面在 Electron 默认的 file 特权下能 fetch 任意本地文件再发出去；
//   本地文件用代码查看器看；
// - 网页里的 window.open / target=_blank 默认转成「在侧栏新开一个浏览器标签」，对显式声明窗口特征或命名 OAuth 帧的登录小窗，
//   在紧跟一次真实输入且每标签限单实例的前提下放行同分区强沙箱子窗口以保留 window.opener，网页自己连开弹窗仍被拦截；
// - 弹窗只能开 http / https；
// - 页面硬件与读取类权限（摄像头、定位、通知、剪贴板读取、全屏等）默认拒绝，仅对安全源放行持久存储与净化剪贴板写入；
//   storage-access 只发给用户本会话顶层访问过（含 302 SSO 跳转链）或在持久分区中已存有登录 Cookie 的站点；
//   真实点击触发的下载保留在当前分区会话内弹出系统原生「另存为」确认框（携带登录态 Cookie、支持 blob: 代码导出并由 Chromium 写入 MOTW），
//   仅拦截页面用 blob:/data: 内存凭空伪造的原生宿主二进制/脚本木马载体，自发自动下载直接丢弃；
// - 「在默认浏览器中打开」「清除浏览数据」两个命令只接受主窗口页面调用；
// - 焦点在网页里时按键到不了主窗口，副屏快捷键在这里截下转给主窗口。
'use strict';

const path = require('node:path');
const { app, BrowserWindow, ipcMain: defaultIpcMain, session, shell } = require('electron');
const { createApplicationSenderGuard, resolveWindowWebContents } = require('./applicationSender');
let getMainWindow = () => null;
// initialize 可以传入领域激活器给的 ipcMain（见 domainActivator.js），不传就用 Electron 的
let ipcMain = defaultIpcMain;

const BROWSER_PARTITION = 'persist:vcp-side-browser';
const ALLOWED_GUEST_PROTOCOLS = new Set(['http:', 'https:', 'about:']);
// 网页里的子资源请求只放行网络和页面自己生成的内容，file: 等本地协议一律取消
const ALLOWED_REQUEST_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:', 'about:', 'data:', 'blob:']);
// Chromium 内置 OOPIF PDF 查看器（MimeHandlerViewGuest）的固定组件扩展 ID，放行其样式与渲染器以支持 arXiv 等内联 PDF 阅读
const BUILTIN_PDF_VIEWER_EXTENSION_ID = 'mhjfbmdgcfjbbpaeojofohoefgiehjai';
const POPUP_PROTOCOLS = new Set(['http:', 'https:']);
// 点击或按键之后这么久内允许开一个弹窗，和 Chromium 的瞬时用户激活差不多
const POPUP_ACTIVATION_MS = 3000;
const ACTIVATION_INPUTS = new Set(['mouseDown', 'keyDown', 'rawKeyDown', 'touchStart', 'gestureTap']);
const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:']);
const DOWNLOAD_PROTOCOLS = new Set(['http:', 'https:', 'blob:', 'data:']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
// 仅放行零硬件与零隐私窃取风险的标准 Web 会话/交互权限（剪贴板仅允许净化写入，严禁读取）。
// fullscreen 不在其内：webview 全屏会把整个主窗口带入全屏且没有退出提示，待真机验证后再单独放开。
const SAFE_GUEST_PERMISSIONS = Object.freeze([
    'storage-access',
    'top-level-storage-access',
    'persistent-storage',
    'clipboard-sanitized-write',
]);
const SAFE_GUEST_PERMISSION_SET = new Set(SAFE_GUEST_PERMISSIONS);
const STORAGE_ACCESS_PERMISSIONS = new Set(['storage-access', 'top-level-storage-access']);
// 两段式国家二级域（example.co.uk → 取三段），近似可注册域以区分站点
const SECOND_LEVEL_LABELS = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);
const TOP_LEVEL_SITE_LIMIT = 512;
const topLevelSites = new Map();
// 网页用 blob:/data: 在内存中直接捏造的无远端信誉宿主可执行/快捷方式载体（不含 .js/.sh/.jar 等正常开发源码与归档导出）
const BLOCKED_INLINE_EXECUTABLE_EXTENSIONS = new Set([
    'exe', 'msi', 'msix', 'msixbundle', 'appx', 'appxbundle', 'bat', 'cmd', 'scr', 'pif', 'cpl',
    'hta', 'lnk', 'reg', 'vbs', 'vbe', 'jse', 'wsf', 'wsh',
]);
const INLINE_DOWNLOAD_PROTOCOLS = new Set(['blob:', 'data:']);
const DEFAULT_AUTH_FIREFOX_VERSION = 153;
const POPUP_WIDTH_BOUNDS = Object.freeze({ min: 360, max: 960, fallback: 520 });
const POPUP_HEIGHT_BOUNDS = Object.freeze({ min: 420, max: 900, fallback: 680 });
// Google 统一认证与后台 RotateCookies 续期主机：开源 Electron 缺失闭源 ClientHintsControllerDelegate，
// 仅在请求头层将认证域收敛为无 Client Hints 的平台标准 Firefox 身份，确保签发与每 10 分钟轮转续期身份恒等且不触发 ERR_ABORTED
const GOOGLE_AUTH_HOSTS = Object.freeze([
    'accounts.google.com',
    'accounts.youtube.com',
]);
const GOOGLE_AUTH_HOST_SET = new Set(GOOGLE_AUTH_HOSTS);
// 网关只挂在 Google 系域名上：其它站点的请求不再每次往返主进程
const CLOUDFLARE_CHALLENGE_HOSTS = Object.freeze([
    'challenges.cloudflare.com',
]);
const CLOUDFLARE_CHALLENGE_HOST_SET = new Set(CLOUDFLARE_CHALLENGE_HOSTS);
const GOOGLE_AUTH_GATEWAY_URL_FILTER = Object.freeze([
    '*://*.google.com/*',
    '*://*.youtube.com/*',
    '*://*.gstatic.com/*',
    '*://*.googleapis.com/*',
    '*://*.googleusercontent.com/*',
    '*://challenges.cloudflare.com/*',
]);
let googleAuthGatewayEnabled = process.env.VCP_SIDE_BROWSER_GOOGLE_AUTH_GATEWAY !== '0';
let cloudflareChallengeGatewayEnabled = process.env.VCP_SIDE_BROWSER_CLOUDFLARE_GATEWAY !== '0';
let nativeSessionUserAgent = '';
const authUaOverriddenContents = new Set();
// 清除浏览数据时只清理静态与离线缓存，保护 cookies / localstorage / indexdb 登录态
const SAFE_CLEAR_STORAGE_TYPES = Object.freeze([
    'serviceworkers',
    'cachestorage',
    'shadercache',
    'websql',
    'filesystem',
]);
function isSideBrowserPopupContents(contents) {
    try {
        if (!contents || contents.isDestroyed?.()) return false;
        if (typeof contents.getType === 'function' && contents.getType() === 'webview') return false;
        return contents.session === getGuestSession();
    } catch (_error) {
        return false;
    }
}

const shield = require('../loom/shield');
const browserCore = require('../loom/browserCore');
const CHANNELS = ['browser:view', 'browser:shield', 'browser:open-external', 'browser:clear-data', 'browser:register-target',
    'browser:unregister-target', 'browser:agent-response', 'browser:active-target', 'browser:complete-assistance', 'browser:share-content'];
const ownedGuests = new WeakMap();
const popupOwnerHosts = new WeakMap();
const sessionCookieWarmups = new WeakMap();
const sideBrowser = () => require('../loom/VCPLoomManager').getManager()?.sideBrowser;

let guestSession = null;
const configuredSessions = new WeakSet();

function parseUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
        return new URL(raw);
    } catch (_error) {
        return null;
    }
}

function isAllowedGuestUrl(raw) {
    const url = parseUrl(raw);
    return Boolean(url && ALLOWED_GUEST_PROTOCOLS.has(url.protocol));
}

function isExternalUrl(raw) {
    const url = parseUrl(raw);
    return Boolean(url && EXTERNAL_PROTOCOLS.has(url.protocol));
}

// 弹窗地址：只认 http / https
function isAllowedPopupUrl(raw) {
    const url = parseUrl(raw);
    return Boolean(url && POPUP_PROTOCOLS.has(url.protocol));
}

// blob: 只拒绝内层为 file: 的地址；不透明源生成的 blob:null/…（沙箱 iframe、data: 文档）按上游行为放行
function isFileBackedBlob(url) {
    return /^file:/i.test(String(url?.pathname || ''));
}

function isBuiltinPdfViewerExtensionUrl(url) {
    if (!url) return false;
    if (url.protocol === 'chrome-extension:' && url.hostname.toLowerCase() === BUILTIN_PDF_VIEWER_EXTENSION_ID) {
        return true;
    }
    // 内置 PDF 查看器（index.html / pdf_viewer_wrapper.js）依赖只读的 chrome://resources/* WebUI 静态组件库（Lit/Mojo/CSS）
    return url.protocol === 'chrome:' && url.hostname.toLowerCase() === 'resources';
}

function isAllowedGuestRequest(raw) {
    const url = parseUrl(raw);
    if (!url) return false;
    if (isBuiltinPdfViewerExtensionUrl(url)) return true;
    if (!ALLOWED_REQUEST_PROTOCOLS.has(url.protocol)) return false;
    return !(url.protocol === 'blob:' && isFileBackedBlob(url));
}

function isAllowedDownloadUrl(raw) {
    const url = parseUrl(raw);
    if (!url || !DOWNLOAD_PROTOCOLS.has(url.protocol)) return false;
    return !(url.protocol === 'blob:' && isFileBackedBlob(url));
}

function isTrustedPermissionOrigin(rawOrigin) {
    const url = parseUrl(rawOrigin);
    if (!url) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

function siteOf(rawUrl) {
    const url = parseUrl(rawUrl);
    if (!url || !POPUP_PROTOCOLS.has(url.protocol)) return '';
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || LOOPBACK_HOSTS.has(host) || /^\d+(\.\d+){3}$/.test(host) || host.startsWith('[')) return host;
    const labels = host.split('.');
    if (labels.length <= 2) return host;
    const tld = labels[labels.length - 1];
    const second = labels[labels.length - 2];
    const take = tld.length === 2 && SECOND_LEVEL_LABELS.has(second) ? 3 : 2;
    return labels.slice(-take).join('.');
}

function recordTopLevelSite(rawUrl) {
    const site = siteOf(rawUrl);
    if (!site) return;
    topLevelSites.delete(site);
    topLevelSites.set(site, Date.now());
    while (topLevelSites.size > TOP_LEVEL_SITE_LIMIT) {
        topLevelSites.delete(topLevelSites.keys().next().value);
    }
}

function hasTopLevelVisit(rawUrl) {
    const site = siteOf(rawUrl);
    return Boolean(site) && topLevelSites.has(site);
}

function isAllowedGuestPermission(permission, originCandidate) {
    if (typeof permission !== 'string' || !SAFE_GUEST_PERMISSION_SET.has(permission)) return false;
    if (!isTrustedPermissionOrigin(originCandidate)) return false;
    if (STORAGE_ACCESS_PERMISSIONS.has(permission)) return hasTopLevelVisit(originCandidate);
    return true;
}

function safeContentsUrl(contents) {
    try {
        if (!contents || contents.isDestroyed?.()) return '';
        return typeof contents.getURL === 'function' ? String(contents.getURL() || '') : '';
    } catch (_error) {
        return '';
    }
}

function sanitizeDownloadFilename(rawFilename) {
    const base = String(rawFilename ?? '')
        .trim()
        .split(/[\\/]/)
        .pop()
        ?.replace(/[\u0000-\u001f]/g, '')
        .trim() || '';
    return base === '.' || base === '..' ? '' : base;
}

function resolveSafeDownloadDefaultPath(rawFilename, appRef = app) {
    const safeName = sanitizeDownloadFilename(rawFilename);
    if (!safeName) return '';
    try {
        const downloadsDir = typeof appRef?.getPath === 'function'
            ? String(appRef.getPath('downloads') || '').trim()
            : '';
        if (downloadsDir) return path.join(downloadsDir, safeName);
    } catch (_error) {
        // 单测 mock 或受限环境未提供 downloads 目录时回落到净化文件名
    }
    return safeName;
}

function downloadExtension(item, url) {
    let name = '';
    try {
        name = sanitizeDownloadFilename(typeof item?.getFilename === 'function' ? item.getFilename() : '');
    } catch (_error) {
        name = '';
    }
    if (!name) {
        const parsed = parseUrl(url);
        name = parsed ? sanitizeDownloadFilename(decodeURIComponent(parsed.pathname.split('/').pop() || '')) : '';
    }
    const match = /\.([a-z0-9]+)\s*$/i.exec(name);
    return match ? match[1].toLowerCase() : '';
}

function isBlockedInlineExecutableDownload(item, url) {
    const parsed = parseUrl(url);
    if (!parsed || !INLINE_DOWNLOAD_PROTOCOLS.has(parsed.protocol)) return false;
    return BLOCKED_INLINE_EXECUTABLE_EXTENSIONS.has(downloadExtension(item, url));
}

function warmTopLevelSitesFromCookies(ses) {
    if (typeof ses?.cookies?.get !== 'function') return Promise.resolve();
    const pending = Promise.resolve(ses.cookies.get({}))
        .then((cookies) => {
            if (!Array.isArray(cookies)) return;
            for (const cookie of cookies) {
                const rawDomain = typeof cookie?.domain === 'string'
                    ? cookie.domain.trim().replace(/^\.+/, '')
                    : '';
                if (rawDomain) recordTopLevelSite(`https://${rawDomain}`);
            }
        })
        .catch(() => {});
    sessionCookieWarmups.set(ses, pending);
    return pending;
}

async function resolveStorageAccessGrant(ses, originCandidate) {
    if (!isTrustedPermissionOrigin(originCandidate)) return false;
    if (hasTopLevelVisit(originCandidate)) return true;
    const warmup = sessionCookieWarmups.get(ses);
    if (warmup) {
        await warmup;
        if (hasTopLevelVisit(originCandidate)) return true;
    }
    // 兜底查询当前请求源自身 Cookie，兼容预热之后新写入的跨子域持久会话
    const parsed = parseUrl(originCandidate);
    if (!parsed || typeof ses?.cookies?.get !== 'function') return false;
    try {
        const cookies = await ses.cookies.get({ url: parsed.origin });
        if (Array.isArray(cookies) && cookies.length > 0) {
            recordTopLevelSite(parsed.origin);
            return true;
        }
    } catch (_error) {
        return false;
    }
    return false;
}

function clampPopupDimension(raw, bounds) {
    const num = Number.parseInt(raw, 10);
    if (!Number.isFinite(num)) return bounds.fallback;
    return Math.min(Math.max(num, bounds.min), bounds.max);
}

function parsePopupFeatureNumber(features, name) {
    if (typeof features !== 'string' || !features) return NaN;
    const match = features.match(new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*(\\d+)`, 'i'));
    return match ? Number.parseInt(match[1], 10) : NaN;
}

function isPopupWindowRequest(details = {}) {
    if (!details || !isAllowedPopupUrl(details.url)) return false;
    const features = typeof details.features === 'string' ? details.features : '';
    if (/\b(noopener|noreferrer)\b/i.test(features)) return false;
    if (details.disposition === 'new-window') return true;
    if (/\b(popup|width|height|left|top)\s*(=|,|$)/i.test(features)) return true;
    const frameName = typeof details.frameName === 'string' ? details.frameName.trim() : '';
    if (frameName && !/^_(blank|self|parent|top)$/i.test(frameName)) {
        if (/(oauth|auth|login|signin|sso|popup|connect|identity)/i.test(frameName)) return true;
        const parsed = parseUrl(details.url);
        if (parsed && (
            /\/(oauth2?|authorize|signin|sso|auth|connect)\b/i.test(parsed.pathname)
            || /(^|\.)(accounts\.google\.com|github\.com|appleid\.apple\.com|login\.microsoftonline\.com)$/i.test(parsed.hostname)
        )) {
            return true;
        }
    }
    return false;
}

function describePopupOrigin(rawUrl) {
    const url = parseUrl(rawUrl);
    return url && POPUP_PROTOCOLS.has(url.protocol) ? url.origin : '未知来源';
}

function popupWindowTitle(rawUrl) {
    return `${describePopupOrigin(rawUrl)} · 登录窗口`;
}

function buildLockedPopupWindowOptions(features, mainWindow, url = '') {
    const width = clampPopupDimension(parsePopupFeatureNumber(features, 'width'), POPUP_WIDTH_BOUNDS);
    const height = clampPopupDimension(parsePopupFeatureNumber(features, 'height'), POPUP_HEIGHT_BOUNDS);
    const options = {
        width,
        height,
        minWidth: 320,
        minHeight: 360,
        modal: false,
        show: true,
        autoHideMenuBar: true,
        // 标题只显示真实来源，不为第三方内容借用应用名义
        title: popupWindowTitle(url),
        webPreferences: {
            partition: BROWSER_PARTITION,
            nodeIntegration: false,
            nodeIntegrationInWorker: false,
            nodeIntegrationInSubFrames: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
            disableDialogs: true,
            webviewTag: false,
            // 开启 Chromium 内置 OOPIF PDF 查看器（MimeHandlerViewGuest），现代 Electron 已无 Flash/NPAPI 外部插件
            plugins: true,
            navigateOnDragDrop: false,
            devTools: !app?.isPackaged,
        },
    };
    if (
        typeof BrowserWindow === 'function'
        && mainWindow instanceof BrowserWindow
        && typeof mainWindow.isDestroyed === 'function'
        && !mainWindow.isDestroyed()
    ) {
        options.parent = mainWindow;
    }
    return options;
}

// 每个网页最近一次真实输入的时间：弹窗和下载各凭一次输入放行一次
const lastActivation = new WeakMap();

function consumeActivation(guest) {
    const activatedAt = guest ? lastActivation.get(guest) || 0 : 0;
    if (!activatedAt || Date.now() - activatedAt > POPUP_ACTIVATION_MS) return false;
    lastActivation.delete(guest);
    return true;
}

// 用户点开的新标签链接（target=_blank）：那次点击已经被弹窗用掉了，新标签是另一个 guest、没有自己的输入。
// 新标签加载这个地址直接变成下载时，凭这张一次性的票放行，不然下载链接点了什么都不发生
const POPUP_GRANT_MS = 15000;
const popupGrants = new Map();

function normalizeGrantUrl(url) {
    try { return new URL(url).href; } catch { return null; }
}

function grantPopup(url) {
    const key = normalizeGrantUrl(url);
    if (!key) return;
    const now = Date.now();
    for (const [grantUrl, expires] of popupGrants) if (expires <= now) popupGrants.delete(grantUrl);
    popupGrants.set(key, now + POPUP_GRANT_MS);
}

function consumePopupGrant(url) {
    const key = normalizeGrantUrl(url);
    const expires = key ? popupGrants.get(key) : 0;
    if (!expires) return false;
    popupGrants.delete(key);
    return expires > Date.now();
}

/**
 * 和渲染进程 side-pane-shortcuts.js 同一套按键：Ctrl/Cmd+Alt+B 展开或收起副屏，Ctrl+PageUp / PageDown 切标签。
 * input 是 before-input-event 的 Electron Input；返回要转发的动作，不是快捷键就返回 null。
 */
function matchSidePaneShortcut(input, { mac = process.platform === 'darwin' } = {}) {
    if (!input || input.type !== 'keyDown' || input.isComposing) return null;
    const primary = mac ? input.meta && !input.control : input.control && !input.meta;
    const altGraph = Array.isArray(input.modifiers) && input.modifiers.some(m => String(m).toLowerCase() === 'altgraph');
    if (primary && input.alt && !input.shift && !altGraph && !input.isAutoRepeat && input.code === 'KeyB') {
        return { action: 'toggle' };
    }
    if (input.control && !input.alt && !input.shift && !input.meta) {
        if (input.key === 'PageDown') return { action: 'cycle', delta: 1 };
        if (input.key === 'PageUp') return { action: 'cycle', delta: -1 };
    }
    return null;
}

const chatSender = createApplicationSenderGuard({ getMainWebContents: () => resolveWindowWebContents(getMainWindow) });
const isAllowedSender = e => chatSender(e) || browserCore.isDesktop(e);

function sanitizeBrowserUserAgent(rawUa) {
    if (typeof rawUa !== 'string' || !rawUa.trim()) return '';
    return rawUa
        .replace(/\s+Electron\/[^\s]+/gi, '')
        .replace(/\s+vcp-chat-desktop\/[^\s]+/gi, '')
        // 遵循桌面 Chrome UA Reduction（110+）：次要与构建版本号固定归零为 <major>.0.0.0，
        // 避免剥离 Electron 后保留非公开完整构建号导致 Cloudflare/ScienceDirect 触发 CPE00001 硬拦截
        .replace(/\bChrome\/(\d+)\.\d+\.\d+\.\d+/gi, 'Chrome/$1.0.0.0')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

function resolveBrowserAcceptLanguages() {
    const rawLocale = typeof app?.getLocale === 'function'
        ? String(app.getLocale() || '').trim().replace(/_/g, '-')
        : '';
    const tags = [];
    const add = (tag) => {
        if (tag && !tags.includes(tag)) tags.push(tag);
    };
    if (rawLocale) {
        add(rawLocale);
        const base = rawLocale.split('-')[0];
        if (base && base !== rawLocale) add(base);
        if (base.toLowerCase() !== 'en') {
            add('en-US');
            add('en');
        }
    } else {
        add('zh-CN');
        add('zh');
        add('en-US');
        add('en');
    }
    return tags.join(',');
}

function resolveAuthFirefoxVersion(raw = process.env.VCP_SIDE_BROWSER_AUTH_FIREFOX_VERSION) {
    const num = Number.parseInt(String(raw ?? '').trim(), 10);
    return Number.isInteger(num) && num >= 100 && num <= 999 ? num : DEFAULT_AUTH_FIREFOX_VERSION;
}

// 与真实 Firefox 一致：macOS 版本号冻结在 10.15，rv 与主版本号保持 <major>.0
function resolveGoogleAuthUserAgent(platform = process.platform, version = resolveAuthFirefoxVersion()) {
    const v = `${version}.0`;
    if (platform === 'darwin') {
        return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:${v}) Gecko/20100101 Firefox/${v}`;
    }
    if (platform === 'win32') {
        return `Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:${v}) Gecko/20100101 Firefox/${v}`;
    }
    return `Mozilla/5.0 (X11; Linux x86_64; rv:${v}) Gecko/20100101 Firefox/${v}`;
}

function isGoogleAuthUrl(rawUrl) {
    const parsed = parseUrl(rawUrl);
    return Boolean(parsed && GOOGLE_AUTH_HOST_SET.has(parsed.hostname.toLowerCase()));
}

function isCloudflareChallengeUrl(rawUrl) {
    const parsed = parseUrl(rawUrl);
    return Boolean(parsed && CLOUDFLARE_CHALLENGE_HOST_SET.has(parsed.hostname.toLowerCase()));
}

function stripAppProductToken(rawUa) {
    if (typeof rawUa !== 'string' || !rawUa.trim()) return '';
    return rawUa
        .replace(/\s+vcp-chat-desktop\/[^\s]+/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

function resolveFallbackNativeElectronUserAgent(baseUa = '', platform = process.platform) {
    if (platform === process.platform && nativeSessionUserAgent && /\bElectron\//i.test(nativeSessionUserAgent)) {
        return stripAppProductToken(nativeSessionUserAgent);
    }
    const electronVer = process.versions?.electron || '44.9.3';
    const chromeVer = process.versions?.chrome || '152.0.0.0';
    if (typeof baseUa === 'string' && baseUa.trim()) {
        const stripped = stripAppProductToken(baseUa);
        if (/\bElectron\//i.test(stripped)) return stripped;
        return stripped
            .replace(/\bChrome\/\d+\.\d+\.\d+\.\d+/i, `Chrome/${chromeVer} Electron/${electronVer}`)
            .trim();
    }
    const osToken = platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : platform === 'win32'
            ? 'Windows NT 10.0; Win64; x64'
            : 'X11; Linux x86_64';
    return `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Electron/${electronVer} Safari/537.36`;
}

function shouldApplyGoogleAuthGateway(details = {}) {
    if (!details) return false;
    // 1. 目标直接指向认证域（覆盖直登主文档、OAuth 子窗认证及业务页每 10 分钟跨站 RotateCookies 续期）
    if (isGoogleAuthUrl(details.url)) return true;
    // 2. 认证完成后 302 顶层导航跳回业务站（如 gemini.google.com）时必须立即恢复原生 Chromium 身份，防止 SSR 错配
    if (details.resourceType === 'mainFrame') return false;
    // 3. 停留在认证页期间发出的跨站子资源请求（如 gstatic / BotGuard 脚本与遥测）保持与认证主文档一致的身份
    if (isGoogleAuthUrl(details.referrer)) return true;
    // 已释放的 WebFrameMain 读属性会抛错，单独兜住
    let frameUrl = '';
    try { frameUrl = details.frame?.url || ''; } catch (_error) { frameUrl = ''; }
    if (isGoogleAuthUrl(frameUrl)) return true;
    return isGoogleAuthUrl(safeContentsUrl(details.webContents));
}

function applyGoogleAuthRequestHeaders(requestHeaders = {}, authUa = resolveGoogleAuthUserAgent()) {
    const nextHeaders = {};
    let uaKey = 'User-Agent';
    for (const [key, value] of Object.entries(requestHeaders || {})) {
        if (/^sec-ch-ua(-|$)/i.test(key)) continue;
        if (/^user-agent$/i.test(key)) {
            uaKey = key;
            continue;
        }
        nextHeaders[key] = value;
    }
    nextHeaders[uaKey] = authUa;
    return nextHeaders;
}

function applyCloudflareChallengeRequestHeaders(requestHeaders = {}, nativeUa = resolveFallbackNativeElectronUserAgent()) {
    const nextHeaders = { ...(requestHeaders || {}) };
    let uaKey = 'User-Agent';
    for (const key of Object.keys(nextHeaders)) {
        if (/^user-agent$/i.test(key)) {
            uaKey = key;
            break;
        }
    }
    nextHeaders[uaKey] = nativeUa;
    return nextHeaders;
}

function resolveCleanSessionUserAgent(ses = getGuestSession()) {
    const rawSesUa = typeof ses?.getUserAgent === 'function'
        ? String(ses.getUserAgent() || '')
        : String(ses?.userAgent || nativeSessionUserAgent || '');
    return sanitizeBrowserUserAgent(rawSesUa) || rawSesUa;
}

function restoreSessionUserAgentHeaderIfNeeded(requestHeaders = {}, cleanUa = '') {
    if (!cleanUa || !requestHeaders || typeof requestHeaders !== 'object') return requestHeaders;
    for (const [key, value] of Object.entries(requestHeaders)) {
        if (/^user-agent$/i.test(key)) {
            if (/\bFirefox\/\d+/i.test(String(value || ''))) {
                return { ...requestHeaders, [key]: cleanUa };
            }
            return requestHeaders;
        }
    }
    return requestHeaders;
}

function trackAuthOverriddenContents(contents) {
    if (!contents || authUaOverriddenContents.has(contents)) return;
    authUaOverriddenContents.add(contents);
    contents.once?.('destroyed', () => authUaOverriddenContents.delete(contents));
}

function resetAllAuthOverriddenContents() {
    if (authUaOverriddenContents.size === 0) return;
    const sesUa = resolveCleanSessionUserAgent();
    for (const contents of [...authUaOverriddenContents]) {
        authUaOverriddenContents.delete(contents);
        try {
            if (!contents || contents.isDestroyed?.()) continue;
            if (sesUa && typeof contents.setUserAgent === 'function' && /\bFirefox\/\d+/i.test(String(contents.getUserAgent?.() || ''))) {
                contents.setUserAgent(sesUa);
            }
        } catch (_error) {
            // 忽略已销毁实例
        }
    }
}

// 进出 Google 认证域时双向同步 WebContents UA（使页面交互期 JS navigator.userAgent 与 HTTP 头保持一致）：
// 仅在非重定向首跳的 did-start-navigation 与页面流完全结束后的 did-stop-loading（覆盖 302 跳入/跳出）调用，
// 严禁在 will-redirect 或流式响应未结束的 did-navigate 中调用，以免触发 ERR_ABORTED (-3) 截断分块传输页面
function syncGuestAuthUserAgent(contents, targetUrl) {
    try {
        if (!contents || contents.isDestroyed?.()) return;
        if (typeof contents.getUserAgent !== 'function' || typeof contents.setUserAgent !== 'function') return;
        const authUa = resolveGoogleAuthUserAgent();
        const currentUa = String(contents.getUserAgent() || '');
        const sesUa = resolveCleanSessionUserAgent();
        if (googleAuthGatewayEnabled && isGoogleAuthUrl(targetUrl)) {
            if (currentUa !== authUa) contents.setUserAgent(authUa);
            trackAuthOverriddenContents(contents);
        } else {
            authUaOverriddenContents.delete(contents);
            if ((currentUa === authUa || /\bFirefox\/\d+/i.test(currentUa)) && sesUa) {
                contents.setUserAgent(sesUa);
            }
        }
    } catch (_error) {
        // 忽略已销毁实例
    }
}

function configureGoogleAuthGateway(ses) {
    // 同一会话的 onBeforeSendHeaders 只能有一个监听器；侧栏分区由这里独占
    ses.webRequest?.onBeforeSendHeaders?.({ urls: [...GOOGLE_AUTH_GATEWAY_URL_FILTER] }, (details, callback) => {
        let requestHeaders = details?.requestHeaders;
        try {
            if (cloudflareChallengeGatewayEnabled && isCloudflareChallengeUrl(details?.url)) {
                requestHeaders = applyCloudflareChallengeRequestHeaders(
                    details?.requestHeaders,
                    resolveFallbackNativeElectronUserAgent(typeof ses?.getUserAgent === 'function' ? ses.getUserAgent() : '')
                );
            } else if (googleAuthGatewayEnabled && shouldApplyGoogleAuthGateway(details)) {
                requestHeaders = applyGoogleAuthRequestHeaders(details?.requestHeaders);
            } else {
                // 当从 accounts.google.com 经 302 跳回业务站（如 gemini.google.com）时，清洗掉 WebContents 尚未复位的 Firefox UA，
                // 既确保业务站首屏收到正确的 Chromium 请求头，也让 Chromium CommitNavigation 同步恢复落地页内联脚本的 navigator.userAgent
                requestHeaders = restoreSessionUserAgentHeaderIfNeeded(
                    details?.requestHeaders,
                    resolveCleanSessionUserAgent(ses)
                );
            }
        } catch (_error) {
            requestHeaders = details?.requestHeaders;
        }
        callback({ requestHeaders });
    });
}

function resolveDownloadHost(guest) {
    try {
        const host = guest?.hostWebContents || (guest ? popupOwnerHosts.get(guest) : null);
        if (host && !host.isDestroyed?.()) return host;
    } catch (_error) { /* 回落到主窗口 */ }
    try {
        const main = resolveWindowWebContents(getMainWindow);
        return main && !main.isDestroyed?.() ? main : null;
    } catch (_error) {
        return null;
    }
}

function notifyDownloadState(host, payload) {
    try {
        if (host && !host.isDestroyed?.()) host.send('browser:download-state', payload);
    } catch (_error) { /* 主窗口已关闭 */ }
}

function getGuestSession() {
    if (!guestSession) guestSession = session.fromPartition(BROWSER_PARTITION);
    return guestSession;
}

function configureGuestSession(ses) {
    if (configuredSessions.has(ses)) return;
    configuredSessions.add(ses);
    warmTopLevelSitesFromCookies(ses);
    if (typeof ses.getUserAgent === 'function' && typeof ses.setUserAgent === 'function') {
        const rawUa = String(ses.getUserAgent() || '');
        if (/\bElectron\//i.test(rawUa)) nativeSessionUserAgent = rawUa;
        const cleanUa = sanitizeBrowserUserAgent(rawUa);
        if (cleanUa) ses.setUserAgent(cleanUa, resolveBrowserAcceptLanguages());
    }
    // 所有回调都保证被调用：异常时拒绝权限、放行原请求，绝不让请求挂起
    ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
        try {
            const origin = details?.requestingUrl
                || details?.securityOrigin
                || details?.embeddingOrigin
                || safeContentsUrl(webContents);
            if (typeof permission === 'string' && STORAGE_ACCESS_PERMISSIONS.has(permission)) {
                if (!isTrustedPermissionOrigin(origin)) {
                    callback(false);
                    return;
                }
                if (hasTopLevelVisit(origin)) {
                    callback(true);
                    return;
                }
                if (typeof ses?.cookies?.get === 'function') {
                    Promise.resolve(resolveStorageAccessGrant(ses, origin))
                        .then((granted) => callback(Boolean(granted)))
                        .catch(() => callback(false));
                    return;
                }
                callback(false);
                return;
            }
            callback(isAllowedGuestPermission(permission, origin));
        } catch (_error) {
            callback(false);
        }
    });
    ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
        try {
            const origin = requestingOrigin
                || details?.securityOrigin
                || details?.embeddingOrigin
                || safeContentsUrl(webContents);
            return isAllowedGuestPermission(permission, origin);
        } catch (_error) {
            return false;
        }
    });
    shield.start();
    ses.webRequest?.onBeforeRequest?.((details, callback) => {
        let cancel = true;
        try {
            cancel = !isAllowedGuestRequest(details?.url);
            // 在网络请求入口同步登记所有主帧顶层访问（含 OAuth 子窗 did-create-window 之前的极早期首跳 302 链）
            if (!cancel && details?.resourceType === 'mainFrame') {
                recordTopLevelSite(details.url);
            }
        } catch (_error) {
            cancel = true;
        }
        if (cancel) return callback({ cancel:true });
        shield.intercept(details, callback);
    });
    configureGoogleAuthGateway(ses);
    ses.on('will-download', (event, item, guest) => {
        const url = typeof item?.getURL === 'function' ? item.getURL() : '';
        const chain = typeof item?.getURLChain === 'function' ? item.getURLChain() : [];
        const requested = chain[0] || url;
        const allowed = isAllowedDownloadUrl(url) && isAllowedDownloadUrl(requested);
        if (!allowed || !(consumeActivation(guest) || consumePopupGrant(requested))) {
            event.preventDefault();
            return;
        }
        const rawFilename = typeof item?.getFilename === 'function' ? String(item.getFilename() || '') : '';
        const filename = sanitizeDownloadFilename(rawFilename);
        const host = resolveDownloadHost(guest);
        if (isBlockedInlineExecutableDownload(item, url)) {
            event.preventDefault();
            notifyDownloadState(host, { state: 'blocked', filename, reason: 'executable-inline' });
            return;
        }
        if (item?.once && item?.getReceivedBytes) browserCore.track(item, filename);
        const defaultPath = resolveSafeDownloadDefaultPath(filename);
        if (defaultPath && typeof item?.setSaveDialogOptions === 'function') {
            item.setSaveDialogOptions({ defaultPath });
        }
        item?.once?.('done', (_doneEvent, state) => {
            let savedName = filename;
            try {
                const savePath = typeof item.getSavePath === 'function' ? item.getSavePath() : '';
                if (savePath) savedName = sanitizeDownloadFilename(savePath) || filename;
            } catch (_error) { /* 保留原文件名 */ }
            notifyDownloadState(host, { state, filename: savedName });
        });
    });
}

/**
 * Locks down every <webview> created by the given main window.
 */
function attachToWindow(mainWindow) {
    const host = mainWindow?.webContents;
    if (!host) return;

    host.on('will-attach-webview', (event, webPreferences, params) => {
        if (params.partition !== BROWSER_PARTITION || (params.src && !isAllowedGuestUrl(params.src))) {
            event.preventDefault();
            return;
        }
        // 确保首个 <webview> 发出首跳请求前会话级安全围栏与 UA 净化一定已就位（即便未先调用 initialize）
        configureGuestSession(getGuestSession());
        if (params.src) recordTopLevelSite(params.src);
        // 白名单而不是黑名单：页面 webpreferences 属性里带进来的其他键（experimentalFeatures 之类）一律去掉，
        // 只留 allowpopups 对应的 disablePopups（弹窗仍由 setWindowOpenHandler 拒掉后转成侧栏标签）。
        // 分区要放回去（Electron 把 params.partition 抄进了 webPreferences），否则网页落到应用默认会话，
        // 上面给分区装的权限拒绝、请求过滤和下载拦截全都不生效；缩放跟随应用也保留
        const zoomFactor = webPreferences.zoomFactor;
        for (const key of Object.keys(webPreferences)) {
            if (key !== 'disablePopups') delete webPreferences[key];
        }
        if (Number.isFinite(zoomFactor)) webPreferences.zoomFactor = zoomFactor;
        delete params.disablewebsecurity;
        delete params.plugins;
        delete params.blinkfeatures;
        delete params.disableblinkfeatures;
        Object.assign(webPreferences, {
            partition: BROWSER_PARTITION,
            nodeIntegration: false,
            nodeIntegrationInWorker: false,
            nodeIntegrationInSubFrames: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
            // 网页的 alert/confirm/prompt 会以应用窗口名义弹原生模态框（可仿冒应用提示）并卡住主窗口，直接禁用
            disableDialogs: true,
            webviewTag: false,
            // 开启 Chromium 内置 OOPIF PDF 查看器（MimeHandlerViewGuest），现代 Electron 已无 Flash/NPAPI 外部插件
            plugins: true,
            navigateOnDragDrop: false,
            devTools: !app?.isPackaged,
        });
    });

    ownedGuests.set(host, new Map());
    host.on('did-attach-webview', (_event, guest) => secureGuest({w:guest, sender:host, win:mainWindow}));
}
function guestMap(host) {
    if (!ownedGuests.has(host)) ownedGuests.set(host,new Map());
    return ownedGuests.get(host);
}
function rebindGuest(t, previous) {
    ownedGuests.get(previous)?.delete(t.w.id);
    guestMap(t.sender).set(t.w.id,t.w);
    popupOwnerHosts.set(t.w,t.sender);
    shield.rebind(t.w, t.sender);
}
function secureGuest(t) {
    const activePopups = new WeakMap();
    const guest=t.w;
    const blockForeignProtocol = (event, url) => {
        if (!isAllowedGuestUrl(url)) {
            event.preventDefault();
            return;
        }
        recordTopLevelSite(url);
    };
    const lockPopupChildWindow = (guest, childWindow) => {
        if (!childWindow) return;
        activePopups.set(guest, childWindow);
        const destroyChild = () => {
            if (typeof childWindow.isDestroyed === 'function' && !childWindow.isDestroyed()) {
                if (typeof childWindow.destroy === 'function') childWindow.destroy();
                else if (typeof childWindow.close === 'function') childWindow.close();
            }
        };
        guest.once('destroyed', destroyChild);
        childWindow.once?.('closed', () => {
            if (activePopups.get(guest) === childWindow) activePopups.delete(guest);
            guest.removeListener?.('destroyed', destroyChild);
        });
        const childContents = childWindow.webContents;
        if (!childContents) return;
        popupOwnerHosts.set(childContents, t.sender);
        childContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
        childContents.on?.('input-event', (_event, input) => {
            if (ACTIVATION_INPUTS.has(input?.type)) lastActivation.set(childContents, Date.now());
        });
        // 子窗没有地址栏：标题固定显示当前真实来源，页面自定义标题不得覆盖
        const syncChildTitle = (fallbackUrl = '') => {
            if (typeof childWindow.isDestroyed === 'function' && childWindow.isDestroyed()) return;
            const currentUrl = safeContentsUrl(childContents) || fallbackUrl;
            childWindow.setTitle?.(popupWindowTitle(currentUrl));
        };
        childContents.on?.('page-title-updated', (event) => {
            event?.preventDefault?.();
            syncChildTitle();
        });
        childContents.on?.('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
            if (!isInPlace && isMainFrame !== false) syncGuestAuthUserAgent(childContents, url);
        });
        childContents.on?.('did-navigate', (_event, url) => {
            recordTopLevelSite(url);
            syncChildTitle(url);
        });
        childContents.on?.('did-stop-loading', () => {
            syncGuestAuthUserAgent(childContents, safeContentsUrl(childContents));
        });
        childContents.on?.('did-navigate-in-page', (_event, url) => {
            syncChildTitle(url);
        });
        childContents.on?.('will-navigate', blockForeignProtocol);
        childContents.on?.('will-redirect', blockForeignProtocol);
        childContents.on?.('will-attach-webview', event => event.preventDefault());
    };
    {
        const guestId=guest.id;
        guestMap(t.sender).set(guestId, guest);
        popupOwnerHosts.set(guest,t.sender);
        shield.attach(guest, t.sender);
        guest.once('destroyed', () => ownedGuests.get(t.sender)?.delete(guestId));
        // 最近一次真实输入；开过一个弹窗或交出一次下载就作废，下一个要等下一次输入
        guest.on('input-event', (_event, input) => {
            if (ACTIVATION_INPUTS.has(input?.type)) lastActivation.set(guest, Date.now());
        });
        guest.setWindowOpenHandler((details = {}) => {
            const { url } = details;
            if (!isAllowedPopupUrl(url) || t.sender.isDestroyed() || !consumeActivation(guest)) {
                return { action: 'deny' };
            }
            if (isPopupWindowRequest(details)) {
                const existing = activePopups.get(guest);
                if (existing && (typeof existing.isDestroyed !== 'function' || !existing.isDestroyed())) {
                    existing.focus?.();
                    return { action: 'deny' };
                }
                recordTopLevelSite(url);
                return {
                    action: 'allow',
                    overrideBrowserWindowOptions: buildLockedPopupWindowOptions(details.features, t.win, url),
                };
            }
            recordTopLevelSite(url);
            grantPopup(url);
            t.sender.send('browser:open-tab', { url });
            return { action: 'deny' };
        });
        guest.on('did-create-window', (childWindow) => {
            lockPopupChildWindow(guest, childWindow);
        });
        guest.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
            if (!isInPlace && isMainFrame !== false) syncGuestAuthUserAgent(guest, url);
        });
        guest.on('did-navigate', (_event, url) => {
            recordTopLevelSite(url);
        });
        guest.on('did-stop-loading', () => {
            syncGuestAuthUserAgent(guest, safeContentsUrl(guest));
        });
        guest.on('will-navigate', blockForeignProtocol);
        guest.on('will-redirect', blockForeignProtocol);
        // 网页里不能再嵌 <webview>
        guest.on('will-attach-webview', event => event.preventDefault());
        guest.on('before-input-event', (event, input) => {
            const shortcut = matchSidePaneShortcut(input);
            if (!shortcut || t.sender.isDestroyed()) return;
            event.preventDefault();
            t.sender.send('browser:side-pane-shortcut', shortcut);
        });
    }
}

function initialize({
    mainWindow = null,
    getMainWindow: getWindow = null,
    ipcMain: injectedIpcMain = null,
    googleAuthGateway,
    cloudflareChallengeGateway,
} = {}) {
    ipcMain = injectedIpcMain || defaultIpcMain;
    getMainWindow = typeof getWindow === 'function' ? getWindow : () => mainWindow;
    googleAuthGatewayEnabled = typeof googleAuthGateway === 'boolean'
        ? googleAuthGateway
        : process.env.VCP_SIDE_BROWSER_GOOGLE_AUTH_GATEWAY !== '0';
    cloudflareChallengeGatewayEnabled = typeof cloudflareChallengeGateway === 'boolean'
        ? cloudflareChallengeGateway
        : process.env.VCP_SIDE_BROWSER_CLOUDFLARE_GATEWAY !== '0';
    if (!googleAuthGatewayEnabled) {
        resetAllAuthOverriddenContents();
    }
    dispose();
    const ses = getGuestSession();
    configureGuestSession(ses);
    warmTopLevelSitesFromCookies(ses);

    ipcMain.handle('browser:view', (event, request) => {
        if (!isAllowedSender(event)) throw Error('Unauthorized sender');
        return browserCore.dispatch(event.sender,request,{
            main:getMainWindow,service:sideBrowser,valid:isAllowedGuestUrl,record:recordTopLevelSite,
            secure:secureGuest,rebind:rebindGuest,
            prefs:{partition:BROWSER_PARTITION,nodeIntegration:false,nodeIntegrationInWorker:false,nodeIntegrationInSubFrames:false,contextIsolation:true,sandbox:true,webSecurity:true,allowRunningInsecureContent:false,disableDialogs:true,webviewTag:false,plugins:true,navigateOnDragDrop:false,devTools:!app.isPackaged}
        });
    });
    const handleAgent = (channel, fn) => ipcMain.handle(channel, async (event, ...args) => {
        if (!isAllowedSender(event)) return { success: false, error: 'Unauthorized sender' };
        try {
            const service = sideBrowser();
            if (!service) throw new Error('Loom 浏览器服务尚未就绪。');
            return { success: true, data: await fn(service, event.sender, ...args) };
        } catch (error) { return { success: false, error: error.message, code: error.code }; }
    });
    handleAgent('browser:register-target', (service, sender, tabId, guestId) => {
        const guest = ownedGuests.get(sender)?.get(guestId);
        if (!guest || guest.isDestroyed()) throw new Error('网页不属于当前主窗口。');
        return service.register(sender, tabId, guest, BrowserWindow.fromWebContents?.(sender));
    });
    handleAgent('browser:unregister-target', (service, sender, tabId, guestId) => service.unregister(sender, tabId, guestId));
    handleAgent('browser:agent-response', (service, sender, payload) => service.respond(sender, payload));
    handleAgent('browser:share-content', (service, sender, tabId, guestId) => service.shareContent(sender, tabId, guestId));
    handleAgent('browser:active-target', (service, sender, tabId) => {
        if (tabId === null) { service.activeId = null; return null; }
        const instance = service.resolve(tabId);
        if (instance.sender !== sender) throw new Error('网页不属于当前主窗口。');
        service.activeId = instance.tabId;
        return service.describe(instance);
    });
    handleAgent('browser:complete-assistance', (service, sender, tabId, requestId, cancelled) =>
        service.completeAssistance(sender, tabId, requestId, cancelled === true));

    ipcMain.handle('browser:shield', (event, id, action) => {
        if (!isAllowedSender(event)) throw Error('Unauthorized sender');
        return shield.control(event.sender, id, action);
    });
    ipcMain.handle('browser:open-external', async (event, url) => {
        if (!isAllowedSender(event)) return { success: false, error: 'Unauthorized sender' };
        if (!isExternalUrl(url)) return { success: false, error: '仅支持在默认浏览器中打开 http / https 地址' };
        try {
            await shell.openExternal(url);
            return { success: true };
        } catch (error) {
            return { success: false, error: error?.message || String(error) };
        }
    });

    ipcMain.handle('browser:clear-data', async (event) => {
        if (!isAllowedSender(event)) return { success: false, error: 'Unauthorized sender' };
        try {
            const ses = getGuestSession();
            await ses.clearStorageData({ storages: SAFE_CLEAR_STORAGE_TYPES });
            await ses.clearCache();
            return { success: true };
        } catch (error) {
            return { success: false, error: error?.message || String(error) };
        }
    });
}

function dispose() {
    for (const channel of CHANNELS) ipcMain.removeHandler(channel);
}

module.exports = {
    BROWSER_PARTITION,
    CHANNELS,
    isBrowserWindowSender: browserCore.isDesktop,
    attachToWindow,
    initialize,
    dispose,
    isAllowedDownloadUrl,
    isAllowedGuestPermission,
    isAllowedGuestRequest,
    isAllowedGuestUrl,
    isAllowedPopupUrl,
    isPopupWindowRequest,
    buildLockedPopupWindowOptions,
    BUILTIN_PDF_VIEWER_EXTENSION_ID,
    SAFE_CLEAR_STORAGE_TYPES,
    SAFE_GUEST_PERMISSIONS,
    CLOUDFLARE_CHALLENGE_HOSTS,
    GOOGLE_AUTH_HOSTS,
    GOOGLE_AUTH_GATEWAY_URL_FILTER,
    isSideBrowserPopupContents,
    isBlockedInlineExecutableDownload,
    resolveSafeDownloadDefaultPath,
    sanitizeDownloadFilename,
    warmTopLevelSitesFromCookies,
    recordTopLevelSite,
    siteOf,
    matchSidePaneShortcut,
    sanitizeBrowserUserAgent,
    resolveBrowserAcceptLanguages,
    resolveGoogleAuthUserAgent,
    resolveFallbackNativeElectronUserAgent,
    shouldApplyGoogleAuthGateway,
    applyGoogleAuthRequestHeaders,
    applyCloudflareChallengeRequestHeaders,
    syncGuestAuthUserAgent,
};
