// modules/ipc/tavernHandlers.js
// VCPChatTarven 高级回复 - 主进程 IPC 处理 + 给主进程其他模块（如 groupchat）使用的辅助函数

const { ipcMain } = require('electron');
const fs = require('fs-extra');
const path = require('path');
const tavernEngine = require('../tavernRulesEngine');
const { HOSTED_NATIVE_FC_RULE, HOSTED_NATIVE_FC_KEY, HOSTED_NATIVE_FC_SCOPES, normalizeDescription, hostedNativeFcRule } = require('../chat/hostedNativeFc');

let TAVERN_USER_CONFIG_FILE = null;
let TAVERN_OFFICIAL_CONFIG_FILE = null;
let ipcHandlersRegistered = false;
let cachedStore = null;
let mutationQueue = Promise.resolve();
function mutateRules(action) {
    const task = mutationQueue.catch(() => {}).then(action);
    mutationQueue = task;
    return task;
}
let cachedUserMtime = 0;
let cachedOfficialMtime = 0;

function ensureFiles() {
    if (!TAVERN_USER_CONFIG_FILE || !TAVERN_OFFICIAL_CONFIG_FILE) return;
    fs.ensureDirSync(path.dirname(TAVERN_USER_CONFIG_FILE));
    if (!fs.existsSync(TAVERN_USER_CONFIG_FILE)) {
        fs.writeJsonSync(TAVERN_USER_CONFIG_FILE, { version: 3, rules: [] }, { spaces: 2 });
    }
    if (!fs.existsSync(TAVERN_OFFICIAL_CONFIG_FILE)) {
        fs.writeJsonSync(TAVERN_OFFICIAL_CONFIG_FILE, { version: 3, rules: [] }, { spaces: 2 });
    }
}

function readBothStoresSync() {
    ensureFiles();
    return {
        userStore: fs.readJsonSync(TAVERN_USER_CONFIG_FILE),
        officialStore: fs.readJsonSync(TAVERN_OFFICIAL_CONFIG_FILE)
    };
}

async function readStore() {
    if (!TAVERN_USER_CONFIG_FILE || !TAVERN_OFFICIAL_CONFIG_FILE) {
        return tavernEngine.combineRuleStores({ version: 3, rules: [] }, { version: 3, rules: [] });
    }
    try {
        ensureFiles();
        const [userStat, officialStat] = await Promise.all([
            fs.stat(TAVERN_USER_CONFIG_FILE),
            fs.stat(TAVERN_OFFICIAL_CONFIG_FILE)
        ]);
        if (!cachedStore ||
            userStat.mtimeMs !== cachedUserMtime ||
            officialStat.mtimeMs !== cachedOfficialMtime) {
            const [userStore, officialStore] = await Promise.all([
                fs.readJson(TAVERN_USER_CONFIG_FILE),
                fs.readJson(TAVERN_OFFICIAL_CONFIG_FILE)
            ]);
            cachedStore = combineStores(officialStore, userStore);
            cachedUserMtime = userStat.mtimeMs;
            cachedOfficialMtime = officialStat.mtimeMs;
        }
        return cachedStore;
    } catch (error) {
        console.error('[TavernHandlers] Failed to read tavern stores:', error);
        return tavernEngine.combineRuleStores({ version: 3, rules: [] }, { version: 3, rules: [] });
    }
}

function readStoreSync() {
    if (!TAVERN_USER_CONFIG_FILE || !TAVERN_OFFICIAL_CONFIG_FILE) {
        return tavernEngine.combineRuleStores({ version: 3, rules: [] }, { version: 3, rules: [] });
    }
    try {
        ensureFiles();
        const userStat = fs.statSync(TAVERN_USER_CONFIG_FILE);
        const officialStat = fs.statSync(TAVERN_OFFICIAL_CONFIG_FILE);
        if (!cachedStore ||
            userStat.mtimeMs !== cachedUserMtime ||
            officialStat.mtimeMs !== cachedOfficialMtime) {
            const stores = readBothStoresSync();
            cachedStore = combineStores(stores.officialStore, stores.userStore);
            cachedUserMtime = userStat.mtimeMs;
            cachedOfficialMtime = officialStat.mtimeMs;
        }
        return cachedStore;
    } catch (error) {
        console.error('[TavernHandlers] Failed to read tavern stores (sync):', error);
        return tavernEngine.combineRuleStores({ version: 3, rules: [] }, { version: 3, rules: [] });
    }
}

function combineStores(officialStore, userStore) {
    const store = tavernEngine.combineRuleStores(officialStore, userStore);
    store.rules = store.rules.filter(rule => rule.id !== HOSTED_NATIVE_FC_RULE.id);
    return { ...store, ...hostedPreferences(userStore) };
}

function hostedPreferences(store) {
    return {
        hostedNativeFcEnabled: store?.hostedNativeFcEnabled === true,
        hostedNativeFcScope: HOSTED_NATIVE_FC_SCOPES.includes(store?.hostedNativeFcScope) ? store.hostedNativeFcScope : 'agent',
        hostedNativeFcDescription: normalizeDescription(store?.hostedNativeFcDescription),
    };
}

function presentStore(store) {
    return { ...store, rules: [hostedNativeFcRule(store), ...store.rules] };
}

async function setHostedNativeFc(patch) {
    try {
        const userStore = await fs.readJson(TAVERN_USER_CONFIG_FILE);
        await fs.writeJson(TAVERN_USER_CONFIG_FILE, { ...userStore, ...hostedPreferences({ ...userStore, ...patch }) }, { spaces: 2 });
        cachedStore = null;
        return { success: true, store: presentStore(await readStore()) };
    } catch (error) {
        return { success: false, error: error.message };
    }
}

async function writeStore(store) {
    if (!TAVERN_USER_CONFIG_FILE || !TAVERN_OFFICIAL_CONFIG_FILE) {
        return { success: false, error: 'Tavern config paths not initialized.' };
    }
    try {
        const previous = await readStore();
        const rules = (Array.isArray(store?.rules) ? store.rules : []).filter(rule => rule?.id !== HOSTED_NATIVE_FC_RULE.id);
        const split = tavernEngine.splitRuleStore({ ...store, rules });
        Object.assign(split.userStore, hostedPreferences(previous));
        await fs.ensureDir(path.dirname(TAVERN_USER_CONFIG_FILE));
        await Promise.all([
            fs.writeJson(TAVERN_USER_CONFIG_FILE, split.userStore, { spaces: 2 }),
            fs.writeJson(TAVERN_OFFICIAL_CONFIG_FILE, split.officialStore, { spaces: 2 })
        ]);
        const [userStat, officialStat] = await Promise.all([
            fs.stat(TAVERN_USER_CONFIG_FILE),
            fs.stat(TAVERN_OFFICIAL_CONFIG_FILE)
        ]);
        cachedUserMtime = userStat.mtimeMs;
        cachedOfficialMtime = officialStat.mtimeMs;
        cachedStore = combineStores(split.officialStore, split.userStore);
        return { success: true, store: presentStore(cachedStore) };
    } catch (error) {
        console.error('[TavernHandlers] Failed to write tavern stores:', error);
        return { success: false, error: error.message };
    }
}

/**
 * 初始化 IPC handlers
 * @param {object} context
 * @param {string} context.APP_DATA_ROOT_IN_PROJECT
 */
function initialize(context) {
    if (!context || !context.APP_DATA_ROOT_IN_PROJECT) {
        console.error('[TavernHandlers] APP_DATA_ROOT_IN_PROJECT is required.');
        return;
    }
    TAVERN_USER_CONFIG_FILE = path.join(context.APP_DATA_ROOT_IN_PROJECT, 'VCPChatTarven.json');
    TAVERN_OFFICIAL_CONFIG_FILE = path.join(context.APP_DATA_ROOT_IN_PROJECT, 'VCPChatTarven.official.json');
    ensureFiles();
    // 预热缓存
    readStoreSync();

    if (ipcHandlersRegistered) return;

    ipcMain.handle('tavern:get-rules', async () => {
        const store = await readStore();
        return { success: true, store: presentStore(store) };
    });

    ipcMain.handle('tavern:save-rules', async (_event, store) => {
        return await mutateRules(() => writeStore(store));
    });

    ipcMain.handle('tavern:toggle-rule-enabled', async (_event, key) => mutateRules(async () => {
        const store = structuredClone(await readStore());
        if (key === HOSTED_NATIVE_FC_KEY) return setHostedNativeFc({ hostedNativeFcEnabled: store.hostedNativeFcEnabled !== true });
        const target = store.rules.find(rule => `${rule.source}:${rule.id}` === key);
        if (!target) return { success: false, error: 'Rule not found.' };
        target.enabled = target.enabled === false;
        return writeStore(store);
    }));

    ipcMain.handle('tavern:set-rule-enabled', async (_event, ruleId, enabled) => mutateRules(async () => {
        const store = structuredClone(await readStore());
        if (ruleId === HOSTED_NATIVE_FC_RULE.id) return setHostedNativeFc({ hostedNativeFcEnabled: enabled === true });
        const target = (store.rules || []).find(r => r.id === ruleId);
        if (!target) {
            return { success: false, error: 'Rule not found.' };
        }
        target.enabled = !!enabled;
        return await writeStore(store);
    }));

    ipcMain.handle('tavern:save-hosted-native-fc', async (_event, patch) => mutateRules(() => {
        if (typeof patch?.enabled !== 'boolean' || !HOSTED_NATIVE_FC_SCOPES.includes(patch.scope) || typeof patch.description !== 'string') {
            return { success: false, error: '无效的原生 FC 设置' };
        }
        return setHostedNativeFc({ hostedNativeFcEnabled: patch.enabled, hostedNativeFcScope: patch.scope, hostedNativeFcDescription: patch.description });
    }));

    const conversationContext = require('../services/conversationContext');
    ipcMain.handle('conversation:resolve-context', async (_event, owner) => {
        try { return await conversationContext.resolve(owner); }
        catch (error) { return { success: false, error: error.message }; }
    });
    ipcMain.handle('conversation:update-override', async (_event, owner, patch) => {
        try { return await conversationContext.update(owner, patch); }
        catch (error) { return { success: false, error: error.message }; }
    });

    ipcHandlersRegistered = true;
    console.log('[TavernHandlers] Initialized. Config files:', {
        user: TAVERN_USER_CONFIG_FILE,
        official: TAVERN_OFFICIAL_CONFIG_FILE
    });
}

/**
 * 给主进程其它模块使用：取规则列表
 * @returns {Array}
 */
function getActiveRules() {
    const store = readStoreSync();
    return Array.isArray(store.rules) ? store.rules : [];
}

module.exports = {
    initialize,
    getActiveRules,
    readStore,
    // 重新导出引擎方法，方便其他主进程模块直接用
    engine: tavernEngine
};