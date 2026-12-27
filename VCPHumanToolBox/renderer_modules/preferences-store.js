// VCPHumanToolBox/renderer_modules/preferences-store.js
// 独立读写 AppData/humantoolbox-prefs.json，彻底切断对全局 AppData/settings.json 的污染与并发写覆盖。

const MAX_SAVED_DRAFTS = 36;
const MAX_SCALAR_DRAFT_LEN = 16_384;

function sanitizeDraftPayload(draftObj) {
    if (!draftObj || typeof draftObj !== 'object' || Array.isArray(draftObj)) return {};
    const clean = {};
    for (const [key, val] of Object.entries(draftObj)) {
        if (val === undefined || val === null) continue;
        if (typeof val === 'string') {
            // 排除 Base64 data:image 大体积数据落入偏好文件
            if (val.startsWith('data:image/') || val.length > MAX_SCALAR_DRAFT_LEN) continue;
            clean[key] = val;
        } else if (typeof val === 'number' || typeof val === 'boolean') {
            clean[key] = val;
        } else if (Array.isArray(val) || typeof val === 'object') {
            try {
                const serialized = JSON.stringify(val);
                if (serialized.length <= MAX_SCALAR_DRAFT_LEN && !serialized.includes('data:image/')) {
                    clean[key] = val;
                }
            } catch {
                // ignore unserializable draft fields
            }
        }
    }
    return clean;
}

export function createPreferencesStore(api, { debounceMs = 350 } = {}) {
    let state = {
        pinnedTools: [],
        callerMaid: '',
        themeOverride: null,
        drafts: {}
    };
    let saveTimer = null;
    let saveLoopPromise = null;
    let dirtyWhileSaving = false;

    function normalizeState(raw) {
        const pinnedTools = Array.isArray(raw?.pinnedTools)
            ? [...new Set(raw.pinnedTools.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))]
            : [];
        const callerMaid = typeof raw?.callerMaid === 'string' ? raw.callerMaid.trim() : '';
        const themeOverride = (raw?.themeOverride === 'light' || raw?.themeOverride === 'dark')
            ? raw.themeOverride
            : null;
        const drafts = {};
        if (raw?.drafts && typeof raw.drafts === 'object' && !Array.isArray(raw.drafts)) {
            const entries = Object.entries(raw.drafts).slice(-MAX_SAVED_DRAFTS);
            for (const [draftKey, draftVal] of entries) {
                drafts[draftKey] = sanitizeDraftPayload(draftVal);
            }
        }
        return { pinnedTools, callerMaid, themeOverride, drafts };
    }

    async function load() {
        try {
            if (typeof api?.htLoadPrefs === 'function') {
                const loaded = await api.htLoadPrefs();
                state = normalizeState(loaded);
            }
        } catch (err) {
            console.warn('[HumanToolBox][Prefs] Failed to load prefs:', err);
        }
        return getSnapshot();
    }

    async function flushSave() {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
        if (typeof api?.htSavePrefs !== 'function') return { success: false };

        dirtyWhileSaving = true;
        if (saveLoopPromise) {
            return saveLoopPromise;
        }

        saveLoopPromise = (async () => {
            let lastResult = { success: true };
            while (dirtyWhileSaving) {
                dirtyWhileSaving = false;
                const snapshot = getSnapshot();
                try {
                    lastResult = await api.htSavePrefs(snapshot);
                } catch (err) {
                    console.warn('[HumanToolBox][Prefs] Failed to save prefs:', err);
                    lastResult = { success: false, error: err?.message };
                }
            }
            return lastResult;
        })().finally(() => {
            saveLoopPromise = null;
        });

        return saveLoopPromise;
    }

    function scheduleSave() {
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = null;
            flushSave();
        }, debounceMs);
    }

    function getSnapshot() {
        return {
            pinnedTools: [...state.pinnedTools],
            callerMaid: state.callerMaid,
            themeOverride: state.themeOverride,
            drafts: { ...state.drafts }
        };
    }

    function isPinned(id) {
        return state.pinnedTools.includes(id);
    }

    function togglePinned(id) {
        const key = String(id || '').trim();
        if (!key) return false;
        const idx = state.pinnedTools.indexOf(key);
        let pinned = false;
        if (idx >= 0) {
            state.pinnedTools.splice(idx, 1);
        } else {
            state.pinnedTools.unshift(key);
            pinned = true;
        }
        scheduleSave();
        return pinned;
    }

    function setCallerMaid(maid) {
        state.callerMaid = typeof maid === 'string' ? maid.trim() : '';
        scheduleSave();
    }

    function getEffectiveCallerMaid(defaultUserName = 'Human') {
        return state.callerMaid || String(defaultUserName || 'Human').trim() || 'Human';
    }

    function setThemeOverride(theme) {
        state.themeOverride = (theme === 'light' || theme === 'dark') ? theme : null;
        scheduleSave();
    }

    function getDraft(draftKey) {
        return state.drafts[draftKey] ? { ...state.drafts[draftKey] } : {};
    }

    function setDraft(draftKey, draftValues) {
        if (!draftKey) return;
        const sanitized = sanitizeDraftPayload(draftValues);
        delete state.drafts[draftKey];
        if (Object.keys(sanitized).length > 0) {
            state.drafts[draftKey] = sanitized;
        }
        const keys = Object.keys(state.drafts);
        while (keys.length > MAX_SAVED_DRAFTS) {
            const oldest = keys.shift();
            delete state.drafts[oldest];
        }
        scheduleSave();
    }

    function clearDraft(draftKey) {
        if (draftKey && Object.hasOwn(state.drafts, draftKey)) {
            delete state.drafts[draftKey];
            scheduleSave();
        }
    }

    return {
        load,
        flushSave,
        scheduleSave,
        getSnapshot,
        isPinned,
        togglePinned,
        setCallerMaid,
        getEffectiveCallerMaid,
        setThemeOverride,
        getDraft,
        setDraft,
        clearDraft
    };
}
