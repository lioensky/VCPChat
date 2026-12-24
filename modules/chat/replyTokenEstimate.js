// 与 contextCompactionService.estimateTextTokens 同一公式，改成可累加的权重；取整只在读取时做。
const DIVISOR = 3;
const CALL_SHELL = JSON.stringify({ id: '', type: '', function: { name: '', arguments: '' } }).length;

export function textWeight(text) {
    let weight = text.length;
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        if (code >= 0x4e00 && code <= 0x9fff) weight++;
    }
    return weight;
}
const tokens = weight => Math.ceil(weight / DIVISOR);
const listWeight = (count, weight) => count ? weight + count + 1 : 0; // [ ] 和逗号
const jsonWeight = text => textWeight(JSON.stringify(text)) - 2;

/** 字符串追加时，其 JSON 形式的权重，读取时才计算新增部分。单独的高位代理会被转义成 6 个字符，等下一片确认能否配对。 */
function createJsonField() {
    let weight = 0, fresh = '';
    return {
        set(text, replace) {
            if (replace) { weight = 0; fresh = text; } else fresh += text;
        },
        get weight() {
            const last = fresh.charCodeAt(fresh.length - 1);
            const high = last >= 0xd800 && last <= 0xdbff ? fresh.at(-1) : '';
            weight += jsonWeight(high ? fresh.slice(0, -1) : fresh);
            fresh = high;
            return weight + (high ? 6 : 0);
        },
    };
}

/** 同一条回复反复按全文询问时，只计算新增正文；已定稿（冻结）的调用只序列化一次。 */
export function createReplyTokenReader() {
    const known = new WeakMap();
    let seen = '', weight = 0;
    return (text, calls = []) => {
        if (!text.startsWith(seen)) { seen = ''; weight = 0; }
        weight += textWeight(text.slice(seen.length));
        seen = text;
        let callWeight = 0;
        for (const call of calls) {
            const size = known.get(call) ?? textWeight(JSON.stringify(call));
            if (Object.isFrozen(call) && Object.isFrozen(call.function)) known.set(call, size);
            callWeight += size;
        }
        return tokens(weight) + tokens(listWeight(calls.length, callWeight));
    };
}

/** 正在生成的回复的 token 估算。收到时只记下内容，读取时才计算新增部分，不反复序列化已收到的参数。 */
export function createReplyTokenEstimate() {
    let text = 0, freshText = '', freshCalls = [], callCount = 0, callWeight = 0, storedCalls = 0;
    const pending = new Map();
    const settle = () => {
        text += textWeight(freshText);
        freshText = '';
        for (const calls of freshCalls) {
            const weight = calls.reduce((sum, call) => sum + textWeight(JSON.stringify(call)), 0);
            callCount += calls.length;
            callWeight += weight;
            storedCalls += tokens(listWeight(calls.length, weight));
        }
        freshCalls = [];
    };
    return Object.freeze({
        appendText(value) { freshText += value; },
        /** 取舍规则与 nativeToolCallStream.append 相同。 */
        observeParts(parts, complete) {
            if (!Array.isArray(parts)) return;
            for (const [position, part] of parts.entries()) {
                const index = part?.index ?? position;
                if (!part || !Number.isSafeInteger(index) || index < 0 || index >= 1024) continue;
                const slot = pending.get(index) ?? { id: '', type: '', name: createJsonField(), arguments: createJsonField() };
                for (const key of ['id', 'type']) if (typeof part[key] === 'string' && !slot[key]) slot[key] = part[key];
                for (const key of ['name', 'arguments']) {
                    if (typeof part.function?.[key] === 'string') slot[key].set(part.function[key], complete);
                }
                pending.set(index, slot);
            }
        },
        clearPending() { pending.clear(); },
        /** calls 须已冻结。 */
        commitCalls(calls) { freshCalls.push(calls); },
        /** 生成途中的口径：全部调用（含未收完的）合成一个 tool_calls 数组，同 chatStreamLane 和 chatManager。 */
        get live() {
            settle();
            let count = callCount, weight = callWeight;
            for (const slot of pending.values()) {
                count++;
                weight += CALL_SHELL + jsonWeight(slot.id) + jsonWeight(slot.type) + slot.name.weight + slot.arguments.weight;
            }
            return tokens(text) + tokens(listWeight(count, weight));
        },
        /** 写入历史后的口径：按 assistantSegments 逐批取整，不含未收完的调用。 */
        get stored() { settle(); return tokens(text) + storedCalls; },
    });
}
