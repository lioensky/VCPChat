// 右栏的两种读数：到查询的精确距离，以及重排得分的分解。只用记录里的数，对不上账的分解不显示。
const close = (a, b) => Math.abs(a - b) <= 1e-8;
const nonnegative = v => Number.isFinite(v) && v >= 0;

export function scoreSteps(scores) {
    if (!scores) return { final: null, sum: null, budget: null };
    const { base, path, graph, anchor, clipping, final, previousGraph, requestedTransport, appliedGraph } = scores;
    const finalValue = nonnegative(final) ? final : null;
    const terms = [base, path, graph, anchor];
    const raw = terms.reduce((a, b) => a + b, 0);
    const sum = terms.every(nonnegative) && nonnegative(clipping) && finalValue != null
        && close(Math.min(1, raw), finalValue) && close(raw - finalValue, clipping)
        ? { terms, raw, clipping } : null;
    const budget = [previousGraph, requestedTransport, appliedGraph, graph].every(nonnegative)
        && close(appliedGraph, graph) ? { previousGraph, requestedTransport, appliedGraph } : null;
    return { final: finalValue, sum, budget };
}

export function distanceDomain(rows) {
    const max = rows.reduce((outer, row) => nonnegative(row.exactDistance) ? Math.max(outer, row.exactDistance) : outer, 0);
    return max > 0 ? max : 1;
}

export function measuredDistance(row) {
    return nonnegative(row?.exactDistance) ? row.exactDistance : null;
}