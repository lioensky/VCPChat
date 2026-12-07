// modules/tavernRulesEngine.js
// VCPChatTarven 通用规则引擎 - 纯逻辑，无 Electron 依赖
// 同时支持主进程（CommonJS）和渲染进程（window.TavernRulesEngine）
//
// 规则数据结构:
// {
//   id: string,
//   name: string,
//   type: 'system_suffix' | 'user_suffix' | 'context_inject',
//   enabled: boolean,
//   content: string,
//   scope: 'global' | 'agent' | 'group',
//   builtinKey?: string, // 官方预置的稳定覆盖键
//   isBuiltin?: boolean, // 仅运行时/UI 使用，不持久化
//   // context_inject 专用:
//   role: 'user' | 'assistant',
//   depth: number  // 0 = 上下文末尾, N = 倒数第 N+1 条之前
// }

(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = factory();
    } else {
        root.TavernRulesEngine = factory();
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const INJECTION_HEADER = '[本信息由VCPChat客户端注入]';
    const INJECTION_FOOTER = '[临时注入结束]';

    function cloneRule(rule) {
        return { ...rule };
    }

    /**
     * 用统一的标记包装注入文本
     * @param {string} content
     * @returns {string}
     */
    function wrapInjection(content) {
        const text = (content == null) ? '' : String(content);
        return INJECTION_HEADER + '\n' + text + '\n' + INJECTION_FOOTER;
    }

    /**
     * 根据规则的 wrap 字段决定是否包裹
     * @param {object} rule
     * @returns {string}
     */
    function renderRuleContent(rule) {
        const text = (rule && typeof rule.content === 'string') ? rule.content : '';
        const shouldWrap = !rule || rule.wrap !== false; // 默认包裹
        return shouldWrap ? wrapInjection(text) : text;
    }

    /**
     * 判定一条规则在给定场景下是否生效
     * @param {object} rule
     * @param {'agent'|'group'} scope
     */
    function isRuleActive(rule, scope) {
        if (!rule || rule.enabled === false) return false;
        const ruleScope = rule.scope || 'global';
        if (ruleScope === 'global') return true;
        return ruleScope === scope;
    }

    function filterRulesByType(rules, type, scope) {
        if (!Array.isArray(rules)) return [];
        return rules.filter(function (r) {
            return r && r.type === type && isRuleActive(r, scope) &&
                   typeof r.content === 'string' && r.content.trim() !== '';
        });
    }

    /**
     * 在系统提示词尾部追加 system_suffix 规则
     * @param {string} systemPromptContent
     * @param {Array} rules
     * @param {'agent'|'group'} scope
     * @returns {string}
     */
    function applySystemSuffix(systemPromptContent, rules, scope) {
        const matched = filterRulesByType(rules, 'system_suffix', scope);
        if (matched.length === 0) return systemPromptContent || '';
        const parts = [];
        if (systemPromptContent && systemPromptContent.trim()) {
            parts.push(systemPromptContent.trim());
        }
        for (let i = 0; i < matched.length; i++) {
            parts.push(renderRuleContent(matched[i]));
        }
        return parts.join('\n\n');
    }

    /**
     * 在本次用户消息文本尾部追加 user_suffix 规则
     * 注意：返回值仅用于 VCP 提交，不应写入历史
     * @param {string} userText
     * @param {Array} rules
     * @param {'agent'|'group'} scope
     * @returns {string}
     */
    function applyUserSuffix(userText, rules, scope) {
        const matched = filterRulesByType(rules, 'user_suffix', scope);
        if (matched.length === 0) return userText || '';
        const parts = [];
        if (userText && userText.trim()) {
            parts.push(userText);
        }
        for (let i = 0; i < matched.length; i++) {
            parts.push(renderRuleContent(matched[i]));
        }
        return parts.join('\n\n');
    }

    /**
     * 按 depth 把 context_inject 规则插入到消息数组（不含 system）
     * 复制后返回新数组，不修改输入
     *
     * @param {Array} messages 上下文消息数组（顺序：旧 -> 新）
     * @param {Array} rules
     * @param {'agent'|'group'} scope
     * @param {object} [options]
     * @param {function} [options.makeMessage] (role, contentText) => message  自定义生成消息节点的函数
     * @returns {Array}
     */
    function applyContextInject(messages, rules, scope, options) {
        const matched = filterRulesByType(rules, 'context_inject', scope);
        if (matched.length === 0 || !Array.isArray(messages)) {
            return Array.isArray(messages) ? messages.slice() : [];
        }

        const makeMessage = (options && typeof options.makeMessage === 'function')
            ? options.makeMessage
            : function (role, text) {
                return { role: role, content: text, __tavernInjected: true };
            };

        const result = messages.slice();
        // 按 depth 从大到小处理，避免索引错位
        const sorted = matched.slice().sort(function (a, b) {
            return (Number(b.depth) || 0) - (Number(a.depth) || 0);
        });

        for (let i = 0; i < sorted.length; i++) {
            const rule = sorted[i];
            const role = rule.role === 'assistant' ? 'assistant' : 'user';
            const depth = Math.max(0, Number(rule.depth) || 0);
            const insertIndex = Math.max(0, result.length - depth);
            result.splice(insertIndex, 0, makeMessage(role, renderRuleContent(rule)));
        }
        return result;
    }

    /**
     * 创建一条新规则的默认值
     * @param {string} type
     */
    function createDefaultRule(type) {
        const id = 'rule_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        const base = {
            id: id,
            name: '新规则',
            type: type || 'system_suffix',
            enabled: true,
            content: '',
            scope: 'global',
            wrap: true
        };
        if (type === 'context_inject') {
            base.role = 'user';
            base.depth = 0;
        }
        return base;
    }

    const OFFICIAL_PATCH_FIELDS = ['name', 'type', 'scope', 'wrap', 'content', 'role', 'depth'];
    const VALID_RULE_TYPES = ['system_suffix', 'user_suffix', 'context_inject'];
    const VALID_RULE_SCOPES = ['global', 'agent', 'group'];

    function isPlainObject(value) {
        return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    }

    function isFiniteNonNegativeNumber(value) {
        if (value === null || value === '' || typeof value === 'boolean') return false;
        const num = Number(value);
        return Number.isFinite(num) && num >= 0;
    }

    /**
     * 获取官方规则的稳定覆盖键（优先 builtinKey，回退 id）
     * @param {object} rule
     * @returns {string}
     */
    function getOfficialRuleKey(rule) {
        if (rule && typeof rule.builtinKey === 'string' && rule.builtinKey.trim()) {
            return rule.builtinKey.trim();
        }
        return rule && rule.id != null ? String(rule.id) : '';
    }

    /**
     * 提取官方规则的规范化定义态视图（仅含白名单字段）
     * @param {object} rule
     * @returns {object}
     */
    function canonicalOfficialDefinition(rule) {
        const src = isPlainObject(rule) ? rule : {};
        const type = VALID_RULE_TYPES.indexOf(src.type) !== -1 ? src.type : 'system_suffix';
        const canon = {
            name: typeof src.name === 'string' ? src.name : '未命名规则',
            type: type,
            scope: VALID_RULE_SCOPES.indexOf(src.scope) !== -1 ? src.scope : 'global',
            wrap: src.wrap !== false,
            content: typeof src.content === 'string' ? src.content : ''
        };
        if (type === 'context_inject') {
            canon.role = src.role === 'assistant' ? 'assistant' : 'user';
            canon.depth = Math.max(0, Math.floor(Number(src.depth) || 0));
        }
        return canon;
    }

    /**
     * 计算官方规则定义态的 32-bit FNV-1a 确定性指纹（8 位小写十六进制）
     * @param {object} rule
     * @returns {string}
     */
    function hashOfficialRule(rule) {
        const input = JSON.stringify(canonicalOfficialDefinition(rule));
        let hash = 0x811c9dc5;
        for (let i = 0; i < input.length; i++) {
            hash ^= input.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
        return (hash >>> 0).toString(16).padStart(8, '0');
    }

    function normalizePatchObject(rawPatch) {
        if (!isPlainObject(rawPatch)) return null;
        const patch = {};
        if (typeof rawPatch.name === 'string') patch.name = rawPatch.name;
        if (VALID_RULE_TYPES.indexOf(rawPatch.type) !== -1) patch.type = rawPatch.type;
        if (VALID_RULE_SCOPES.indexOf(rawPatch.scope) !== -1) patch.scope = rawPatch.scope;
        if (typeof rawPatch.wrap === 'boolean') patch.wrap = rawPatch.wrap;
        if (typeof rawPatch.content === 'string') patch.content = rawPatch.content;
        if (rawPatch.role === 'assistant' || rawPatch.role === 'user') patch.role = rawPatch.role;
        if (isFiniteNonNegativeNumber(rawPatch.depth)) {
            patch.depth = Math.max(0, Math.floor(Number(rawPatch.depth)));
        }
        return Object.keys(patch).length > 0 ? patch : null;
    }

    function computeOfficialPatch(candidateRule, baseRule) {
        const edited = canonicalOfficialDefinition(candidateRule);
        const base = canonicalOfficialDefinition(baseRule);
        const diff = {};
        ['name', 'type', 'scope', 'wrap', 'content'].forEach(function (field) {
            if (edited[field] !== base[field]) {
                diff[field] = edited[field];
            }
        });
        if (edited.type === 'context_inject') {
            if (base.type !== 'context_inject') {
                diff.role = edited.role;
                diff.depth = edited.depth;
            } else {
                if (edited.role !== base.role) diff.role = edited.role;
                if (edited.depth !== base.depth) diff.depth = edited.depth;
            }
        }
        return diff;
    }

    /**
     * 规范化官方覆盖字典，剔除非白名单脏数据
     * @param {*} rawOverrides
     * @returns {object}
     */
    function normalizeOfficialOverrides(rawOverrides) {
        if (!isPlainObject(rawOverrides)) return {};
        const result = {};
        Object.keys(rawOverrides).forEach(function (rawKey) {
            const key = typeof rawKey === 'string' ? rawKey.trim() : '';
            if (!key) return;
            const entry = rawOverrides[rawKey];
            if (!isPlainObject(entry)) return;
            const clean = {};
            if (typeof entry.enabled === 'boolean') clean.enabled = entry.enabled;
            if (isFiniteNonNegativeNumber(entry.order)) clean.order = Number(entry.order);
            if (entry.hidden === true) clean.hidden = true;
            if (typeof entry.baseHash === 'string' && entry.baseHash.trim()) {
                clean.baseHash = entry.baseHash.trim();
            }
            const patch = normalizePatchObject(entry.patch);
            if (patch) clean.patch = patch;
            if (Object.keys(clean).length > 0) {
                result[key] = clean;
            }
        });
        return result;
    }

    function cloneOverridesMap(overrides) {
        const out = {};
        Object.keys(overrides).forEach(function (k) {
            const entry = overrides[k];
            const copy = { ...entry };
            if (entry.patch) copy.patch = { ...entry.patch };
            out[k] = copy;
        });
        return out;
    }

    function normalizeSingleRule(r) {
        const t = VALID_RULE_TYPES.indexOf(r.type) !== -1 ? r.type : 'system_suffix';
        const out = {
            id: typeof r.id === 'string' && r.id ? r.id : ('rule_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)),
            name: typeof r.name === 'string' ? r.name : '未命名规则',
            type: t,
            enabled: r.enabled !== false,
            content: typeof r.content === 'string' ? r.content : '',
            scope: VALID_RULE_SCOPES.indexOf(r.scope) !== -1 ? r.scope : 'global',
            wrap: r.wrap !== false // 默认包裹
        };
        if (typeof r.builtinKey === 'string' && r.builtinKey) {
            out.builtinKey = r.builtinKey;
        }
        if (r.source === 'official' || r.source === 'user') {
            out.source = r.source;
        }
        if (r.isBuiltin === true) {
            out.isBuiltin = true;
        }
        if (isFiniteNonNegativeNumber(r.order)) {
            out.order = Math.max(0, Number(r.order));
        }
        if (t === 'context_inject') {
            out.role = r.role === 'assistant' ? 'assistant' : 'user';
            out.depth = Math.max(0, Math.floor(Number(r.depth) || 0));
        }
        return out;
    }

    /**
     * 规范化存储结构，补齐缺失字段
     */
    function normalizeRuleStore(store) {
        if (!store || typeof store !== 'object') {
            return { version: 1, rules: [] };
        }
        const rules = Array.isArray(store.rules) ? store.rules : [];
        const normalized = rules
            .filter(function (r) { return r && typeof r === 'object'; })
            .map(normalizeSingleRule);
        return { version: 1, rules: normalized };
    }

    function buildOfficialDefaultSnapshot(rule) {
        const canon = canonicalOfficialDefinition(rule);
        const snap = {
            id: rule.id,
            name: canon.name,
            type: canon.type,
            enabled: rule.enabled !== false,
            content: canon.content,
            scope: canon.scope,
            wrap: canon.wrap
        };
        if (rule.builtinKey) snap.builtinKey = rule.builtinKey;
        if (canon.type === 'context_inject') {
            snap.role = canon.role;
            snap.depth = canon.depth;
        }
        return snap;
    }

    /**
     * 合并只读官方基座与个人配置（含 officialOverrides）。
     * 来源标记只由文件决定，文件内伪造的标记会被覆盖。
     */
    function combineRuleStores(officialStore, userStore) {
        const officialRaw = normalizeRuleStore(officialStore).rules;
        const rawUserRules = Array.isArray(userStore && userStore.rules) ? userStore.rules : [];
        const userNormalized = normalizeRuleStore(userStore).rules;
        const overrides = cloneOverridesMap(normalizeOfficialOverrides(userStore && userStore.officialOverrides));

        const officialByKey = new Map();
        const officialKeySet = new Set();
        officialRaw.forEach(function (rule) {
            const key = getOfficialRuleKey(rule);
            if (key) {
                officialByKey.set(key, rule);
                officialKeySet.add(key);
            }
            if (rule.id) {
                officialByKey.set(rule.id, rule);
                officialKeySet.add(rule.id);
            }
        });

        // 吸收 v2 遗留的用户侧同 builtinKey 官方覆盖记录，避免重复渲染
        const cleanUserRules = [];
        userNormalized.forEach(function (uRule) {
            const uBuiltinKey = typeof uRule.builtinKey === 'string' ? uRule.builtinKey.trim() : '';
            if (uBuiltinKey && officialKeySet.has(uBuiltinKey)) {
                const matchedOfficial = officialByKey.get(uBuiltinKey);
                if (matchedOfficial) {
                    const key = getOfficialRuleKey(matchedOfficial);
                    if (!overrides[key] && !overrides[matchedOfficial.id]) {
                        const absorbed = { enabled: uRule.enabled !== false };
                        if (Number.isFinite(uRule.order)) absorbed.order = uRule.order;
                        const diffPatch = computeOfficialPatch(uRule, matchedOfficial);
                        if (Object.keys(diffPatch).length > 0) {
                            absorbed.patch = diffPatch;
                            absorbed.baseHash = hashOfficialRule(matchedOfficial);
                        }
                        overrides[key] = absorbed;
                    }
                    return;
                }
            }
            cleanUserRules.push(uRule);
        });

        const hasOfficialOverridesField = Boolean(
            isPlainObject(userStore) &&
            Object.prototype.hasOwnProperty.call(userStore, 'officialOverrides') &&
            isPlainObject(userStore.officialOverrides)
        );
        const hasExistingLayout = Object.keys(overrides).length > 0 ||
            (hasOfficialOverridesField && rawUserRules.some(function (r) { return r && isFiniteNonNegativeNumber(r.order); }));

        let maxKnownOrder = -1;
        cleanUserRules.forEach(function (r) {
            if (Number.isFinite(r.order) && r.order > maxKnownOrder) maxKnownOrder = r.order;
        });
        Object.keys(overrides).forEach(function (k) {
            if (Number.isFinite(overrides[k].order) && overrides[k].order > maxKnownOrder) {
                maxKnownOrder = overrides[k].order;
            }
        });
        let tailOrderCursor = Math.max(maxKnownOrder, officialRaw.length + cleanUserRules.length);

        const hiddenOfficialRules = [];
        const combinedEntries = [];

        officialRaw.forEach(function (rule, index) {
            const key = getOfficialRuleKey(rule);
            const officialDefault = buildOfficialDefaultSnapshot(rule);
            const officialHash = hashOfficialRule(officialDefault);
            const ov = overrides[key] || (rule.id ? overrides[rule.id] : null) || null;

            if (ov && ov.hidden === true) {
                hiddenOfficialRules.push({
                    id: rule.id,
                    builtinKey: rule.builtinKey,
                    key: key,
                    name: rule.name,
                    type: rule.type,
                    scope: rule.scope
                });
                return;
            }

            let order;
            let hasExplicitOrder = false;
            if (ov && Number.isFinite(ov.order)) {
                order = ov.order;
                hasExplicitOrder = true;
            } else if (hasExistingLayout) {
                order = ++tailOrderCursor;
                hasExplicitOrder = false;
            } else {
                order = Number.isFinite(rule.order) ? rule.order : index;
                hasExplicitOrder = Number.isFinite(rule.order);
            }

            const merged = { ...officialDefault };
            const hasPatch = Boolean(ov && ov.patch && Object.keys(ov.patch).length > 0);
            if (hasPatch) {
                OFFICIAL_PATCH_FIELDS.forEach(function (field) {
                    if (Object.prototype.hasOwnProperty.call(ov.patch, field)) {
                        merged[field] = ov.patch[field];
                    }
                });
            }
            if (merged.type !== 'context_inject') {
                delete merged.role;
                delete merged.depth;
            } else {
                merged.role = merged.role === 'assistant' ? 'assistant' : 'user';
                merged.depth = Math.max(0, Math.floor(Number(merged.depth) || 0));
            }

            const enabled = (ov && typeof ov.enabled === 'boolean') ? ov.enabled : officialDefault.enabled;
            const isCustomized = hasPatch;
            const hasOfficialUpdate = Boolean(isCustomized && ov.baseHash && ov.baseHash !== officialHash);

            combinedEntries.push({
                rule: {
                    ...merged,
                    enabled: enabled,
                    source: 'official',
                    isBuiltin: true,
                    order: order,
                    officialHash: officialHash,
                    isCustomized: isCustomized,
                    hasOfficialUpdate: hasOfficialUpdate,
                    officialDefault: { ...officialDefault }
                },
                order: order,
                priority: hasExplicitOrder ? 0 : 1,
                originGroup: 0,
                originIndex: index
            });
        });

        cleanUserRules.forEach(function (rule, index) {
            const hasExplicitOrder = Number.isFinite(rule.order);
            const order = hasExplicitOrder ? rule.order : officialRaw.length + index;
            combinedEntries.push({
                rule: {
                    ...rule,
                    source: 'user',
                    isBuiltin: false,
                    order: order
                },
                order: order,
                priority: 0,
                originGroup: 1,
                originIndex: index
            });
        });

        combinedEntries.sort(function (a, b) {
            if (a.order !== b.order) return a.order - b.order;
            if (a.priority !== b.priority) return a.priority - b.priority;
            if (a.originGroup !== b.originGroup) return a.originGroup - b.originGroup;
            return a.originIndex - b.originIndex;
        });

        return {
            version: 3,
            rules: combinedEntries.map(function (entry) { return entry.rule; }),
            hiddenOfficialRules: hiddenOfficialRules
        };
    }

    function stripRuntimeFields(rule) {
        const out = { ...rule };
        delete out.source;
        delete out.isBuiltin;
        delete out.officialHash;
        delete out.isCustomized;
        delete out.hasOfficialUpdate;
        delete out.officialDefault;
        Object.keys(out).forEach(function (k) {
            if (k.charAt(0) === '_') delete out[k];
        });
        return out;
    }

    /**
     * 把运行时规则按来源拆回：
     * - 标准只读基座模式（传入合法 baseOfficialStore）：官方基座只读保持不变，全部个人排序/开关/编辑/隐藏落入 userStore.officialOverrides
     * - 无基座回退兼容模式（未传 baseOfficialStore）：保持单参数兼容行为并同步写入 officialOverrides
     */
    function splitRuleStore(store, baseOfficialStore, previousUserStore) {
        const hasBaseOfficial = isPlainObject(baseOfficialStore) && Array.isArray(baseOfficialStore.rules);

        if (hasBaseOfficial) {
            const nextOverrides = cloneOverridesMap(
                normalizeOfficialOverrides(previousUserStore && previousUserStore.officialOverrides)
            );
            const prevRawOverrides = normalizeOfficialOverrides(previousUserStore && previousUserStore.officialOverrides);
            const hasPrevOverridesContext = Boolean(
                isPlainObject(previousUserStore) &&
                Object.prototype.hasOwnProperty.call(previousUserStore, 'officialOverrides') &&
                isPlainObject(previousUserStore.officialOverrides)
            );
            const hideSet = new Set();
            if (Array.isArray(store && store.hideOfficialKeys)) {
                store.hideOfficialKeys.forEach(function (rawKey) {
                    const k = typeof rawKey === 'string' ? rawKey.trim() : '';
                    if (k) hideSet.add(k);
                });
            }
            const unhideSet = new Set();
            if (Array.isArray(store && store.unhideOfficialKeys)) {
                store.unhideOfficialKeys.forEach(function (rawKey) {
                    const k = typeof rawKey === 'string' ? rawKey.trim() : '';
                    if (!k) return;
                    unhideSet.add(k);
                    if (nextOverrides[k]) {
                        delete nextOverrides[k].hidden;
                        if (Object.keys(nextOverrides[k]).length === 0) {
                            delete nextOverrides[k];
                        }
                    }
                });
            }

            const baseOfficialNormalized = normalizeRuleStore(baseOfficialStore).rules;
            const baseOfficialMap = new Map();
            baseOfficialNormalized.forEach(function (rule) {
                const key = getOfficialRuleKey(rule);
                if (key) baseOfficialMap.set(key, rule);
                if (rule.id) baseOfficialMap.set(rule.id, rule);
            });

            const rawRules = Array.isArray(store && store.rules) ? store.rules : [];
            const userRules = [];
            const seenActiveOfficialKeys = new Set();

            rawRules.forEach(function (rawRule, index) {
                if (!isPlainObject(rawRule)) return;
                const candidateBuiltinKey = typeof rawRule.builtinKey === 'string' ? rawRule.builtinKey.trim() : '';
                const isOfficial = rawRule.source === 'official' ||
                    rawRule.isBuiltin === true ||
                    Boolean(candidateBuiltinKey && baseOfficialMap.has(candidateBuiltinKey));

                if (!isOfficial) {
                    const cleanUser = stripRuntimeFields(normalizeSingleRule(rawRule));
                    cleanUser.order = index;
                    userRules.push(cleanUser);
                    return;
                }

                const lookupKey = getOfficialRuleKey(rawRule);
                const baseRule = baseOfficialMap.get(lookupKey) ||
                    (rawRule.id ? baseOfficialMap.get(rawRule.id) : null);
                if (!baseRule) return;

                const key = getOfficialRuleKey(baseRule);
                seenActiveOfficialKeys.add(key);

                const prevOv = nextOverrides[key] ||
                    (baseRule.id && baseRule.id !== key ? nextOverrides[baseRule.id] : null) ||
                    {};
                if (baseRule.id && baseRule.id !== key && Object.prototype.hasOwnProperty.call(nextOverrides, baseRule.id)) {
                    delete nextOverrides[baseRule.id];
                }

                const nextEntry = {
                    enabled: rawRule.enabled !== false,
                    order: index
                };
                const baseHashNow = hashOfficialRule(baseRule);
                const shouldRecomputePatch = rawRule._resetOfficialPatch === true ||
                    rawRule._patchOfficial === true ||
                    previousUserStore === undefined;

                if (rawRule._resetOfficialPatch === true) {
                    // 显式恢复默认：不写 patch 与 baseHash
                } else if (shouldRecomputePatch) {
                    const diffPatch = computeOfficialPatch(rawRule, baseRule);
                    if (Object.keys(diffPatch).length > 0) {
                        nextEntry.patch = diffPatch;
                        nextEntry.baseHash = baseHashNow;
                    }
                } else if (prevOv.patch && Object.keys(prevOv.patch).length > 0) {
                    nextEntry.patch = { ...prevOv.patch };
                    nextEntry.baseHash = rawRule._ackOfficialUpdate === true
                        ? baseHashNow
                        : (prevOv.baseHash || baseHashNow);
                }

                nextOverrides[key] = nextEntry;
            });

            baseOfficialNormalized.forEach(function (baseRule) {
                const key = getOfficialRuleKey(baseRule);
                if (!seenActiveOfficialKeys.has(key) && !unhideSet.has(key) && !unhideSet.has(baseRule.id)) {
                    const explicitlyHidden = hideSet.has(key) || (baseRule.id && hideSet.has(baseRule.id));
                    const knownInPrevOverrides = !hasPrevOverridesContext ||
                        Object.keys(prevRawOverrides).length === 0 ||
                        Object.prototype.hasOwnProperty.call(prevRawOverrides, key) ||
                        Boolean(baseRule.id && Object.prototype.hasOwnProperty.call(prevRawOverrides, baseRule.id));
                    if (explicitlyHidden || knownInPrevOverrides) {
                        const existing = nextOverrides[key] || {};
                        nextOverrides[key] = { ...existing, hidden: true };
                    }
                }
            });

            return {
                officialStore: {
                    version: 3,
                    rules: baseOfficialStore.rules.map(cloneRule)
                },
                userStore: {
                    version: 3,
                    rules: userRules,
                    officialOverrides: nextOverrides
                }
            };
        }

        // 无基座回退兼容模式
        const normalized = normalizeRuleStore(store);
        const officialRules = [];
        const userRules = [];
        const fallbackOverrides = {};

        normalized.rules.forEach(function (rule, index) {
            const persisted = stripRuntimeFields({ ...rule, order: index });
            const isOfficial = rule.source === 'official' || rule.isBuiltin === true;
            if (isOfficial) {
                officialRules.push(persisted);
                const key = getOfficialRuleKey(persisted);
                if (key) {
                    fallbackOverrides[key] = {
                        enabled: persisted.enabled !== false,
                        order: index
                    };
                }
            } else {
                userRules.push(persisted);
            }
        });

        return {
            officialStore: { version: 3, rules: officialRules },
            userStore: { version: 3, rules: userRules, officialOverrides: fallbackOverrides }
        };
    }

    /**
     * 一次性收编旧版双文件中的官方状态（order/enabled/v2 覆盖差量）到个人 officialOverrides
     * @param {object} officialStore
     * @param {object} userStore
     * @returns {object}
     */
    function harvestLegacyOfficialState(officialStore, userStore) {
        const userBase = isPlainObject(userStore) ? { ...userStore } : {};
        const userWithoutOverrides = { ...userBase, officialOverrides: undefined };
        const combined = combineRuleStores(officialStore, userWithoutOverrides);

        const cleanUserRules = [];
        const officialOverrides = {};

        combined.rules.forEach(function (rule, index) {
            const preservedOrder = Number.isFinite(rule.order) ? rule.order : index;
            if (rule.source === 'official' || rule.isBuiltin === true) {
                const key = getOfficialRuleKey(rule);
                if (!key) return;
                const entry = {
                    enabled: rule.enabled !== false,
                    order: preservedOrder
                };
                if (rule.isCustomized && rule.officialDefault) {
                    const diffPatch = computeOfficialPatch(rule, rule.officialDefault);
                    if (Object.keys(diffPatch).length > 0) {
                        entry.patch = diffPatch;
                        entry.baseHash = rule.officialHash || hashOfficialRule(rule.officialDefault);
                    }
                }
                officialOverrides[key] = entry;
            } else {
                const persistedUser = stripRuntimeFields(normalizeSingleRule(rule));
                persistedUser.order = preservedOrder;
                cleanUserRules.push(persistedUser);
            }
        });

        const extraFields = {};
        Object.keys(userBase).forEach(function (k) {
            if (k !== 'version' && k !== 'rules' && k !== 'officialOverrides') {
                extraFields[k] = userBase[k];
            }
        });

        return {
            version: 3,
            ...extraFields,
            rules: cleanUserRules,
            officialOverrides: officialOverrides
        };
    }

    // 兼容旧调用方：单文件不再自动补入任何官方定义。
    function mergeBuiltinRules(store) {
        return normalizeRuleStore(store);
    }

    function compactRuleStore(store) {
        return normalizeRuleStore(store);
    }

    return {
        INJECTION_HEADER: INJECTION_HEADER,
        INJECTION_FOOTER: INJECTION_FOOTER,
        wrapInjection: wrapInjection,
        renderRuleContent: renderRuleContent,
        isRuleActive: isRuleActive,
        applySystemSuffix: applySystemSuffix,
        applyUserSuffix: applyUserSuffix,
        applyContextInject: applyContextInject,
        createDefaultRule: createDefaultRule,
        normalizeRuleStore: normalizeRuleStore,
        getOfficialRuleKey: getOfficialRuleKey,
        hashOfficialRule: hashOfficialRule,
        normalizeOfficialOverrides: normalizeOfficialOverrides,
        combineRuleStores: combineRuleStores,
        splitRuleStore: splitRuleStore,
        harvestLegacyOfficialState: harvestLegacyOfficialState,
        mergeBuiltinRules: mergeBuiltinRules,
        compactRuleStore: compactRuleStore
    };
});