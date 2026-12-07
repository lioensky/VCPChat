// modules/ipc/tavernHandlers.js
// VCPChatTarven 高级回复 - 主进程 IPC 处理 + 给主进程其他模块（如 groupchat）使用的辅助函数

const { ipcMain } = require('electron');
const fs = require('fs-extra');
const path = require('path');
const tavernEngine = require('../tavernRulesEngine');
const { HOSTED_NATIVE_FC_RULE, HOSTED_NATIVE_FC_KEY, HOSTED_NATIVE_FC_SCOPES, normalizeDescription, hostedNativeFcRule } = require('../chat/hostedNativeFc');

let TAVERN_USER_CONFIG_FILE = null;
let TAVERN_OFFICIAL_CONFIG_FILE = null;
let TAVERN_BACKUP_FILE = null;
let TAVERN_MIGRATION_BACKUP_FILE = null;
let ipcHandlersRegistered = false;
let cachedStore = null;
let mutationQueue = Promise.resolve();
function mutateRules(action) {
    const task = mutationQueue.catch(() => {}).then(action);
    mutationQueue = task;
    return task;
}
let cachedUserMtime = 0;
let cachedUserSize = -1;
let cachedOfficialMtime = 0;
let cachedOfficialSize = -1;
let writeGeneration = 0;
let cachedGeneration = -1;
let corruptUserStoreError = null;

function emptyOfficialStore() {
    return { version: 3, rules: [] };
}

function emptyUserStore() {
    return { version: 3, rules: [], officialOverrides: {} };
}

function isJsonSyntaxError(error) {
    if (!error) return false;
    return error instanceof SyntaxError || /Unexpected|JSON/i.test(String(error.message || ''));
}

function ensureUserFile() {
    if (!TAVERN_USER_CONFIG_FILE) return;
    fs.ensureDirSync(path.dirname(TAVERN_USER_CONFIG_FILE));
    if (!fs.existsSync(TAVERN_USER_CONFIG_FILE)) {
        fs.writeJsonSync(TAVERN_USER_CONFIG_FILE, emptyUserStore(), { spaces: 2 });
    }
}

async function statIfExistsAsync(filePath) {
    if (!filePath) return null;
    try {
        return await fs.stat(filePath);
    } catch (error) {
        if (error && error.code === 'ENOENT') return null;
        throw error;
    }
}

function statIfExistsSync(filePath) {
    if (!filePath) return null;
    try {
        return fs.statSync(filePath);
    } catch (error) {
        if (error && error.code === 'ENOENT') return null;
        throw error;
    }
}

async function readOfficialStoreAsync() {
    const stat = await statIfExistsAsync(TAVERN_OFFICIAL_CONFIG_FILE);
    if (!stat) {
        return { officialStore: emptyOfficialStore(), mtimeMs: 0, size: 0 };
    }
    try {
        const officialStore = await fs.readJson(TAVERN_OFFICIAL_CONFIG_FILE);
        return { officialStore, mtimeMs: stat.mtimeMs, size: stat.size };
    } catch (error) {
        if (error && error.code === 'ENOENT') {
            return { officialStore: emptyOfficialStore(), mtimeMs: 0, size: 0 };
        }
        console.error('[TavernHandlers] Failed to read official store (readonly fallback):', {
            file: TAVERN_OFFICIAL_CONFIG_FILE,
            error: error.message
        });
        return { officialStore: emptyOfficialStore(), mtimeMs: stat.mtimeMs, size: stat.size };
    }
}

function readOfficialStoreSync() {
    const stat = statIfExistsSync(TAVERN_OFFICIAL_CONFIG_FILE);
    if (!stat) {
        return { officialStore: emptyOfficialStore(), mtimeMs: 0, size: 0 };
    }
    try {
        const officialStore = fs.readJsonSync(TAVERN_OFFICIAL_CONFIG_FILE);
        return { officialStore, mtimeMs: stat.mtimeMs, size: stat.size };
    } catch (error) {
        if (error && error.code === 'ENOENT') {
            return { officialStore: emptyOfficialStore(), mtimeMs: 0, size: 0 };
        }
        console.error('[TavernHandlers] Failed to read official store sync (readonly fallback):', {
            file: TAVERN_OFFICIAL_CONFIG_FILE,
            error: error.message
        });
        return { officialStore: emptyOfficialStore(), mtimeMs: stat.mtimeMs, size: stat.size, corrupted: true };
    }
}

async function readUserStoreAsync() {
    ensureUserFile();
    const stat = await fs.stat(TAVERN_USER_CONFIG_FILE);
    try {
        const userStore = await fs.readJson(TAVERN_USER_CONFIG_FILE);
        corruptUserStoreError = null;
        return { userStore, mtimeMs: stat.mtimeMs, size: stat.size };
    } catch (error) {
        if (!isJsonSyntaxError(error)) throw error;
        corruptUserStoreError = error.message;
        console.error('[TavernHandlers] Corrupt user store detected, attempting backup fallback:', {
            file: TAVERN_USER_CONFIG_FILE,
            backup: TAVERN_BACKUP_FILE,
            error: error.message
        });
        if (TAVERN_BACKUP_FILE && await fs.pathExists(TAVERN_BACKUP_FILE)) {
            try {
                const backupStore = await fs.readJson(TAVERN_BACKUP_FILE);
                return { userStore: backupStore, mtimeMs: stat.mtimeMs, size: stat.size, recoveredFromBackup: true };
            } catch (backupError) {
                console.error('[TavernHandlers] Backup store also unreadable:', {
                    backup: TAVERN_BACKUP_FILE,
                    error: backupError.message
                });
            }
        }
        return { userStore: emptyUserStore(), mtimeMs: stat.mtimeMs, size: stat.size, recoveredFromBackup: false };
    }
}

function readUserStoreSync() {
    ensureUserFile();
    const stat = fs.statSync(TAVERN_USER_CONFIG_FILE);
    try {
        const userStore = fs.readJsonSync(TAVERN_USER_CONFIG_FILE);
        corruptUserStoreError = null;
        return { userStore, mtimeMs: stat.mtimeMs, size: stat.size };
    } catch (error) {
        if (!isJsonSyntaxError(error)) throw error;
        corruptUserStoreError = error.message;
        console.error('[TavernHandlers] Corrupt user store detected (sync), attempting backup fallback:', {
            file: TAVERN_USER_CONFIG_FILE,
            backup: TAVERN_BACKUP_FILE,
            error: error.message
        });
        if (TAVERN_BACKUP_FILE && fs.existsSync(TAVERN_BACKUP_FILE)) {
            try {
                const backupStore = fs.readJsonSync(TAVERN_BACKUP_FILE);
                return { userStore: backupStore, mtimeMs: stat.mtimeMs, size: stat.size, recoveredFromBackup: true };
            } catch (backupError) {
                console.error('[TavernHandlers] Backup store also unreadable (sync):', {
                    backup: TAVERN_BACKUP_FILE,
                    error: backupError.message
                });
            }
        }
        return { userStore: emptyUserStore(), mtimeMs: stat.mtimeMs, size: stat.size, recoveredFromBackup: false };
    }
}

function buildCorruptQuarantinePath() {
    const dir = path.dirname(TAVERN_USER_CONFIG_FILE);
    const stamp = Date.now();
    let candidate = path.join(dir, `VCPChatTarven.corrupt.${stamp}.json`);
    if (fs.existsSync(candidate)) {
        candidate = path.join(dir, `VCPChatTarven.corrupt.${stamp}.${Math.random().toString(36).slice(2, 6)}.json`);
    }
    return candidate;
}

async function writeUserStoreAtomic(nextUserStore) {
    const dir = path.dirname(TAVERN_USER_CONFIG_FILE);
    await fs.ensureDir(dir);

    if (corruptUserStoreError && await fs.pathExists(TAVERN_USER_CONFIG_FILE)) {
        const corruptPath = buildCorruptQuarantinePath();
        await fs.move(TAVERN_USER_CONFIG_FILE, corruptPath, { overwrite: false });
        console.warn('[TavernHandlers] Quarantined corrupt user store before write:', {
            from: TAVERN_USER_CONFIG_FILE,
            to: corruptPath,
            reason: corruptUserStoreError
        });
        corruptUserStoreError = null;
    }

    const tmpPath = path.join(dir, `VCPChatTarven.json.${process.pid}.tmp`);
    await fs.writeJson(tmpPath, nextUserStore, { spaces: 2 });

    if (TAVERN_BACKUP_FILE && !corruptUserStoreError && await fs.pathExists(TAVERN_USER_CONFIG_FILE)) {
        await fs.copyFile(TAVERN_USER_CONFIG_FILE, TAVERN_BACKUP_FILE);
    }

    await fs.move(tmpPath, TAVERN_USER_CONFIG_FILE, { overwrite: true });
    writeGeneration += 1;
}

function writeUserStoreAtomicSync(nextUserStore) {
    const dir = path.dirname(TAVERN_USER_CONFIG_FILE);
    fs.ensureDirSync(dir);

    const tmpPath = path.join(dir, `VCPChatTarven.json.${process.pid}.tmp`);
    fs.writeJsonSync(tmpPath, nextUserStore, { spaces: 2 });

    if (TAVERN_BACKUP_FILE && !corruptUserStoreError && fs.existsSync(TAVERN_USER_CONFIG_FILE)) {
        fs.copyFileSync(TAVERN_USER_CONFIG_FILE, TAVERN_BACKUP_FILE);
    }

    fs.moveSync(tmpPath, TAVERN_USER_CONFIG_FILE, { overwrite: true });
    writeGeneration += 1;
}

function migrateLegacyStoresIfNeededSync() {
    if (!TAVERN_USER_CONFIG_FILE) return;
    let rawUser;
    try {
        rawUser = fs.readJsonSync(TAVERN_USER_CONFIG_FILE);
    } catch (error) {
        if (isJsonSyntaxError(error)) {
            corruptUserStoreError = error.message;
            console.error('[TavernHandlers] Skipping legacy migration because user store is corrupt:', {
                file: TAVERN_USER_CONFIG_FILE,
                error: error.message
            });
        }
        return;
    }

    if (!rawUser || typeof rawUser !== 'object' || Array.isArray(rawUser)) return;
    if (Object.prototype.hasOwnProperty.call(rawUser, 'officialOverrides')) return;

    const { officialStore: rawOfficial, corrupted: officialCorrupted } = readOfficialStoreSync();
    if (officialCorrupted) {
        console.warn('[TavernHandlers] Skipping legacy migration because official store has syntax/conflict errors:', {
            file: TAVERN_OFFICIAL_CONFIG_FILE
        });
        return;
    }

    if (TAVERN_MIGRATION_BACKUP_FILE && !fs.existsSync(TAVERN_MIGRATION_BACKUP_FILE)) {
        fs.writeJsonSync(TAVERN_MIGRATION_BACKUP_FILE, {
            migratedAt: new Date().toISOString(),
            userStore: rawUser,
            officialStore: rawOfficial
        }, { spaces: 2 });
    }

    const migratedUserStore = tavernEngine.harvestLegacyOfficialState(rawOfficial, rawUser);
    Object.assign(migratedUserStore, hostedPreferences(rawUser));
    writeUserStoreAtomicSync(migratedUserStore);
    console.log('[TavernHandlers] Completed one-time legacy official state migration into user store.', {
        overrideCount: Object.keys(migratedUserStore.officialOverrides || {}).length,
        backupFile: TAVERN_MIGRATION_BACKUP_FILE
    });
}

async function readStore() {
    if (!TAVERN_USER_CONFIG_FILE || !TAVERN_OFFICIAL_CONFIG_FILE) {
        return tavernEngine.combineRuleStores(emptyOfficialStore(), emptyUserStore());
    }
    try {
        ensureUserFile();
        const [userStat, officialStat] = await Promise.all([
            fs.stat(TAVERN_USER_CONFIG_FILE),
            statIfExistsAsync(TAVERN_OFFICIAL_CONFIG_FILE)
        ]);
        const officialMtime = officialStat ? officialStat.mtimeMs : 0;
        const officialSize = officialStat ? officialStat.size : 0;
        if (!cachedStore ||
            cachedGeneration !== writeGeneration ||
            userStat.mtimeMs !== cachedUserMtime ||
            userStat.size !== cachedUserSize ||
            officialMtime !== cachedOfficialMtime ||
            officialSize !== cachedOfficialSize) {
            const [userRes, officialRes] = await Promise.all([
                readUserStoreAsync(),
                readOfficialStoreAsync()
            ]);
            cachedStore = combineStores(officialRes.officialStore, userRes.userStore);
            cachedUserMtime = userRes.mtimeMs;
            cachedUserSize = userRes.size;
            cachedOfficialMtime = officialRes.mtimeMs;
            cachedOfficialSize = officialRes.size;
            cachedGeneration = writeGeneration;
        }
        return cachedStore;
    } catch (error) {
        console.error('[TavernHandlers] Failed to read tavern stores:', error);
        return tavernEngine.combineRuleStores(emptyOfficialStore(), emptyUserStore());
    }
}

function readStoreSync() {
    if (!TAVERN_USER_CONFIG_FILE || !TAVERN_OFFICIAL_CONFIG_FILE) {
        return tavernEngine.combineRuleStores(emptyOfficialStore(), emptyUserStore());
    }
    try {
        ensureUserFile();
        const userStat = fs.statSync(TAVERN_USER_CONFIG_FILE);
        const officialStat = statIfExistsSync(TAVERN_OFFICIAL_CONFIG_FILE);
        const officialMtime = officialStat ? officialStat.mtimeMs : 0;
        const officialSize = officialStat ? officialStat.size : 0;
        if (!cachedStore ||
            cachedGeneration !== writeGeneration ||
            userStat.mtimeMs !== cachedUserMtime ||
            userStat.size !== cachedUserSize ||
            officialMtime !== cachedOfficialMtime ||
            officialSize !== cachedOfficialSize) {
            const userRes = readUserStoreSync();
            const officialRes = readOfficialStoreSync();
            cachedStore = combineStores(officialRes.officialStore, userRes.userStore);
            cachedUserMtime = userRes.mtimeMs;
            cachedUserSize = userRes.size;
            cachedOfficialMtime = officialRes.mtimeMs;
            cachedOfficialSize = officialRes.size;
            cachedGeneration = writeGeneration;
        }
        return cachedStore;
    } catch (error) {
        console.error('[TavernHandlers] Failed to read tavern stores (sync):', error);
        return tavernEngine.combineRuleStores(emptyOfficialStore(), emptyUserStore());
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
        const { userStore } = await readUserStoreAsync();
        const nextUserStore = {
            ...userStore,
            ...hostedPreferences({ ...userStore, ...patch })
        };
        await writeUserStoreAtomic(nextUserStore);
        cachedStore = null;
        cachedGeneration = -1;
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
        const [{ officialStore, mtimeMs: officialMtime, size: officialSize }, { userStore: currentUserStore }] = await Promise.all([
            readOfficialStoreAsync(),
            readUserStoreAsync()
        ]);
        const rules = (Array.isArray(store?.rules) ? store.rules : []).filter(rule => rule?.id !== HOSTED_NATIVE_FC_RULE.id);
        const split = tavernEngine.splitRuleStore({ ...store, rules }, officialStore, currentUserStore);
        Object.assign(split.userStore, hostedPreferences(currentUserStore));
        await writeUserStoreAtomic(split.userStore);
        const userStat = await fs.stat(TAVERN_USER_CONFIG_FILE);
        cachedUserMtime = userStat.mtimeMs;
        cachedUserSize = userStat.size;
        cachedOfficialMtime = officialMtime;
        cachedOfficialSize = officialSize;
        cachedGeneration = writeGeneration;
        cachedStore = combineStores(officialStore, split.userStore);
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
    TAVERN_BACKUP_FILE = path.join(context.APP_DATA_ROOT_IN_PROJECT, 'VCPChatTarven.json.backup');
    TAVERN_MIGRATION_BACKUP_FILE = path.join(context.APP_DATA_ROOT_IN_PROJECT, 'VCPChatTarven.migration-backup.json');
    cachedStore = null;
    cachedUserMtime = 0;
    cachedUserSize = -1;
    cachedOfficialMtime = 0;
    cachedOfficialSize = -1;
    cachedGeneration = -1;
    corruptUserStoreError = null;
    ensureUserFile();
    migrateLegacyStoresIfNeededSync();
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