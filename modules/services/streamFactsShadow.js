'use strict';
const { isDeepStrictEqual } = require('node:util');
const { createStreamFacts } = require('../chat/streamFacts.js');

const MAX_DIFFS = 20;

/**
 * 统一事实模型的影子：与 Main 数据通道收同样的分片，只比对、不参与任何决定。
 * 报告只有偏移、数量和字段名，不含正文、工具参数或错误文本。影子自身出错就停用，不影响通道。
 */
function createStreamFactsShadow({ operationId, baseTokens = null, report = defaultReport }) {
    const facts = createStreamFacts({ operationId });
    const checks = { boundary: 0, tokens: 0, terminal: 0 };
    const diffs = [];
    let diffCount = 0, chunks = 0, failure = null, done = false;

    const guard = run => {
        if (failure || done) return;
        try { run(); } catch (error) { failure = error?.name || 'Error'; }
    };
    const compare = (kind, lane, shadow) => {
        checks[kind]++;
        if (isDeepStrictEqual(lane, shadow)) return;
        if (++diffCount <= MAX_DIFFS) diffs.push({ kind, at: facts.length, chunk: chunks, lane, shadow });
    };
    return {
        push: chunk => guard(() => { chunks++; facts.push(chunk); }),
        boundary: value => guard(() => compare('boundary', value, facts.boundary)),
        tokens: value => guard(() => compare('tokens', value, baseTokens + facts.tokens.live)),
        finish(terminal, payload) {
            guard(() => {
                facts.finish(terminal);
                const mine = facts.terminalPayload();
                const fields = [...new Set([...Object.keys(payload), ...Object.keys(mine)])];
                compare('terminal', [], fields.filter(key => !isDeepStrictEqual(payload[key], mine[key])));
            });
            if (done) return;
            done = true;
            try {
                report({ operationId, kind: terminal.kind, chunks, length: facts.length, segments: facts.segmentCount, checks, diffCount, diffs, failure });
            } catch { /* 报告失败不影响收尾 */ }
        },
    };
}

function defaultReport(result) {
    const bad = result.diffCount || result.failure;
    console[bad ? 'warn' : 'info'](`[StreamFactsShadow] ${bad ? '有差异' : '一致'} ${JSON.stringify(result)}`);
}

module.exports = { createStreamFactsShadow };
