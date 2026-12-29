'use strict';

const leanBridge = require('./leanBridge');

/**
 * Lean 4 EvalSymbol 三模态执行器（全程基于 ScratchPool 零写盘）：
 * 1. 默认（无 args / 无 setup）：检查 Elaborated 类型 + `#print axioms` 健全性裁决；
 * 2. 传入 args（字符串数组，如 ["grind", "omega", "linarith"]）：在符号内首个 sorry/?_（或指定 line）并发试跑策略；
 * 3. 传入 setup（如 "#eval my_fn 42"）：捕获 `#eval` 求值结果。
 */
async function evaluate({ root, file, symbol, symbolInfo, sourceHash, args, options, signal }) {
    if (args.kwargs !== undefined) {
        return {
            status: 'invalid_arguments',
            error: { message: 'kwargs is only supported for Python' },
        };
    }
    if (signal?.aborted) {
        return {
            durationMs: 0,
            status: 'cancelled',
            aborted: true,
            error: { message: 'Evaluation cancelled before start' },
        };
    }

    const startLine = Number.isInteger(symbolInfo?.start) ? symbolInfo.start : 1;
    const endLine = Number.isInteger(symbolInfo?.end) ? symbolInfo.end : startLine;
    const explicitLine = args.line !== undefined ? Number(args.line) : undefined;
    if (explicitLine !== undefined && (!Number.isSafeInteger(explicitLine) || explicitLine < 1)) {
        return { status: 'invalid_arguments', error: { message: 'line must be a positive integer' } };
    }

    let mode = 'axioms';
    let tactics = [];
    let setup;

    if (options.setup !== undefined) {
        mode = 'eval';
        setup = options.setup;
    } else if (Array.isArray(options.args) && options.args.length > 0) {
        if (!options.args.every(item => typeof item === 'string' && item.trim().length > 0)) {
            return {
                status: 'invalid_arguments',
                error: { message: 'For Lean 4 EvalSymbol, args must be a non-empty array of tactic strings (e.g. ["grind", "omega"])' },
            };
        }
        mode = 'tactics';
        tactics = options.args;
    }

    const res = await leanBridge.evalLeanSymbol({
        projectRoot: root,
        absFile: file,
        symbol,
        startLine,
        endLine,
        sourceHash,
        mode,
        tactics,
        ...(explicitLine !== undefined ? { line: explicitLine } : {}),
        ...(setup !== undefined ? { setup } : {}),
        timeoutMs: options.timeoutMs,
    });

    return {
        durationMs: res.durationMs ?? 0,
        status: res.status || 'environment_error',
        ...(res.checks ? { checks: res.checks } : {}),
        ...(res.value !== undefined ? { value: res.value } : {}),
        ...(res.error ? { error: res.error } : {}),
        runtime: { backend: 'leanclient-aio-scratchpool', mode },
    };
}

module.exports = { evaluate };