// VCPHumanToolBox/renderer_modules/schema-form-builder.js
// 同源契约 Schema-to-Form 编译与原生类型还原引擎：
// 1. 消费后端 GET /v1/human/catalog 标准 JSON Schema，零手写配置渲染 157+ 工具与工作流微应用表单
// 2. 精准分流 maid 双重语义（普通工具隐式注入 vs 记忆/日记类显式目标角色 vs 可选作用域留空省略）
// 3. 原生 JSON 类型还原（number/integer/boolean/object/array），终结 FormData 全转字符串顽疾
// 4. 自动承接涂鸦画板 (file:// 零膨胀暂存)、多图拖拽排序、生图提示词互译、VCPTextZoom 放大镜

import * as canvasHandler from './ui/canvas-handler.js';
import * as dynamicImageHandler from './ui/dynamic-image-handler.js';

const SINGLE_IMAGE_PARAM_RE = /^(image|image_url|image_path|mask|mask_url|mask_path|input_image|ref_image|init_image|source_image|image_url_\d+)$/i;
const MULTI_IMAGE_ARRAY_PARAM_RE = /^(images|image_urls|image_paths|input_images|ref_images)$/i;
const LONG_TEXT_PARAM_RE = /^(prompt|negative_prompt|content|code|script|command|query|text|markdown|body|message|system_prompt|description|notes|sql|expression)$/i;
const CODE_MODE_PARAM_RE = /(code|script|command|sql|json|query|expression|regex|pattern)/i;
const DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+;base64,/i;

function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * 确定性判定单个 JSON Schema 属性应渲染的前端控件类型
 */
export function classifyFieldWidget(paramName, propSpec = {}) {
    if (paramName === 'maid') return 'maid-target';

    const type = Array.isArray(propSpec.type) ? propSpec.type[0] : propSpec.type;
    const uiWidget = typeof propSpec.uiWidget === 'string' ? propSpec.uiWidget.toLowerCase() : '';

    if (
        type === 'array' &&
        (uiWidget === 'image' ||
            propSpec.items?.uiWidget === 'image' ||
            MULTI_IMAGE_ARRAY_PARAM_RE.test(paramName))
    ) {
        return 'dynamic-image-list';
    }

    if (
        uiWidget === 'image' ||
        uiWidget === 'dragdrop_image' ||
        (type === 'string' && SINGLE_IMAGE_PARAM_RE.test(paramName))
    ) {
        return 'image';
    }

    if (type === 'boolean') return 'boolean';

    if (Array.isArray(propSpec.enum) && propSpec.enum.length > 0) {
        const allCompact = propSpec.enum.length <= 4 && propSpec.enum.every(v => String(v).length <= 18);
        return allCompact ? 'segmented-enum' : 'select-enum';
    }

    if (type === 'integer' || type === 'number') return 'number';

    if (type === 'object' || type === 'array') return 'json';

    if (
        uiWidget === 'textarea' ||
        LONG_TEXT_PARAM_RE.test(paramName) ||
        ((propSpec.description || '').length > 96 && !propSpec.maxLength)
    ) {
        return 'textarea';
    }

    return 'text';
}

/**
 * 将命令 Schema 字段拆分为「核心主区」与「折叠高级选项区」
 */
export function partitionSchemaFields(commandSpec = {}) {
    const schema = isPlainObject(commandSpec.parametersSchema) ? commandSpec.parametersSchema : {};
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);

    const allDescriptors = [];
    for (const [name, propSpec] of Object.entries(properties)) {
        if (!isPlainObject(propSpec)) continue;
        const isRequired = requiredSet.has(name);
        const widget = classifyFieldWidget(name, propSpec);
        allDescriptors.push({
            name,
            propSpec,
            isRequired,
            widget
        });
    }

    // 若存在显式 maid，始终固定在主区首位以便用户一眼确认目标作用域
    allDescriptors.sort((a, b) => {
        if (a.name === 'maid') return -1;
        if (b.name === 'maid') return 1;
        if (a.isRequired !== b.isRequired) return a.isRequired ? -1 : 1;
        return 0;
    });

    const primaryFields = [];
    const advancedFields = [];

    for (const field of allDescriptors) {
        const explicitAdv = field.propSpec.advanced;
        if (field.name === 'maid' || field.isRequired || explicitAdv === false) {
            primaryFields.push(field);
        } else if (explicitAdv === true) {
            advancedFields.push(field);
        } else {
            advancedFields.push(field);
        }
    }

    // 若该工具没有任何必填项，将前 4 个非显式高级字段提入主区，避免主表单空白
    if (primaryFields.length === 0 && advancedFields.length > 0) {
        const promoteCount = Math.min(4, advancedFields.length);
        let promoted = 0;
        const remaining = [];
        for (const field of advancedFields) {
            if (promoted < promoteCount && field.propSpec.advanced !== true) {
                primaryFields.push(field);
                promoted++;
            } else {
                remaining.push(field);
            }
        }
        advancedFields.length = 0;
        advancedFields.push(...remaining);
    }

    return { primaryFields, advancedFields, requiredSet };
}

/**
 * 评估字段级 dependsOn 联动显隐条件
 * 支持 { mode: 'frames' } 或 { mode: ['frames', 'hybrid'] } 或 { enabled: true }
 */
export function evaluateDependsOn(dependsOn, currentValues = {}) {
    if (!isPlainObject(dependsOn)) return true;
    for (const [depKey, expected] of Object.entries(dependsOn)) {
        const actual = currentValues[depKey];
        if (Array.isArray(expected)) {
            const matched = expected.some(candidate => String(candidate) === String(actual ?? ''));
            if (!matched) return false;
        } else if (typeof expected === 'boolean') {
            if (Boolean(actual) !== expected) return false;
        } else {
            if (String(actual ?? '') !== String(expected)) return false;
        }
    }
    return true;
}

/**
 * 同源三态布尔解析器：
 * - true / 'true' / '1' / 1 -> true
 * - false / 'false' / '0' / 0 -> false
 * - undefined / null / '' -> undefined (未设置)
 * - 其他非空非法输入 -> null (供调用方报错或忽略)
 */
export function parseTriStateBoolean(rawValue) {
    if (rawValue === undefined || rawValue === null || rawValue === '') return undefined;
    if (typeof rawValue === 'boolean') return rawValue;
    if (typeof rawValue === 'number') {
        if (rawValue === 1) return true;
        if (rawValue === 0) return false;
        return null;
    }
    if (typeof rawValue === 'string') {
        const lower = rawValue.trim().toLowerCase();
        if (lower === '') return undefined;
        if (lower === 'true' || lower === '1') return true;
        if (lower === 'false' || lower === '0') return false;
        return null;
    }
    return null;
}

/**
 * 将单个字段的原始控件值按 JSON Schema 还原为精确原生类型。
 * 返回 undefined 代表该可选字段为空应予省略。
 */
export function coerceRawFieldValue(rawValue, propSpec = {}, paramName = '', isRequired = false) {
    const type = Array.isArray(propSpec.type) ? propSpec.type[0] : propSpec.type;

    if (paramName === 'maid') {
        const str = typeof rawValue === 'string' ? rawValue.trim() : String(rawValue ?? '').trim();
        if (!str) {
            if (isRequired) throw new Error('请填写目标角色名称 (maid)');
            return undefined;
        }
        return str;
    }

    if (type === 'boolean') {
        const parsed = parseTriStateBoolean(rawValue);
        if (parsed === null) {
            throw new Error(`参数 "${paramName}" 必须是布尔值 (true/false)`);
        }
        if (parsed === undefined) {
            if (propSpec.default !== undefined) return Boolean(propSpec.default);
            return false;
        }
        return parsed;
    }

    if (Array.isArray(propSpec.enum) && propSpec.enum.length > 0) {
        if (rawValue === '' || rawValue === undefined || rawValue === null) {
            if (isRequired) throw new Error(`请选择必填项 "${paramName}"`);
            return undefined;
        }
        const exactMatch = propSpec.enum.find(item => item === rawValue || String(item) === String(rawValue));
        if (exactMatch !== undefined) return exactMatch;
        throw new Error(`参数 "${paramName}" 的值 "${rawValue}" 不在允许的选项列表 [${propSpec.enum.join(', ')}] 内`);
    }

    if (type === 'integer' || type === 'number') {
        if (rawValue === '' || rawValue === undefined || rawValue === null) {
            if (isRequired) throw new Error(`请填写必填数字参数 "${paramName}"`);
            return undefined;
        }
        const num = typeof rawValue === 'number' ? rawValue : Number(String(rawValue).trim());
        if (!Number.isFinite(num)) {
            throw new Error(`参数 "${paramName}" 必须是有效数字`);
        }
        if (type === 'integer' && !Number.isInteger(num)) {
            throw new Error(`参数 "${paramName}" 必须是整数`);
        }
        if (typeof propSpec.minimum === 'number' && num < propSpec.minimum) {
            throw new Error(`参数 "${paramName}" 不能小于 ${propSpec.minimum}`);
        }
        if (typeof propSpec.maximum === 'number' && num > propSpec.maximum) {
            throw new Error(`参数 "${paramName}" 不能大于 ${propSpec.maximum}`);
        }
        return num;
    }

    if (type === 'object' || type === 'array') {
        if (Array.isArray(rawValue) && type === 'array') {
            if (rawValue.length === 0 && !isRequired) return undefined;
            if (rawValue.length === 0 && isRequired) throw new Error(`请至少提供一项 "${paramName}"`);
            return rawValue;
        }
        if (isPlainObject(rawValue) && type === 'object') {
            return rawValue;
        }
        const str = typeof rawValue === 'string' ? rawValue.trim() : '';
        if (!str) {
            if (isRequired) throw new Error(`请填写必填 JSON 参数 "${paramName}"`);
            return undefined;
        }
        let parsed;
        try {
            parsed = JSON.parse(str);
        } catch (err) {
            throw new Error(`参数 "${paramName}" JSON 语法错误: ${err.message}`);
        }
        if (type === 'object' && !isPlainObject(parsed)) {
            throw new Error(`参数 "${paramName}" 必须是 JSON 对象 ({...})`);
        }
        if (type === 'array' && !Array.isArray(parsed)) {
            throw new Error(`参数 "${paramName}" 必须是 JSON 数组 ([...])`);
        }
        return parsed;
    }

    // String or untyped scalar
    const strVal = typeof rawValue === 'string' ? rawValue : String(rawValue ?? '');
    if (!strVal.trim()) {
        if (isRequired) throw new Error(`请填写必填参数 "${paramName}"`);
        return undefined;
    }
    return strVal;
}

async function maybeStageImageString(val, stageTempImage) {
    if (typeof val !== 'string' || !DATA_IMAGE_RE.test(val.trim())) return val;
    if (typeof stageTempImage !== 'function') return val;
    const staged = await stageTempImage({ dataUrl: val.trim() });
    if (!staged?.success || !staged.fileUrl) {
        throw new Error(`暂存本地涂鸦/上传图片失败: ${staged?.error || '未知错误'}`);
    }
    return staged.fileUrl;
}

/**
 * 纯逻辑核心：根据表单原始键值表 + 命令契约 + 当前调用身份，生成最终发往后端的确定性参数包。
 * 自动处理：
 *   1. invocation.routeKey / routeValue 路由键注入（支持 command / action 等任意路由键）
 *   2. maid 双重语义分流
 *   3. dependsOn 失活字段剥离
 *   4. JSON Schema 原生类型还原
 *   5. data:image/*;base64 自动经 htStageTempImage 转为本地 file:// URI
 */
export async function resolveAndCollectArgs({
    rawValues = {},
    extraDynamicImages = {},
    inactiveFields = new Set(),
    commandSpec = {},
    callerMaid = 'Human',
    injectImplicitMaid = true,
    stageTempImage = null
} = {}) {
    const schema = isPlainObject(commandSpec.parametersSchema) ? commandSpec.parametersSchema : {};
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
    const args = {};

    // 1. 路由键注入（仅当 injectCommand 为 true 时，绝不污染 ServerPowerShellExecutor 等直调工具的业务 command）
    const inv = commandSpec.invocation;
    if (inv?.injectCommand && inv.routeKey && inv.routeValue) {
        args[inv.routeKey] = inv.routeValue;
    }

    // 2. maid 双重语义首步：非显式 maid 工具，由顶栏调用身份隐式注入
    const hasExplicitMaid = Boolean(commandSpec.hasExplicitMaid || Object.hasOwn(properties, 'maid'));
    if (!hasExplicitMaid && injectImplicitMaid) {
        const cleanCaller = typeof callerMaid === 'string' ? callerMaid.trim() : '';
        if (cleanCaller) {
            args.maid = cleanCaller;
        }
    }

    // 3. 遍历契约属性进行类型还原与图像暂存
    for (const [paramName, propSpec] of Object.entries(properties)) {
        if (!isPlainObject(propSpec)) continue;
        if (inactiveFields.has(paramName)) continue;
        if (propSpec.dependsOn && !evaluateDependsOn(propSpec.dependsOn, rawValues)) continue;

        const isRequired = requiredSet.has(paramName);
        const propType = Array.isArray(propSpec.type) ? propSpec.type[0] : propSpec.type;
        if (propType === 'boolean' && propSpec.default === undefined && !isRequired) {
            if (!Object.hasOwn(rawValues, paramName)) continue;
            const rawBool = rawValues[paramName];
            if (rawBool === undefined || rawBool === null || rawBool === '') continue;
        }
        const rawVal = rawValues[paramName];
        const coerced = coerceRawFieldValue(rawVal, propSpec, paramName, isRequired);
        if (coerced === undefined) continue;

        if (typeof coerced === 'string') {
            args[paramName] = await maybeStageImageString(coerced, stageTempImage);
        } else if (Array.isArray(coerced)) {
            const stagedArr = [];
            for (const item of coerced) {
                stagedArr.push(typeof item === 'string' ? await maybeStageImageString(item, stageTempImage) : item);
            }
            args[paramName] = stagedArr;
        } else {
            args[paramName] = coerced;
        }
    }

    // 4. 承接 dynamicImages (如 image_url_2, image_url_3 ...)
    if (isPlainObject(extraDynamicImages)) {
        for (const [dynKey, dynVal] of Object.entries(extraDynamicImages)) {
            if (typeof dynVal === 'string' && dynVal.trim()) {
                args[dynKey] = await maybeStageImageString(dynVal.trim(), stageTempImage);
            }
        }
    }

    return args;
}

/**
 * 构建完整可交互 DOM 表单并挂载五颗珍珠
 */
export function buildSchemaForm(container, commandSpec, {
    toolName = '',
    category = 'utility',
    callerMaid = 'Human',
    injectImplicitMaid = true,
    initialDraft = {},
    api = null,
    submitLabel = '▶ 执行工具',
    extraActions = [],
    onDraftChange = null,
    onSubmit = null
} = {}) {
    const doc = container.ownerDocument;
    container.replaceChildren();

    const form = doc.createElement('form');
    form.className = 'ht-schema-form';
    form.noValidate = true;

    const { primaryFields, advancedFields } = partitionSchemaFields(commandSpec);
    const fieldControllers = new Map();
    let dynamicImageHost = null;

    function resolveInitialValue(field) {
        const { name, propSpec, isRequired } = field;
        if (Object.hasOwn(initialDraft, name) && initialDraft[name] !== undefined) {
            return initialDraft[name];
        }
        if (name === 'maid') {
            return isRequired ? callerMaid : '';
        }
        if (propSpec.default !== undefined) {
            return propSpec.default;
        }
        if (field.widget === 'boolean') {
            return isRequired ? false : undefined;
        }
        return '';
    }

    function collectCurrentRawSnapshot() {
        const rawValues = {};
        const inactiveFields = new Set();
        for (const [name, ctrl] of fieldControllers.entries()) {
            if (ctrl.row.dataset.depInactive === 'true') {
                inactiveFields.add(name);
            }
            rawValues[name] = ctrl.getValue();
        }

        const extraDynamicImages = {};
        if (dynamicImageHost) {
            const items = dynamicImageHost.querySelectorAll('.dynamic-image-item');
            items.forEach((item, idx) => {
                const textInput = item.querySelector('input[type="text"]');
                if (!textInput) return;
                const val = textInput.dataset.fullValue || textInput.value || '';
                const key = textInput.name || `image_url_${idx + 2}`;
                if (val.trim()) extraDynamicImages[key] = val.trim();
            });
        }

        return { rawValues, extraDynamicImages, inactiveFields };
    }

    function refreshDependencies() {
        const rawSnapshot = {};
        for (const [name, ctrl] of fieldControllers.entries()) {
            rawSnapshot[name] = ctrl.getValue();
        }
        for (const [, ctrl] of fieldControllers.entries()) {
            const dep = ctrl.field.propSpec.dependsOn;
            if (!dep) continue;
            const active = evaluateDependsOn(dep, rawSnapshot);
            ctrl.row.classList.toggle('ht-hidden', !active);
            ctrl.row.dataset.depInactive = active ? 'false' : 'true';
        }
    }

    function notifyDraftChanged() {
        refreshDependencies();
        if (typeof onDraftChange === 'function') {
            const { rawValues } = collectCurrentRawSnapshot();
            onDraftChange(rawValues);
        }
    }

    function createPromptTranslateCapsule(textarea, labelRight) {
        if (typeof api?.htTranslatePrompt !== 'function') return;
        const isMediaPrompt = (category === 'media' || /image|video|comfy|flux|banana|suno|draw/i.test(toolName))
            && /prompt/i.test(textarea.name);
        if (!isMediaPrompt) return;

        const capsuleWrap = doc.createElement('div');
        capsuleWrap.className = 'ht-translate-capsule';

        const createBtn = (label, targetLang) => {
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = 'ht-mini-pill-btn';
            btn.textContent = label;
            btn.title = `将当前提示词翻译为${targetLang === 'en' ? '英文生图提示词' : '中文'}`;
            btn.addEventListener('click', async () => {
                const src = textarea.value.trim();
                if (!src) return;
                const prev = btn.textContent;
                btn.disabled = true;
                btn.textContent = '翻译中…';
                try {
                    const resp = await api.htTranslatePrompt({ text: src, targetLang });
                    if (resp?.success && resp.text) {
                        textarea.value = resp.text;
                        textarea.dispatchEvent(new Event('input', { bubbles: true }));
                    } else {
                        canvasHandler.showNotification(`翻译失败: ${resp?.error || '未返回结果'}`, 'error');
                    }
                } catch (err) {
                    canvasHandler.showNotification(`翻译异常: ${err.message}`, 'error');
                } finally {
                    btn.disabled = false;
                    btn.textContent = prev;
                }
            });
            return btn;
        };

        capsuleWrap.append(createBtn('🌐 译英', 'en'), createBtn('🌐 译中', 'zh'));
        labelRight.appendChild(capsuleWrap);
    }

    function renderFieldRow(field) {
        const { name, propSpec, isRequired, widget } = field;
        const row = doc.createElement('div');
        row.className = `ht-field-row ht-widget-${widget}`;
        row.dataset.fieldName = name;

        const header = doc.createElement('div');
        header.className = 'ht-field-header';

        const label = doc.createElement('label');
        label.className = 'ht-field-label';
        const fieldId = `ht-f-${name}-${Math.random().toString(36).slice(2, 7)}`;
        label.htmlFor = fieldId;

        const titleSpan = doc.createElement('span');
        titleSpan.className = 'ht-field-name';
        titleSpan.textContent = name === 'maid' ? '🎯 目标角色作用域 (maid)' : (propSpec.title || name);
        label.appendChild(titleSpan);

        if (isRequired) {
            const reqBadge = doc.createElement('span');
            reqBadge.className = 'ht-badge-req';
            reqBadge.textContent = '必填';
            label.appendChild(reqBadge);
        } else {
            const typeBadge = doc.createElement('span');
            typeBadge.className = 'ht-badge-type';
            typeBadge.textContent = Array.isArray(propSpec.type) ? propSpec.type[0] : (propSpec.type || 'string');
            label.appendChild(typeBadge);
        }

        const headerRight = doc.createElement('div');
        headerRight.className = 'ht-field-header-right';
        header.append(label, headerRight);

        const descText = propSpec.description || '';
        let descEl = null;
        if (descText) {
            descEl = doc.createElement('div');
            descEl.className = 'ht-field-desc';
            descEl.textContent = descText;
        }

        const initVal = resolveInitialValue(field);
        let getValue = () => '';
        let setValue = () => {};
        let controlNode = null;

        if (widget === 'boolean') {
            const allowUnsetTriState = !isRequired && propSpec.default === undefined;
            const defaultFallbackBool = parseTriStateBoolean(propSpec.default) ?? false;
            const switchWrap = doc.createElement('label');
            switchWrap.className = 'ht-checkbox-card';
            const checkbox = doc.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.id = fieldId;
            checkbox.name = name;

            let triState;
            let unsetBtn = null;
            if (allowUnsetTriState) {
                unsetBtn = doc.createElement('button');
                unsetBtn.type = 'button';
                unsetBtn.className = 'ht-btn ht-btn-ghost ht-btn-sm';
                headerRight.appendChild(unsetBtn);
            }

            const syncBooleanUi = (nextTri) => {
                if (nextTri === undefined || nextTri === null) {
                    if (allowUnsetTriState) {
                        triState = undefined;
                        checkbox.checked = false;
                        checkbox.indeterminate = true;
                        if (unsetBtn) {
                            unsetBtn.textContent = '默认(不传)';
                            unsetBtn.disabled = true;
                        }
                        return;
                    }
                    triState = defaultFallbackBool;
                } else {
                    triState = Boolean(nextTri);
                }
                checkbox.indeterminate = false;
                checkbox.checked = triState;
                if (unsetBtn) {
                    unsetBtn.textContent = '↺ 恢复默认(不传)';
                    unsetBtn.disabled = false;
                }
            };

            const parsedInit = parseTriStateBoolean(initVal);
            syncBooleanUi(parsedInit === null ? undefined : parsedInit);

            checkbox.addEventListener('change', () => {
                syncBooleanUi(Boolean(checkbox.checked));
                notifyDraftChanged();
            });

            if (unsetBtn) {
                unsetBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    syncBooleanUi(undefined);
                    notifyDraftChanged();
                });
            }

            const switchText = doc.createElement('span');
            switchText.className = 'ht-checkbox-text';
            switchText.textContent = descText || `启用 ${name}`;
            descEl = null; // 已合并进开关卡片说明

            switchWrap.append(checkbox, switchText);
            controlNode = switchWrap;
            getValue = () => triState;
            setValue = (v) => {
                const parsed = parseTriStateBoolean(v);
                syncBooleanUi(parsed === null ? undefined : parsed);
            };
        } else if (widget === 'segmented-enum') {
            const group = doc.createElement('div');
            group.className = 'ht-segmented-group';
            let currentVal = initVal !== '' ? initVal : (isRequired ? propSpec.enum[0] : '');
            const buttons = [];

            const updateActive = () => {
                for (const btn of buttons) {
                    const matched = String(btn.dataset.enumVal) === String(currentVal) && currentVal !== '';
                    btn.classList.toggle('active', matched);
                    btn.setAttribute('aria-pressed', matched ? 'true' : 'false');
                }
            };

            if (!isRequired) {
                const clearBtn = doc.createElement('button');
                clearBtn.type = 'button';
                clearBtn.className = 'ht-seg-btn ht-seg-unset';
                clearBtn.dataset.enumVal = '';
                clearBtn.textContent = '默认';
                clearBtn.addEventListener('click', () => {
                    currentVal = '';
                    updateActive();
                    notifyDraftChanged();
                });
                buttons.push(clearBtn);
                group.appendChild(clearBtn);
            }

            for (const enumItem of propSpec.enum) {
                const btn = doc.createElement('button');
                btn.type = 'button';
                btn.className = 'ht-seg-btn';
                btn.dataset.enumVal = String(enumItem);
                const customLabel = propSpec.optionLabels?.[String(enumItem)];
                btn.textContent = customLabel ? `${customLabel} (${enumItem})` : String(enumItem);
                btn.addEventListener('click', () => {
                    currentVal = enumItem;
                    updateActive();
                    notifyDraftChanged();
                });
                buttons.push(btn);
                group.appendChild(btn);
            }

            updateActive();
            controlNode = group;
            getValue = () => currentVal;
            setValue = (v) => {
                currentVal = v ?? '';
                updateActive();
            };
        } else if (widget === 'select-enum') {
            const select = doc.createElement('select');
            select.id = fieldId;
            select.name = name;
            select.className = 'ht-select';

            if (!isRequired) {
                const emptyOpt = doc.createElement('option');
                emptyOpt.value = '';
                emptyOpt.textContent = '-- 默认 / 不指定 --';
                select.appendChild(emptyOpt);
            }

            for (const enumItem of propSpec.enum) {
                const opt = doc.createElement('option');
                opt.value = String(enumItem);
                const customLabel = propSpec.optionLabels?.[String(enumItem)];
                opt.textContent = customLabel ? `${customLabel} (${enumItem})` : String(enumItem);
                select.appendChild(opt);
            }

            if (initVal !== '' && initVal !== undefined) {
                select.value = String(initVal);
            }
            select.addEventListener('change', notifyDraftChanged);
            controlNode = select;
            getValue = () => select.value;
            setValue = (v) => { select.value = v === undefined || v === null ? '' : String(v); };
        } else if (widget === 'number') {
            const input = doc.createElement('input');
            input.type = 'number';
            input.id = fieldId;
            input.name = name;
            input.className = 'ht-input';
            const isInt = propSpec.type === 'integer' || (Array.isArray(propSpec.type) && propSpec.type[0] === 'integer');
            input.step = typeof propSpec.step === 'number' ? String(propSpec.step) : (isInt ? '1' : 'any');
            if (typeof propSpec.minimum === 'number') input.min = String(propSpec.minimum);
            if (typeof propSpec.maximum === 'number') input.max = String(propSpec.maximum);
            input.placeholder = propSpec.placeholder || (
                typeof propSpec.minimum === 'number' || typeof propSpec.maximum === 'number'
                    ? `范围: ${propSpec.minimum ?? '-∞'} ~ ${propSpec.maximum ?? '+∞'}`
                    : (isInt ? '输入整数' : '输入数值')
            );
            if (initVal !== '' && initVal !== undefined && initVal !== null) {
                input.value = String(initVal);
            }
            input.addEventListener('input', notifyDraftChanged);
            controlNode = input;
            getValue = () => input.value;
            setValue = (v) => { input.value = v === undefined || v === null ? '' : String(v); };
        } else if (widget === 'image') {
            // 珍珠 ①：涂鸦画板与拖拽粘贴框
            const dragDropBox = canvasHandler.createDragDropImageInput({
                name,
                placeholder: propSpec.placeholder || '拖入图片、粘贴剪贴板、打开画板涂鸦，或直接输入图片 URL / 本地路径',
                required: isRequired
            });
            const innerInput = dragDropBox.querySelector('input[type="text"]');
            if (innerInput) {
                innerInput.id = fieldId;
                // 支持直接键入 https:// 或 file:// 路径
                innerInput.readOnly = false;
                innerInput.placeholder = propSpec.placeholder || '支持拖拽/粘贴/画板涂鸦，或直接填入图片 URL / file:// 路径';
                if (typeof initVal === 'string' && initVal && !initVal.startsWith('data:image/')) {
                    innerInput.value = initVal;
                }
                innerInput.addEventListener('input', () => {
                    if (!innerInput.value.startsWith('[图片数据:')) {
                        delete innerInput.dataset.fullValue;
                    }
                    notifyDraftChanged();
                });
            }
            controlNode = dragDropBox;
            getValue = () => (innerInput?.dataset.fullValue || innerInput?.value || '').trim();
            setValue = (v) => {
                if (!innerInput) return;
                delete innerInput.dataset.fullValue;
                innerInput.value = typeof v === 'string' ? v : '';
            };
        } else if (widget === 'dynamic-image-list') {
            // 珍珠 ① 扩展：多图数组拖拽排序容器
            const listWrap = doc.createElement('div');
            listWrap.className = 'ht-multi-image-array-host';
            dynamicImageHandler.createDynamicImageContainer(listWrap);
            const heading = listWrap.querySelector('.dynamic-images-header h4');
            if (heading) heading.textContent = `${name}（多图拖拽排序列表）`;
            controlNode = listWrap;
            getValue = () => {
                const urls = [];
                listWrap.querySelectorAll('.dynamic-image-item input[type="text"]').forEach((inp) => {
                    const val = (inp.dataset.fullValue || inp.value || '').trim();
                    if (val) urls.push(val);
                });
                return urls;
            };
            setValue = () => {
                const clearBtn = listWrap.querySelector('.clear-all-images-btn');
                clearBtn?.click?.();
            };
        } else if (widget === 'json' || widget === 'textarea') {
            const textarea = doc.createElement('textarea');
            textarea.id = fieldId;
            textarea.name = name;
            textarea.className = widget === 'json' ? 'ht-textarea ht-textarea-code' : 'ht-textarea';
            textarea.rows = widget === 'json' ? 5 : (/prompt|content|code/i.test(name) ? 4 : 3);
            textarea.placeholder = propSpec.placeholder || (
                widget === 'json'
                    ? (propSpec.type === 'array' ? '例如: ["item1", "item2"]' : '例如: {"key": "value"}')
                    : `输入 ${name}...`
            );

            if (initVal !== '' && initVal !== undefined && initVal !== null) {
                textarea.value = typeof initVal === 'object'
                    ? JSON.stringify(initVal, null, 2)
                    : String(initVal);
            }

            if (widget === 'json') {
                const jsonHint = doc.createElement('span');
                jsonHint.className = 'ht-json-live-hint';
                headerRight.appendChild(jsonHint);
                textarea.addEventListener('blur', () => {
                    const txt = textarea.value.trim();
                    if (!txt) {
                        jsonHint.textContent = '';
                        textarea.classList.remove('ht-input-invalid');
                        return;
                    }
                    try {
                        JSON.parse(txt);
                        jsonHint.textContent = 'JSON 合法';
                        jsonHint.dataset.valid = 'true';
                        textarea.classList.remove('ht-input-invalid');
                    } catch {
                        jsonHint.textContent = 'JSON 语法有误';
                        jsonHint.dataset.valid = 'false';
                        textarea.classList.add('ht-input-invalid');
                    }
                });
            } else {
                // 珍珠 ②：生图/多媒体提示词双语互译微胶囊
                createPromptTranslateCapsule(textarea, headerRight);
            }

            textarea.addEventListener('input', notifyDraftChanged);
            controlNode = textarea;

            // 珍珠 ④：挂载主仓共享 VCPTextZoom 长文本放大编辑模态框
            const zoomMode = widget === 'json'
                ? 'json'
                : (CODE_MODE_PARAM_RE.test(name) ? 'code' : 'prose');
            queueMicrotask(() => {
                globalThis.VCPTextZoom?.attach?.(textarea, {
                    title: `${toolName ? `${toolName} · ` : ''}${name}`,
                    mode: zoomMode,
                    trigger: 'corner'
                });
            });

            getValue = () => textarea.value;
            setValue = (v) => {
                textarea.value = (v && typeof v === 'object') ? JSON.stringify(v, null, 2) : String(v ?? '');
            };
        } else {
            const input = doc.createElement('input');
            input.type = 'text';
            input.id = fieldId;
            input.name = name;
            input.className = widget === 'maid-target' ? 'ht-input ht-input-maid' : 'ht-input';
            if (widget === 'maid-target') {
                input.placeholder = isRequired
                    ? `必填目标角色（默认: ${callerMaid}）`
                    : (propSpec.placeholder || '可选目标角色作用域（留空则不限制）');
            } else {
                input.placeholder = propSpec.placeholder || `输入 ${name}...`;
            }
            if (initVal !== '' && initVal !== undefined && initVal !== null) {
                input.value = String(initVal);
            }
            input.addEventListener('input', notifyDraftChanged);
            controlNode = input;
            getValue = () => input.value;
            setValue = (v) => { input.value = v === undefined || v === null ? '' : String(v); };
        }

        row.appendChild(header);
        if (descEl) row.appendChild(descEl);
        if (controlNode) row.appendChild(controlNode);

        fieldControllers.set(name, { field, row, getValue, setValue });
        return row;
    }

    // 1. 渲染主字段区
    const primarySection = doc.createElement('div');
    primarySection.className = 'ht-fields-primary';
    if (primaryFields.length === 0 && advancedFields.length === 0) {
        const emptyHint = doc.createElement('div');
        emptyHint.className = 'ht-no-params-hint';
        emptyHint.textContent = '✨ 此操作无需额外参数，可直接点击下方按钮执行。';
        primarySection.appendChild(emptyHint);
    } else {
        for (const field of primaryFields) {
            primarySection.appendChild(renderFieldRow(field));
        }
    }
    form.appendChild(primarySection);

    // 2. 若命令声明了 dynamicImages: true（例如多图合成工具），在主区尾部挂载动态图片排序容器
    if (commandSpec.dynamicImages) {
        dynamicImageHost = doc.createElement('div');
        dynamicImageHost.className = 'ht-dynamic-images-slot';
        dynamicImageHandler.createDynamicImageContainer(dynamicImageHost);
        form.appendChild(dynamicImageHost);
    }

    // 3. 渲染折叠高级选项区
    if (advancedFields.length > 0) {
        const details = doc.createElement('details');
        details.className = 'ht-advanced-drawer';
        const hasFilledDraft = advancedFields.some(f =>
            Object.hasOwn(initialDraft, f.name) && initialDraft[f.name] !== '' && initialDraft[f.name] !== undefined
        );
        if (hasFilledDraft) details.open = true;

        const summary = doc.createElement('summary');
        summary.className = 'ht-advanced-summary';
        summary.textContent = `高级与可选参数 (${advancedFields.length} 项)`;
        details.appendChild(summary);

        const advBody = doc.createElement('div');
        advBody.className = 'ht-fields-advanced';
        for (const field of advancedFields) {
            advBody.appendChild(renderFieldRow(field));
        }
        details.appendChild(advBody);
        form.appendChild(details);
    }

    // 4. 表单错误横幅与操作按钮栏
    const errorBanner = doc.createElement('div');
    errorBanner.className = 'ht-form-error ht-hidden';
    errorBanner.setAttribute('role', 'alert');
    form.appendChild(errorBanner);

    const actionBar = doc.createElement('div');
    actionBar.className = 'ht-form-actions';

    const submitBtn = doc.createElement('button');
    submitBtn.type = 'submit';
    submitBtn.className = 'ht-btn ht-btn-primary ht-submit-btn';
    submitBtn.textContent = submitLabel;

    const resetBtn = doc.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'ht-btn ht-btn-ghost';
    resetBtn.textContent = '重置表单';
    resetBtn.addEventListener('click', () => {
        for (const [, ctrl] of fieldControllers.entries()) {
            const defVal = ctrl.field.name === 'maid'
                ? (ctrl.field.isRequired ? callerMaid : '')
                : (ctrl.field.propSpec.default !== undefined
                    ? ctrl.field.propSpec.default
                    : (ctrl.field.widget === 'boolean'
                        ? (ctrl.field.isRequired ? false : undefined)
                        : ''));
            ctrl.setValue(defVal);
        }
        if (dynamicImageHost) {
            dynamicImageHost.querySelector('.clear-all-images-btn')?.click?.();
        }
        errorBanner.classList.add('ht-hidden');
        errorBanner.textContent = '';
        notifyDraftChanged();
    });

    actionBar.append(submitBtn, resetBtn);

    for (const actionSpec of extraActions) {
        if (!actionSpec || typeof actionSpec.onClick !== 'function') continue;
        const extraBtn = doc.createElement('button');
        extraBtn.type = 'button';
        extraBtn.className = actionSpec.className || 'ht-btn ht-btn-secondary';
        extraBtn.textContent = actionSpec.label || '扩展设置';
        if (actionSpec.alignRight) extraBtn.style.marginLeft = 'auto';
        extraBtn.addEventListener('click', actionSpec.onClick);
        actionBar.appendChild(extraBtn);
    }

    form.appendChild(actionBar);
    container.appendChild(form);

    refreshDependencies();

    async function collectArgs(overrideCallerMaid) {
        errorBanner.classList.add('ht-hidden');
        errorBanner.textContent = '';
        const { rawValues, extraDynamicImages, inactiveFields } = collectCurrentRawSnapshot();
        return resolveAndCollectArgs({
            rawValues,
            extraDynamicImages,
            inactiveFields,
            commandSpec,
            callerMaid: overrideCallerMaid ?? callerMaid,
            injectImplicitMaid,
            stageTempImage: typeof api?.htStageTempImage === 'function'
                ? (payload) => api.htStageTempImage(payload)
                : null
        });
    }

    function applyValues(valuesObj = {}) {
        if (!isPlainObject(valuesObj)) return;
        for (const [key, val] of Object.entries(valuesObj)) {
            const ctrl = fieldControllers.get(key);
            if (ctrl) ctrl.setValue(val);
        }
        refreshDependencies();
    }

    function setBusy(busy, busyLabel = '执行中…') {
        submitBtn.disabled = Boolean(busy);
        submitBtn.textContent = busy ? busyLabel : submitLabel;
    }

    function showError(msg) {
        if (!msg) {
            errorBanner.classList.add('ht-hidden');
            errorBanner.textContent = '';
            return;
        }
        errorBanner.textContent = `⚠️ ${msg}`;
        errorBanner.classList.remove('ht-hidden');
    }

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (typeof onSubmit !== 'function') return;
        let compiledArgs;
        try {
            compiledArgs = await collectArgs();
        } catch (validationErr) {
            showError(validationErr.message);
            return;
        }
        await onSubmit(compiledArgs);
    });

    // Ctrl+Enter 快捷提交支持
    form.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !submitBtn.disabled) {
            e.preventDefault();
            form.requestSubmit();
        }
    });

    return {
        formElement: form,
        collectArgs,
        applyValues,
        setBusy,
        showError,
        getRawSnapshot: () => collectCurrentRawSnapshot().rawValues
    };
}
