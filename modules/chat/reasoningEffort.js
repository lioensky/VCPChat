// 推理强度（reasoning_effort）：档位从模型列表读，选择记在 Agent 配置里，并绑定选择时的模型。
//
// Agent 配置里的形状：reasoningEffort: { model: '<模型 id>', level: 'high' }。
// 只有发请求用的模型与 model 相同时才发送 reasoning_effort；换了模型（输入框、设置页或提交方指定）就不发，
// 所以旧的选择不会发给不支持它的模型。没有选择时什么都不发，行为与以前相同。
// 聊天核心（rust_chat_data_service/src/core/context/body.rs 的 model_config）按同一规则组装单聊请求。

/** 网关认得的档位，按从低到高排列；菜单按这个顺序列出模型支持的那些。 */
export const REASONING_EFFORT_LEVELS = Object.freeze([
    Object.freeze({ id: 'none', label: 'none' }),
    Object.freeze({ id: 'minimal', label: 'minimal' }),
    Object.freeze({ id: 'low', label: 'low' }),
    Object.freeze({ id: 'medium', label: 'medium' }),
    Object.freeze({ id: 'high', label: 'high' }),
    Object.freeze({ id: 'xhigh', label: 'xhigh' }),
    Object.freeze({ id: 'max', label: 'max' }),
]);

const KNOWN_LEVELS = new Set(REASONING_EFFORT_LEVELS.map(level => level.id));

const normalizeLevel = value => String(value ?? '').trim().toLowerCase();
const normalizeModel = value => String(value ?? '').trim();

/** 渠道前缀（如 `cn:deepseek-v4.1-flash`）不影响档位；`vmp/...` 这类带斜杠的 id 原样保留。 */
export function stripChannelPrefix(model) {
    return normalizeModel(model).replace(/^[a-z]+:(?!\/)/i, '');
}

function rowsOf(models) {
    if (Array.isArray(models)) return models;
    if (Array.isArray(models?.data)) return models.data;
    if (Array.isArray(models?.models)) return models.models;
    return [];
}

/**
 * 模型列表里各模型支持的档位（`/v1/models` 每行的 reasoning_levels）。
 * 列表里没写档位的模型不猜：菜单只给“默认”。
 */
export function createReasoningLevelCatalog() {
    const levels = new Map();
    let learned = false;

    return {
        /** 每次拿到模型列表（缓存、models-updated、手动刷新）都整份重记。 */
        learn(models) {
            const rows = rowsOf(models);
            levels.clear();
            for (const row of rows) {
                const id = normalizeModel(row?.id);
                if (!id || !Array.isArray(row.reasoning_levels)) continue;
                const known = row.reasoning_levels.map(normalizeLevel).filter(level => KNOWN_LEVELS.has(level));
                levels.set(id, known);
                const bare = stripChannelPrefix(id);
                if (bare !== id && !levels.has(bare)) levels.set(bare, known);
            }
            learned = rows.length > 0;
            return learned;
        },
        get learned() { return learned; },
        /** 按网关顺序返回该模型支持的档位；不知道时为空数组。 */
        levelsFor(model) {
            const id = normalizeModel(model);
            const listed = levels.get(id) ?? levels.get(stripChannelPrefix(id)) ?? [];
            return REASONING_EFFORT_LEVELS.filter(level => listed.includes(level.id));
        },
    };
}

/** 配置里对这个模型生效的档位；没有选择、绑定的是别的模型或值无效时为空字符串。 */
export function reasoningEffortFor(agentConfig, model = agentConfig?.model) {
    const choice = agentConfig?.reasoningEffort;
    if (!choice || typeof choice !== 'object') return '';
    const level = normalizeLevel(choice.level);
    if (!KNOWN_LEVELS.has(level)) return '';
    const bound = normalizeModel(choice.model);
    return bound && bound === normalizeModel(model) ? level : '';
}

/** 请求参数：生效时为 `{ reasoning_effort }`，否则为空对象（不发送）。 */
export function reasoningEffortParam(agentConfig, model = agentConfig?.model) {
    const level = reasoningEffortFor(agentConfig, model);
    return level ? { reasoning_effort: level } : {};
}

/**
 * 换模型时一起保存的推理强度：新模型也支持当前档位就带过去，否则回到默认。
 * 原本就没有生效的选择时返回 null（不改动）。
 */
export function reasoningEffortAfterModelChange(agentConfig, nextModel, nextLevels) {
    const level = reasoningEffortFor(agentConfig);
    if (!level) return null;
    const supported = (nextLevels || []).some(entry => (entry?.id ?? entry) === level);
    return { reasoningEffort: supported ? { model: normalizeModel(nextModel), level } : null };
}
