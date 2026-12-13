// 检索回放的阶段定义：每个阶段在哪个场上、播多久、图下和右栏写什么，都只在这里定。
// 还有一件事：按记录里的处理顺序重算片段精算的门槛，重算结果与引擎的召回名单对不上就不采用。

export const EXACT_NAMES = {
    evaluated: '已计算精确距离',
    radial_bound: '半径下界跳过',
    distance_bound: '读向量后按距离下界跳过',
    vector_unavailable: '原向量不可用',
};

/**
 * 按引擎记录的处理顺序，重算“前 K 名的精确距离门槛”是怎样一步步收紧的。
 * 只有每一次跳过都发生在当时的门槛之外、最后留下的前 K 名又与引擎的召回名单一致时，才标 verified；
 * 否则返回空结果，画面退回“一起亮起”，不按猜测的顺序演。
 */
export function reconstructExactThresholds(outcomes, distances, recalledIds, directIds = []) {
    const empty = { verified: false, steps: [], thresholds: [], finalThreshold: null };
    if (!Array.isArray(outcomes) || !outcomes.length || !Array.isArray(recalledIds) || !recalledIds.length) {
        return empty;
    }
    if (Array.isArray(directIds) && directIds.length > 0) return empty;
    const K = recalledIds.length;
    const exact = [];
    const steps = [];
    const thresholds = [];
    let threshold = null;

    for (const [id, status] of outcomes) {
        const d = distances.get(id);
        if (status === 'evaluated') {
            if (!Number.isFinite(d)) return empty;
            exact.push([id, d]);
            exact.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
            if (exact.length > K) exact.length = K;
            let tightened = false;
            if (exact.length >= K) {
                const next = exact[K - 1][1];
                if (threshold == null || next < threshold - 1e-12) {
                    tightened = true;
                    threshold = next;
                    thresholds.push({ step: steps.length, value: threshold });
                }
            }
            steps.push({ id, status, threshold, tightened });
        } else if (status === 'radial_bound' || status === 'distance_bound') {
            if (threshold == null || !Number.isFinite(d) || d <= threshold + 1e-9) return empty;
            steps.push({ id, status, threshold, tightened: false });
        } else if (status === 'vector_unavailable') {
            steps.push({ id, status, threshold, tightened: false });
        } else {
            return empty;
        }
    }

    if (exact.length !== K || threshold == null) return empty;
    const kept = new Set(exact.map(item => item[0]));
    if (!recalledIds.every(id => kept.has(id))) return empty;
    return { verified: true, steps, thresholds, finalThreshold: threshold };
}

const count = value => value ?? '未知';

// 每个阶段：key、所在的场（kind）、时长（beatMs）、图下的一句提示（cue）、图例（legend），
// build(ctx) 按这次的记录生成零到多步。图例只说形状和明暗，不说颜色：颜色跟随主题。
export const STAGE_DEFINITIONS = [
    {
        key: 'input',
        kind: 'tag',
        beatMs: 8800,
        cue: '将查询向量拆成多层标签分量，逐层剥离残差并筛出传播起点。',
        opening: true,
        legend: '实心点：入选起点 · 淡空心点：剥离候选',
        build(ctx) {
            const pyr = ctx.pyramid;
            const peeledCount = pyr ? pyr.levels.reduce((sum, lv) => sum + lv.tags.length, 0) : 0;
            const summary = pyr
                ? `残差金字塔 ${pyr.depth} 层，累计解释 ${Math.round((pyr.totalExplainedEnergy ?? 0) * 1000) / 10}% 能量；剥离 ${peeledCount} 个标签，${ctx.shown('tag', ctx.seedTags)} 个入选起点（引擎起始状态 ${count(ctx.tagTrace.seeds)} 个）。`
                : `底图显示起始标签 ${ctx.shown('tag', ctx.seedTags)} 个，引擎起始状态 ${count(ctx.tagTrace.seeds)} 个。`;
            const text = pyr
                ? '将查询向量投影到标签空间，逐层提取贡献最大的标签并扣除已解释的能量，对剩余残差继续剥离，再经门控筛出本轮传播起点。'
                : '将查询向量映射到标签空间，按门控条件筛出本次传播的起始标签。';
            return [{
                key: 'input',
                kind: 'tag',
                title: '查询准备 · 残差剥离',
                cue: pyr ? '看能量条：每层扣去标签能解释的部分，余下的留给下一层。'
                    : '亮起的点标出这次查询选出的传播起点。',
                text,
                points: ctx.seedTags,
                pyramid: pyr,
                queryText: ctx.queryText ?? null,
                coverage: summary,
            }];
        },
    },
    {
        key: 'round',
        kind: 'tag',
        beatMs: 5200,
        cue: '点越大能量越高；线越粗送出的能量越多，虚线是虫洞边。',
        legend: '点的大小：标签能量 · 线的粗细：送达的能量 · 虚线：虫洞边',
        build(ctx) {
            const rounds = new Map();
            for (const { hop, from, to, flow, wormhole } of ctx.tagTrace.events ?? []) {
                if (!rounds.has(hop)) rounds.set(hop, []);
                rounds.get(hop).push([from, to, Number.isFinite(flow) ? flow : null, wormhole === true]);
            }
            // 已经亮起的标签留在场上：每一轮的点 = 起点 + 之前到过的 + 这一轮到的。
            const lit = new Set(ctx.seedTags);
            return [...rounds].sort(([a], [b]) => a - b).map(([hop, records]) => {
                // 同一对标签在一轮里有多条状态转移时合成一条，能量相加。
                const merged = new Map();
                for (const [from, to, flow, wormhole] of records) {
                    const key = `${from}:${to}`;
                    const old = merged.get(key);
                    if (old) { old[2] = old[2] == null || flow == null ? null : old[2] + flow; old[3] ||= wormhole; }
                    else merged.set(key, [from, to, flow, wormhole]);
                }
                const edges = [...merged.values()].sort((a, b) => (b[2] ?? 0) - (a[2] ?? 0));
                const visible = records.filter(([from, to]) => ctx.coords.tag.has(from) && ctx.coords.tag.has(to)).length;
                const arrivals = edges.map(edge => edge[1]).filter(id => !lit.has(id));
                for (const [from, to] of edges) { lit.add(from); lit.add(to); }
                const counts = ctx.tagTrace.rounds?.[hop - 1];
                const fired = counts && counts.input != null && counts.belowFiring != null ? counts.input - counts.belowFiring : null;
                const text = fired == null
                    ? '流光从发出信号的标签出发，沿记录里的边到达接收的标签。'
                    : `这一轮有 ${counts.input} 个标签带着能量，其中 ${fired} 个够得上点火阈值、向邻居发出信号；`
                        + `送达 ${count(counts.accepted)} 次${counts.belowCurrent ? `，另有 ${counts.belowCurrent} 次因为电流太小没有送出` : ''}。`;
                return {
                    key: 'round',
                    kind: 'tag',
                    title: `能量传播 · 第 ${hop} 轮`,
                    text,
                    points: [...lit],
                    arrivals: [...new Set(arrivals)],
                    edges,
                    coverage: `底图显示转移 ${visible} 条 / 本轮记录 ${records.length} 条。`,
                };
            });
        },
    },
    {
        key: 'stop',
        kind: 'tag',
        beatMs: 4600,
        cue: '新到的标签能量太低，发不出下一轮信号，传播到此为止。',
        legend: '点的大小：标签能量 · 细线：已经走过的转移',
        build(ctx) {
            const rounds = ctx.tagTrace.rounds;
            if (!Array.isArray(rounds) || !rounds.length) return [];
            const last = rounds.at(-1);
            if (last.accepted !== 0) return [];
            const points = ctx.previousPoints('tag');
            const hadTransfers = (ctx.tagTrace.events?.length ?? 0) > 0;
            const reason = last.input != null && last.belowFiring === last.input
                ? `第 ${rounds.length} 轮检查了 ${last.input} 个带能量的标签，全都低于点火阈值，没有一个再发出信号。`
                : `第 ${rounds.length} 轮没有送达任何能量。`;
            const mass = ctx.tagTrace.roundMass?.[0];
            return [{
                key: 'stop',
                kind: 'tag',
                title: hadTransfers ? '传播停止' : '没有发生传播',
                cue: hadTransfers ? undefined : '这次查询的起点没有向邻居送出能量，标签场保持起点亮起的状态。',
                text: `${reason}${Number.isFinite(mass) && mass > 0 ? `整个过程中在路上的能量是 ${mass.toFixed(3)}。` : ''}`,
                points,
                coverage: `共检查 ${rounds.length} 轮，发生转移的有 ${rounds.filter(round => round.accepted > 0).length} 轮。`,
            }];
        },
    },
    {
        key: 'handoff',
        kind: 'tag',
        beatMs: 6400,
        cue: '标签观测先暂存在右上角，待片段召回后再参与重排；接下来切到片段场检索。',
        legend: '右上角圆盘：暂存的标签观测',
        build(ctx) {
            const trace = ctx.tagTrace;
            const summary = trace.events == null ? '本次记录未包含逐轮转移明细。'
                : `已导出 ${trace.events.length} 条转移 / 引擎留存 ${count(trace.retainedTotal)} 条${trace.engineTruncated ? '（留存截断）' : ''}${trace.exportTruncated ? '（导出截断）' : ''}。`;
            return [{
                key: 'handoff',
                kind: 'tag',
                title: '标签观测就绪',
                text: '标签场扩散结束，引擎将激活的标签分布保存为语义观测；下一步切入片段场，用查询向量直接召回候选片段，重排时再结合这份观测。',
                points: ctx.previousPoints('tag'),
                coverage: `${summary} 共检查 ${count(trace.inspectedRounds)} 轮。`,
            }];
        },
    },
    {
        key: 'coarse',
        kind: 'chunk',
        beatMs: 7000,
        cue: '用查询向量在片段场估算近似距离，快速圈出首批候选片段。',
        legend: '实心点：粗筛候选 · 带刻线的圈：追踪片段',
        build(ctx) {
            if (ctx.candidate.path !== 'global-warped-ann') return [];
            const ids = ctx.candidate.coarse;
            return [{
                key: 'coarse',
                kind: 'chunk',
                title: '片段粗筛',
                legend: ctx.queryAnchor == null
                    ? '实心点：粗筛候选 · 带刻线的圈：追踪片段'
                    : '实心点：粗筛候选 · 浅色圈：来源片段 · 带刻线的圈：追踪片段',
                text: '引擎用查询向量在双曲片段索引中计算近似距离，快速筛出首批候选片段送入下一步精算。',
                points: ids ?? [],
                coverage: ctx.chunkCoverage(ids, ctx.candidate.coarseTotal),
            }];
        },
    },
    {
        key: 'exact',
        kind: 'chunk',
        beatMs: 8000,
        cue: '同一片段的精确距离出现在右栏刻度上；空心点标出跳过或缺向量的片段。',
        legend: '实心：精算项 · 空心：跳过或缺向量 · 带刻线的圈：追踪片段',
        build(ctx) {
            const ids = ctx.exactIds;
            const verified = ctx.exactTrace.verified;
            const stepText = verified
                ? `按处理顺序计算候选片段的精确双曲距离：凑满 ${ctx.candidate.recalled.length} 段后建立门槛，随更近片段加入共收紧 ${Math.max(0, ctx.exactTrace.thresholds.length - 1)} 次至 ${ctx.exactTrace.finalThreshold.toFixed(3)}，距离下界大于门槛的直接跳过。`
                : '按处理顺序计算候选片段的精确双曲距离，或按下界条件跳过，右栏列出每段的精算结果。';
            return [{
                key: 'exact',
                kind: 'chunk',
                title: '片段精算',
                text: stepText,
                points: ids ?? [],
                exactTrace: ctx.exactTrace,
                coverage: ctx.chunkCoverage(ids, ctx.exactTotal),
            }];
        },
    },
    {
        key: 'recall',
        kind: 'chunk',
        beatMs: 6400,
        cue: '按精确双曲距离截断，保留最接近查询的片段进入最终重排。',
        legend: '亮度：召回名次 · 带刻线的圈：追踪片段',
        build(ctx) {
            return [{
                key: 'recall',
                kind: 'chunk',
                title: '召回名单',
                text: ctx.cutoff != null
                    ? `按精确双曲距离保留最接近查询的候选片段（截断边界距离 ${ctx.cutoff.toFixed(3)}），生成送入重排的召回名单。`
                    : '按精确双曲距离保留最接近查询的候选片段，生成送入重排的召回名单。',
                points: ctx.candidate.recalled,
                coverage: ctx.chunkCoverage(ctx.candidate.recalled, ctx.candidate.recalled.length),
            }];
        },
    },
    {
        key: 'rank',
        kind: 'chunk',
        beatMs: 8200,
        cue: '右上角暂存的标签观测唤醒并参与评分，跟着同一片段看得分与名次变化。',
        legend: '右上角圆盘：参与重排的标签观测 · 亮度：重排名次',
        build(ctx) {
            return [{
                key: 'rank',
                kind: 'chunk',
                title: '候选重排',
                text: '在召回名单内评分：基础分已含共振贡献，路径、图结构和锚点各自加分。路线证据与原有图分共享加分限额；按实际计入的图分算出最终分，再排序。',
                points: ctx.candidate.ranked,
                coverage: ctx.chunkCoverage(ctx.candidate.ranked, ctx.candidate.ranked.length),
            }];
        },
    },
    {
        key: 'hits',
        kind: 'chunk',
        beatMs: 6400,
        cue: '按重排得分输出最终命中的记忆片段，点选右栏条目可展开原文。',
        legend: '带芯的点：最终命中 · 带刻线的圈：追踪片段',
        build(ctx) {
            return [{
                key: 'hits',
                kind: 'chunk',
                title: '最终命中',
                text: '按综合重排得分选出最终返回的记忆片段，图上高亮对应位置，右栏可展开查看原文。',
                points: ctx.candidate.hits,
                coverage: ctx.chunkCoverage(ctx.candidate.hits, ctx.candidate.hits.length),
            }];
        },
    },
];

const STAGE_DEF_BY_KEY = new Map(STAGE_DEFINITIONS.map(def => [def.key, def]));

export function stageDef(key) {
    return STAGE_DEF_BY_KEY.get(key) ?? { key, kind: 'chunk', beatMs: 5200, cue: '', legend: '' };
}
