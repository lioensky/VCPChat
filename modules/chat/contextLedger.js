import { estimateHistoryPrefixTokens, measureContextTokens } from './contextCompactionService.js';

/**
 * 上下文账本：历史部分按（历史版本、系统提示词、配置版本、模型）只计一次，回复部分由 streamFacts.tokens 累加。
 * 版本号由调用方保证随历史改动而变；没有版本号就每次重算。安全点必须 verify，以现有计数为准。
 */
export function createContextLedger({ measure = measureContextTokens, prefix = estimateHistoryPrefixTokens } = {}) {
    let key = null;
    let base = null;
    let prefixes = new Map();

    function open({ history, historyVersion, systemPrompt = '', configVersion, model }) {
        const next = [historyVersion, systemPrompt, configVersion, model];
        const same = historyVersion !== undefined && key?.every((value, index) => Object.is(value, next[index]));
        if (!same) {
            base = measure(history, systemPrompt);
            prefixes = new Map();
            key = next;
        }
        return base;
    }

    const add = replyTokens => ({ ...base, total: base.total + replyTokens });

    return Object.freeze({
        open,
        /** 等于 measureContextTokens([...history, 正在生成的回复], systemPrompt)。 */
        estimate(reply) {
            if (!base) throw new Error('context ledger is not open');
            return add(reply.tokens.live);
        },
        /** 等于 estimateHistoryPrefixTokens(history, index)。 */
        prefixEstimate(input, index) {
            open(input);
            if (!prefixes.has(index)) prefixes.set(index, prefix(input.history, index));
            return prefixes.get(index);
        },
        /** 安全点权威复核：对完整历史（含回复）重算；不一致说明历史在版本不变时被改过，账本随即作废。 */
        verify({ history, systemPrompt = '' }, replyTokens) {
            const expected = base ? add(replyTokens) : null;
            const measured = measure(history, systemPrompt);
            const ok = Boolean(expected) && expected.total === measured.total && expected.fixed === measured.fixed;
            if (!ok) this.invalidate();
            return { ok, measured, expected };
        },
        invalidate() { key = null; base = null; prefixes = new Map(); },
    });
}
