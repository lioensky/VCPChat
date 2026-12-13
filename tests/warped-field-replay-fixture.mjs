// 检索回放测试共用的一份合成回放记录（schema 1，形状同后端插件 WarpedFieldAtlas 的 lib/replayRecord.js）。
// 名称、文字、编号全部是这里编的，不来自任何真实的库。
// 内容：两个起点标签，传播两轮后停下；六个粗筛片段，四个精算、一个按下界跳过、一个缺向量；召回三个，重排后命中两个。

export const QUERY_TEXT = '合成查询：<b>示例</b>';

export function makeRecord() {
    const tagPoints = Array.from({ length: 14 }, (_, i) => [i * 0.44, 0.4 + (i % 5) * 0.05, i < 6 ? i + 1 : null]);
    const chunkPoints = Array.from({ length: 20 }, (_, i) => [i * 0.31, 0.38 + (i % 6) * 0.045, i < 8 ? i + 1 : null]);
    return {
        schema: 1,
        inputMode: 'live',
        fields: {
            tag: { maxRadius: 0.65, points: tagPoints },
            chunk: { maxRadius: 0.65, points: chunkPoints },
        },
        evidence: {
            seedTags: [1, 2],
            pyramid: {
                depth: 2,
                totalExplainedEnergy: 0.75,
                levels: [
                    { level: 0, energyExplained: 0.5, residualEnergyRatio: 0.5, tags: [{ id: 1, contribution: 0.4, seed: true }, { id: 6, contribution: 0.1, seed: false }] },
                    { level: 1, energyExplained: 0.25, residualEnergyRatio: 0.25, tags: [{ id: 2, contribution: 0.25, seed: true }] },
                ],
            },
            distances: [[1, 1.2], [2, 1.0], [3, 1.5], [4, 1.8], [5, 2.2], [6, 2.4]],
            exactDistances: [[1, 1.2], [2, 1.0], [3, 1.5], [4, 1.8]],
            cutoff: 1.5,
            bonuses: [],
            queryView: null,
            scores: [
                [1, { base: 0.6, path: 0.1, graph: 0.08, anchor: 0.02, clipping: 0, final: 0.8, previousGraph: 0.03, requestedTransport: 0.09, appliedGraph: 0.08 }],
                [2, { base: 0.55, path: 0.05, graph: 0, anchor: 0, clipping: 0, final: 0.6, previousGraph: 0, requestedTransport: 0, appliedGraph: 0 }],
                [3, { base: 0.4, path: 0, graph: 0, anchor: 0, clipping: 0, final: 0.4, previousGraph: 0, requestedTransport: 0, appliedGraph: 0 }],
            ],
            queryRadius: 0.46,
            tagEnergy: [[1, 0.9, 0], [2, 0.5, 0], [3, 0.3, 1], [4, 0.12, 1], [5, 0.04, 2]],
            tagNames: [[1, '合成标签甲'], [2, '合成标签乙'], [3, '合成标签丙'], [4, '合成标签丁'], [5, '合成标签戊'], [6, '合成标签己']],
            chunkNames: Array.from({ length: 8 }, (_, i) => [i + 1, `合成片段 ${i + 1}`]),
            hitTexts: [[1, { file: '合成文件一.txt', text: QUERY_TEXT }], [2, { file: '合成文件二.txt', text: '合成正文二' }]],
            queryText: QUERY_TEXT,
        },
        candidate: {
            path: 'global-warped-ann',
            source: null,
            coarse: [1, 2, 3, 4, 5, 6],
            coarseTotal: 6,
            // 处理顺序：凑满三个后门槛是 1.8，片段 3 进来收紧到 1.5；片段 5 的下界在门槛之外被跳过。
            outcomes: [[4, 'evaluated'], [1, 'evaluated'], [2, 'evaluated'], [3, 'evaluated'], [5, 'distance_bound'], [6, 'vector_unavailable']],
            outcomeTotal: 6,
            direct: [],
            directTotal: 0,
            recalled: [2, 1, 3],
            ranked: [1, 2, 3],
            hits: [1, 2],
        },
        tagTrace: {
            events: [
                { hop: 1, from: 1, to: 3, flow: 0.4 },
                { hop: 1, from: 2, to: 3, flow: 0.1, wormhole: true },
                { hop: 1, from: 1, to: 4, flow: 0.2 },
                { hop: 2, from: 3, to: 5, flow: 0.05 },
            ],
            retainedTotal: 4,
            exportTruncated: false,
            engineTruncated: false,
            seeds: 2,
            inspectedRounds: 3,
            rounds: [
                { input: 2, belowFiring: 0, accepted: 3, belowCurrent: 1, retained: 2 },
                { input: 2, belowFiring: 1, accepted: 1, belowCurrent: 0, retained: 1 },
                { input: 1, belowFiring: 1, accepted: 0, belowCurrent: 0, retained: 0 },
            ],
            roundMass: [0.7, 0.05, 0],
        },
    };
}
