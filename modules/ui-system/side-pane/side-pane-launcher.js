/* Side pane new tab page: assistant profile or portrait, tool / app / notification sections and the open-tab entry registry. */
'use strict';
import { createSidePaneEntries } from './side-pane-entries.js';
import { createLauncherPortrait } from './side-pane-launcher-portrait.js';

/**
 * 新标签页（引导页）：上面个人资料，下面工具 / 应用 / 通知分段。工具入口由各模块通过 registerEntry 自己登记，
 * 「+」按钮和面板空着时展开也按登记的入口决定打开什么。
 *   isNotificationsActive()   通知标签是不是当前标签（通知页是新标签页里的一个分类）
 *   showNotifications() / showLauncher() / hideMenus()
 *   onEntriesChanged()        入口变化后标签条要重新排（「+」按钮可能出现或消失）
 *   homeButton                标签条左边的小房子：总是回到新标签页（上次停在通知分类就回到通知），
 *                             新标签页显示时保持按下
 */
export function createSidePaneLauncher({
    contentContainer,
    addButton = null,
    homeButton = null,
    isNotificationsActive,
    showNotifications,
    showLauncher,
    hideMenus = () => {},
    onEntriesChanged = () => {}
}) {
    const view = contentContainer?.querySelector?.('#sidePaneViewLauncher') || null;
    const doc = (view || contentContainer || addButton)?.ownerDocument || globalThis.document;
    const cleanups = [];
    let disposed = false;

    const find = (parent, selector) => parent?.querySelector?.(selector) || null;
    const list = find(view, '.side-pane-open-tab-list');
    const toolsSection = find(view, '[data-launcher-section="tools"]');
    const profile = find(view, '.side-pane-launcher-profile');
    const profileAvatar = find(profile, '.side-pane-launcher-avatar');
    const profileImage = find(profileAvatar, 'img');
    const profileName = find(profile, '.side-pane-launcher-name');
    const portraitOwner = createLauncherPortrait({ view });
    const segmentTabs = find(view, '.side-pane-launcher-tabs');
    const appsSection = find(view, '[data-launcher-section="apps"]');
    const appGrid = find(appsSection, '.side-pane-launcher-app-grid');
    const notificationsSection = find(view, '[data-launcher-section="notifications"]');
    const notificationsSegmentBtn = find(view, '[data-launcher-tab="notifications"]');
    const toolsGroup = find(toolsSection, '[data-launcher-group="tools"]');
    const recommendedGroup = find(toolsSection, '[data-launcher-group="recommended"]');
    const recommendedRow = find(recommendedGroup, '.side-pane-launcher-recommended-row');
    const recommendedAction = find(recommendedGroup, '.side-pane-launcher-group-action');
    // 工具分类里的通知卡片：只有通知归在新标签页时才有意义，点它就是切到通知分类
    const noticeGroup = notificationsSection ? find(toolsSection, '[data-launcher-group="notifications"]') : null;
    const noticeCard = find(noticeGroup, '.side-pane-launcher-notice');
    const noticeIcon = find(noticeCard, '.side-pane-launcher-notice-icon .vcp-ui-icon');
    const noticeTitle = find(noticeCard, '.side-pane-launcher-notice-title');
    const noticeMeta = find(noticeCard, '.side-pane-launcher-notice-meta');

    let profileProvider = null;
    let profileEdit = null;
    let profileRename = null;
    let profileNameValue = '';
    let nameEdit = null;
    let appsProvider = null;
    let apps = new Map();
    let recommendedProvider = null;
    let recommendedSettings = null;
    let recommended = new Map();
    let segment = 'tools';
    // 新标签页最后停在通知分类上：切到别的标签再点小房子回来时还停在通知
    let homeOnNotifications = false;

    const entriesOwner = createSidePaneEntries({ doc, list, addButton, hideMenus, syncSections, onEntriesChanged });
    const { availableEntries, registerEntry, renderEntries, runEntry } = entriesOwner;

    // ---- 当前助手的头像和名字；每次打开新标签页时现取，改了头像或名字也能跟上 ----
    function renderProfile() {
        if (!profile) return;
        let current = null;
        try {
            current = profileProvider?.() || null;
        } catch (error) {
            console.warn('[SidePaneLauncher] Failed to read launcher profile:', error);
        }
        profile.hidden = !current;
        // 助手设置里选了「头像」时立绘文件还在，只是首页不用它
        const showPortrait = current?.portraitDisplay?.header !== 'avatar';
        renderPortrait(showPortrait ? current?.portraits || null : null, current?.portraitDisplay);
        profileEdit = typeof current?.onEditAvatar === 'function' ? current.onEditAvatar : null;
        profileRename = typeof current?.onRename === 'function' ? current.onRename : null;
        if (!current) return;
        profileNameValue = current.name || '';
        if (profileName) {
            // 正在改名时不覆盖输入框
            if (!nameEdit) profileName.value = profileNameValue;
            profileName.readOnly = !profileRename;
            profileName.title = profileRename ? '编辑名称' : '';
        }
        if (profileImage) {
            const src = current.avatarUrl || globalThis.vcpDefaultAvatar?.forItem(current) || 'assets/default_avatar.png';
            if (profileImage.getAttribute('src') !== src) profileImage.setAttribute('src', src);
        }
        if (profileAvatar) {
            profileAvatar.disabled = !profileEdit;
            profileAvatar.setAttribute('aria-label', profileEdit ? '编辑头像' : (current.name || '头像'));
        }
    }

    // 有立绘时顶部换成一张向下渐隐的立绘，圆头像和名字都不显示；没有立绘就是原来的头像。
    // 立绘、浅色版和差分怎么挑、先解码再换、坏图怎么退在 side-pane-launcher-portrait.js；
    // display 是助手配置里的焦点和高度（见 portrait-display.js），跟着换上的那张图一起生效
    function renderPortrait(portraits, display) {
        portraitOwner.render(portraits, display);
    }

    if (profileAvatar) {
        const onAvatarClick = () => {
            if (profileEdit) profileEdit();
        };
        profileAvatar.addEventListener('click', onAvatarClick);
        cleanups.push(() => profileAvatar.removeEventListener('click', onAvatarClick));
    }

    // 名字点一下就能改：回车或点别处保存，Esc 放弃；空名字不保存
    if (profileName) {
        const onNameFocus = () => {
            if (profileName.readOnly || !profileRename) return;
            nameEdit = { rename: profileRename, original: profileNameValue };
        };
        const onNameKeydown = (e) => {
            if (!nameEdit) return;
            if (e.key === 'Enter') {
                e.preventDefault();
                profileName.blur();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                profileName.value = nameEdit.original;
                profileName.blur();
            }
        };
        const onNameBlur = async () => {
            const edit = nameEdit;
            nameEdit = null;
            if (!edit) return;
            const next = profileName.value.trim();
            if (!next || next === edit.original) {
                profileName.value = edit.original;
                return;
            }
            profileName.value = next;
            try {
                const result = await edit.rename(next);
                if (result === false || result?.error) throw new Error(result?.error || 'rename-failed');
                if (profileNameValue === edit.original) profileNameValue = next;
            } catch (error) {
                console.warn('[SidePaneLauncher] Failed to rename:', error);
                if (!nameEdit && profileName.value === next) profileName.value = edit.original;
            }
        };
        profileName.addEventListener('focus', onNameFocus);
        profileName.addEventListener('keydown', onNameKeydown);
        profileName.addEventListener('blur', onNameBlur);
        cleanups.push(() => {
            profileName.removeEventListener('focus', onNameFocus);
            profileName.removeEventListener('keydown', onNameKeydown);
            profileName.removeEventListener('blur', onNameBlur);
        });
    }

    // ---- 工具 / 应用 / 通知 三个分类 ----
    // 通知分类就是状态里的通知标签（关完标签后的兜底也落在这里），工具和应用记在 segment 里；
    // 没有应用来源也没有通知分类时不显示切换条
    function currentSegment() {
        return notificationsSection && isNotificationsActive() ? 'notifications' : segment;
    }

    function syncSections() {
        if (!appsProvider) segment = 'tools';
        const shown = currentSegment();
        if (segmentTabs) {
            segmentTabs.hidden = !appsProvider && !notificationsSection;
            segmentTabs.querySelectorAll('[data-launcher-tab]').forEach(btn => {
                const key = btn.getAttribute('data-launcher-tab');
                btn.hidden = key === 'apps' && !appsProvider;
                const selected = key === shown;
                btn.setAttribute('aria-selected', String(selected));
                btn.tabIndex = selected ? 0 : -1;
            });
        }
        if (view) view.dataset.launcherSegment = shown;
        const hasEntries = availableEntries().length > 0;
        if (toolsGroup) toolsGroup.hidden = !hasEntries;
        if (noticeGroup) noticeGroup.hidden = !noticeCard;
        if (toolsSection) toolsSection.hidden = shown !== 'tools' || (!hasEntries && recommended.size === 0 && !noticeCard);
        if (appsSection) appsSection.hidden = shown !== 'apps';
        if (notificationsSection) notificationsSection.hidden = shown !== 'notifications';
    }

    function selectSegment(next) {
        if (next === 'notifications' && notificationsSection) {
            showNotifications();
            return;
        }
        const target = next === 'apps' && appsProvider ? 'apps' : 'tools';
        if (isNotificationsActive()) {
            segment = target;
            showLauncher();
            return;
        }
        if (target === segment) return;
        segment = target;
        renderSegment();
        syncSections();
    }

    function readItems(provider, what) {
        try {
            return provider?.() || [];
        } catch (error) {
            console.warn(`[SidePaneLauncher] Failed to read launcher ${what}:`, error);
            return [];
        }
    }

    // 应用页和推荐共用的大图标卡片；返回 id -> 条目，点击时按所在区域查表
    function renderCards(container, items) {
        const registry = new Map();
        const mounts = [];
        container.replaceChildren(...items.filter(app => app?.id && !registry.has(app.id)).map(app => {
            registry.set(app.id, app);
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = 'side-pane-launcher-app';
            btn.setAttribute('data-launcher-app', app.id);
            if (app.title) btn.title = app.title;
            const iconEl = doc.createElement('span');
            iconEl.className = 'side-pane-launcher-app-icon';
            iconEl.setAttribute('aria-hidden', 'true');
            const labelEl = doc.createElement('span');
            labelEl.className = 'side-pane-launcher-app-label';
            labelEl.textContent = app.label || app.id;
            btn.append(iconEl, labelEl);
            if (typeof app.mountIcon === 'function') mounts.push(() => app.mountIcon(btn, iconEl));
            return btn;
        }));
        mounts.forEach(mount => {
            try {
                mount();
            } catch (error) {
                console.warn('[SidePaneLauncher] Failed to draw launcher app icon:', error);
            }
        });
        return registry;
    }

    function renderApps() {
        if (!appGrid) return;
        apps = renderCards(appGrid, readItems(appsProvider, 'apps'));
    }

    function renderRecommended() {
        if (recommendedRow) {
            recommended = renderCards(recommendedRow, recommendedProvider ? readItems(recommendedProvider, 'recommendations') : []);
        }
        if (recommendedGroup) recommendedGroup.hidden = recommended.size === 0;
        if (recommendedAction) recommendedAction.hidden = !recommendedSettings;
        syncSections();
    }

    function renderSegment() {
        if (segment === 'apps') renderApps();
        else renderRecommended();
    }

    async function runApp(app, open) {
        if (typeof open !== 'function' || disposed) return;
        try {
            await open();
        } catch (error) {
            console.error(`[SidePaneLauncher] Failed to open app "${app.id}":`, error);
        }
    }

    if (segmentTabs) {
        const onTabsKeydown = (e) => {
            if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
            const tabs = [...segmentTabs.querySelectorAll('[data-launcher-tab]:not([hidden])')];
            const index = tabs.findIndex(btn => btn.getAttribute('data-launcher-tab') === currentSegment());
            const next = tabs[(index + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
            if (!next) return;
            e.preventDefault();
            selectSegment(next.getAttribute('data-launcher-tab'));
            next.focus();
        };
        segmentTabs.addEventListener('keydown', onTabsKeydown);
        cleanups.push(() => segmentTabs.removeEventListener('keydown', onTabsKeydown));
    }

    if (view) {
        const getAppForButton = button => (recommendedRow?.contains(button) ? recommended : apps)
            .get(button.getAttribute('data-launcher-app'));
        const onViewClick = (e) => {
            const entryBtn = e.target.closest('[data-open-tab-entry]');
            if (entryBtn) {
                runEntry(entryBtn.getAttribute('data-open-tab-entry'));
                return;
            }
            const segmentBtn = e.target.closest('[data-launcher-tab]');
            if (segmentBtn) {
                selectSegment(segmentBtn.getAttribute('data-launcher-tab'));
                return;
            }
            const appBtn = e.target.closest('[data-launcher-app]');
            if (appBtn) {
                const app = getAppForButton(appBtn);
                void runApp(app, app?.open);
                return;
            }
            if (recommendedAction?.contains(e.target)) {
                try {
                    recommendedSettings?.();
                } catch (error) {
                    console.error('[SidePaneLauncher] Failed to open recommendation settings:', error);
                }
            }
        };
        const onAppContextMenu = event => {
            const button = event.target.closest('[data-launcher-app]');
            if (!button) return;
            const app = getAppForButton(button);
            if (typeof app?.openWindow !== 'function') return;
            event.preventDefault();
            event.stopPropagation();
            void runApp(app, app.openWindow);
        };
        view.addEventListener('click', onViewClick);
        view.addEventListener('contextmenu', onAppContextMenu);
        cleanups.push(() => view.removeEventListener('click', onViewClick));
        cleanups.push(() => view.removeEventListener('contextmenu', onAppContextMenu));
    }

    if (noticeCard) {
        const onNoticeClick = (e) => {
            e.stopPropagation();
            hideMenus();
            showNotifications();
        };
        noticeCard.addEventListener('click', onNoticeClick);
        cleanups.push(() => noticeCard.removeEventListener('click', onNoticeClick));
    }

    const NOTICE_TITLES = { open: 'VCPLog 已连接', connecting: 'VCPLog 连接中' };

    // 卡片标题只说连没连上；没连上时把原因（未配置、断开码等）和待办数一起放在第二行
    function renderNotice(current) {
        if (!noticeCard) return;
        const status = current.status || 'unknown';
        noticeCard.dataset.status = status;
        const title = NOTICE_TITLES[status] || 'VCPLog 未连接';
        if (noticeTitle) noticeTitle.textContent = title;
        if (noticeIcon) noticeIcon.textContent = status === 'open' || status === 'connecting' ? 'notifications' : 'notifications_off';
        const detail = (current.text || '').replace(/^VCPLog\s*[:：]?\s*/i, '').trim();
        const pending = Number(current.pending) || 0;
        const errors = Number(current.errors) || 0;
        const parts = [];
        if (!NOTICE_TITLES[status] && detail) parts.push(detail);
        if (pending > 0) parts.push(`${pending} 项待审批`);
        if (errors > 0) parts.push(`${errors} 条错误`);
        if (parts.length === 0) parts.push(status === 'open' ? '暂无待处理' : '点击查看通知');
        const meta = parts.join(' · ');
        if (noticeMeta) noticeMeta.textContent = meta;
        noticeCard.dataset.attention = pending > 0 ? 'pending' : errors > 0 ? 'error' : '';
        noticeCard.setAttribute('aria-label', `${title}，${meta}，打开通知`);
    }

    if (addButton) {
        // 和浏览器一样，「+」打开新标签页；只登记了一个入口时直接打开它
        const onAddClick = (e) => {
            e.stopPropagation();
            const entries = availableEntries();
            if (entries.length === 0) return;
            if (entries.length === 1) {
                runEntry(entries[0].id);
                return;
            }
            hideMenus();
            showLauncher();
        };
        addButton.addEventListener('click', onAddClick);
        cleanups.push(() => addButton.removeEventListener('click', onAddClick));
    }

    if (homeButton) {
        // 小房子和「+」打开的是同一个新标签页，只是不走「只有一个入口就直接打开」的捷径，
        // 切到别的标签以后点它总能回来
        const onHomeClick = (e) => {
            e.stopPropagation();
            hideMenus();
            if (homeOnNotifications && notificationsSection) showNotifications();
            else showLauncher();
        };
        homeButton.addEventListener('click', onHomeClick);
        cleanups.push(() => homeButton.removeEventListener('click', onHomeClick));
    }

    return Object.freeze({
        // 通知放进新标签页的“通知”分类时，通知页仍是首页/兜底，只是不再占标签条上的位置
        hostsNotifications: Boolean(notificationsSection),
        availableEntries,
        registerEntry,
        renderEntries,
        renderProfile,
        renderSegment,
        syncSections,

        syncHome(active) {
            if (active) homeOnNotifications = Boolean(notificationsSection) && isNotificationsActive();
            if (!homeButton) return;
            homeButton.classList.toggle('active', Boolean(active));
            homeButton.setAttribute('aria-pressed', active ? 'true' : 'false');
        },

        // 面板里没有可关的标签时展开：只有一个入口就直接打开它，否则显示新标签页
        async expandFromEmpty() {
            const entries = availableEntries();
            if (entries.length === 1) await runEntry(entries[0].id);
            else showLauncher();
        },

        syncStatus(current) {
            if (!current) return;
            renderNotice(current);
            if (!notificationsSegmentBtn) return;
            const segmentDot = notificationsSegmentBtn.querySelector('.side-pane-launcher-tab-status');
            if (segmentDot) segmentDot.dataset.status = current.status || 'unknown';
            const label = (current.text || '').replace(/:\s*/, ' ');
            notificationsSegmentBtn.title = label;
            if (label) notificationsSegmentBtn.setAttribute('aria-label', `通知，${label}`);
            else notificationsSegmentBtn.removeAttribute('aria-label');
        },

        setProfileProvider(provider) {
            profileProvider = typeof provider === 'function' ? provider : null;
            renderProfile();
        },

        /** 情绪源给出的画面（{ state, emotion, ... }），有差分立绘时换成对应的那张 */
        setPortraitFrame(frame) {
            portraitOwner.setFrame(frame);
        },

        setAppsProvider(provider) {
            appsProvider = typeof provider === 'function' ? provider : null;
            if (!appsProvider) segment = 'tools';
            syncSections();
            if (segment === 'apps') renderApps();
        },

        setRecommendedProvider(provider, { onSettings = null } = {}) {
            recommendedProvider = typeof provider === 'function' ? provider : null;
            recommendedSettings = typeof onSettings === 'function' ? onSettings : null;
            renderRecommended();
        },

        refreshRecommended() {
            renderRecommended();
        },

        dispose() {
            disposed = true;
            entriesOwner.dispose();
            portraitOwner.dispose();
            cleanups.forEach(cleanup => cleanup());
            cleanups.length = 0;
        }
    });
}
