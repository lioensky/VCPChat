// 双曲场图的检索回放：读回放记录、排阶段、节拍和画法、右栏读数。全部用合成记录，不连后端。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readReplayRecord } from '../modules/warpedFieldAtlas/renderer/replay-record.mjs';
import { reconstructExactThresholds, stageDef, STAGE_DEFINITIONS } from '../modules/warpedFieldAtlas/renderer/replay-stages.mjs';
import { distanceDomain, measuredDistance, scoreSteps } from '../modules/warpedFieldAtlas/renderer/replay-measures.mjs';
import { beatMs, coarseMix, cue, evidenceStyle, exactState, openingCue, paintShow, sweepLevel } from '../modules/warpedFieldAtlas/renderer/replay-show.mjs';
import { makeRecord, QUERY_TEXT } from './warped-field-replay-fixture.mjs';

test('一份完整的记录排出全部阶段：起点、逐轮传播、停止、交接，再到片段的粗筛、精算、召回、重排、命中', () => {
    const model = readReplayRecord(makeRecord());
    assert.deepEqual(model.stages.map(stage => stage.key),
        ['input', 'round', 'round', 'stop', 'handoff', 'coarse', 'exact', 'recall', 'rank', 'hits']);
    assert.deepEqual(model.stages.map(stage => stage.kind),
        ['tag', 'tag', 'tag', 'tag', 'tag', 'chunk', 'chunk', 'chunk', 'chunk', 'chunk']);
    assert.equal(model.queryText, QUERY_TEXT);
    assert.equal(model.queryRadius, 0.46);
    assert.equal(model.queryAnchor, null, '记录里没有来源片段时不编一个查询位置');
    assert.equal(model.stages[0].pyramid.levels.length, 2);
    assert.match(model.stages[0].coverage, /残差金字塔 2 层，累计解释 75% 能量/);
    // 每一轮的点 = 起点 + 之前到过的 + 这一轮到的；同一轮里按送达的能量从强到弱。
    const [first, second] = model.stages.filter(stage => stage.key === 'round');
    assert.deepEqual(first.points, [1, 2, 3, 4]);
    assert.deepEqual(first.arrivals, [3, 4]);
    assert.deepEqual(first.edges, [[1, 3, 0.4, false], [1, 4, 0.2, false], [2, 3, 0.1, true]]);
    assert.match(first.text, /2 个标签带着能量，其中 2 个够得上点火阈值.*送达 3 次，另有 1 次因为电流太小没有送出/);
    assert.deepEqual(second.arrivals, [5]);
    const stop = model.stages.find(stage => stage.key === 'stop');
    assert.equal(stop.title, '传播停止');
    assert.match(stop.text, /第 3 轮检查了 1 个带能量的标签，全都低于点火阈值/);
    assert.deepEqual(stop.points, [1, 2, 3, 4, 5]);
    assert.match(model.stages.find(stage => stage.key === 'handoff').coverage, /已导出 4 条转移 \/ 引擎留存 4 条。 共检查 3 轮。/);
    assert.deepEqual(model.stages.at(-1).points, [1, 2]);
    assert.equal(model.selected, 1);
    assert.equal(model.tags.get(5), '合成标签戊');
    assert.deepEqual(model.tagEnergy.get(3), { energy: 0.3, hop: 1 });
});

test('片段名单留着每一项的去向；命中的才带原文', () => {
    const model = readReplayRecord(makeRecord());
    const row = id => model.chunks.find(item => item.id === id);
    assert.deepEqual(model.chunks.map(item => item.id).sort(), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual([row(2).recall, row(2).rank, row(2).hit], [1, 2, true]);
    assert.deepEqual([row(3).recall, row(3).rank, row(3).hit], [3, 3, false]);
    assert.equal(row(5).exact, '读向量后按距离下界跳过');
    assert.equal(row(6).exact, '原向量不可用');
    assert.equal(row(1).text, QUERY_TEXT);
    assert.equal(row(3).text, undefined);
    assert.equal(row(1).name, '合成片段 1');
});

test('没有传播记录、没有粗筛的记录：不编出传播和粗筛这两步', () => {
    const record = makeRecord();
    record.tagTrace = { events: null, retainedTotal: null, seeds: null, inspectedRounds: null };
    record.candidate.path = 'scope-exact-warped';
    Object.assign(record.candidate, { coarse: null, outcomes: null, direct: null });
    const model = readReplayRecord(record);
    assert.deepEqual(model.stages.map(stage => stage.key), ['input', 'handoff', 'exact', 'recall', 'rank', 'hits']);
    assert.match(model.stages[1].coverage, /未包含逐轮转移明细/);
    assert.match(model.stages[2].coverage, /没有导出/);
});

test('起点没有送出能量的记录：停止那一步写“没有发生传播”', () => {
    const record = makeRecord();
    Object.assign(record.tagTrace, { events: [], rounds: [{ input: 2, belowFiring: 2, accepted: 0, belowCurrent: 0, retained: 0 }], roundMass: [0] });
    const model = readReplayRecord(record);
    assert.deepEqual(model.stages.slice(0, 3).map(stage => stage.key), ['input', 'stop', 'handoff']);
    assert.equal(model.stages[1].title, '没有发生传播');
    assert.match(model.stages[1].cue, /没有向邻居送出能量/);
    assert.deepEqual(model.stages[1].points, [1, 2]);
});

test('五条命中只有三条在底图上：名单保留五项，不替另外两项编坐标', () => {
    const record = makeRecord();
    const ids = [11, 12, 13, 14, 15];
    Object.assign(record.candidate, { hits: ids, ranked: ids, recalled: ids });
    record.fields.chunk.points = [[0, 0.5, 11], [1, 0.6, 12], [2, 0.7, 13], [3, 0.8, null]];
    record.evidence.hitTexts = ids.map(id => [id, { file: `合成命中${id}.txt`, text: '合成正文' }]);
    const model = readReplayRecord(record);
    const hits = model.chunks.filter(row => row.hit);
    assert.equal(hits.length, 5);
    assert.deepEqual(hits.filter(row => row.hasPosition).map(row => row.id).sort(), [11, 12, 13]);
    assert.match(model.stages.at(-1).coverage, /底图可标 3 \/ 记录总数 5/);
});

test('不认识的记录、缺底图的记录直接拒绝', () => {
    assert.throws(() => readReplayRecord(null), /格式不受支持/);
    assert.throws(() => readReplayRecord({ schema: 2 }), /格式不受支持/);
    assert.throws(() => readReplayRecord({ schema: 1 }), /缺少可用的底图/);
    const record = makeRecord();
    record.fields.chunk.points[0][0] = 'x';
    assert.throws(() => readReplayRecord(record), /缺少可用的底图/);
    const other = makeRecord();
    other.candidate.hits = ['1'];
    assert.throws(() => readReplayRecord(other));
});

test('回放的底图数据入口只认两张场图，带不带 scope=diary 都给同一份', async () => {
    const { source } = readReplayRecord(makeRecord());
    assert.deepEqual((await source.get('/status')).fields, { tag: { available: true }, chunk: { available: true } });
    const tag = await source.get('/field/tag?scope=diary');
    assert.equal(tag.count, 14);
    assert.deepEqual(tag.ids.slice(0, 7), [1, 2, 3, 4, 5, 6, -7]);
    assert.equal(tag.labels[0], '合成标签甲');
    assert.equal(tag.labels[6], '', '没有编号的背景点没有名称');
    assert.deepEqual(tag.radiusRange, [0.35, 0.65]);
    assert.equal((await source.get('/field/chunk')).count, 20);
    await assert.rejects(source.get('/field/chunk/node/1'));
    await assert.rejects(source.get('/field/other'));
});

test('精算门槛按处理顺序重算，与召回名单对不上就不采用', () => {
    const distances = new Map([[1, 2.0], [2, 3.0], [3, 1.5], [4, 4.0]]);
    const trace = reconstructExactThresholds(
        [[1, 'evaluated'], [2, 'evaluated'], [3, 'evaluated'], [4, 'distance_bound']], distances, [3, 1]);
    assert.equal(trace.verified, true);
    assert.deepEqual(trace.thresholds.map(item => item.value), [3.0, 2.0]);
    assert.equal(trace.finalThreshold, 2.0);
    // 跳过的片段比当时的门槛还近：记录自相矛盾，不采用。
    assert.equal(reconstructExactThresholds([[1, 'evaluated'], [2, 'evaluated'], [3, 'distance_bound']], distances, [1, 2]).verified, false);
    // 重算出的前 K 名与引擎的召回名单不同：不采用。
    assert.equal(reconstructExactThresholds([[1, 'evaluated'], [2, 'evaluated'], [3, 'evaluated']], distances, [1, 2]).verified, false);
    assert.equal(reconstructExactThresholds([[1, 'evaluated']], distances, [1], [9]).verified, false, '有直接精算的片段时没有完整顺序');
    assert.equal(reconstructExactThresholds([[1, 'unknown']], distances, [1]).verified, false);
    const model = readReplayRecord(makeRecord());
    const exact = model.stages.find(stage => stage.key === 'exact');
    assert.equal(exact.exactTrace.verified, true);
    assert.match(exact.text, /凑满 3 段后建立门槛，随更近片段加入共收紧 1 次至 1\.500/);
    assert.equal(sweepLevel(exact, cue('exact', 1), 2.4, 1.5), 1.5);
    assert.equal(sweepLevel({ key: 'exact', exactTrace: { verified: false } }, cue('exact', 0.5), 4, 2), null);
    assert.equal(sweepLevel({ key: 'recall' }, cue('recall', 0.5), 4, 2), 2);
    assert.equal(sweepLevel({ key: 'rank' }, cue('rank', 0.5), 4, 2), null);
});

test('节拍：每一步有自己的时长，舒缓更慢；减少动态效果时各种进度直接到位', () => {
    for (const def of STAGE_DEFINITIONS) assert.equal(beatMs(def.key), def.beatMs);
    assert.ok(beatMs('round', true) > beatMs('round'));
    assert.equal(beatMs('unknown-step'), stageDef('unknown-step').beatMs);
    assert.equal(cue('round', 0.10).travel, 0);
    assert.ok(cue('round', 0.32).travel > 0.5);
    assert.equal(cue('round', 0.48).travel, 1);
    assert.deepEqual(cue('hits', 0.1, true), cue('hits', 0.8, true));
    assert.equal(cue('hits', 0.1, true).close, 1);
    const mid = cue('coarse', 0.50);
    assert.equal(coarseMix(1, 5, mid), 1);
    assert.equal(coarseMix(4, 5, mid), 0);
    assert.equal(coarseMix(4, 5, cue('coarse', 0.01, true)), 1);
});

test('只有记录里跳过的片段画成空心；明暗按当前名次', () => {
    assert.deepEqual(evidenceStyle({ key: 'exact' }, { exactKind: 'evaluated' }), { hollow: false, light: 1 });
    for (const kind of ['radial_bound', 'distance_bound', 'vector_unavailable']) {
        assert.equal(evidenceStyle({ key: 'exact' }, { exactKind: kind }).hollow, true);
    }
    assert.ok(evidenceStyle({ key: 'rank' }, { rank: 1 }).light > evidenceStyle({ key: 'rank' }, { rank: 4 }).light);
    const trace = readReplayRecord(makeRecord()).stages.find(stage => stage.key === 'exact').exactTrace;
    const early = exactState(trace, cue('exact', 0.2));
    assert.ok(early.count < trace.steps.length && early.activeIds.has(4) && !early.activeIds.has(6));
    assert.equal(exactState(trace, cue('exact', 0, true)).count, trace.steps.length);
    assert.deepEqual(exactState(trace, cue('exact', 1)), exactState(trace, cue('exact', 0, true)));
});

test('开场：有残差金字塔时逐层演，入选起点留下、未入选的过门控淡出；减少动态效果时不演', () => {
    const { pyramid } = makeRecord().evidence;
    const mid = openingCue(0.3, false, pyramid);
    assert.equal(mid.mode, 'pyramid');
    assert.match(mid.title, /残差剥离 第 1\/2 层 · 解释 50% · 剩余 50%/);
    assert.ok(mid.barRatio < 1 && mid.barRatio >= 0.5);
    const late = openingCue(0.95, false, pyramid);
    assert.equal(late.title, '门控筛起点');
    assert.equal(late.seedAlphaMap.get(1), 1);
    assert.equal(late.peeledAlphaMap.get(6), 0);
    assert.equal(late.landed, true);
    const reduced = openingCue(0, true, pyramid);
    assert.deepEqual([reduced.alpha, reduced.seedAlphaMap.get(2), reduced.peeledAlphaMap.get(6)], [0, 1, 0]);
    const plain = openingCue(0.9, false, null);
    assert.deepEqual([plain.mode, plain.landed, plain.seedAlpha, plain.layers.length], ['plain', true, 1, 0]);

    // 画开场时只在有坐标的标签上落点，不画标签之间的线。
    const centers = [];
    const ctx = {
        beginPath() {}, stroke() {}, fillText() {}, fillRect() {},
        arc(x, y) { centers.push([x, y]); },
        lineTo() { assert.fail('准备阶段没有标签之间的转移线'); },
    };
    paintShow(ctx, { opening: mid, to: { points: [1, 2] }, points: new Map(), timing: cue('input', 0.3) },
        id => (id === 1 ? [91, 120] : null), { text: 'text', mark: 'mark', line: 'line' }, 'points', { width: 140, height: 100, font: () => '13px sans-serif' });
    assert.deepEqual(centers, [[91, 120]]);
});

test('连线：同轮新连线同步推进；减少动态效果时只画静止的线，不画光', () => {
    const drawn = [];
    let path = null;
    const ctx = {
        globalCompositeOperation: 'source-over',
        beginPath() { path = []; }, moveTo(x, y) { path.push([x, y]); }, lineTo(x, y) { path.push([x, y]); },
        stroke() { drawn.push({ path, dash: this.dash, alpha: this.globalAlpha }); },
        setLineDash(value) { this.dash = value; }, arc() {}, fill() {},
        createRadialGradient() { this.glows = (this.glows || 0) + 1; return { addColorStop() {} }; },
    };
    const coords = new Map([[1, [0, 0]], [2, [100, 0]], [3, [0, 100]]]);
    const position = id => coords.get(id);
    const to = { key: 'round', edges: [[1, 2, 0.4, false], [1, 3, 0.1, true]] };
    const color = { mark: 'mark', text: 'text' };
    const timing = cue('round', 0.3);
    paintShow(ctx, { to, timing, trails: [], flowMax: 0.4 }, position, color, 'edges');
    const ends = drawn.map(item => item.path.at(-1));
    assert.equal(ctx.glows, 2);
    const x = Math.max(...ends.map(point => point[0]));
    const y = Math.max(...ends.map(point => point[1]));
    assert.ok(x > 0 && x < 100 && Math.abs(x - y) < 0.01);
    assert.equal(ctx.globalCompositeOperation, 'source-over', '画完还原合成方式');
    // 减少动态效果：两条线都画满，虫洞边是虚线，没有光晕。
    drawn.length = 0;
    ctx.glows = 0;
    paintShow(ctx, { to, timing: cue('round', 0.3, true), trails: [], flowMax: 0.4, flowClock: 500 }, position, color, 'edges');
    assert.equal(drawn.length, 2);
    assert.deepEqual(drawn.map(item => item.path.at(-1)), [[100, 0], [0, 100]]);
    assert.deepEqual(drawn.map(item => item.dash), [[], [5, 5]]);
    assert.equal(ctx.glows, 0);
    // 浅色底不用叠加发亮的合成方式。
    const modes = [];
    const probe = { ...ctx, set globalCompositeOperation(value) { modes.push(value); }, get globalCompositeOperation() { return 'source-over'; } };
    paintShow(probe, { to, timing: cue('round', 1), trails: [] }, position, color, 'edges', { light: true, clear: () => 'clear' });
    assert.ok(!modes.includes('lighter'));
    paintShow(probe, { to, timing: cue('round', 1), trails: [] }, position, color, 'edges', { light: false, clear: () => 'clear' });
    assert.ok(modes.includes('lighter'));
});

test('命中收束只给有坐标的实际命中加芯', () => {
    const cores = [];
    const ctx = {
        beginPath() {},
        arc(x, y) { this.center = [x, y]; },
        fill() { if (this.fillStyle === 'text') cores.push(this.center); },
        stroke() {},
        createRadialGradient() { return { addColorStop() {} }; },
    };
    const to = { key: 'hits', points: [1, 3] };
    const points = new Map([1, 2, 3].map(id => [id, { solid: 1, hollow: 0 }]));
    const position = id => (id === 3 ? null : [id * 10, 20]);
    const paint = timing => paintShow(ctx, { to, points, timing }, position, { text: 'text', mark: 'mark' }, 'points');
    paint(cue('hits', 0.1));
    assert.deepEqual(cores, []);
    paint(cue('hits', 1));
    assert.deepEqual(cores, [[10, 20]]);
    cores.length = 0;
    paint(cue('hits', 0.1, true));
    assert.deepEqual(cores, [[10, 20]]);
});

test('右栏读数：两类距离分开留着；得分分解对不上账就不显示', () => {
    const record = makeRecord();
    const model = readReplayRecord(record);
    const row = id => model.chunks.find(item => item.id === id);
    assert.equal(row(5).distance, 2.2);
    assert.equal(measuredDistance(row(5)), null, '按下界跳过的片段没有精确距离');
    assert.equal(measuredDistance(row(3)), 1.5);
    assert.equal(distanceDomain(model.chunks), 1.8);
    assert.equal(distanceDomain([]), 1);
    const steps = scoreSteps(row(1).scores);
    assert.deepEqual(steps.sum.terms, [0.6, 0.1, 0.08, 0.02]);
    assert.equal(steps.final, 0.8);
    assert.deepEqual(steps.budget, { previousGraph: 0.03, requestedTransport: 0.09, appliedGraph: 0.08 });
    assert.equal(scoreSteps({ ...row(1).scores, clipping: 0.01 }).sum, null);
    assert.equal(scoreSteps({ ...row(1).scores, appliedGraph: 0.07 }).budget, null);
    // 超过上限的部分被扣掉：四项相加 1.1，最终 1，扣 0.1。
    const clipped = scoreSteps({ base: 0.8, path: 0.15, graph: 0.1, anchor: 0.05, clipping: 0.1, final: 1 });
    assert.equal(clipped.sum.clipping, 0.1);
    assert.deepEqual(scoreSteps(undefined), { final: null, sum: null, budget: null });
});
