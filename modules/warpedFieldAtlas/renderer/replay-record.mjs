// 读后端的检索回放记录（schema 1，见后端插件 WarpedFieldAtlas 的 lib/replayRecord.js），整理成播放用的模型：
// 阶段表、片段和标签的名单、两张底图的数据入口。记录里没有的东西不补：没有坐标的片段只进右栏，不上图。
import { EXACT_NAMES, STAGE_DEFINITIONS, reconstructExactThresholds } from './replay-stages.mjs';

export function readReplayRecord(record) {
    if (record?.schema !== 1) throw new Error('回放记录格式不受支持。');
    const { fields, tagTrace, candidate, evidence } = record;
    const validField = field => Array.isArray(field?.points) && field.points.length > 0
        && Number.isFinite(field.maxRadius)
        && field.points.every(point => Array.isArray(point) && Number.isFinite(point[0])
            && Number.isFinite(point[1]) && (point[2] == null || Number.isSafeInteger(point[2])));
    const validIds = list => Array.isArray(list) && list.every(Number.isSafeInteger);
    if (!validField(fields?.tag) || !validField(fields?.chunk) || !tagTrace
        || !validIds(candidate?.recalled) || !validIds(candidate?.ranked) || !validIds(candidate?.hits)) {
        throw new Error('回放记录缺少可用的底图或检索过程。');
    }
    const seedTags = evidence?.seedTags ?? [];
    const pyramid = evidence?.pyramid ?? null;
    const tagNames = new Map(evidence?.tagNames ?? []);
    const chunkNames = new Map(evidence?.chunkNames ?? []);
    const hitTexts = new Map(evidence?.hitTexts ?? []);
    const queryText = typeof evidence?.queryText === 'string' && evidence.queryText.trim() ? evidence.queryText.trim() : null;
    const distances = new Map(evidence?.distances ?? []);
    const exactDistances = new Map(evidence?.exactDistances ?? []);
    const scores = new Map(evidence?.scores ?? []);
    const cutoff = evidence?.cutoff ?? null;
    const queryAnchor = Number.isSafeInteger(candidate.source)
        && fields.chunk.points.some(point => point[2] === candidate.source) ? candidate.source : null;
    const queryRadius = Number.isFinite(evidence?.queryRadius) ? evidence.queryRadius : null;

    // 传播结束时每个标签的能量；记录里没有这一项时，画面退回等大的点。
    const tagEnergy = new Map((evidence?.tagEnergy ?? [])
        .filter(row => Array.isArray(row) && Number.isSafeInteger(row[0]) && Number.isFinite(row[1]) && row[1] >= 0)
        .map(([id, energy, hop]) => [id, { energy, hop: Number.isSafeInteger(hop) ? hop : null }]));
    const tags = new Map();
    const labelOf = (kind, id) => kind === 'tag'
        ? tagNames.get(id) ?? `标签 ${id}`
        : chunkNames.get(id) ?? hitTexts.get(id)?.file?.replace(/\.[^.]+$/, '') ?? `片段（${id}）`;
    for (const id of seedTags) tags.set(id, labelOf('tag', id));
    for (const lv of pyramid?.levels ?? []) {
        for (const item of lv.tags ?? []) tags.set(item.id, labelOf('tag', item.id));
    }
    for (const { from, to } of tagTrace.events ?? []) {
        tags.set(from, labelOf('tag', from));
        tags.set(to, labelOf('tag', to));
    }

    const coords = Object.fromEntries(['tag', 'chunk'].map(kind => [
        kind, new Set(fields[kind].points.map(point => point[2]).filter(id => id != null)),
    ]));
    const shown = (kind, ids) => ids.filter(id => coords[kind].has(id)).length;
    const count = value => value ?? '未知';

    const outcomes = new Map(candidate.outcomes ?? []);
    const direct = new Set(candidate.direct ?? []);
    const kept = new Set(candidate.coarse ?? []);
    const list = [...new Set([queryAnchor, ...kept, ...outcomes.keys(), ...direct,
        ...candidate.recalled, ...candidate.ranked, ...candidate.hits])].filter(Number.isSafeInteger);
    const sequence = ids => new Map(ids.map((id, index) => [id, index + 1]));
    const recall = sequence(candidate.recalled);
    const rank = sequence(candidate.ranked);
    const hits = new Set(candidate.hits);
    const chunks = list.map(id => {
        const hitInfo = hitTexts.get(id);
        return {
            id,
            name: labelOf('chunk', id),
            recall: recall.get(id),
            rank: rank.get(id),
            hit: hits.has(id),
            hasPosition: coords.chunk.has(id),
            coarse: kept.has(id),
            exactKind: outcomes.get(id),
            // distance 是召回时用的距离，exactDistance 是引擎逐项记下的精确距离；两者分开留着，不互相顶替。
            distance: distances.get(id),
            exactDistance: exactDistances.get(id),
            scores: scores.get(id),
            ...(hitInfo ? { file: hitInfo.file, text: hitInfo.text } : {}),
            exact: EXACT_NAMES[outcomes.get(id)] ?? (direct.has(id) ? '走直接精算' : '没有逐项记录'),
        };
    });

    const exactIds = candidate.outcomes || candidate.direct ? [...new Set([...outcomes.keys(), ...direct])] : null;
    const exactTotal = Number.isSafeInteger(candidate.outcomeTotal) && Number.isSafeInteger(candidate.directTotal)
        ? candidate.outcomeTotal + candidate.directTotal : null;
    const exactTrace = reconstructExactThresholds(candidate.outcomes, distances, candidate.recalled, candidate.direct);

    const stages = [];
    const ctx = {
        tagTrace, candidate, seedTags, pyramid, queryText, cutoff, queryAnchor,
        coords, shown, exactIds, exactTotal, exactTrace,
        previousPoints(kind) {
            const last = [...stages].reverse().find(stage => stage.kind === kind);
            return last ? last.points : [];
        },
        chunkCoverage(ids, total = ids?.length) {
            return ids
                ? `底图可标 ${shown('chunk', ids)} / 记录总数 ${count(total)}；右栏留有记录的 ${ids.length} 项。`
                : '引擎没有导出这一步的逐点名单。';
        },
    };
    for (const def of STAGE_DEFINITIONS) stages.push(...def.build(ctx));

    // 回放用的两张底图由 mountAtlas 画，数据从这里取：只有节点的角度、半径和名称，没有话题团和连线。
    const source = {
        async get(route) {
            if (route === '/status') return { fields: { tag: { available: true }, chunk: { available: true } } };
            const kind = /^\/field\/(tag|chunk)(?:\?scope=diary)?$/.exec(route)?.[1];
            if (!kind) throw new Error('回放没有这个数据入口。');
            const { points, maxRadius } = fields[kind];
            return {
                // 没有编号的点（只作背景）给一个不会与真实编号相撞的负数。
                ids: points.map((point, i) => point[2] ?? -1 - i),
                labels: points.map(point => (point[2] == null ? '' : labelOf(kind, point[2]))),
                count: points.length,
                angle: points.map(point => point[0]),
                radius: points.map(point => point[1]),
                radiusRange: [.35, maxRadius],
                flags: points.map(() => 0),
                group: [],
                groups: [],
                outside: [],
                snapshot: { degree: 0, current: false },
            };
        },
    };
    return {
        stages,
        tags,
        tagEnergy,
        chunks,
        source,
        queryAnchor,
        queryRadius,
        cutoff,
        queryText,
        selected: candidate.hits[0] ?? candidate.recalled[0] ?? queryAnchor,
    };
}
