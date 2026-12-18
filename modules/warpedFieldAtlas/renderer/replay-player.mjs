// 检索回放的播放器：把一份回放记录按阶段演在两张场图上，并管右栏的读数、图下的说明和播放控制。
// 两张场图（Tag 场、Chunk 场）各用 mountAtlas 挂一份只画底图的实例，这里每一帧告诉它们该亮哪些点、画哪些线。
import { mountAtlas } from './atlas-app.js';
import { stageDef } from './replay-stages.mjs';
import { distanceDomain, measuredDistance, scoreSteps } from './replay-measures.mjs';
import { beatMs, cue, coarseMix, evidenceStyle, exactState, openingCue, paintShow, sweepLevel } from './replay-show.mjs';

export function mountReplay(root, model, fallbackText, { autoplay = false, entry = null } = {}) {
    const document = root.ownerDocument;
    const win = document.defaultView;
    const $ = id => root.querySelector(`#${id}`);
    const phrase = model.queryText ?? fallbackText ?? '已记录查询';
    const listeners = new win.AbortController();
    const listen = (node, type, handler) => node.addEventListener(type, handler, { signal: listeners.signal });
    function pointLights(from, to, timing, selected, opening) {
        const points = new Map();
        const targets = new Set(to?.edges?.map(([, id]) => id));
        const sources = new Set(to?.edges?.map(([id]) => id));
        const before = new Set(from?.points);
        const after = new Set(to?.points);
        const exactStep = to?.key === 'exact' ? exactState(to.exactTrace, timing) : null;
        const peeledExtras = opening?.peeledAlphaMap ? [...opening.peeledAlphaMap.keys()] : [];
        for (const id of new Set([...before, ...after, ...peeledExtras, selected])) {
            if (id == null) continue;
            if (opening?.peeledAlphaMap?.has(id) && !after.has(id)) {
                const fade = opening.peeledAlphaMap.get(id);
                if (fade > 0) points.set(id, { solid: 0, hollow: fade * .55 });
                continue;
            }
            const row = chunkById.get(id);
            const old = evidenceStyle(from, row);
            const next = evidenceStyle(to, row);
            let targetMix;
            if (opening) {
                targetMix = opening.seedAlphaMap?.has(id) ? opening.seedAlphaMap.get(id) : (opening.seedAlpha ?? (opening.landed ? 1 : 0));
            } else if (to?.key === 'round') {
                // 之前就亮着的标签保持亮；这一轮新到的，等流光抵达才亮起。
                targetMix = to.arrivals?.includes(id) ? timing.arrive : before.has(id) ? 1 : sources.has(id) ? timing.iris : targets.has(id) ? timing.arrive : timing.points;
            } else if (to?.key === 'coarse' && ceiling != null) {
                targetMix = coarseMix(row?.distance, ceiling, timing);
            } else if (exactStep?.verified) {
                targetMix = exactStep.fade.get(id) ?? 0;
            } else {
                targetMix = timing.points;
            }
            const waiting = exactStep?.verified && !exactStep.activeIds.has(id);
            const leavingRecall = to?.key === 'recall' && !after.has(id) && !timing.reduced;
            const oldMix = leavingRecall ? timing.iris * .85 + timing.points * .15 : targetMix;
            // 还没轮到的片段慢慢暗下去等着，不在换步那一刻突然变暗。
            const a = before.has(id) ? old.light * (1 - oldMix) * (waiting ? 1 - .78 * timing.iris : 1) : 0;
            const b = after.has(id) ? next.light * targetMix : 0;
            points.set(id, {
                solid: (old.hollow ? 0 : a) + (next.hollow ? 0 : b),
                hollow: (old.hollow ? a : 0) + (next.hollow ? b : 0),
            });
        }
        return points;
    }

    const { stages: playbackStages, chunks: playbackChunks, tags: playbackTags,
        tagEnergy, source: playbackSource, selected: initialSelection, queryAnchor, queryRadius, cutoff } = model;

    // 能量和转移量都换成相对这次查询最大值的比例，画面只用比例；右栏列原值。
    const energyMax = Math.max(0, ...[...(tagEnergy?.values() ?? [])].map(row => row.energy));
    const energyScale = energyMax > 0 ? new Map([...tagEnergy].map(([id, row]) => [id, row.energy / energyMax])) : null;
    const allTagEdges = playbackStages.flatMap(stage => (stage.kind === 'tag' ? stage.edges ?? [] : []));
    const flowMax = Math.max(0, ...allTagEdges.map(edge => edge[2] ?? 0));
    const lastTagIndex = playbackStages.findLastIndex(stage => stage.kind === 'tag');
    const lastTagStage = playbackStages[lastTagIndex];
    let dockedFrameSet = false;
    const coarseDistances = playbackChunks.filter(row => row.coarse && Number.isFinite(row.distance)).map(row => row.distance);
    // 粗筛名单没有逐项的距离时，整份名单一起渐亮，不按猜测的先后演。
    const ceiling = coarseDistances.length && coarseDistances.length === playbackChunks.filter(row => row.coarse).length
        ? Math.max(...coarseDistances, cutoff ?? 0) : null;
    const layers = { tag: $('tag-layer'), chunk: $('chunk-layer') };
    const motion = win.matchMedia('(prefers-reduced-motion: reduce)');
    const chunkById = new Map(playbackChunks.map(row => [row.id, row]));
    const distanceMax = distanceDomain(playbackChunks);
    const number = value => Number(value.toPrecision(5)).toString();
    const marker = $('measure-marker');
    $('measure-max').textContent = number(distanceMax);
    let scoreTerms = [];
    let scoreItem = null;
    let index = 0, selected = initialSelection, expanded = false, playing = autoplay, stepping = false;
    let elapsed = 0, frame = 0, lastTime = null, fromIndex = null, ended = false;
    // 整段回放的进度：每一步按它的时长占一段。
    const stageMs = playbackStages.map(stage => beatMs(stage.key));
    const bar = $('replay-progress');
    const segments = stageMs.map(ms => {
        const segment = document.createElement('i');
        segment.style.flexGrow = String(ms);
        segment.append(document.createElement('b'));
        return segment;
    });
    bar.replaceChildren(...segments);
    bar.setAttribute('aria-valuemax', String(segments.length));
    let shown = -1, drag = null, seekFrame = 0;
    function updateProgress() {
        if (shown !== index) {
            shown = index;
            segments.forEach((segment, i) => {
                segment.firstChild.style.transform = i < index ? 'scaleX(1)' : 'scaleX(0)';
                segment.toggleAttribute('data-current', i === index);
            });
            bar.setAttribute('aria-valuenow', String(index + 1));
            bar.setAttribute('aria-valuetext', `第 ${index + 1} 步：${playbackStages[index].title}`);
            if (!drag) segments[index].scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
        segments[index].firstChild.style.transform = `scaleX(${motion.matches ? 1 : elapsed})`;
    }
    function seek(target) {
        if (index === target && !playing && !stepping && elapsed === 1) return;
        playing = false;
        go(target, false, 1);
    }
    function seekAt(x) {
        const rect = bar.getBoundingClientRect();
        const point = Math.max(rect.left, Math.min(rect.right - 1, x));
        const next = segments.findIndex(segment => segment.getBoundingClientRect().right >= point);
        seek(next < 0 ? segments.length - 1 : next);
    }
    function seekTick(now) {
        seekFrame = 0;
        const { left, right } = bar.getBoundingClientRect();
        // 两端各 18 像素，按时间累计小数位移，最高每秒 360 像素。
        const edge = Math.max(-18, Math.min(0, drag.x - left - 18)) + Math.min(18, Math.max(0, drag.x - right + 18));
        const limit = bar.scrollWidth - bar.clientWidth;
        const delta = edge * Math.max(0, Math.min(50, now - drag.last)) / 50;
        drag.last = now;
        drag.scroll = Math.max(0, Math.min(limit, drag.scroll + delta));
        bar.scrollLeft = drag.scroll;
        seekAt(drag.x);
        if ((edge < 0 && drag.scroll > 0) || (edge > 0 && drag.scroll < limit)) seekFrame = win.requestAnimationFrame(seekTick);
    }
    function cancelSeek(event) {
        if (!drag || (event?.pointerId != null && drag.id !== event.pointerId)) return;
        const { id } = drag;
        drag = null;
        win.cancelAnimationFrame(seekFrame);
        seekFrame = 0;
        if (bar.hasPointerCapture(id)) bar.releasePointerCapture(id);
    }
    listen(bar, 'pointerdown', event => {
        if (event.button !== 0 || drag) return;
        bar.setPointerCapture(event.pointerId);
        drag = { id: event.pointerId, start: event.clientX, scroll: bar.scrollLeft };
    });
    listen(bar, 'pointermove', event => {
        if (drag?.id !== event.pointerId) return;
        if (drag.x == null && Math.abs(event.clientX - drag.start) < 4) return;
        drag.x = event.clientX;
        if (!seekFrame) {
            drag.last = win.performance.now();
            seekFrame = win.requestAnimationFrame(seekTick);
        }
    });
    listen(bar, 'pointerup', event => {
        if (drag?.id !== event.pointerId) return;
        seekAt(event.clientX);
        cancelSeek();
    });
    for (const type of ['pointercancel', 'lostpointercapture']) listen(bar, type, cancelSeek);
    listen(win, 'blur', cancelSeek);
    listen(bar, 'keydown', event => {
        if (drag || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
        const next = { ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1,
            Home: 0, End: segments.length - 1 }[event.key];
        if (!Number.isInteger(next)) return;
        event.preventDefault();
        seek(Math.max(0, Math.min(segments.length - 1, next)));
    });
    const ENTRY_MS = 640;
    let entryElapsed = entry && !motion.matches ? 0 : 1;
    let lastRenderedIndex = -1;
    const atlases = {};
    try {
        for (const [kind, layer] of Object.entries(layers)) {
            atlases[kind] = mountAtlas(layer, playbackSource, { replay: {
                kind, paint: paintShow, pick: kind === 'chunk' ? selectChunk : undefined,
            } });
        }
    } catch (error) {
        for (const atlas of Object.values(atlases)) atlas.dispose();
        throw error;
    }

    const easePhase = (value, start, end) => {
        const t = Math.max(0, Math.min(1, (value - start) / (end - start)));
        return t < .5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
    };


    const rankStory = $('rank-story');
    let rankRevealed = false;
    const banner = $('query-banner');
    let handoffBaseReady = false;


    function drawAt() {
        const progress = motion.matches ? 1 : elapsed;
        const current = playbackStages[index];
        const from = playbackStages[fromIndex];
        if (current.key !== 'handoff') handoffBaseReady = false;
        const stageTime = progress;

        const rankTime = current.key === 'hits' ? 1 : current.key === 'rank' ? progress : 0;
        const reveal = rankTime >= .68;
        if (rankRevealed !== reveal) {
            rankRevealed = reveal;
            updateSelection();
        }
        if (current.key === 'rank' || current.key === 'hits' || current.key === 'recall') {
            rankStory.style.setProperty('--rank-travel', easePhase(rankTime, .30, .72).toFixed(3));
            rankStory.style.setProperty('--rank-arrive', easePhase(rankTime, .64, .80).toFixed(3));
            const settle = current.key === 'hits' ? easePhase(progress, .12, .38) : easePhase(rankTime, .76, .9);
            rankStory.style.setProperty('--rank-settle', settle.toFixed(3));
        }
        const effectiveTime = current.key === 'rank' ? Math.max(0, (progress - .54) / .46) : stageTime;
        const timing = cue(current.key, effectiveTime, motion.matches);
        updateMeasureFrame(current, progress, timing);
        const cut = cue(current.key, progress, motion.matches).cut;
        const level = current.kind === 'chunk' ? sweepLevel(current, timing, ceiling, cutoff) : null;
        $('field').textContent = current.kind === 'tag' ? 'Tag 场 · 全景' : 'Chunk 场 · 全景';
        const currentOpening = stageDef(current.key).opening
            ? openingCue(stageTime, motion.matches, current.pyramid) : null;
        let peeledText = '';
        if (currentOpening?.mode === 'pyramid') {
            const activeLayers = currentOpening.layers.filter(lv => motion.matches || lv.flow > .05);
            if (activeLayers.length) {
                const nameOf = id => playbackTags.get(id) ?? `标签 ${id}`;
                const batches = activeLayers.map((lv, idx) => {
                    const sorted = [...lv.tags].sort((a, b) => (b.contribution ?? 0) - (a.contribution ?? 0));
                    const seeds = sorted.filter(t => t.seed).map(t => nameOf(t.id));
                    const rest = sorted.filter(t => !t.seed).map(t => nameOf(t.id));
                    const main = seeds.length ? seeds.join('、') : rest.join('、');
                    const extra = seeds.length && rest.length ? `（未入：${rest.join('、')}）` : '';
                    return `第${idx + 1}层：${main}${extra}`;
                }).filter(Boolean);
                if (batches.length) peeledText = ` · ${batches.join(' ｜ ')}`;
            }
        }
        $('distance-thread').textContent = peeledText || (level == null ? ''
            : ` · ${current.key === 'exact' ? '当前门槛' : current.key === 'recall' ? '召回边界' : '距离推进'} d = ${level.toFixed(3)}`);
        // 交接那一步，Tag 场缩到右上角停靠；之后的片段阶段它一直留在那里，重排时亮起来参与评分。
        const dockProgress = current.kind === 'chunk' ? 1
            : current.key === 'handoff' ? (motion.matches ? 1 : easePhase(progress, .32, .82)) : 0;
        // 重排结束进入“最终命中”时，右上角的标签盘保持重排时的样子，整体慢慢淡出；
        // 不在换步那一刻缩回去、变暗、换一帧画面（那样会闪一下）。
        const dockLeaving = current.key === 'hits' && from?.key === 'rank' && !motion.matches;
        const dockExit = dockLeaving ? easePhase(progress, 0, .42) : current.key === 'hits' ? 1 : 0;
        const dockLive = current.key === 'rank' || dockLeaving;
        const dockWake = current.key === 'rank'
            ? (motion.matches ? 1 : easePhase(progress, .02, .22)) : dockLeaving ? 1 : 0;
        if (current.kind === 'tag' || dockLive) dockedFrameSet = false;
        const dockBadge = $('tag-dock-badge');
        const showDockBadge = dockProgress > .72 && dockExit < 1;
        dockBadge.hidden = !showDockBadge;
        dockBadge.style.opacity = dockLeaving ? (1 - dockExit).toFixed(3) : '';
        if (showDockBadge) {
            const tagCount = lastTagStage?.points?.length ?? playbackTags.size;
            dockBadge.dataset.active = String(dockLive);
            dockBadge.textContent = dockLive
                ? `标签观测 · 参与重排（${tagCount} 个标签）`
                : '标签观测 · 暂存（重排时使用）';
        }

        const bridging = !motion.matches && entry && entryElapsed < 1 && index === 0 && fromIndex === null;
        const entryMix = bridging ? easePhase(entryElapsed, 0, 1) : 1;
        const crossEntry = bridging && entry.kind !== current.kind;
        banner.style.opacity = bridging ? easePhase(entryElapsed, .25, .95).toFixed(3) : '';

        for (const [kind, layer] of Object.entries(layers)) {
            const enters = current.kind === kind;
            const leaves = from?.kind === kind;
            const crossing = Boolean(from && from.kind !== current.kind);
            const entryLeaves = crossEntry && entry.kind === kind;
            let opacity = crossing ? (enters ? cut : leaves ? 1 - cut : 0) : (enters ? 1 : 0);
            layer.toggleAttribute('data-bridging', crossEntry && (enters || entryLeaves));
            if (kind === 'tag') {
                const docked = dockProgress > .01;
                const baseScale = 1 - .74 * dockProgress;
                const scale = baseScale + .08 * dockWake;
                const tx = -12 * dockProgress;
                const ty = 12 * dockProgress;
                layer.style.transform = docked ? `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${scale.toFixed(3)})`
                    : crossEntry && enters ? `scale(${(1.04 - .04 * entryMix).toFixed(4)})` : '';
                layer.toggleAttribute('data-docked', dockProgress > .5);
                if (dockProgress > .5) {
                    layer.dataset.dockState = dockLive ? 'active' : 'standby';
                } else {
                    delete layer.dataset.dockState;
                }
                if (current.kind === 'chunk') {
                    const dockOpacity = key => key === 'hits' ? 0 : key === 'rank' ? 1 : key === 'handoff' ? .76 : .42;
                    const previous = dockOpacity(from?.key ?? current.key);
                    opacity = dockLeaving ? 1 - dockExit : previous + (dockOpacity(current.key) - previous) *
                        (motion.matches ? 1 : easePhase(progress, 0, .20));
                } else {
                    opacity = (crossEntry ? entryMix : (crossing ? cut : 1)) * (1 - .24 * dockProgress);
                }
            } else {
                layer.style.transform = entryLeaves ? `scale(${(1 - .04 * entryMix).toFixed(4)})` : '';
                layer.removeAttribute('data-docked');
                if (entryLeaves) {
                    opacity = 1 - entryMix;
                    atlases.chunk.setReplayFrame(entry.camera ? {
                        to: null, points: new Map(), selected: null, timing: cue('coarse', 0, true),
                        trails: [], shade: .08 * entryMix, labels: [],
                        entryCam: { from: entry.camera, mix: entryMix },
                    } : null);
                } else if (current.key === 'handoff') {
                    opacity = .48 * (motion.matches ? 1 : easePhase(progress, .60, .96));
                    if (!handoffBaseReady) {
                        atlases.chunk.setReplayFrame(null);
                        handoffBaseReady = true;
                    }
                } else if (crossing && enters) {
                    const start = from.key === 'handoff' ? .48 : 0;
                    opacity = start + (1 - start) * (motion.matches ? 1 : easePhase(progress, 0, .25));
                }
            }
            layer.style.opacity = opacity;
            layer.toggleAttribute('data-active', enters && opacity > .5 && !(kind === 'tag' && dockProgress > .5));
            if (entryLeaves) continue;
            if (kind === 'chunk' && current.key === 'handoff') continue;
            if (!enters && !leaves && !(kind === 'tag' && current.kind === 'chunk' && lastTagStage)) continue;
            const to = enters ? current : (kind === 'tag' && current.kind === 'chunk' ? lastTagStage : from);
            if (!to) continue;
            const staticDock = kind === 'tag' && current.kind === 'chunk' && !dockLive && to === lastTagStage;
            if (staticDock && dockedFrameSet) continue;
            if (staticDock) dockedFrameSet = true;
            const sameFieldFrom = enters && leaves ? from : null;
            const t = enters ? timing : cue(to.key, 1, motion.matches);
            const picked = kind === 'chunk' ? selected : null;
            const opening = stageDef(to.key).opening
                ? openingCue(enters ? stageTime : 1, motion.matches, to.pyramid) : null;
            if (opening && bridging) opening.alpha *= easePhase(entryElapsed, .30, .95);
            const points = pointLights(sameFieldFrom, to, t, picked, opening);
            const stageIndex = enters ? index : (kind === 'tag' && current.kind === 'chunk' ? lastTagIndex : fromIndex);
            const trails = kind === 'tag' ? playbackStages.slice(0, Math.max(0, stageIndex)).flatMap(stage => stage.edges ?? []) : [];
            const baseShade = stage => stage?.key === 'input' ? .14 : stage?.key === 'hits' ? .28 : .20;
            const startShade = sameFieldFrom ? baseShade(sameFieldFrom) : (bridging ? 0 : .14);
            const shade = startShade + (baseShade(to) - startShade) * (bridging ? entryMix : (to.key === 'hits' ? t.close : t.iris));
            const hideDockLabels = kind === 'tag' && dockProgress > .5;
            const entryCam = bridging && enters && entry.kind === kind && entry.camera
                ? { from: entry.camera, mix: entryMix } : null;
            atlases[kind].setReplayFrame({ to, points, selected: picked, timing: t, trails, shade, opening,
                roundShade: kind === 'tag' && dockProgress > .01,
                dockWake: kind === 'tag' ? dockWake : 0,
                entryCam,
                queryAnchor: kind === 'chunk' ? queryAnchor : null,
                // 开场那一步有自己的剥离动画，不再叠光环；停靠在右上角的标签盘也不要。
                focus: enters && !opening && !(kind === 'tag' && dockProgress > .01),
                energy: kind === 'tag' ? energyScale : null,
                flowMax: kind === 'tag' ? flowMax : 0,
                labels: hideDockLabels ? [] : [...points].flatMap(([id, {solid, hollow}]) => {
                    const alpha = Math.max(solid, hollow);
                    return id === picked ? [[id, 1]] : (kind === 'tag' || to.key === 'hits') && alpha > .15 ? [[id, alpha]] : [];
                }),
            });
        }
    }
    function animate(now) {
        frame = 0;
        const previous = lastTime ?? now;
        lastTime = now;
        const dt = Math.min(now - previous, 100);
        if (entryElapsed < 1) entryElapsed = Math.min(1, entryElapsed + dt / ENTRY_MS);
        const advancing = playing || stepping;
        if (advancing && entryElapsed >= .55) {
            elapsed = Math.min(1, elapsed + dt * Number($('pace').value) / stageMs[index]);
        }
        if (!motion.matches) drawAt();
        updateProgress();
        if (advancing && elapsed === 1) {
            stepping = false;
            if (playing && index < playbackStages.length - 1) { go(index + 1); return; }
            const finished = playing && index === playbackStages.length - 1;
            playing = false;
            if (finished) ended = true;
            render();
        }
        scheduleShow();
    }
    function scheduleShow() {
        if (playing || stepping) {
            if (!frame) frame = win.requestAnimationFrame(animate);
        } else {
            if (frame) win.cancelAnimationFrame(frame);
            frame = 0;
            lastTime = null;
        }
    }
    function go(next, preview = false, position = 0) {
        entryElapsed = 1;
        fromIndex = next === index ? null : index;
        index = next;
        elapsed = position;
        ended = false;
        lastTime = null;
        stepping = preview && !motion.matches;
        if (playbackStages[index].key !== 'hits') expanded = false;
        drawAt();
        render();
        scheduleShow();
    }
    function selectChunk(id) {
        if (!playbackChunks.some(row => row.id === id)) return;
        selected = id;
        expanded = false;
        updateSelection();
        drawAt();
    }
    function rowItem(text, sub, onClick) {
        const li = document.createElement('li');
        const row = document.createElement(onClick ? 'button' : 'div');
        row.className = 'line';
        if (onClick) { row.type = 'button'; row.addEventListener('click', onClick); }
        const name = document.createElement('span');
        const detail = document.createElement('span');
        name.textContent = text;
        detail.textContent = sub;
        detail.className = 'note';
        row.append(name, detail);
        li.append(row);
        return { li, row, detail };
    }
    const chunkDisplayName = item => (item.name && item.name !== '片段' ? item.name : `片段（${item.id}）`);
    const chunkItems = playbackChunks.map(item => rowItem(chunkDisplayName(item), '', () => selectChunk(item.id)));
    $('chunks').append(...chunkItems.map(item => item.li));

    function chunkStatus(row) {
        const { key } = playbackStages[index];
        if (key === 'coarse') return row.coarse === false ? '未列入粗筛记录' : '送入精算';
        if (key === 'exact') return row.exact;
        if (key === 'recall') return row.recall ? `召回第 ${row.recall} 名` : '未进入召回';
        if (key === 'rank') {
            if (!rankRevealed) return row.recall ? `召回第 ${row.recall} 名` : '未进入召回';
            if (!row.rank) return '未进入重排';
            return `第 ${row.recall} 名 → 第 ${row.rank} 名`;
        }
        if (row.hit) return row.hasPosition ? '命中 · 图上可定位' : '命中 · 本次底图无坐标';
        return row.rank ? `未命中 · 重排第 ${row.rank} 名` : '未进入重排';
    }
    function updateMeasures(stage, item) {
        const scoring = Boolean(item?.rank && (stage.key === 'rank' || stage.key === 'hits'));
        $('measure-score').hidden = !scoring;
        const nextScoreItem = scoring ? item : null;
        if (scoreItem === nextScoreItem) return;
        scoreItem = nextScoreItem;
        const { final, sum, budget } = scoreSteps(item?.scores);
        const terms = $('measure-terms');
        const budgetRows = $('measure-budget');
        const total = $('measure-total');
        const obsRow = $('measure-obs-source');
        const obsText = $('measure-obs-text');
        total.replaceChildren();
        total.hidden = !sum;
        scoreTerms = [];
        terms.replaceChildren();
        budgetRows.replaceChildren();
        if (!scoring) {
            obsRow.hidden = true;
            return;
        }
        const obsNames = [...new Set((lastTagStage?.points ?? []).map(id => playbackTags.get(id)).filter(Boolean))];
        obsRow.hidden = obsNames.length === 0;
        if (obsNames.length) {
            const shownNames = obsNames.slice(0, 4).join('、');
            obsText.textContent = obsNames.length > 4
                ? `已引入右上角标签观测：${shownNames} 等 ${obsNames.length} 个标签`
                : `已引入右上角标签观测：${shownNames}`;
        }

        function term(parent, label, value, scale, start, end) {
            const row = document.createElement('div');
            const labelNode = document.createElement('span');
            const valueNode = document.createElement('b');
            labelNode.textContent = label;
            valueNode.textContent = number(value);
            row.style.setProperty('--term-width', `${Math.min(1, Math.abs(value) / scale) * 100}%`);
            row.append(labelNode, valueNode);
            parent.append(row);
            scoreTerms.push({ row, start, end });
            return scoreTerms.at(-1);
        }
        if (budget) {
            const scale = Math.max(budget.previousGraph, budget.requestedTransport, budget.appliedGraph) || 1;
            term(budgetRows, '修正前的图加分', budget.previousGraph, scale, 0, .09);
            term(budgetRows, '路线请求的加分', budget.requestedTransport, scale, .06, .15);
            term(budgetRows, '限额内实际图加分', budget.appliedGraph, scale, .12, .21);
        }
        if (sum) {
            const start = budget ? .21 : .04;
            const scale = Math.max(1, sum.raw);
            ['基础分（含共振）', '＋ 路径加分', '＋ 图结构加分', '＋ 锚点加分'].forEach((label, i) => {
                const value = sum.terms[i];
                const reveal = term(terms, label, value, scale, start + i * .065, start + .10 + i * .065);
                const segment = document.createElement('span');
                segment.style.flexBasis = `${value / scale * 100}%`;
                total.append(segment);
                reveal.segment = segment;
            });
            if (sum.clipping > 0) {
                const reveal = term(terms, '超出上限，扣除', -sum.clipping, scale, .46, .54);
                const overflow = document.createElement('span');
                overflow.className = 'measure-overflow';
                overflow.style.left = `${100 / scale}%`;
                total.append(overflow);
                reveal.segment = overflow;
            }
        }
        $('measure-final').textContent = final == null ? '本次记录提供重排名次' : `最终分 ${number(final)}`;
    }

    function updateMeasureFrame(stage, progress, timing) {
        if (stage.kind !== 'chunk') return;
        const item = chunkById.get(selected);
        const distance = measuredDistance(item);
        const step = stage.key === 'exact' ? exactState(stage.exactTrace, timing) : null;
        const ready = stage.key !== 'coarse' && (stage.key !== 'exact' || (step?.verified
            ? step.activeIds.has(selected) || (item?.exactKind == null && progress >= .76)
            : progress >= .25));
        const shown = distance != null && ready;
        $('measure-scale').hidden = stage.key === 'coarse' || distance == null;
        marker.style.setProperty('--distance-position', shown ? `${distance / distanceMax * 100}%` : '0%');
        marker.style.setProperty('--distance-opacity', shown ? '1' : '0');
        const label = stage.key === 'coarse' ? (item?.coarse ? '粗筛保留，下一步计算精确距离' : '粗筛名单外')
            : !ready ? '等待本步读数'
            : shown ? `实算距离 ${number(distance)}`
            : item?.exact ?? '';
        if ($('measure-distance-value').textContent !== label) $('measure-distance-value').textContent = label;
        const scoreProgress = stage.key === 'hits' ? 1 : progress;
        $('measure-obs-source')?.style.setProperty('--obs-reveal', easePhase(scoreProgress, .04, .26).toFixed(3));
        for (const { row, segment, start, end } of scoreTerms) {
            const mix = easePhase(scoreProgress, start, end).toFixed(3);
            row.style.opacity = mix;
            row.style.setProperty('--term-reveal', mix);
            segment?.style.setProperty('--term-reveal', mix);
        }
        $('measure-final').style.opacity = easePhase(scoreProgress, .54, .64).toFixed(3);
    }

    function updateSelection() {
        const stage = playbackStages[index];
        const shown = stage.kind === 'chunk';
        const prevChunkHidden = $('chunk-list').hidden;
        const prevSelectionHidden = $('selection').hidden;
        $('chunk-list').hidden = !shown;
        $('selection').hidden = !shown || !chunkById.has(selected);
        if (!motion.matches && lastRenderedIndex !== -1) {
            for (const [node, wasHidden] of [[$('selection'), prevSelectionHidden], [$('chunk-list'), prevChunkHidden]]) {
                if (wasHidden && !node.hidden) {
                    node.removeAttribute('data-panel-enter');
                    void node.offsetWidth;
                    node.setAttribute('data-panel-enter', '');
                }
            }
        }
        if (!shown) return;
        $('chunk-list-label').textContent = stage.key === 'hits' ? '命中片段' : '可追踪片段';
        playbackChunks.forEach((row, i) => {
            chunkItems[i].row.setAttribute('aria-pressed', String(row.id === selected));
            chunkItems[i].detail.textContent = chunkStatus(row);
            chunkItems[i].li.hidden = stage.key === 'hits' ? !row.hit : row.id !== selected && !stage.points.includes(row.id);
        });
        const item = chunkById.get(selected);
        updateMeasures(stage, item);
        const hasRanks = Number.isInteger(item?.recall) && Number.isInteger(item?.rank);
        const ranksVisible = hasRanks && ['recall', 'rank', 'hits'].includes(stage.key);
        rankStory.hidden = !ranksVisible;
        if (ranksVisible) {
            const change = item.recall - item.rank;
            const endY = stage.key === 'recall' ? 20 : change > 0 ? 6 : change < 0 ? 34 : 20;
            const route = `M 1 20 C 45 20 55 ${endY} 99 ${endY}`;
            for (const path of rankStory.querySelectorAll('path')) path.setAttribute('d', route);
            $('rank-origin').textContent = String(item.recall);
            $('rank-destination').textContent = stage.key === 'recall' ? '' : String(item.rank);
            $('rank-verdict').textContent = stage.key === 'hits'
                ? (item.hit ? '最终命中' : '未进入最终命中')
                : change === 0 ? '名次不变' : `${change > 0 ? '上升' : '下降'} ${Math.abs(change)} 位`;
        }
        $('selected-name').textContent = item ? chunkDisplayName(item) : '';
        $('selected-status').textContent = item ? chunkStatus(item) : '';
        const mayRead = stage.key === 'hits' && item?.hit && typeof item.text === 'string' && Boolean(item.text);
        if (!expanded || !mayRead) readingOffset = null;
        $('source-toggle').hidden = !mayRead;
        $('source-toggle').textContent = expanded ? '收起原文' : '展开原文';
        $('source-toggle').setAttribute('aria-expanded', String(mayRead && expanded));
        $('original').hidden = !(mayRead && expanded);
        $('source-file').textContent = mayRead ? (item.file ?? '') : '';
        $('source-text').textContent = mayRead ? item.text : '';
    }
    const rows = new Map();
    function markStage() {
        $('stage-list').querySelector('[aria-current]')?.removeAttribute('aria-current');
        rows.get(index)?.setAttribute('aria-current', 'step');
    }
    function stageList() {
        rows.clear();
        const query = $('filter').value.trim();
        const items = playbackStages.flatMap((stage, i) => {
            if (!stage.title.includes(query)) return [];
            const { li, row } = rowItem(stage.title, `第 ${i + 1} 步`, () => {
                playing = false; setPicker(false); go(i, true); $('pick').focus();
            });
            rows.set(i, row);
            return [li];
        });
        $('stage-list').replaceChildren(...items);
        $('no-stages').hidden = items.length > 0;
        markStage();
    }
    function setPicker(show) {
        $('stages').hidden = !show;
        $('pick').setAttribute('aria-expanded', String(show));
        $('pick').textContent = show ? '收起阶段' : '查找阶段';
        if (show) { stageList(); $('filter').focus(); }
    }
    function render() {
        const stage = playbackStages[index], tag = stage.kind === 'tag';
        const stepNo = String(index + 1).padStart(2, '0');
        const stepTotal = String(playbackStages.length).padStart(2, '0');
        $('play').textContent = playing ? '暂停' : '播放';
        $('play').disabled = !playing && index === playbackStages.length - 1 && (motion.matches || elapsed === 1);
        $('prev').disabled = index === 0;
        $('next').disabled = index === playbackStages.length - 1;
        $('position').textContent = ended ? `回放结束 · 共 ${playbackStages.length} 步` : `第 ${index + 1} 步 / 共 ${playbackStages.length} 步`;
        // 播完以后把主按钮换成“重播”，图下写明已经结束、接下来可以做什么。
        root.toggleAttribute('data-ended', ended);
        $('play').classList.toggle('wa-btn-primary', !ended);
        $('replay').classList.toggle('wa-btn-primary', ended);
        const endNote = $('end-note');
        if (endNote) {
            endNote.hidden = !ended;
            const hitCount = playbackChunks.filter(row => row.hit).length;
            endNote.textContent = ended
                ? `回放结束，最终命中 ${hitCount} 个片段。右栏可展开各片段的原文；如需再看一遍，请选择“重播”；如需更换问题，请选择“更改查询”。` : '';
        }
        updateProgress();
        const def = stageDef(stage.key);
        const banner = $('query-banner');
        banner.hidden = false;
        $('query-banner-text').textContent = `查询：${phrase}`;
        if (lastRenderedIndex !== index) {
            $('caption-step').textContent = `${stepNo} / ${stepTotal}`;
            $('caption-phase').textContent = tag ? 'Tag 语义观测' : stage.key === 'rank' ? '评分重排' : stage.key === 'hits' ? '命中输出' : 'Chunk 向量检索';
            $('stage-title').textContent = stage.title;
            $('cue').textContent = stage.cue ?? def.cue;
            $('legend').textContent = stage.legend ?? def.legend;
            const edges = stage.edges || [];
            $('query-radius').textContent = queryRadius == null ? '' : `查询半径 ${queryRadius.toFixed(3)}`;
            $('show-evidence').hidden = false;
            $('query-thread').textContent = tag ? '当前计算 · 标签语义观测'
                : stage.key === 'rank' ? '当前计算 · 融合标签重排'
                : stage.key === 'hits' ? '当前计算 · 输出命中结果' : '当前计算 · 片段向量召回';
            $('observation-thread').textContent = stage.key === 'rank' ? ' · 标签观测参与评分'
                : stage.key === 'hits' || (tag && stage.key !== 'handoff') ? '' : ' · 标签观测待命';
            $('section').textContent = tag ? '标签观测' : '片段去向';
            $('description').textContent = stage.text;
            $('coverage').textContent = stage.coverage ?? '';
            $('transfers').replaceChildren(...edges.map(([from, to, flow, wormhole]) => rowItem(
                `${playbackTags.get(from)} → ${playbackTags.get(to)}`,
                `${Number.isFinite(flow) ? `送达 ${flow.toFixed(4)}` : ''}${wormhole ? ' · 虫洞边' : ''}`).li));
            lastRenderedIndex = index;
            if (!$('stages').hidden) markStage();
        }
        updateSelection();
        const progress = motion.matches ? 1 : elapsed;
        updateMeasureFrame(stage, progress, cue(stage.key, progress, motion.matches));
    }
    listen($('play'), 'click', () => { playing = !playing; stepping = false; render(); scheduleShow(); });
    listen($('replay'), 'click', () => {
        selected = initialSelection;
        expanded = false;
        playing = true;
        go(0);
    });
    listen($('prev'), 'click', () => { playing = false; go(index - 1, true); });
    listen($('next'), 'click', () => { playing = false; go(index + 1, true); });
    listen($('pick'), 'click', () => setPicker($('stages').hidden));
    listen($('filter'), 'input', stageList);
    listen($('stages'), 'keydown', event => {
        if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const buttons = [...rows.values()];
        if (event.key === 'Escape') {
            event.stopPropagation();
            setPicker(false);
            $('pick').focus();
        } else if (event.key === 'Enter' && event.target === $('filter') && buttons.length === 1) {
            buttons[0].click();
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            const i = buttons.indexOf(event.target);
            const next = event.key === 'ArrowDown' ? Math.min(i + 1, buttons.length - 1) : i < 0 ? buttons.length - 1 : i - 1;
            (buttons[next] ?? $('filter')).focus();
        } else return;
        event.preventDefault();
    });
    const pane = root.querySelector('.inspect');
    const readButton = $('source-toggle');
    const readOffset = () => readButton.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    let readingOffset = null;
    listen(readButton, 'click', () => {
        readingOffset = expanded ? null : readOffset();
        expanded = !expanded;
        updateSelection();
        if (expanded) {
            $('original').focus({ preventScroll: true });
            $('original').scrollIntoView({ block: 'start' });
        }
    });
    listen($('back-to-rank'), 'click', () => {
        const offset = readingOffset;
        expanded = false;
        updateSelection();
        readButton.focus({ preventScroll: true });
        if (offset != null) pane.scrollTop += readOffset() - offset;
    });
    listen(motion, 'change', () => {
        drawAt();
    });
    function dispose() {
        cancelSeek();
        playing = false;
        stepping = false;
        scheduleShow();

        listeners.abort();
        for (const atlas of Object.values(atlases)) atlas.dispose();
        root.replaceChildren();
    }
    try {
        render();
        drawAt();
        scheduleShow();
    } catch (error) {
        dispose();
        throw error;
    }
    return {
        dispose,
        resetCamera() { atlases[playbackStages[index].kind].releaseCamera(); },
        /** 主题换了：两张底图各自重读颜色并重画，回放画上去的点和线用的也是那一份颜色。 */
        refreshTheme() { for (const atlas of Object.values(atlases)) atlas.refreshTheme(); },
        /** 自动核对用：现在停在哪一步、是不是在播、播完没有。 */
        inspect: () => ({ index, total: playbackStages.length, key: playbackStages[index].key, playing, ended, elapsed }),
    };
}
