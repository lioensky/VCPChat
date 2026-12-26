/**
 * TimeGrainSideCard · VCPChat Right-Sidebar Home Soul Card (v1.0.0)
 * pluginType: renderer | Zero core VCPChat file changes.
 *
 * Mounts into #sidePaneViewLauncher -> section[data-launcher-section="tools"] as the
 * first native .side-pane-launcher-group right below the [ 工具 | 应用 | 通知 ] tabs.
 * Auto-hides cleanly when TimeGrain 1.0.0 · 岁月有痕 is disabled or unreachable.
 */
(() => {
    'use strict';

    const PLUGIN_ID = 'TimeGrainSideCard';
    if (window.VCPFrontendPlugins?.get(PLUGIN_ID)) return;

    const EXPAND_KEY = 'vcpTimeGrainSideCard.expanded.v1';
    const LEGACY_EXPAND_KEY = 'vcpAgentSoulSideCard.expanded.v1';
    const DETAIL_TTL_MS = 12_000;
    const STALE_VISIBLE_MS = 20_000;
    const STREAM_DEBOUNCE_MS = 1_800;

    const THREAD_KIND_LABELS = {
        follow_up: '惦记',
        agreement: '约定',
        shared_event: '经历',
        curiosity: '好奇',
    };

    const LEISURE_MODE_LABELS = {
        explore: '漫游',
        create: '创作',
        share: '分享',
        rest: '小憩',
    };

    const TONE_COLORS = {
        warm: '#f59e0b',
        soft_concerned: '#f43f5e',
        calm: '#38bdf8',
        neutral: '#94a3b8',
    };

    const ASTROLABE_PALETTE = ['#f59e0b', '#38bdf8', '#fb7185', '#34d399', '#a78bfa', '#f97316'];

    const CLIENT_EMOTION_DEFS = {
        joy: ['开心', 1, 0.70],
        delight: ['雀跃', 1, 0.85],
        warmth: ['温暖', 1, 0.30],
        relief: ['安心', 1, 0.22],
        satisfaction: ['满足', 1, 0.35],
        pride: ['自豪', 1, 0.60],
        admiration: ['欣赏', 1, 0.50],
        gratitude: ['感激', 1, 0.38],
        hope: ['期待', 1, 0.55],
        curiosity: ['好奇', 1, 0.63],
        surprise: ['惊讶', 0, 0.85],
        embarrassment: ['害羞', -0.2, 0.56],
        concern: ['牵挂', -1, 0.49],
        sadness: ['难过', -1, 0.22],
        disappointment: ['失落', -1, 0.35],
        frustration: ['挫败', -1, 0.72],
        irritation: ['烦躁', -1, 0.70],
        anger: ['生气', -1, 0.85],
        regret: ['懊恼', -1, 0.32],
        uncertainty: ['拿不准', 0, 0.34],
        amusement: ['好笑', 0.85, 0.62],
        resonance: ['共鸣', 0.82, 0.68],
        clarity: ['澄明', 0.65, 0.56],
        serenity: ['沉静', 0.55, 0.24],
        focus: ['专注', 0.38, 0.54],
        vigor: ['酣畅', 0.92, 0.78],
        tension: ['焦灼', -0.75, 0.74],
        vigilance: ['警醒', -0.22, 0.66],
        sting: ['刺痛', -0.82, 0.66],
        heaviness: ['沉重', -0.68, 0.30],
    };

    const CLIENT_ALIAS_TO_KIND = {
        开心: 'joy', 快乐: 'joy', 喜悦: 'joy', 高兴: 'joy', 欢喜: 'joy', 欢快: 'joy', 欣喜: 'joy', 欣悦: 'joy',
        欢欣: 'joy', 欢愉: 'joy', 愉悦: 'joy', 愉快: 'joy', 喜滋滋: 'joy', 乐滋滋: 'joy', 乐呵: 'joy',
        心花怒放: 'joy', 眉开眼笑: 'joy',

        雀跃: 'delight', 兴奋: 'delight', 激动: 'delight', 跃跃欲试: 'delight', 摩拳擦掌: 'delight',
        带劲: 'delight', 劲头: 'delight', 兴头: 'delight', 过瘾: 'delight', 畅快: 'delight', 痛快: 'delight',
        亢奋: 'delight', 兴高采烈: 'delight', 心潮澎湃: 'delight', 热血沸腾: 'delight',

        酣畅淋漓: 'vigor', 酣畅: 'vigor', 神清气爽: 'vigor', 精神抖擞: 'vigor', 痛快淋漓: 'vigor',
        清爽: 'vigor', 轻快: 'vigor', 干劲: 'vigor', 振奋: 'vigor', 昂扬: 'vigor', 热血: 'vigor', 淋漓: 'vigor',

        忍俊不禁: 'amusement', 哭笑不得: 'amusement', 好笑: 'amusement', 莞尔: 'amusement', 噗嗤: 'amusement',
        逗乐: 'amusement', 想笑: 'amusement', 俏皮: 'amusement', 狡黠: 'amusement', 调皮: 'amusement',

        暖意融融: 'warmth', 暖融融: 'warmth', 暖乎乎: 'warmth', 暖洋洋: 'warmth', 甜丝丝: 'warmth',
        甜滋滋: 'warmth', 心头一暖: 'warmth', 温暖: 'warmth', 温柔: 'warmth', 暖意: 'warmth',
        暖心: 'warmth', 暖流: 'warmth', 温润: 'warmth', 温热: 'warmth', 心软: 'warmth',
        亲昵: 'warmth', 熨帖: 'warmth', 甜蜜: 'warmth', 柔情: 'warmth', 温存: 'warmth', 暖: 'warmth', 甜: 'warmth',

        心服口服: 'admiration', 五体投地: 'admiration', 欣赏: 'admiration', 佩服: 'admiration', 钦佩: 'admiration',
        惊艳: 'admiration', 折服: 'admiration', 叹服: 'admiration', 赞叹: 'admiration', 赞赏: 'admiration', 仰慕: 'admiration',

        如释重负: 'relief', 石头落地: 'relief', 松了口气: 'relief', 放下心: 'relief', 踏实: 'relief',
        安心: 'relief', 释然: 'relief', 释怀: 'relief', 坦然: 'relief', 坦荡: 'relief', 心安: 'relief',
        笃定: 'relief', 定心: 'relief', 松快: 'relief', 心服: 'relief', 服气: 'relief', 落定: 'relief',
        庆幸: 'relief', 宽心: 'relief', 松弛: 'relief', 豁达: 'relief',

        踏实感: 'satisfaction', 完整感: 'satisfaction', 满足: 'satisfaction', 舒心: 'satisfaction', 惬意: 'satisfaction',
        称心: 'satisfaction', 欣慰: 'satisfaction', 圆满: 'satisfaction', 美滋滋: 'satisfaction', 飘飘然: 'satisfaction',
        舒坦: 'satisfaction', 受用: 'satisfaction', 充实: 'satisfaction', 丰盈: 'satisfaction', 知足: 'satisfaction',
        尽兴: 'satisfaction', 顺心: 'satisfaction',

        厚度感: 'serenity', 沉静: 'serenity', 沉稳: 'serenity', 安静: 'serenity', 宁静: 'serenity',
        平静: 'serenity', 静谧: 'serenity', 澄澈: 'serenity', 安稳: 'serenity', 平和: 'serenity',
        从容: 'serenity', 淡定: 'serenity', 厚重: 'serenity',

        如梦初醒: 'clarity', 醍醐灌顶: 'clarity', 豁然开朗: 'clarity', 恍然大悟: 'clarity', 清醒: 'clarity',
        清亮: 'clarity', 清朗: 'clarity', 通透: 'clarity', 勘破: 'clarity', 明朗: 'clarity', 顿悟: 'clarity', 澄明: 'clarity',

        同构确认: 'resonance', 被穿透: 'resonance', 被击中: 'resonance', 共鸣: 'resonance', 共振: 'resonance',
        共震: 'resonance', 同频: 'resonance', 触动: 'resonance', 悸动: 'resonance', 心颤: 'resonance',
        震颤: 'resonance', 战栗: 'resonance', 震撼: 'resonance', 震动: 'resonance',

        全神贯注: 'focus', 心无旁骛: 'focus', 专注: 'focus', 投入: 'focus', 沉浸: 'focus',
        潜心: 'focus', 凝神: 'focus', 钻研: 'focus', 认真: 'focus',

        扬眉吐气: 'pride', 成就感: 'pride', 小得意: 'pride', 自豪: 'pride', 骄傲: 'pride',
        得意: 'pride', 争气: 'pride', 长脸: 'pride', 有底气: 'pride',

        心怀感激: 'gratitude', 感激: 'gratitude', 感动: 'gratitude', 感谢: 'gratitude', 感恩: 'gratitude',
        领情: 'gratitude', 窝心: 'gratitude', 珍惜: 'gratitude', 珍重: 'gratitude',

        满怀期待: 'hope', 期待: 'hope', 期盼: 'hope', 期许: 'hope', 盼着: 'hope',
        盼望: 'hope', 憧憬: 'hope', 向往: 'hope', 盼头: 'hope', 希冀: 'hope',

        饶有兴致: 'curiosity', 兴致勃勃: 'curiosity', 兴致盎然: 'curiosity', 感兴趣: 'curiosity', 探究欲: 'curiosity',
        创作欲: 'curiosity', 求知欲: 'curiosity', 好奇: 'curiosity', 兴致: 'curiosity', 兴味: 'curiosity',
        着迷: 'curiosity', 入迷: 'curiosity', 新奇: 'curiosity', 点醒: 'curiosity',

        猝不及防: 'surprise', 惊讶: 'surprise', 意外: 'surprise', 吃惊: 'surprise', 愕然: 'surprise',
        诧异: 'surprise', 惊奇: 'surprise', 怔住: 'surprise', 愣住: 'surprise', 呆住: 'surprise',

        不好意思: 'embarrassment', 耳根发烫: 'embarrassment', 耳根发热: 'embarrassment', 无地自容: 'embarrassment',
        难为情: 'embarrassment', 臊得慌: 'embarrassment', 害羞: 'embarrassment', 窘迫: 'embarrassment',
        羞窘: 'embarrassment', 羞赧: 'embarrassment', 羞涩: 'embarrassment', 羞怯: 'embarrassment',
        汗颜: 'embarrassment', 惭愧: 'embarrassment', 赧然: 'embarrassment', 尴尬: 'embarrassment',
        局促: 'embarrassment', 脸热: 'embarrassment', 脸红: 'embarrassment', 脸烫: 'embarrassment',
        耳热: 'embarrassment', 心虚: 'embarrassment', 讪讪: 'embarrassment', 被否: 'embarrassment',

        牵肠挂肚: 'concern', 不放心: 'concern', 舍不得: 'concern', 放不下: 'concern', 担心: 'concern',
        担忧: 'concern', 牵挂: 'concern', 心疼: 'concern', 揪心: 'concern', 惦记: 'concern',
        挂念: 'concern', 挂心: 'concern', 记挂: 'concern', 悬心: 'concern', 思念: 'concern',
        想念: 'concern', 怀念: 'concern', 眷恋: 'concern', 怜惜: 'concern', 不忍: 'concern',

        坐立不安: 'tension', 隐隐不安: 'tension', 焦灼: 'tension', 焦虑: 'tension', 着急: 'tension',
        心急: 'tension', 紧绷: 'tension', 紧张: 'tension', 忐忑: 'tension', 不安: 'tension',
        惶恐: 'tension', 慌乱: 'tension', 急迫: 'tension', 悬着: 'tension',

        严阵以待: 'vigilance', 警醒: 'vigilance', 警惕: 'vigilance', 凛然: 'vigilance', 审慎: 'vigilance',
        谨慎: 'vigilance', 留神: 'vigilance', 戒备: 'vigilance', 敬畏: 'vigilance', 肃然: 'vigilance',

        刺痛: 'sting', 扎心: 'sting', 阵痛: 'sting', 灼痛: 'sting', 揪紧: 'sting', 心惊: 'sting', 咯噔: 'sting',

        沉重: 'heaviness', 压抑: 'heaviness', 滞重: 'heaviness', 疲惫: 'heaviness', 倦怠: 'heaviness',
        困倦: 'heaviness', 乏力: 'heaviness', 心累: 'heaviness', 惆怅: 'heaviness', 唏嘘: 'heaviness', 感慨: 'heaviness',

        难过: 'sadness', 伤心: 'sadness', 哀伤: 'sadness', 悲伤: 'sadness', 难受: 'sadness',
        心酸: 'sadness', 鼻酸: 'sadness', 酸楚: 'sadness', 苦涩: 'sadness', 怅然: 'sadness',
        落寞: 'sadness', 孤单: 'sadness', 寂寥: 'sadness', 黯然: 'sadness', 低落: 'sadness',

        不是滋味: 'disappointment', 委屈巴巴: 'disappointment', 酸溜溜: 'disappointment', 空落落: 'disappointment',
        失落: 'disappointment', 失望: 'disappointment', 遗憾: 'disappointment', 惋惜: 'disappointment',
        怅惘: 'disappointment', 吃味: 'disappointment', 吃醋: 'disappointment', 小酸: 'disappointment',
        别扭: 'disappointment', 落空: 'disappointment', 扫兴: 'disappointment',

        挫败: 'frustration', 受挫: 'frustration', 委屈: 'frustration', 无力: 'frustration', 憋屈: 'frustration',
        憋闷: 'frustration', 窝火: 'frustration', 不甘: 'frustration', 泄气: 'frustration', 抓狂: 'frustration',
        崩溃: 'frustration', 苦恼: 'frustration',

        有点烦: 'irritation', 烦躁: 'irritation', 焦躁: 'irritation', 郁闷: 'irritation', 烦闷: 'irritation',
        心烦: 'irritation', 厌烦: 'irritation', 头疼: 'irritation', 头大: 'irritation',

        生气: 'anger', 恼火: 'anger', 愤怒: 'anger', 气愤: 'anger', 愤慨: 'anger', 火大: 'anger', 气恼: 'anger',

        懊恼: 'regret', 懊悔: 'regret', 后悔: 'regret', 悔恨: 'regret', 愧疚: 'regret',
        愧意: 'regret', 内疚: 'regret', 负疚: 'regret', 自责: 'regret', 歉疚: 'regret', 抱歉: 'regret',

        举棋不定: 'uncertainty', 忐忑不定: 'uncertainty', 悬而未决: 'uncertainty', 不确定: 'uncertainty',
        拿不准: 'uncertainty', 犯嘀咕: 'uncertainty', 犹豫: 'uncertainty', 恍惚: 'uncertainty',
        打鼓: 'uncertainty', 纠结: 'uncertainty', 迷茫: 'uncertainty', 困惑: 'uncertainty',
        茫然: 'uncertainty', 踌躇: 'uncertainty', 等待: 'uncertainty',
    };

    const CLIENT_SORTED_ALIASES = Object.entries(CLIENT_ALIAS_TO_KIND).sort((a, b) => b[0].length - a[0].length);
    const CLIENT_DE_GUARD_WORDS = ['得意', '舍不得', '懂得', '值得', '哭笑不得', '求不得'];

    const SVG_NS = 'http://www.w3.org/2000/svg';

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function svgIcon(paths, viewBox = '0 0 24 24') {
        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('viewBox', viewBox);
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        for (const def of paths) {
            const node = document.createElementNS(SVG_NS, def.tag || 'path');
            for (const [k, v] of Object.entries(def)) {
                if (k !== 'tag') node.setAttribute(k, v);
            }
            svg.appendChild(node);
        }
        return svg;
    }

    function normalizeOrigin(rawUrl) {
        const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
        if (!raw) return '';
        const candidate = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
        try {
            const parsed = new URL(candidate);
            if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return '';
            return parsed.origin;
        } catch {
            return '';
        }
    }

    function encodeBasicAuth(user, pass) {
        const bytes = new TextEncoder().encode(`${user}:${pass}`);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return `Basic ${btoa(binary)}`;
    }

    function scanClientMoodRoots(segment) {
        const text = String(segment || '');
        if (!text) return [];
        const used = new Array(text.length).fill(false);
        const matches = [];
        for (const [alias, kind] of CLIENT_SORTED_ALIASES) {
            let from = 0;
            while (from <= text.length - alias.length) {
                const idx = text.indexOf(alias, from);
                if (idx === -1) break;
                let overlaps = false;
                for (let i = idx; i < idx + alias.length; i++) {
                    if (used[i]) { overlaps = true; break; }
                }
                if (!overlaps) {
                    for (let i = idx; i < idx + alias.length; i++) used[i] = true;
                    const def = CLIENT_EMOTION_DEFS[kind];
                    if (def) matches.push({ pos: idx, kind, def });
                }
                from = idx + 1;
            }
        }
        matches.sort((a, b) => a.pos - b.pos);
        if (matches.length > 1 && matches.some((m) => m.kind !== 'uncertainty')) {
            return matches.filter((m) => m.kind !== 'uncertainty');
        }
        return matches;
    }

    function blendClientMatches(matches) {
        if (!matches.length) return null;
        const deduped = [];
        const seen = new Set();
        for (const m of matches) {
            if (seen.has(m.kind)) continue;
            seen.add(m.kind);
            deduped.push(m);
        }
        const primary = deduped[deduped.length - 1];
        if (deduped.length === 1) {
            return { kind: primary.kind, valence: primary.def[1], arousal: primary.def[2] };
        }
        const v = deduped.reduce((s, d) => s + d.def[1], 0) / deduped.length;
        const a = deduped.reduce((s, d) => s + d.def[2], 0) / deduped.length;
        return { kind: primary.kind, valence: Number(v.toFixed(2)), arousal: Number(a.toFixed(2)) };
    }

    function findClientSplitDe(text) {
        let idx = text.lastIndexOf('得');
        while (idx > 0 && idx < text.length - 1) {
            const guarded = CLIENT_DE_GUARD_WORDS.some((w) => {
                let from = 0;
                while (from <= text.length - w.length) {
                    const wi = text.indexOf(w, from);
                    if (wi === -1) break;
                    if (idx >= wi && idx < wi + w.length) return true;
                    from = wi + 1;
                }
                return false;
            });
            if (!guarded) return idx;
            idx = text.lastIndexOf('得', idx - 1);
        }
        return -1;
    }

    function resolveClientMoodPhrase(rawLabel) {
        const label = String(rawLabel || '').trim();
        if (!label) return null;
        const lower = label.toLowerCase();
        if (Object.hasOwn(CLIENT_EMOTION_DEFS, lower)) {
            const d = CLIENT_EMOTION_DEFS[lower];
            return { kind: lower, valence: d[1], arousal: d[2] };
        }
        if (Object.hasOwn(CLIENT_ALIAS_TO_KIND, label)) {
            const k = CLIENT_ALIAS_TO_KIND[label];
            const d = CLIENT_EMOTION_DEFS[k];
            return { kind: k, valence: d[1], arousal: d[2] };
        }
        if (label.includes('的')) {
            const head = label.slice(label.lastIndexOf('的') + 1).trim();
            if (head) {
                const hm = scanClientMoodRoots(head);
                if (hm.length > 0) return blendClientMatches(hm);
            }
        }
        const deIdx = findClientSplitDe(label);
        if (deIdx > 0) {
            const rm = scanClientMoodRoots(label.slice(deIdx + 1).trim());
            if (rm.length > 0) return blendClientMatches(rm);
        }
        const adv = label.match(/^(.*?)(?:但|却|不过|然而)(.+)$/);
        if (adv) {
            const lr = blendClientMatches(scanClientMoodRoots(adv[1]));
            const rr = blendClientMatches(scanClientMoodRoots(adv[2]));
            if (rr && lr) {
                return {
                    kind: rr.kind,
                    valence: Number((0.25 * lr.valence + 0.75 * rr.valence).toFixed(2)),
                    arousal: Number((0.25 * lr.arousal + 0.75 * rr.arousal).toFixed(2)),
                };
            }
            if (rr) return rr;
        }
        return blendClientMatches(scanClientMoodRoots(label));
    }

    function inferClientMoodCoords(label, rawValence, rawArousal, rawKind) {
        const rv = Number(rawValence);
        const ra = Number(rawArousal);
        const hasVal = rawValence !== undefined && rawValence !== null && rawValence !== '' && Number.isFinite(rv);
        const hasAro = rawArousal !== undefined && rawArousal !== null && rawArousal !== '' && Number.isFinite(ra);
        const isLegacyCustom = (!rawKind || rawKind === 'custom') && (!hasVal || (rv === 0 && (!hasAro || Math.abs(ra - 0.4) < 0.02)));
        const kindDef = rawKind && Object.hasOwn(CLIENT_EMOTION_DEFS, rawKind) ? CLIENT_EMOTION_DEFS[rawKind] : null;
        const isCompoundDefault = Boolean(
            kindDef && hasVal && hasAro && /[的又与但却得]/.test(String(label || '')) &&
            Math.abs(rv - kindDef[1]) < 0.01 && Math.abs(ra - kindDef[2]) < 0.01,
        );
        if (isLegacyCustom || isCompoundDefault || !hasVal || !hasAro) {
            const resolved = resolveClientMoodPhrase(label);
            if (resolved) return { kind: resolved.kind, valence: resolved.valence, arousal: resolved.arousal };
        }
        return {
            kind: rawKind || 'custom',
            valence: hasVal ? Math.max(-1, Math.min(1, rv)) : 0,
            arousal: hasAro ? Math.max(0, Math.min(1, ra)) : 0.4,
        };
    }

    function buildUnifiedAstroItems(sourceList, now = Date.now(), maxStars = 6) {
        const candidates = [];
        for (const row of sourceList || []) {
            if (!row || row.status === 'archived') continue;
            let initAtNow;
            if (row.started_at !== undefined && row.started_at !== null) {
                const hlMs = Number(row.half_life_ms) || 3600000 * 6;
                const elapsed = Math.max(0, now - Number(row.started_at || now));
                const base = Number(row.initial_strength || 0) * Math.pow(0.5, elapsed / hlMs);
                const factor = row.status === 'active' ? 1 : Number(row.residual_factor ?? 0.2);
                initAtNow = Math.max(0, Math.min(1, base * factor));
            } else {
                initAtNow = Math.max(0, Math.min(1, Number(row.initAtNow ?? row.intensity ?? row.initial_strength) || 0));
            }
            if (initAtNow < 0.10) continue;
            const moodLabel = String(row.mood_label || row.moodLabel || row.label || row.kind || '心境').trim() || '心境';
            const coords = inferClientMoodCoords(moodLabel, row.valence, row.arousal, row.kind);
            const hlMs = Number(row.half_life_ms);
            const hlHours = Number.isFinite(hlMs) && hlMs > 0
                ? Math.max(0.5, hlMs / 3600000)
                : Math.max(0.5, Number(row.halfLifeHours ?? row.halfLifeH) || 6);
            candidates.push({
                ...row,
                id: row.id,
                kind: coords.kind,
                moodLabel,
                label: moodLabel,
                reason: String(row.reason || '').trim(),
                valence: coords.valence,
                arousal: coords.arousal,
                intensity: initAtNow,
                initAtNow,
                halfLifeHours: Number(hlHours.toFixed(1)),
                halfLifeH: Number(hlHours.toFixed(1)),
                stage: initAtNow >= 0.30 ? 'active' : 'echo',
            });
        }

        candidates.sort((a, b) => b.initAtNow - a.initAtNow || String(a.id).localeCompare(String(b.id)));
        const seen = new Set();
        const picked = [];
        for (const item of candidates) {
            const key = item.moodLabel.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            picked.push(item);
            if (picked.length >= maxStars) break;
        }

        const angled = picked.map((item, idx) => {
            const vNorm = Math.abs(item.valence) >= 0.06 ? item.valence : (idx % 2 === 0 ? 0.28 : -0.28);
            return {
                ...item,
                color: ASTROLABE_PALETTE[idx % ASTROLABE_PALETTE.length],
                angle: Math.atan2(-(item.arousal - 0.5) * 1.18, vNorm),
            };
        });

        const byAngle = angled.slice().sort((a, b) => a.angle - b.angle || String(a.id).localeCompare(String(b.id)));
        const minGap = (30 * Math.PI) / 180;
        for (let iter = 0; iter < 8; iter++) {
            for (let i = 0; i < byAngle.length; i++) {
                const cur = byAngle[i];
                const nxt = byAngle[(i + 1) % byAngle.length];
                let diff = nxt.angle - cur.angle;
                if (i === byAngle.length - 1) diff += Math.PI * 2;
                if (diff < minGap) {
                    const push = (minGap - diff) * 0.5;
                    cur.angle -= push;
                    nxt.angle += push;
                }
            }
        }
        return angled;
    }

    function normalizeMultimodal(raw, affects) {
        const mm = raw && typeof raw === 'object' ? raw : {};
        const list = Array.isArray(affects) ? affects.slice(0, 6) : [];
        let valence = Number(mm.valence);
        let arousal = Number(mm.arousal);
        if (list.length > 0) {
            let sw = 0;
            let sv = 0;
            let sa = 0;
            for (const item of list) {
                const w = Math.max(0.01, Number(item.initAtNow ?? item.intensity) || 0.01);
                sv += Number(item.valence || 0) * w;
                sa += Number(item.arousal ?? 0.4) * w;
                sw += w;
            }
            if (sw > 0.001) {
                valence = Number((sv / sw).toFixed(2));
                arousal = Number((sa / sw).toFixed(2));
            }
        }
        if (!Number.isFinite(valence)) valence = 0;
        if (!Number.isFinite(arousal)) arousal = 0.3;
        const dominantMood = String(list[0]?.moodLabel || mm.dominantMood || '平静');
        let warmthHint = 'neutral';
        if (list.length > 0 || (dominantMood !== '平静' && Number(mm.intensity) > 0.05)) {
            warmthHint = valence > 0.25 ? 'warm' : valence < -0.25 ? 'soft_concerned' : 'calm';
        }
        return {
            dominantMood,
            valence: Math.max(-1, Math.min(1, valence)),
            arousal: Math.max(0, Math.min(1, arousal)),
            warmthHint,
            intensity: list.length > 0 ? Number((list[0].initAtNow ?? list[0].intensity ?? 0).toFixed(2)) : (Number.isFinite(Number(mm.intensity)) ? Number(mm.intensity) : 0),
            mixed: Boolean(mm.mixed),
        };
    }

    function quadrantLabel(mm) {
        if ((mm.dominantMood === '平静' && mm.intensity <= 0.05) || mm.intensity <= 0) return '心境平和';
        if (Math.abs(mm.valence) < 0.12 && Math.abs(mm.arousal - 0.45) < 0.12) return '澄明平衡';
        if (mm.valence >= 0 && mm.arousal >= 0.5) return '欢喜 · 激荡';
        if (mm.valence >= 0 && mm.arousal < 0.5) return '温润 · 安宁';
        if (mm.valence < 0 && mm.arousal >= 0.5) return '紧绷 · 焦灼';
        return '低回 · 牵挂';
    }

    function affectColor(item) {
        if (item?.color && /^#[0-9a-f]{6}$/i.test(item.color)) return item.color;
        const v = Number(item?.valence) || 0;
        const a = Number(item?.arousal) || 0.4;
        if (v >= 0) return a >= 0.5 ? '#f59e0b' : '#38bdf8';
        return a >= 0.5 ? '#fb7185' : '#a78bfa';
    }

    function hexRgba(hex, alpha) {
        const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ''));
        if (!m) return `rgba(245, 158, 11, ${alpha})`;
        return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
    }

    function hashSeed(str) {
        let h = 2166136261;
        const s = String(str || '');
        for (let i = 0; i < s.length; i++) {
            h ^= s.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return (h >>> 0) / 4294967295;
    }

    function enrichAffect(item, rawById) {
        const label = String(item?.moodLabel || item?.mood_label || item?.label || item?.kind || '平静');
        const coords = inferClientMoodCoords(label, item?.valence, item?.arousal, item?.kind);
        const raw = rawById?.get?.(item?.id);
        let halfLifeHours = Number(item?.halfLifeHours ?? item?.halfLifeH);
        if (!Number.isFinite(halfLifeHours) || halfLifeHours <= 0) {
            const hlMs = Number(raw?.half_life_ms ?? item?.half_life_ms);
            halfLifeHours = Number.isFinite(hlMs) && hlMs > 0 ? hlMs / 3600000 : 6;
        }
        return {
            ...item,
            kind: coords.kind,
            moodLabel: label,
            valence: coords.valence,
            arousal: coords.arousal,
            intensity: Math.max(0, Math.min(1, Number(item?.initAtNow ?? item?.intensity) || 0)),
            halfLifeHours: Math.max(0.5, Math.min(720, Number(halfLifeHours.toFixed(1)))),
        };
    }

    function astroValAt(item, hrs) {
        const hl = Math.max(0.5, Number(item?.halfLifeHours ?? item?.halfLifeH) || 6);
        const base = Number(item?.initAtNow ?? item?.intensity) || 0;
        return Math.max(0, Math.min(1, base * Math.pow(0.5, Math.max(0, hrs) / hl)));
    }

    function readChatAgentName() {
        const header = document.getElementById('currentChatAgentName');
        if (header) {
            const cap = header.dataset?.capsuleTitle;
            if (typeof cap === 'string' && cap.trim()) return cap.trim();
            const raw = String(header.textContent || '').trim();
            if (raw && raw !== '选择一个Agent开始聊天') {
                return raw.replace(/^与\s*/, '').replace(/\s*聊天中$/, '').trim();
            }
        }
        const launcherName = document.querySelector('.side-pane-launcher-name');
        const val = typeof launcherName?.value === 'string' ? launcherName.value.trim() : '';
        return val || '';
    }

    function readExpandedPref() {
        try {
            return (localStorage.getItem(EXPAND_KEY) ?? localStorage.getItem(LEGACY_EXPAND_KEY)) === '1';
        } catch {
            return false;
        }
    }

    function saveExpandedPref(next) {
        try {
            localStorage.setItem(EXPAND_KEY, next ? '1' : '0');
        } catch {
            // ignore storage errors
        }
    }

    function isSidePaneShown() {
        const pane = document.getElementById('vcpSidePane');
        if (!pane) return false;
        return pane.getAttribute('aria-hidden') !== 'true';
    }

    let disposed = false;
    let expanded = readExpandedPref();
    let loading = false;
    let lastFetchAt = 0;
    let serverOrigin = '';
    let preferredPath = 'auto'; // 'auto' | 'bearer' | 'admin'
    let agentsList = [];
    let currentChatName = '';
    let peekAgentName = '';
    let activeFocus = null;
    const detailCache = new Map(); // name -> { at, focus }

    let refreshTimer = 0;
    let mountRetryTimer = 0;
    let headerObserver = null;
    let paneObserver = null;
    let unsubStream = null;
    let groupEl = null;
    let refs = null;

    // Inline & Cockpit astrolabe state
    const reduceMotionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)') || null;
    let astroHours = 0;
    let astroFocusId = null;
    let astroHoverId = null;
    let astroCanvasEl = null;
    let astroStageEl = null;
    let astroResizeObs = null;
    let astroRaf = 0;
    let astroAnimTime = 0;
    let astroLastTs = 0;
    let astroHitNodes = [];
    let astroTickBtns = [];
    let astroAffectRowMap = new Map();
    let astroReasonEl = null;

    let cockpitOpen = false;
    let cockpitPlaying = false;
    let cockpitMaskEl = null;
    let cockpitCanvasEl = null;
    let cockpitStageEl = null;
    let cockpitResizeObs = null;
    let cockpitRaf = 0;
    let cockpitLastTs = 0;
    let cockpitHitNodes = [];
    let cockpitRefs = null;
    let cockpitKeyHandler = null;

    const astroBgStars = Array.from({ length: 64 }, (_, idx) => ({
        rx: hashSeed(`sx-${idx}`),
        ry: hashSeed(`sy-${idx}`),
        r: 0.55 + hashSeed(`sr-${idx}`) * 1.2,
        a: 0.16 + hashSeed(`sa-${idx}`) * 0.48,
        tw: 0.6 + hashSeed(`st-${idx}`) * 1.8,
    }));

    function resolveTargetName(list) {
        const names = new Set(list.map((a) => a.name));
        if (peekAgentName && names.has(peekAgentName)) return peekAgentName;
        if (currentChatName && names.has(currentChatName)) return currentChatName;
        return list[0]?.name || '';
    }

    function buildManagerUrl(agent, tab = 'mood') {
        if (!serverOrigin) return '';
        const params = new URLSearchParams();
        if (agent) params.set('agent', agent);
        if (tab) params.set('tab', tab);
        const qs = params.toString();
        return `${serverOrigin}/AdminPanel/time-grain-manager${qs ? `?${qs}` : ''}`;
    }

    function openExternalManager(agent, tab = 'mood') {
        const url = buildManagerUrl(agent, tab);
        if (!url) return;
        const api = window.chatAPI;
        if (typeof api?.browserOpenExternal === 'function') {
            Promise.resolve(api.browserOpenExternal(url)).catch(() => {
                window.open(url, '_blank', 'noopener');
            });
            return;
        }
        window.open(url, '_blank', 'noopener');
    }

    async function fetchWithLegacyFallback(primaryUrl, legacyUrl, options, timeoutMs) {
        const res = await fetchJsonWithTimeout(primaryUrl, options, timeoutMs);
        if (!res.ok && res.status === 404 && legacyUrl) {
            return fetchJsonWithTimeout(legacyUrl, options, timeoutMs);
        }
        return res;
    }

    async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 4500) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const resp = await fetch(url, {
                method: 'GET',
                headers,
                signal: ctrl.signal,
            });
            if (resp.status === 404 || resp.status === 401 || resp.status === 403) {
                return { ok: false, status: resp.status, data: null };
            }
            if (!resp.ok) {
                return { ok: false, status: resp.status, data: null };
            }
            const data = await resp.json();
            return { ok: true, status: resp.status, data };
        } catch {
            return { ok: false, status: 0, data: null };
        } finally {
            clearTimeout(timer);
        }
    }

    function syncOverviewMemberMood(focus) {
        if (!focus?.agentId || !focus.multimodal) return;
        const row = agentsList.find((a) => a.name === focus.agentId);
        if (row) {
            row.multimodal = { ...(row.multimodal || {}), ...focus.multimodal };
        }
    }

    function normalizeAdminFocus(det) {
        if (!det || typeof det !== 'object') return null;
        const now = Date.now();
        const rawList = Array.isArray(det.affects?.raw) ? det.affects.raw : [];
        const rawById = new Map(rawList.map((r) => [r.id, r]));
        const active = (Array.isArray(det.affects?.active) ? det.affects.active : []).map((a) => enrichAffect(a, rawById));
        const echo = (Array.isArray(det.affects?.echo) ? det.affects.echo : []).map((a) => enrichAffect(a, rawById));
        const astroSource = rawList.length > 0 ? rawList : [...active, ...echo];
        const astroItems = buildUnifiedAstroItems(astroSource, now, 6);
        const mm = normalizeMultimodal(det.multimodal, astroItems);
        const openThreads = Array.isArray(det.threads)
            ? det.threads.filter((t) => t.status === 'open')
            : [];
        const pills = Array.isArray(det.pills) ? det.pills : [];
        const milestones = Array.isArray(det.upcomingMilestones) ? det.upcomingMilestones : [];
        const works = Array.isArray(det.works) ? det.works.filter((w) => w.status !== 'withdrawn') : [];
        const leisureLogs = Array.isArray(det.leisureLogs) ? det.leisureLogs : [];
        const normalized = {
            agentId: det.agentId,
            paused: Boolean(det.meta?.paused),
            multimodal: mm,
            astroItems,
            affects: {
                active: active.slice(0, 8),
                echo: echo.slice(0, 6),
            },
            threads: openThreads.slice(0, 4),
            pills: pills.slice(0, 3),
            upcomingMilestones: milestones.slice(0, 2),
            latestLeisure: leisureLogs[0] || null,
            latestWork: works[0] || null,
        };
        syncOverviewMemberMood(normalized);
        return normalized;
    }

    function normalizeBearerFocus(f) {
        if (!f || typeof f !== 'object') return null;
        const now = Date.now();
        const active = (Array.isArray(f.affects?.active) ? f.affects.active : []).map((a) => enrichAffect(a, null));
        const echo = (Array.isArray(f.affects?.echo) ? f.affects.echo : []).map((a) => enrichAffect(a, null));
        const astroSource = Array.isArray(f.affects?.astrolabe) && f.affects.astrolabe.length > 0
            ? f.affects.astrolabe
            : [...active, ...echo];
        const astroItems = buildUnifiedAstroItems(astroSource, now, 6);
        const normalized = {
            ...f,
            astroItems,
            affects: { active: active.slice(0, 8), echo: echo.slice(0, 6) },
            multimodal: normalizeMultimodal(f.multimodal, astroItems),
        };
        syncOverviewMemberMood(normalized);
        return normalized;
    }

    async function loadCredentials() {
        const api = window.chatAPI;
        let origin = '';
        let apiKey = '';
        try {
            const settings = await api?.loadSettings?.();
            origin = normalizeOrigin(settings?.vcpServerUrl);
            apiKey = typeof settings?.vcpApiKey === 'string' ? settings.vcpApiKey.trim() : '';
        } catch {
            // ignore
        }
        return { origin, apiKey };
    }

    async function loadForumAuth() {
        try {
            const cfg = await window.chatAPI?.loadForumConfig?.();
            const user = typeof cfg?.username === 'string' ? cfg.username : '';
            const pass = typeof cfg?.password === 'string' ? cfg.password : '';
            if (user && pass) return encodeBasicAuth(user, pass);
        } catch {
            // ignore
        }
        return '';
    }

    async function refreshData({ force = false, onlyTarget = '' } = {}) {
        if (disposed || loading) return;
        const { origin, apiKey } = await loadCredentials();
        if (!origin) {
            hideCard();
            return;
        }
        serverOrigin = origin;

        const targetHint = onlyTarget || resolveTargetName(agentsList) || currentChatName;
        if (!force && targetHint && detailCache.has(targetHint)) {
            const cached = detailCache.get(targetHint);
            if (Date.now() - cached.at < DETAIL_TTL_MS && agentsList.length > 0) {
                activeFocus = cached.focus;
                renderCard();
                return;
            }
        }

        loading = true;
        setSpinning(true);
        try {
            // Path A: Zero-config Bearer vcpApiKey route on /v1/agentsoul/status
            if (apiKey && preferredPath !== 'admin') {
                const qs = targetHint ? `?agent=${encodeURIComponent(targetHint)}` : '';
                const res = await fetchWithLegacyFallback(`${origin}/v1/timegrain/status${qs}`, `${origin}/v1/agentsoul/status${qs}`, {
                    Authorization: `Bearer ${apiKey}`,
                });
                if (res.ok && res.data?.status === 'success' && Array.isArray(res.data.agents)) {
                    preferredPath = 'bearer';
                    agentsList = res.data.agents;
                    const resolved = resolveTargetName(agentsList);
                    let rawFocus = null;
                    if (res.data.focus && (!resolved || res.data.focus.agentId === resolved)) {
                        rawFocus = res.data.focus;
                    } else if (resolved) {
                        const second = await fetchWithLegacyFallback(
                            `${origin}/v1/timegrain/status?agent=${encodeURIComponent(resolved)}`,
                            `${origin}/v1/agentsoul/status?agent=${encodeURIComponent(resolved)}`,
                            { Authorization: `Bearer ${apiKey}` },
                        );
                        if (second.ok && second.data?.focus) {
                            rawFocus = second.data.focus;
                        }
                    } else {
                        activeFocus = null;
                    }

                    if (rawFocus) {
                        let f = null;
                        // Pre-restart compatibility: if running backend lacks `astrolabe`,
                        // pull the full raw affect list from admin endpoint when Basic Auth is available.
                        const lacksAstro = !Array.isArray(rawFocus.affects?.astrolabe);
                        if (lacksAstro) {
                            const basic = await loadForumAuth();
                            if (basic) {
                                const detRes = await fetchWithLegacyFallback(
                                    `${origin}/admin_api/time-grain/agent/${encodeURIComponent(rawFocus.agentId)}`,
                                    `${origin}/admin_api/agent-soul-v8/agent/${encodeURIComponent(rawFocus.agentId)}`,
                                    { Authorization: basic },
                                );
                                if (detRes.ok && detRes.data?.status === 'success') {
                                    f = normalizeAdminFocus(detRes.data);
                                }
                            }
                        }
                        if (!f) f = normalizeBearerFocus(rawFocus);
                        if (f) {
                            activeFocus = f;
                            detailCache.set(f.agentId, { at: Date.now(), focus: f });
                        }
                    }
                    lastFetchAt = Date.now();
                    renderCard();
                    return;
                }
                if (res.status === 404) {
                    preferredPath = 'admin';
                }
            }

            // Path B: Seamless fallback to /admin_api/agent-soul-v8/* using saved Basic Auth
            const basic = await loadForumAuth();
            if (!basic) {
                hideCard();
                return;
            }
            const ovRes = await fetchWithLegacyFallback(
                `${origin}/admin_api/time-grain/overview`,
                `${origin}/admin_api/agent-soul-v8/overview`,
                { Authorization: basic },
            );
            if (!ovRes.ok || ovRes.data?.status !== 'success' || !Array.isArray(ovRes.data.agents)) {
                hideCard();
                return;
            }
            agentsList = ovRes.data.agents;
            const resolved = resolveTargetName(agentsList);
            if (!resolved) {
                activeFocus = null;
                hideCard();
                return;
            }
            const detRes = await fetchWithLegacyFallback(
                `${origin}/admin_api/time-grain/agent/${encodeURIComponent(resolved)}`,
                `${origin}/admin_api/agent-soul-v8/agent/${encodeURIComponent(resolved)}`,
                { Authorization: basic },
            );
            if (detRes.ok && detRes.data?.status === 'success') {
                const f = normalizeAdminFocus(detRes.data);
                if (f) {
                    activeFocus = f;
                    detailCache.set(f.agentId, { at: Date.now(), focus: f });
                }
            }
            lastFetchAt = Date.now();
            renderCard();
        } finally {
            loading = false;
            setSpinning(false);
        }
    }

    function setSpinning(on) {
        refs?.refreshBtn?.classList.toggle('is-spinning', Boolean(on));
    }

    function hideCard() {
        if (groupEl) groupEl.hidden = true;
    }

    function buildDom() {
        const group = el('div', 'side-pane-launcher-group vcp-timegrain-side-group');
        group.hidden = true;
        group.setAttribute('data-launcher-group', 'timegrain');

        const header = el('div', 'side-pane-launcher-group-header');
        const headLeft = el('div', 'vcp-as-head-left');
        const title = el('h3', 'side-pane-launcher-group-title', '岁月有痕');
        const targetTag = el('span', 'vcp-as-target-tag');
        targetTag.addEventListener('click', (e) => {
            if (!peekAgentName) return;
            e.stopPropagation();
            peekAgentName = '';
            void refreshData({ force: false });
        });
        headLeft.append(title, targetTag);

        const actions = el('div', 'vcp-as-head-actions');
        const refreshBtn = el('button', 'vcp-as-icon-btn');
        refreshBtn.type = 'button';
        refreshBtn.title = '刷新心境状态';
        refreshBtn.setAttribute('aria-label', '刷新心境状态');
        refreshBtn.appendChild(svgIcon([
            { d: 'M21 12a9 9 0 1 1-2.64-6.36' },
            { d: 'M21 3v6h-6' },
        ]));
        refreshBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            void refreshData({ force: true });
        });

        const openBtn = el('button', 'vcp-as-icon-btn');
        openBtn.type = 'button';
        openBtn.title = '打开 TimeGrain 管理端';
        openBtn.setAttribute('aria-label', '打开 TimeGrain 管理端');
        openBtn.appendChild(svgIcon([
            { d: 'M7 17 17 7' },
            { d: 'M7 7h10v10' },
        ]));
        openBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openExternalManager(activeFocus?.agentId || resolveTargetName(agentsList), 'mood');
        });

        actions.append(refreshBtn, openBtn);
        header.append(headLeft, actions);

        const card = el('div', 'vcp-as-card');
        card.setAttribute('data-tone', 'neutral');

        // Summary trigger (top row + whisper line)
        const summaryBtn = el('div', 'vcp-as-summary-btn');
        summaryBtn.setAttribute('role', 'button');
        summaryBtn.setAttribute('tabindex', '0');
        summaryBtn.setAttribute('aria-expanded', String(expanded));
        const toggleDrawer = () => {
            expanded = !expanded;
            saveExpandedPref(expanded);
            card.classList.toggle('is-expanded', expanded);
            summaryBtn.setAttribute('aria-expanded', String(expanded));
            syncAstroLoop();
        };
        summaryBtn.addEventListener('click', toggleDrawer);
        summaryBtn.addEventListener('keydown', (e) => {
            if (e.target !== summaryBtn) return;
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleDrawer();
            }
        });

        const heroRow = el('div', 'vcp-as-hero-row');
        const orb = el('div', 'vcp-as-orb');
        orb.setAttribute('role', 'button');
        orb.setAttribute('tabindex', '0');
        orb.setAttribute('aria-label', '展开全息心域星盘座舱');
        orb.title = '点击展开全息心域星盘座舱';
        orb.append(el('span', 'vcp-as-orb-ring'), el('span', 'vcp-as-orb-core'));
        orb.addEventListener('click', (e) => {
            e.stopPropagation();
            openCockpitModal();
        });
        orb.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                openCockpitModal();
            }
        });

        const heroBody = el('div', 'vcp-as-hero-body');
        const moodLine = el('div', 'vcp-as-mood-line');
        const moodTitle = el('span', 'vcp-as-mood-title', '读取中…');
        const quadChip = el('span', 'vcp-as-quad-chip', '静稳');
        moodLine.append(moodTitle, quadChip);

        const vaRow = el('div', 'vcp-as-va-row');
        const valItem = el('div', 'vcp-as-va-item');
        const valTrack = el('div', 'vcp-as-va-track');
        const valFill = el('div', 'vcp-as-va-fill is-valence');
        const valNum = el('span', 'vcp-as-va-num', '+0.00');
        valTrack.appendChild(valFill);
        valItem.append(el('span', 'vcp-as-va-lbl', '暖'), valTrack, valNum);

        const aroItem = el('div', 'vcp-as-va-item');
        const aroTrack = el('div', 'vcp-as-va-track');
        const aroFill = el('div', 'vcp-as-va-fill is-arousal');
        const aroNum = el('span', 'vcp-as-va-num', '0.30');
        aroTrack.appendChild(aroFill);
        aroItem.append(el('span', 'vcp-as-va-lbl', '起'), aroTrack, aroNum);

        vaRow.append(valItem, aroItem);
        heroBody.append(moodLine, vaRow);

        const rightMeta = el('div', 'vcp-as-right-meta');
        const miniBadges = el('div', 'vcp-as-mini-badges');
        const chevron = svgIcon([{ d: 'm6 9 6 6 6-6' }]);
        chevron.classList.add('vcp-as-chevron');
        rightMeta.append(miniBadges, chevron);

        heroRow.append(orb, heroBody, rightMeta);

        const whisper = el('p', 'vcp-as-whisper');
        summaryBtn.append(heroRow, whisper);

        // Expandable accordion drawer
        const drawerOuter = el('div', 'vcp-as-drawer-outer');
        const drawerInner = el('div', 'vcp-as-drawer-inner');
        const drawerContent = el('div', 'vcp-as-drawer-content');
        drawerInner.appendChild(drawerContent);
        drawerOuter.appendChild(drawerInner);

        // Family pulse strip
        const familyStrip = el('div', 'vcp-as-family-strip');

        card.append(summaryBtn, drawerOuter, familyStrip);
        card.classList.toggle('is-expanded', expanded);
        group.append(header, card);

        refs = {
            targetTag,
            refreshBtn,
            openBtn,
            card,
            summaryBtn,
            moodTitle,
            quadChip,
            valFill,
            valNum,
            aroFill,
            aroNum,
            miniBadges,
            whisper,
            drawerContent,
            familyStrip,
        };
        return group;
    }

    function getAstroAffects() {
        if (!activeFocus) return [];
        if (Array.isArray(activeFocus.astroItems)) return activeFocus.astroItems;
        return buildUnifiedAstroItems(
            [...(activeFocus.affects?.active || []), ...(activeFocus.affects?.echo || [])],
            Date.now(),
            6,
        );
    }

    function stopAstroLoop() {
        if (astroRaf) {
            cancelAnimationFrame(astroRaf);
            astroRaf = 0;
        }
        astroLastTs = 0;
    }

    function resizeCanvasToStage(canvasEl, stageEl, minW = 180, minH = 160) {
        if (!canvasEl || !stageEl) return;
        const rect = stageEl.getBoundingClientRect();
        const w = Math.max(minW, Math.floor(rect.width));
        const h = Math.max(minH, Math.floor(rect.height));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const tw = Math.floor(w * dpr);
        const th = Math.floor(h * dpr);
        if (canvasEl.width !== tw || canvasEl.height !== th) {
            canvasEl.width = tw;
            canvasEl.height = th;
        }
    }

    function resizeAstroCanvas() {
        resizeCanvasToStage(astroCanvasEl, astroStageEl, 180, 220);
    }

    function syncAstroSelectionUi() {
        const items = getAstroAffects();
        if (items.length === 0) return;
        const focusId = astroHoverId || astroFocusId || items[0].id;
        const focused = items.find((a) => a.id === focusId) || items[0];
        const color = affectColor(focused);

        for (const btn of astroTickBtns) {
            const hVal = Number(btn.dataset.astroHour);
            btn.classList.toggle('is-active', Math.abs(astroHours - hVal) < 0.25);
        }
        for (const [id, parts] of astroAffectRowMap.entries()) {
            const item = items.find((x) => x.id === id);
            if (!item) continue;
            const pct = Math.max(0, Math.min(100, Math.round(astroValAt(item, astroHours) * 100)));
            parts.row.classList.toggle('is-focused', id === focused.id);
            parts.fill.style.width = `${Math.max(item.intensity > 0 ? 3 : 0, pct)}%`;
            parts.pct.textContent = `${pct}%`;
        }
        if (astroReasonEl) {
            const pct = Math.round(astroValAt(focused, astroHours) * 100);
            const hlText = `t½ ${focused.halfLifeHours}h`;
            astroReasonEl.style.setProperty('--focus-tone', color);
            astroReasonEl.textContent = focused.reason
                ? `${focused.moodLabel} ${pct}%（${hlText}）· ${focused.reason}`
                : `${focused.moodLabel} ${pct}%（${hlText}）`;
        }
    }

    function computeAstroTelemetry(items, hrs) {
        let sumW = 0;
        let sumV = 0;
        let sumA = 0;
        let inv = 1;
        let activeCount = 0;
        let echoCount = 0;
        for (const a of items) {
            const wt = astroValAt(a, hrs);
            if (wt >= 0.30) activeCount += 1;
            else if (wt >= 0.10) echoCount += 1;
            sumW += wt;
            sumV += a.valence * wt;
            sumA += a.arousal * wt;
            inv *= 1 - wt;
        }
        const vAvg = sumW > 0.001 ? sumV / sumW : 0;
        const aAvg = sumW > 0.001 ? sumA / sumW : 0.3;
        return { vAvg, aAvg, energy: 1 - inv, activeCount, echoCount };
    }

    function paintAstrolabeCanvas(canvasEl, stageEl, mode) {
        if (!canvasEl || !stageEl) return [];
        const items = getAstroAffects();
        const ctx = canvasEl.getContext('2d');
        if (!ctx) return [];

        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const w = canvasEl.width / dpr;
        const h = canvasEl.height / dpr;
        if (w < 60 || h < 60) return [];

        const isCockpit = mode === 'cockpit';
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        const hrs = astroHours;
        const tRot = reduceMotionQuery?.matches ? 0 : astroAnimTime;
        const cx = w * 0.5;
        const cy = isCockpit ? h * 0.51 : h * 0.52;
        const maxR = isCockpit
            ? Math.max(96, Math.min(w * 0.24, h * 0.39))
            : Math.max(88, Math.min(w, h) * 0.44);
        const rInnerCore = maxR * 0.23;
        const r70 = maxR * 0.43;
        const rEcho = maxR * 0.70;
        const rFade = maxR * 0.90;

        // Deep cosmos nebula backdrop
        const bg = ctx.createRadialGradient(cx, cy, 4, cx, cy, Math.max(w, h) * 0.75);
        bg.addColorStop(0, 'rgba(30, 58, 138, 0.30)');
        bg.addColorStop(0.55, 'rgba(8, 14, 30, 0.88)');
        bg.addColorStop(1, '#050811');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);

        // Twinkling starfield
        const starCount = isCockpit ? astroBgStars.length : 38;
        for (let i = 0; i < starCount; i++) {
            const s = astroBgStars[i];
            const twinkle = 0.65 + 0.35 * Math.sin(tRot * s.tw + s.rx * 12);
            ctx.fillStyle = `rgba(226, 232, 240, ${(s.a * twinkle).toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(s.rx * w, s.ry * h, s.r, 0, Math.PI * 2);
            ctx.fill();
        }

        // 4-quadrant axes
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.16)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx - rFade, cy);
        ctx.lineTo(cx + rFade, cy);
        ctx.moveTo(cx, cy - rFade);
        ctx.lineTo(cx, cy + rFade);
        ctx.stroke();

        // Outer compass arc ticks in cockpit
        if (isCockpit) {
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.24)';
            ctx.lineWidth = 1.2;
            for (let i = 0; i < 4; i++) {
                const a0 = i * Math.PI * 0.5 + 0.22;
                ctx.beginPath();
                ctx.arc(cx, cy, rFade + 9, a0, a0 + 0.55);
                ctx.stroke();
            }
        }

        // Subtle 70% active guide ring
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, r70, 0, Math.PI * 2);
        ctx.stroke();

        // Outer 10% horizon ring
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.26)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, rFade, 0, Math.PI * 2);
        ctx.stroke();

        // 30% echo dashed ring
        ctx.save();
        ctx.setLineDash([3.5, 4]);
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
        ctx.beginPath();
        ctx.arc(cx, cy, rEcho, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();

        // Quadrant watermarks
        ctx.font = isCockpit ? '11px sans-serif' : '10px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(186, 230, 253, 0.36)';
        ctx.fillText(isCockpit ? '欢喜 · 激荡' : '欢喜', cx + maxR * 0.46, cy - maxR * 0.40);
        ctx.fillText(isCockpit ? '温润 · 安宁' : '温润', cx + maxR * 0.46, cy + maxR * 0.47);
        ctx.fillText(isCockpit ? '紧绷 · 焦灼' : '紧绷', cx - maxR * 0.46, cy - maxR * 0.40);
        ctx.fillText(isCockpit ? '低回 · 牵挂' : '低回', cx - maxR * 0.46, cy + maxR * 0.47);

        if (isCockpit) {
            ctx.font = '10px sans-serif';
            ctx.fillStyle = 'rgba(251, 191, 36, 0.55)';
            ctx.fillText('30% 余韵界', cx, cy + rEcho - 5);
            ctx.fillStyle = 'rgba(148, 163, 184, 0.5)';
            ctx.fillText('10% 视界', cx, cy + rFade - 5);
        }

        if (items.length === 0) {
            ctx.font = '13px sans-serif';
            ctx.fillStyle = 'rgba(148, 163, 184, 0.78)';
            ctx.textAlign = 'center';
            ctx.fillText('此刻心境平和，暂无星点', cx, cy + 4);
            return [];
        }

        const focusId = astroHoverId || astroFocusId || items[0].id;
        const posAt = (a, t) => {
            const val = astroValAt(a, t);
            const norm = Math.max(0.02, Math.min(1, val));
            const r = rInnerCore + (1 - norm) * (rFade - rInnerCore);
            const ang = a.angle + (1 - norm) * 0.42;
            return { x: cx + Math.cos(ang) * r, y: cy + Math.sin(ang) * r, r, ang, val };
        };
        const nodes = items.map((a, idx) => {
            const p = posAt(a, hrs);
            const breatheAng = p.ang + Math.sin(tRot * 0.32 + idx * 1.4) * 0.012;
            return {
                item: a,
                val: p.val,
                r: p.r,
                ang: p.ang,
                color: affectColor(a),
                x: cx + Math.cos(breatheAng) * p.r,
                y: cy + Math.sin(breatheAng) * p.r,
            };
        });

        // Future dashed spiral decay trajectories
        for (const n of nodes) {
            const isFocus = n.item.id === focusId;
            if (!isCockpit && !isFocus) continue;
            const hl = Math.max(0.5, Number(n.item.halfLifeHours ?? n.item.halfLifeH) || 6);
            const init = Number(n.item.initAtNow ?? n.item.intensity) || 0;
            const toFade = init > 0.10 ? hl * Math.log2(init / 0.10) : 0;
            const endT = Math.min(30, Math.max(24, toFade));
            ctx.save();
            ctx.setLineDash([2.5, 4]);
            ctx.strokeStyle = hexRgba(n.color, isFocus ? 0.44 : 0.18);
            ctx.lineWidth = isFocus ? 1.35 : 0.9;
            ctx.beginPath();
            for (let s = 0; s <= 20; s++) {
                const pt = posAt(n.item, hrs + ((endT - hrs) * s) / 20);
                if (s === 0) ctx.moveTo(pt.x, pt.y);
                else ctx.lineTo(pt.x, pt.y);
            }
            ctx.stroke();
            ctx.restore();
        }

        // Active curved tethers to Soul Core (cockpit)
        if (isCockpit) {
            for (const n of nodes) {
                if (n.val < 0.30) continue;
                const isFocus = n.item.id === focusId;
                const midAng = n.ang - 0.18;
                const midR = n.r * 0.54;
                const cpx = cx + Math.cos(midAng) * midR;
                const cpy = cy + Math.sin(midAng) * midR;
                ctx.strokeStyle = hexRgba(n.color, isFocus ? 0.62 : 0.28);
                ctx.lineWidth = isFocus ? 1.45 : 0.95;
                ctx.beginPath();
                ctx.moveTo(n.x, n.y);
                ctx.quadraticCurveTo(cpx, cpy, cx, cy);
                ctx.stroke();
            }
        }

        // Constellation edges
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.20)';
        ctx.lineWidth = 0.9;
        ctx.beginPath();
        for (let i = 0; i < nodes.length - 1; i++) {
            if (nodes[i].val < 0.08 || nodes[i + 1].val < 0.08) continue;
            ctx.moveTo(nodes[i].x, nodes[i].y);
            ctx.lineTo(nodes[i + 1].x, nodes[i + 1].y);
        }
        ctx.stroke();

        const sorted = [...nodes].sort((a, b) => b.val - a.val);
        const leadColor = sorted[0]?.color || '#f59e0b';
        const tel = computeAstroTelemetry(items, hrs);

        // Centroid calculation + 24h drift curve
        const centroidAt = (t) => {
            const c = computeAstroTelemetry(items, t);
            if (c.energy < 0.01) return { x: cx, y: cy, energy: 0 };
            const dx = c.vAvg * c.energy * rEcho * 0.80;
            const dy = -(c.aAvg - 0.45) * 1.5 * c.energy * rEcho * 0.80;
            const d = Math.hypot(dx, dy);
            const lim = rFade * 0.82;
            const k = d > lim ? lim / d : 1;
            return { x: cx + dx * k, y: cy + dy * k, energy: c.energy };
        };

        const cNow = centroidAt(hrs);
        if (cNow.energy >= 0.06) {
            ctx.save();
            ctx.setLineDash([2.5, 3.5]);
            ctx.strokeStyle = 'rgba(186, 230, 253, 0.36)';
            ctx.lineWidth = 1.15;
            ctx.beginPath();
            for (let s = 0; s <= 20; s++) {
                const pt = centroidAt(hrs + ((24 - hrs) * s) / 20);
                if (s === 0) ctx.moveTo(pt.x, pt.y);
                else ctx.lineTo(pt.x, pt.y);
            }
            ctx.stroke();
            ctx.restore();
        }

        // Solar-Corona Singularity Core
        const pulse = 1 + 0.1 * Math.sin(tRot * 2.2);
        const glowR = isCockpit ? 32 : 24;
        const cg = ctx.createRadialGradient(cx, cy, 1.5, cx, cy, glowR * pulse);
        cg.addColorStop(0, 'rgba(255,255,255,0.96)');
        cg.addColorStop(0.26, hexRgba(leadColor, 0.82));
        cg.addColorStop(0.60, hexRgba(leadColor, 0.16));
        cg.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = cg;
        ctx.beginPath();
        ctx.arc(cx, cy, glowR * pulse, 0, Math.PI * 2);
        ctx.fill();

        if (isCockpit && !reduceMotionQuery?.matches) {
            const rp = (tRot * 0.42) % 1;
            ctx.strokeStyle = hexRgba(leadColor, (1 - rp) * 0.38);
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.arc(cx, cy, 9 + rp * 26, 0, Math.PI * 2);
            ctx.stroke();
        }

        const rings = isCockpit
            ? [
                { r: 12, speed: 0.92, span: 1.75, color: 'rgba(255,255,255,0.82)', pearl: '#fff' },
                { r: 17.5, speed: -0.62, span: 1.45, color: hexRgba(leadColor, 0.82), pearl: leadColor },
                { r: 23, speed: 0.36, span: 1.15, color: 'rgba(125,211,252,0.56)', pearl: '#bae6fd' },
            ]
            : [
                { r: 10, speed: 0.9, span: 1.7, color: 'rgba(255,255,255,0.80)', pearl: '#fff' },
                { r: 15, speed: -0.6, span: 1.4, color: hexRgba(leadColor, 0.80), pearl: leadColor },
            ];
        for (const ring of rings) {
            ctx.save();
            ctx.translate(cx, cy);
            ctx.strokeStyle = ring.color;
            ctx.lineWidth = isCockpit ? 1.4 : 1.25;
            ctx.lineCap = 'round';
            const b = tRot * ring.speed;
            for (let k = 0; k < 2; k++) {
                const start = b + k * Math.PI;
                const end = start + ring.span;
                ctx.beginPath();
                ctx.arc(0, 0, ring.r, start, end);
                ctx.stroke();
                if (isCockpit) {
                    ctx.fillStyle = ring.pearl;
                    ctx.beginPath();
                    ctx.arc(Math.cos(end) * ring.r, Math.sin(end) * ring.r, 1.7, 0, Math.PI * 2);
                    ctx.fill();
                }
            }
            ctx.restore();
        }
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(cx, cy, isCockpit ? 4.2 : 3.4, 0, Math.PI * 2);
        ctx.fill();

        // Centroid diamond reticle
        if (cNow.energy >= 0.06) {
            ctx.save();
            ctx.translate(cNow.x, cNow.y);
            ctx.fillStyle = '#fef08a';
            ctx.shadowColor = '#38bdf8';
            ctx.shadowBlur = 8;
            const dSz = isCockpit ? 4.4 : 3.6;
            ctx.beginPath();
            ctx.moveTo(0, -dSz);
            ctx.lineTo(dSz, 0);
            ctx.lineTo(0, dSz);
            ctx.lineTo(-dSz, 0);
            ctx.closePath();
            ctx.fill();
            ctx.shadowBlur = 0;
            if (isCockpit && cNow.energy >= 0.08) {
                ctx.font = '10px sans-serif';
                ctx.textAlign = 'center';
                ctx.fillStyle = 'rgba(254, 240, 138, 0.88)';
                ctx.fillText('心境重心', 0, cNow.y > cy + rEcho * 0.3 ? -12 : 16);
            }
            ctx.restore();
        }

        // Draw stars & collect hits
        const hits = [];
        for (const n of nodes) {
            const isFocus = n.item.id === focusId;
            const alpha = n.val >= 0.30 ? 1 : n.val >= 0.10 ? 0.72 : 0.34;
            const rad = isFocus ? (isCockpit ? 6.2 : 5.4) : (n.val >= 0.30 ? (isCockpit ? 4.5 : 4.0) : 3.0);

            if (isFocus) {
                ctx.strokeStyle = hexRgba(n.color, 0.62);
                ctx.lineWidth = 1.2;
                ctx.beginPath();
                ctx.arc(n.x, n.y, rad + 5, 0, Math.PI * 2);
                ctx.stroke();
            }

            const g = ctx.createRadialGradient(n.x, n.y, 0.5, n.x, n.y, rad * 3.1);
            g.addColorStop(0, hexRgba(n.color, 0.86 * alpha));
            g.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = g;
            ctx.beginPath();
            ctx.arc(n.x, n.y, rad * 3.1, 0, Math.PI * 2);
            ctx.fill();

            ctx.fillStyle = n.color;
            ctx.globalAlpha = alpha;
            ctx.beginPath();
            ctx.arc(n.x, n.y, rad, 0, Math.PI * 2);
            ctx.fill();
            ctx.globalAlpha = 1;

            if (isFocus) {
                ctx.fillStyle = '#ffffff';
                ctx.beginPath();
                ctx.arc(n.x, n.y, isCockpit ? 2.2 : 1.9, 0, Math.PI * 2);
                ctx.fill();
            }

            hits.push({ id: n.item.id, x: n.x, y: n.y, r: Math.max(14, rad + 9) });
        }

        // Labels: cockpit uses wide collision-spaced leader-line callouts; inline uses crisp focused badge
        if (isCockpit && w >= 520) {
            const sideSpace = cx - rFade - 28;
            if (sideSpace >= 100) {
                const tagW = Math.min(200, Math.max(118, sideSpace - 14));
                const tagH = 24;
                const minGap = 32;
                const maxChars = Math.max(6, Math.floor((tagW - 54) / 11));
                const layoutSide = (sideNodes, isRight) => {
                    const placed = sideNodes.slice().sort((a, b) => a.y - b.y).map((n) => ({ n, ly: Math.max(46, Math.min(h - 32, n.y)) }));
                    for (let i = 1; i < placed.length; i++) {
                        if (placed[i].ly - placed[i - 1].ly < minGap) placed[i].ly = placed[i - 1].ly + minGap;
                    }
                    const overflow = placed.length > 0 ? placed[placed.length - 1].ly - (h - 26) : 0;
                    if (overflow > 0) {
                        for (const p of placed) p.ly = Math.max(44, p.ly - overflow);
                    }
                    for (const { n, ly } of placed) {
                        const isFocus = n.item.id === focusId;
                        const tx = isRight ? Math.min(w - tagW - 14, cx + rFade + 22) : Math.max(14, cx - rFade - 22 - tagW);
                        const ty = ly - tagH / 2;
                        const elbowX = isRight ? tx - 10 : tx + tagW + 10;

                        ctx.strokeStyle = hexRgba(n.color, isFocus ? 0.85 : 0.36);
                        ctx.lineWidth = isFocus ? 1.3 : 1;
                        ctx.beginPath();
                        ctx.moveTo(n.x, n.y);
                        ctx.lineTo(elbowX, ly);
                        ctx.lineTo(isRight ? tx : tx + tagW, ly);
                        ctx.stroke();

                        ctx.fillStyle = isFocus ? 'rgba(15, 23, 42, 0.94)' : 'rgba(9, 14, 28, 0.80)';
                        ctx.strokeStyle = hexRgba(n.color, isFocus ? 0.92 : 0.38);
                        ctx.lineWidth = isFocus ? 1.3 : 1;
                        ctx.beginPath();
                        if (typeof ctx.roundRect === 'function') ctx.roundRect(tx, ty, tagW, tagH, 7);
                        else ctx.rect(tx, ty, tagW, tagH);
                        ctx.fill();
                        ctx.stroke();

                        const short = n.item.moodLabel.length > maxChars ? `${n.item.moodLabel.slice(0, maxChars)}…` : n.item.moodLabel;
                        ctx.font = '11px sans-serif';
                        ctx.textAlign = 'left';
                        ctx.fillStyle = '#f1f5f9';
                        ctx.fillText(short, tx + 9, ly + 4);
                        ctx.font = '11px monospace';
                        ctx.textAlign = 'right';
                        ctx.fillStyle = n.color;
                        ctx.fillText(`${Math.round(n.val * 100)}%`, tx + tagW - 9, ly + 4);
                    }
                };
                layoutSide(nodes.filter((n) => n.x < cx), false);
                layoutSide(nodes.filter((n) => n.x >= cx), true);
            }
        } else {
            const focusedNode = nodes.find((n) => n.item.id === focusId) || nodes[0];
            if (focusedNode) {
                const short = focusedNode.item.moodLabel.length > 9
                    ? `${focusedNode.item.moodLabel.slice(0, 9)}…`
                    : focusedNode.item.moodLabel;
                const labelText = `${short} ${Math.round(focusedNode.val * 100)}%`;
                ctx.font = '10.5px sans-serif';
                const tw = ctx.measureText(labelText).width + 12;
                const lx = Math.max(8, Math.min(w - tw - 8, focusedNode.x > cx ? focusedNode.x - tw - 10 : focusedNode.x + 10));
                const ly = Math.max(22, Math.min(h - 24, focusedNode.y - 9));
                ctx.fillStyle = 'rgba(9, 14, 28, 0.90)';
                ctx.strokeStyle = hexRgba(focusedNode.color, 0.82);
                ctx.lineWidth = 1;
                ctx.beginPath();
                if (typeof ctx.roundRect === 'function') ctx.roundRect(lx, ly, tw, 18, 6);
                else ctx.rect(lx, ly, tw, 18);
                ctx.fill();
                ctx.stroke();
                ctx.fillStyle = '#f8fafc';
                ctx.textAlign = 'left';
                ctx.fillText(labelText, lx + 6, ly + 12.5);
            }
        }

        // Corner brackets & telemetry HUD
        const m = isCockpit ? 10 : 7;
        const len = isCockpit ? 13 : 9;
        ctx.strokeStyle = 'rgba(245, 196, 105, 0.54)';
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.moveTo(m, m + len); ctx.lineTo(m, m); ctx.lineTo(m + len, m);
        ctx.moveTo(w - m - len, m); ctx.lineTo(w - m, m); ctx.lineTo(w - m, m + len);
        ctx.moveTo(m, h - m - len); ctx.lineTo(m, h - m); ctx.lineTo(m + len, h - m);
        ctx.moveTo(w - m - len, h - m); ctx.lineTo(w - m, h - m); ctx.lineTo(w - m, h - m - len);
        ctx.stroke();

        ctx.font = isCockpit ? '11px monospace' : '10px monospace';
        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(251, 191, 36, 0.90)';
        ctx.fillText(isCockpit ? `TG-1.0 // T+${hrs.toFixed(1)}H` : `T+${hrs.toFixed(0)}H`, isCockpit ? 18 : 14, isCockpit ? 24 : 18);
        ctx.textAlign = 'right';
        ctx.fillStyle = 'rgba(186, 230, 253, 0.86)';
        const vStr = `${tel.vAvg >= 0 ? '+' : ''}${tel.vAvg.toFixed(2)}`;
        ctx.fillText(
            isCockpit ? `暖意 ${vStr} · 起伏 ${tel.aAvg.toFixed(2)} · 燃${tel.activeCount} 余${tel.echoCount}` : `燃${tel.activeCount} 余${tel.echoCount}`,
            w - (isCockpit ? 18 : 14),
            isCockpit ? 24 : 18,
        );

        return hits;
    }

    function drawAstroFrame() {
        if (!astroCanvasEl || !astroStageEl) return;
        astroHitNodes = paintAstrolabeCanvas(astroCanvasEl, astroStageEl, 'inline');
    }

    function drawCockpitFrame() {
        if (!cockpitCanvasEl || !cockpitStageEl) return;
        cockpitHitNodes = paintAstrolabeCanvas(cockpitCanvasEl, cockpitStageEl, 'cockpit');
    }

    function astroStep(ts) {
        if (disposed || !expanded || !astroCanvasEl || groupEl?.hidden || !isSidePaneShown() || document.hidden || cockpitOpen) {
            stopAstroLoop();
            return;
        }
        if (!astroLastTs) astroLastTs = ts;
        const dt = Math.min(0.05, (ts - astroLastTs) / 1000);
        astroLastTs = ts;
        astroAnimTime += dt;
        drawAstroFrame();
        astroRaf = requestAnimationFrame(astroStep);
    }

    function syncAstroLoop() {
        const items = getAstroAffects();
        const shouldDraw = !disposed && expanded && !groupEl?.hidden && items.length > 0 && Boolean(astroCanvasEl);
        if (!shouldDraw) {
            stopAstroLoop();
            return;
        }
        resizeAstroCanvas();
        drawAstroFrame();
        if (reduceMotionQuery?.matches || !isSidePaneShown() || document.hidden || cockpitOpen) {
            stopAstroLoop();
            return;
        }
        if (!astroRaf) {
            astroRaf = requestAnimationFrame(astroStep);
        }
    }

    function stopCockpitLoop() {
        if (cockpitRaf) {
            cancelAnimationFrame(cockpitRaf);
            cockpitRaf = 0;
        }
        cockpitLastTs = 0;
    }

    function cockpitStep(ts) {
        if (disposed || !cockpitOpen || !cockpitCanvasEl || document.hidden) {
            stopCockpitLoop();
            return;
        }
        if (!cockpitLastTs) cockpitLastTs = ts;
        const dt = Math.min(0.05, (ts - cockpitLastTs) / 1000);
        cockpitLastTs = ts;
        astroAnimTime += dt;
        if (cockpitPlaying) {
            astroHours = astroHours + dt * 2.4;
            if (astroHours > 24) astroHours = 0;
            renderCockpitHud();
            syncAstroSelectionUi();
        }
        drawCockpitFrame();
        cockpitRaf = requestAnimationFrame(cockpitStep);
    }

    function syncCockpitLoop() {
        if (disposed || !cockpitOpen || !cockpitCanvasEl) {
            stopCockpitLoop();
            return;
        }
        resizeCanvasToStage(cockpitCanvasEl, cockpitStageEl, 300, 300);
        drawCockpitFrame();
        if (reduceMotionQuery?.matches && !cockpitPlaying) {
            stopCockpitLoop();
            return;
        }
        if (!cockpitRaf) {
            cockpitRaf = requestAnimationFrame(cockpitStep);
        }
    }

    function renderCockpitHud() {
        if (!cockpitOpen || !cockpitRefs) return;
        const items = getAstroAffects();
        const agentId = activeFocus?.agentId || resolveTargetName(agentsList);

        // Topbar members
        cockpitRefs.membersWrap.replaceChildren();
        for (const m of agentsList) {
            const btn = el('button', 'vcp-as-cockpit-member');
            btn.type = 'button';
            const tone = TONE_COLORS[m.multimodal?.warmthHint] || TONE_COLORS.neutral;
            btn.style.setProperty('--m-tone', tone);
            btn.classList.toggle('is-active', m.name === agentId);
            const dot = el('span', 'vcp-as-cockpit-member-dot');
            dot.style.background = tone;
            btn.append(dot, el('span', '', m.name));
            btn.addEventListener('click', () => {
                if (m.name === currentChatName) peekAgentName = '';
                else peekAgentName = m.name;
                astroFocusId = null;
                astroHoverId = null;
                void refreshData({ force: false, onlyTarget: m.name });
            });
            cockpitRefs.membersWrap.appendChild(btn);
        }

        // Controls state
        cockpitRefs.playBtn.classList.toggle('is-playing', cockpitPlaying);
        cockpitRefs.playBtn.textContent = cockpitPlaying ? '⏸ 暂停' : '▶ 星轨推演';
        cockpitRefs.slider.value = String(astroHours.toFixed(1));
        cockpitRefs.timeLabel.textContent = astroHours < 0.05 ? '此刻' : `+${astroHours.toFixed(1)}h`;
        for (const tb of cockpitRefs.tickBtns) {
            const hVal = Number(tb.dataset.h);
            tb.classList.toggle('is-active', Math.abs(astroHours - hVal) < 0.25);
        }

        // Telemetry metrics
        const tel = computeAstroTelemetry(items, astroHours);
        cockpitRefs.valNum.textContent = `${tel.vAvg >= 0 ? '+' : ''}${tel.vAvg.toFixed(2)}`;
        cockpitRefs.valFill.style.width = `${Math.max(4, Math.min(100, Math.round(((tel.vAvg + 1) / 2) * 100)))}%`;
        cockpitRefs.aroNum.textContent = tel.aAvg.toFixed(2);
        cockpitRefs.aroFill.style.width = `${Math.max(4, Math.min(100, Math.round(tel.aAvg * 100)))}%`;
        cockpitRefs.countNum.textContent = `${tel.activeCount} / ${tel.echoCount}`;
        const quadText = quadrantLabel({
            dominantMood: items[0]?.moodLabel || '平静',
            intensity: tel.energy,
            valence: tel.vAvg,
            arousal: tel.aAvg,
        });
        cockpitRefs.centroidText.textContent = `心境重心：${quadText}`;

        // Focused mood card
        cockpitRefs.focusCard.replaceChildren();
        cockpitRefs.listWrap.replaceChildren();
        if (items.length === 0) {
            cockpitRefs.focusCard.style.setProperty('--focus-tone', '#94a3b8');
            cockpitRefs.focusCard.appendChild(el('div', 'vcp-as-hud-empty', '此刻心境平和，暂无显著波动'));
            return;
        }
        const focusId = astroHoverId || astroFocusId || items[0].id;
        const focused = items.find((a) => a.id === focusId) || items[0];
        const fColor = affectColor(focused);
        const fVal = astroValAt(focused, astroHours);
        const fPct = Math.round(fVal * 100);
        const fStage = fVal >= 0.30 ? '在燃' : fVal >= 0.10 ? '余韵' : '已平复';

        cockpitRefs.focusCard.style.setProperty('--focus-tone', fColor);
        const fHead = el('div', 'vcp-as-hud-focus-head');
        const fDot = el('span', 'vcp-as-hud-focus-dot');
        fDot.style.background = fColor;
        fDot.style.boxShadow = `0 0 10px ${fColor}`;
        const fTitle = el('span', 'vcp-as-hud-focus-title', focused.moodLabel);
        const fPctEl = el('span', 'vcp-as-hud-focus-pct', `${fPct}%`);
        fPctEl.style.color = fColor;
        fHead.append(fDot, fTitle, fPctEl);
        cockpitRefs.focusCard.appendChild(fHead);

        if (focused.reason) {
            cockpitRefs.focusCard.appendChild(el('p', 'vcp-as-hud-focus-reason', focused.reason));
        }
        const fPills = el('div', 'vcp-as-hud-pills');
        fPills.append(
            el('span', 'vcp-as-hud-pill', fStage),
            el('span', 'vcp-as-hud-pill', `t½ ${focused.halfLifeHours}h`),
            el('span', 'vcp-as-hud-pill', `暖 ${focused.valence >= 0 ? '+' : ''}${focused.valence.toFixed(2)}`),
        );
        cockpitRefs.focusCard.appendChild(fPills);

        // Star list
        for (const a of items) {
            const row = el('button', 'vcp-as-hud-row');
            row.type = 'button';
            const c = affectColor(a);
            const pct = Math.max(0, Math.min(100, Math.round(astroValAt(a, astroHours) * 100)));
            row.style.setProperty('--star-tone', c);
            row.classList.toggle('is-focused', a.id === focused.id);

            const dot = el('span', 'vcp-as-affect-dot');
            dot.style.background = c;
            dot.style.boxShadow = `0 0 6px ${c}`;
            const nm = el('span', 'vcp-as-affect-name', a.moodLabel);
            const trk = el('div', 'vcp-as-affect-track');
            const fl = el('div', 'vcp-as-affect-fill');
            fl.style.width = `${Math.max(pct > 0 ? 3 : 0, pct)}%`;
            fl.style.background = c;
            trk.appendChild(fl);
            const pc = el('span', 'vcp-as-affect-pct', `${pct}%`);
            row.append(dot, nm, trk, pc);
            row.addEventListener('click', () => {
                astroFocusId = a.id;
                renderCockpitHud();
                drawCockpitFrame();
                syncAstroSelectionUi();
            });
            row.addEventListener('pointerenter', () => {
                astroHoverId = a.id;
                renderCockpitHud();
                drawCockpitFrame();
            });
            row.addEventListener('pointerleave', () => {
                if (astroHoverId === a.id) {
                    astroHoverId = null;
                    renderCockpitHud();
                    drawCockpitFrame();
                }
            });
            cockpitRefs.listWrap.appendChild(row);
        }
    }

    function closeCockpitModal() {
        cockpitOpen = false;
        cockpitPlaying = false;
        stopCockpitLoop();
        if (cockpitResizeObs) {
            cockpitResizeObs.disconnect();
            cockpitResizeObs = null;
        }
        if (cockpitKeyHandler) {
            document.removeEventListener('keydown', cockpitKeyHandler);
            cockpitKeyHandler = null;
        }
        cockpitMaskEl?.remove();
        cockpitMaskEl = null;
        cockpitCanvasEl = null;
        cockpitStageEl = null;
        cockpitRefs = null;
        cockpitHitNodes = [];
        syncAstroLoop();
    }

    function openCockpitModal() {
        if (disposed) return;
        if (cockpitOpen) {
            renderCockpitHud();
            syncCockpitLoop();
            return;
        }
        cockpitOpen = true;
        stopAstroLoop();

        const mask = el('div', 'vcp-as-cockpit-mask');
        mask.setAttribute('role', 'dialog');
        mask.setAttribute('aria-modal', 'true');
        mask.setAttribute('aria-label', '全息心域星盘座舱');
        mask.addEventListener('click', (e) => {
            if (e.target === mask) closeCockpitModal();
        });

        const dialog = el('div', 'vcp-as-cockpit-dialog');
        const topbar = el('div', 'vcp-as-cockpit-topbar');
        const brand = el('div', 'vcp-as-cockpit-brand');
        const title = el('h2', 'vcp-as-cockpit-title');
        title.append(el('span', 'vcp-as-cockpit-title-dot'), el('span', '', '全息心域星盘'));
        const membersWrap = el('div', 'vcp-as-cockpit-members');
        brand.append(title, membersWrap);

        const controls = el('div', 'vcp-as-cockpit-controls');
        const playBtn = el('button', 'vcp-as-cockpit-play', '▶ 星轨推演');
        playBtn.type = 'button';
        playBtn.addEventListener('click', () => {
            cockpitPlaying = !cockpitPlaying;
            renderCockpitHud();
            syncCockpitLoop();
        });

        const ticksWrap = el('div', 'vcp-as-cockpit-ticks');
        const tickBtns = [];
        for (const h of [0, 6, 12, 24]) {
            const tb = el('button', 'vcp-as-cockpit-tick', h === 0 ? '此刻' : `+${h}h`);
            tb.type = 'button';
            tb.dataset.h = String(h);
            tb.addEventListener('click', () => {
                cockpitPlaying = false;
                astroHours = h;
                renderCockpitHud();
                drawCockpitFrame();
                syncAstroSelectionUi();
            });
            ticksWrap.appendChild(tb);
            tickBtns.push(tb);
        }

        const slider = el('input', 'vcp-as-cockpit-slider');
        slider.type = 'range';
        slider.min = '0';
        slider.max = '24';
        slider.step = '0.5';
        slider.value = String(astroHours);
        slider.setAttribute('aria-label', '推演小时');
        slider.addEventListener('input', () => {
            cockpitPlaying = false;
            astroHours = Number(slider.value) || 0;
            renderCockpitHud();
            drawCockpitFrame();
            syncAstroSelectionUi();
        });

        const timeLabel = el('span', 'vcp-as-cockpit-time', '此刻');
        const mgrBtn = el('button', 'vcp-as-cockpit-link', '管理端 ↗');
        mgrBtn.type = 'button';
        mgrBtn.addEventListener('click', () => {
            openExternalManager(activeFocus?.agentId || resolveTargetName(agentsList), 'mood');
        });
        const closeBtn = el('button', 'vcp-as-cockpit-close', '×');
        closeBtn.type = 'button';
        closeBtn.title = '关闭（Esc）';
        closeBtn.setAttribute('aria-label', '关闭全息心域星盘');
        closeBtn.addEventListener('click', closeCockpitModal);

        controls.append(playBtn, ticksWrap, slider, timeLabel, mgrBtn, closeBtn);
        topbar.append(brand, controls);

        const body = el('div', 'vcp-as-cockpit-body');
        const stage = el('div', 'vcp-as-cockpit-stage');
        const canvas = el('canvas', 'vcp-as-cockpit-canvas');
        const findHit = (e) => {
            const rect = canvas.getBoundingClientRect();
            const mx = e.clientX - rect.left;
            const my = e.clientY - rect.top;
            for (const n of cockpitHitNodes) {
                if (Math.hypot(mx - n.x, my - n.y) <= n.r) return n.id;
            }
            return null;
        };
        canvas.addEventListener('pointermove', (e) => {
            const hit = findHit(e);
            canvas.style.cursor = hit ? 'pointer' : 'crosshair';
            if (hit !== astroHoverId) {
                astroHoverId = hit;
                renderCockpitHud();
                drawCockpitFrame();
            }
        });
        canvas.addEventListener('pointerleave', () => {
            if (astroHoverId) {
                astroHoverId = null;
                renderCockpitHud();
                drawCockpitFrame();
            }
        });
        canvas.addEventListener('click', (e) => {
            const hit = findHit(e);
            if (hit) {
                astroFocusId = hit;
                renderCockpitHud();
                drawCockpitFrame();
                syncAstroSelectionUi();
            }
        });
        stage.appendChild(canvas);

        const hud = el('div', 'vcp-as-cockpit-hud');
        const metrics = el('div', 'vcp-as-hud-metrics');

        const mVal = el('div', 'vcp-as-hud-metric');
        const valNum = el('span', 'vcp-as-hud-metric-val', '+0.00');
        const valTrk = el('div', 'vcp-as-hud-mini-track');
        const valFill = el('div', 'vcp-as-hud-mini-fill is-valence');
        valTrk.appendChild(valFill);
        mVal.append(el('span', 'vcp-as-hud-metric-lbl', '暖意'), valNum, valTrk);

        const mAro = el('div', 'vcp-as-hud-metric');
        const aroNum = el('span', 'vcp-as-hud-metric-val', '0.30');
        const aroTrk = el('div', 'vcp-as-hud-mini-track');
        const aroFill = el('div', 'vcp-as-hud-mini-fill is-arousal');
        aroTrk.appendChild(aroFill);
        mAro.append(el('span', 'vcp-as-hud-metric-lbl', '起伏'), aroNum, aroTrk);

        const mCnt = el('div', 'vcp-as-hud-metric');
        const countNum = el('span', 'vcp-as-hud-metric-val', '0 / 0');
        mCnt.append(el('span', 'vcp-as-hud-metric-lbl', '在燃 / 余韵'), countNum);
        metrics.append(mVal, mAro, mCnt);

        const centroid = el('div', 'vcp-as-hud-centroid');
        const centroidText = el('span', '', '心境重心：平和');
        centroid.append(el('span', 'vcp-as-centroid-gem'), centroidText);

        const focusCard = el('div', 'vcp-as-hud-focus');
        const listWrap = el('div', 'vcp-as-hud-list');
        hud.append(metrics, centroid, focusCard, listWrap);

        body.append(stage, hud);
        dialog.append(topbar, body);
        mask.appendChild(dialog);
        document.body.appendChild(mask);

        cockpitMaskEl = mask;
        cockpitStageEl = stage;
        cockpitCanvasEl = canvas;
        cockpitRefs = {
            membersWrap,
            playBtn,
            tickBtns,
            slider,
            timeLabel,
            valNum,
            valFill,
            aroNum,
            aroFill,
            countNum,
            centroidText,
            focusCard,
            listWrap,
        };

        cockpitKeyHandler = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                closeCockpitModal();
            }
        };
        document.addEventListener('keydown', cockpitKeyHandler);

        if (typeof ResizeObserver !== 'undefined') {
            cockpitResizeObs = new ResizeObserver(() => {
                resizeCanvasToStage(cockpitCanvasEl, cockpitStageEl, 300, 300);
                drawCockpitFrame();
            });
            cockpitResizeObs.observe(stage);
        }

        renderCockpitHud();
        requestAnimationFrame(() => syncCockpitLoop());
    }

    function renderDrawer(focus) {
        const container = refs.drawerContent;
        stopAstroLoop();
        if (astroResizeObs) {
            astroResizeObs.disconnect();
            astroResizeObs = null;
        }
        astroCanvasEl = null;
        astroStageEl = null;
        astroTickBtns = [];
        astroAffectRowMap = new Map();
        astroReasonEl = null;
        astroHitNodes = [];
        container.replaceChildren();
        const agentId = focus.agentId;

        // 1. Affects + Live Mini-Astrolabe
        const allAffects = getAstroAffects();
        if (astroFocusId && !allAffects.some((a) => a.id === astroFocusId)) {
            astroFocusId = null;
        }
        const affSec = el('div', 'vcp-as-section');
        const affHead = el('div', 'vcp-as-sec-head');
        affHead.appendChild(el('span', 'vcp-as-sec-title', '此刻心境'));
        if (allAffects.length > 0) {
            const ticksWrap = el('div', 'vcp-as-astro-ticks');
            for (const h of [0, 6, 12, 24]) {
                const tb = el('button', 'vcp-as-tick-btn', h === 0 ? '此刻' : `+${h}h`);
                tb.type = 'button';
                tb.dataset.astroHour = String(h);
                tb.classList.toggle('is-active', astroHours === h);
                tb.addEventListener('click', (e) => {
                    e.stopPropagation();
                    astroHours = h;
                    syncAstroSelectionUi();
                    drawAstroFrame();
                });
                ticksWrap.appendChild(tb);
                astroTickBtns.push(tb);
            }
            affHead.appendChild(ticksWrap);
        }
        affSec.appendChild(affHead);

        if (allAffects.length === 0) {
            affSec.appendChild(el('div', 'vcp-as-empty-line', '此刻心境平和，暂无显著波动'));
        } else {
            const astroWrap = el('div', 'vcp-as-astro-wrap');
            const stage = el('div', 'vcp-as-astro-stage');
            const canvas = el('canvas', 'vcp-as-astro-canvas');
            const findHit = (e) => {
                const rect = canvas.getBoundingClientRect();
                const mx = e.clientX - rect.left;
                const my = e.clientY - rect.top;
                for (const n of astroHitNodes) {
                    if (Math.hypot(mx - n.x, my - n.y) <= n.r) return n.id;
                }
                return null;
            };
            canvas.addEventListener('pointermove', (e) => {
                const hit = findHit(e);
                canvas.style.cursor = hit ? 'pointer' : 'crosshair';
                if (hit !== astroHoverId) {
                    astroHoverId = hit;
                    syncAstroSelectionUi();
                    drawAstroFrame();
                }
            });
            canvas.addEventListener('pointerleave', () => {
                if (astroHoverId) {
                    astroHoverId = null;
                    syncAstroSelectionUi();
                    drawAstroFrame();
                }
            });
            canvas.addEventListener('click', (e) => {
                e.stopPropagation();
                const hit = findHit(e);
                if (hit) {
                    astroFocusId = hit;
                    syncAstroSelectionUi();
                    drawAstroFrame();
                }
            });
            canvas.addEventListener('dblclick', (e) => {
                e.stopPropagation();
                openCockpitModal();
            });
            stage.appendChild(canvas);

            const expandBtn = el('button', 'vcp-as-astro-expand-btn', '⤢ 星舱');
            expandBtn.type = 'button';
            expandBtn.title = '展开大屏全息心域星盘座舱';
            expandBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                openCockpitModal();
            });
            stage.appendChild(expandBtn);

            astroWrap.appendChild(stage);
            astroStageEl = stage;
            astroCanvasEl = canvas;

            const reasonBox = el('p', 'vcp-as-affect-reason');
            astroWrap.appendChild(reasonBox);
            astroReasonEl = reasonBox;
            affSec.appendChild(astroWrap);

            for (const a of allAffects.slice(0, 4)) {
                const row = el('button', 'vcp-as-affect-row');
                row.type = 'button';
                const color = affectColor(a);
                row.style.setProperty('--row-tone', color);
                const dot = el('span', 'vcp-as-affect-dot');
                dot.style.background = color;
                dot.style.boxShadow = `0 0 6px ${color}`;
                const name = el('span', 'vcp-as-affect-name', a.moodLabel || a.mood_label || a.kind);
                const track = el('div', 'vcp-as-affect-track');
                const fill = el('div', 'vcp-as-affect-fill');
                fill.style.background = color;
                track.appendChild(fill);
                const pctEl = el('span', 'vcp-as-affect-pct', '0%');
                row.append(dot, name, track, pctEl);
                row.addEventListener('click', (e) => {
                    e.stopPropagation();
                    astroFocusId = a.id;
                    syncAstroSelectionUi();
                    drawAstroFrame();
                });
                row.addEventListener('pointerenter', () => {
                    astroHoverId = a.id;
                    syncAstroSelectionUi();
                    drawAstroFrame();
                });
                row.addEventListener('pointerleave', () => {
                    if (astroHoverId === a.id) {
                        astroHoverId = null;
                        syncAstroSelectionUi();
                        drawAstroFrame();
                    }
                });
                astroAffectRowMap.set(a.id, { row, fill, pct: pctEl });
                affSec.appendChild(row);
            }

            syncAstroSelectionUi();
            if (typeof ResizeObserver !== 'undefined') {
                astroResizeObs = new ResizeObserver(() => {
                    resizeAstroCanvas();
                    drawAstroFrame();
                });
                astroResizeObs.observe(stage);
            }
            requestAnimationFrame(() => syncAstroLoop());
        }
        container.appendChild(affSec);

        // 2. Open threads
        const threads = Array.isArray(focus.threads) ? focus.threads.slice(0, 3) : [];
        if (threads.length > 0) {
            const thrSec = el('div', 'vcp-as-section');
            const thrHead = el('div', 'vcp-as-sec-head');
            thrHead.appendChild(el('span', 'vcp-as-sec-title', '心里惦记'));
            const thrJump = el('button', 'vcp-as-sec-link', '管理 ↗');
            thrJump.type = 'button';
            thrJump.addEventListener('click', () => openExternalManager(agentId, 'threads'));
            thrHead.appendChild(thrJump);
            thrSec.appendChild(thrHead);
            for (const t of threads) {
                const row = el('div', 'vcp-as-item-row');
                const badge = el('span', 'vcp-as-kind-badge', THREAD_KIND_LABELS[t.kind] || '惦记');
                const text = el('span', 'vcp-as-item-text', t.title || t.summary || '待跟进事项');
                if (t.summary) text.title = t.summary;
                row.append(badge, text);
                thrSec.appendChild(row);
            }
            container.appendChild(thrSec);
        }

        // 3. Pills / Leisure / Latest Work / Milestones
        const pills = Array.isArray(focus.pills) ? focus.pills : [];
        const milestones = Array.isArray(focus.upcomingMilestones) ? focus.upcomingMilestones : [];
        if (pills.length > 0 || focus.latestLeisure || focus.latestWork || milestones.length > 0) {
            const extraSec = el('div', 'vcp-as-section');
            extraSec.appendChild(el('span', 'vcp-as-sec-title', '药盒与近况'));
            for (const p of pills.slice(0, 2)) {
                const row = el('div', 'vcp-as-item-row');
                row.append(el('span', 'vcp-as-kind-badge is-indigo', '药盒'), el('span', 'vcp-as-item-text', p.text));
                extraSec.appendChild(row);
            }
            for (const m of milestones.slice(0, 1)) {
                const row = el('div', 'vcp-as-item-row');
                const dayHint = m.daysDiff === 0 ? '今天' : m.daysDiff > 0 ? `${m.daysDiff}天后` : `${Math.abs(m.daysDiff)}天前`;
                row.append(
                    el('span', 'vcp-as-kind-badge is-rose', dayHint),
                    el('span', 'vcp-as-item-text', m.title),
                );
                extraSec.appendChild(row);
            }
            if (focus.latestLeisure?.summary) {
                const row = el('div', 'vcp-as-item-row');
                const lbl = LEISURE_MODE_LABELS[focus.latestLeisure.mode] || '闲暇';
                row.append(el('span', 'vcp-as-kind-badge is-emerald', lbl), el('span', 'vcp-as-item-text', focus.latestLeisure.summary));
                extraSec.appendChild(row);
            } else if (focus.latestWork?.title) {
                const row = el('div', 'vcp-as-item-row');
                row.append(el('span', 'vcp-as-kind-badge is-emerald', '作品'), el('span', 'vcp-as-item-text', focus.latestWork.title));
                extraSec.appendChild(row);
            }
            container.appendChild(extraSec);
        }

        // 4. Footer launcher (single clean action)
        const foot = el('div', 'vcp-as-drawer-foot');
        const extBtn = el('button', 'vcp-as-foot-btn is-primary', '打开完整管理端 ↗');
        extBtn.type = 'button';
        extBtn.addEventListener('click', () => openExternalManager(agentId, 'mood'));
        foot.appendChild(extBtn);
        container.appendChild(foot);
    }

    function renderCard() {
        if (!groupEl || !refs || agentsList.length === 0) {
            hideCard();
            return;
        }
        groupEl.hidden = false;

        const targetName = resolveTargetName(agentsList);
        const overviewRow = agentsList.find((a) => a.name === targetName) || agentsList[0];
        const focus = (activeFocus && activeFocus.agentId === targetName) ? activeFocus : {
            agentId: overviewRow.name,
            paused: overviewRow.paused,
            multimodal: normalizeMultimodal(overviewRow.multimodal, []),
            affects: { active: [], echo: [] },
            threads: [],
            pills: [],
            upcomingMilestones: [],
            latestLeisure: null,
            latestWork: null,
        };

        const isPeeking = Boolean(peekAgentName && peekAgentName === focus.agentId && peekAgentName !== currentChatName);
        const matchedChat = Boolean(currentChatName && currentChatName === focus.agentId);
        refs.targetTag.classList.toggle('is-peek', isPeeking);
        if (isPeeking) {
            refs.targetTag.textContent = `预览 ${focus.agentId} ×`;
            refs.targetTag.title = '点击回到当前聊天对象';
        } else if (matchedChat) {
            refs.targetTag.textContent = `· ${focus.agentId}`;
            refs.targetTag.title = '正跟随当前聊天对象';
        } else {
            refs.targetTag.textContent = `· ${focus.agentId}`;
            refs.targetTag.title = '点击下方脉冲条可切换成员';
        }

        const mm = focus.multimodal;
        refs.card.setAttribute('data-tone', mm.warmthHint || 'neutral');
        refs.card.classList.toggle('is-paused', Boolean(focus.paused));
        refs.card.classList.toggle('is-expanded', expanded);
        refs.summaryBtn.setAttribute('aria-expanded', String(expanded));

        refs.moodTitle.textContent = focus.paused ? `${mm.dominantMood}（已暂停）` : mm.dominantMood;
        refs.quadChip.textContent = quadrantLabel(mm);

        const vPct = Math.round(((mm.valence + 1) / 2) * 100);
        const aPct = Math.round(mm.arousal * 100);
        refs.valFill.style.width = `${Math.max(4, Math.min(100, vPct))}%`;
        refs.valNum.textContent = `${mm.valence >= 0 ? '+' : ''}${mm.valence.toFixed(2)}`;
        refs.aroFill.style.width = `${Math.max(4, Math.min(100, aPct))}%`;
        refs.aroNum.textContent = mm.arousal.toFixed(2);

        // Compact status pills on top-right
        refs.miniBadges.replaceChildren();
        const pillCnt = overviewRow.pendingPillsCount || focus.pills.length || 0;
        const thrCnt = overviewRow.openThreadsCount || focus.threads.length || 0;
        const msCnt = overviewRow.upcomingMilestonesCount || focus.upcomingMilestones.length || 0;
        if (pillCnt > 0) {
            const p = el('span', 'vcp-as-mini-pill is-indigo', `药${pillCnt}`);
            p.title = `${pillCnt} 条待触发单轮提醒`;
            refs.miniBadges.appendChild(p);
        }
        if (msCnt > 0) {
            const m = el('span', 'vcp-as-mini-pill is-rose', `礼${msCnt}`);
            m.title = `${msCnt} 个临近纪念日`;
            refs.miniBadges.appendChild(m);
        }
        if (thrCnt > 0 && pillCnt === 0 && msCnt === 0) {
            const t = el('span', 'vcp-as-mini-pill', `记${thrCnt}`);
            t.title = `${thrCnt} 件惦记的事`;
            refs.miniBadges.appendChild(t);
        }

        // Whisper line
        const topAffect = focus.affects.active[0] || focus.affects.echo[0] || null;
        const topThread = focus.threads[0] || null;
        if (topAffect?.reason) {
            refs.whisper.textContent = topAffect.reason;
            refs.whisper.hidden = false;
        } else if (topThread?.title) {
            refs.whisper.textContent = `惦记：${topThread.title}`;
            refs.whisper.hidden = false;
        } else if (focus.latestLeisure?.summary) {
            refs.whisper.textContent = `近况：${focus.latestLeisure.summary}`;
            refs.whisper.hidden = false;
        } else {
            refs.whisper.hidden = true;
        }

        renderDrawer(focus);
        if (cockpitOpen) {
            renderCockpitHud();
            syncCockpitLoop();
        }

        // Family pulse strip
        refs.familyStrip.replaceChildren();
        if (agentsList.length > 1) {
            refs.familyStrip.hidden = false;
            for (const member of agentsList) {
                const chip = el('button', 'vcp-as-chip');
                chip.type = 'button';
                const mTone = TONE_COLORS[member.multimodal?.warmthHint] || TONE_COLORS.neutral;
                chip.style.setProperty('--chip-tone', mTone);
                chip.classList.toggle('is-active', member.name === focus.agentId);
                chip.classList.toggle('is-paused', Boolean(member.paused));
                chip.title = `${member.name} · ${member.multimodal?.dominantMood || '平静'} · 惦记 ${member.openThreadsCount || 0}`;

                const dot = el('span', 'vcp-as-chip-dot');
                dot.style.background = mTone;
                chip.append(dot, el('span', '', member.name));
                if ((member.pendingPillsCount || 0) > 0) {
                    chip.appendChild(el('span', 'vcp-as-chip-count', `·${member.pendingPillsCount}`));
                }
                chip.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (member.name === currentChatName) peekAgentName = '';
                    else peekAgentName = member.name;
                    void refreshData({ force: false, onlyTarget: member.name });
                });
                refs.familyStrip.appendChild(chip);
            }
        } else {
            refs.familyStrip.hidden = true;
        }
    }

    function scheduleRefresh(delayMs = STREAM_DEBOUNCE_MS, force = true) {
        if (disposed) return;
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
            if (!disposed) void refreshData({ force });
        }, delayMs);
    }

    function attachObservers() {
        const header = document.getElementById('currentChatAgentName');
        if (header) {
            currentChatName = readChatAgentName();
            headerObserver = new MutationObserver(() => {
                if (disposed) return;
                const next = readChatAgentName();
                if (next === currentChatName) return;
                currentChatName = next;
                peekAgentName = '';
                void refreshData({ force: false, onlyTarget: next });
            });
            headerObserver.observe(header, {
                attributes: true,
                attributeFilter: ['data-capsule-title', 'data-classic-title'],
                childList: true,
                characterData: true,
                subtree: true,
            });
        }

        const pane = document.getElementById('vcpSidePane');
        if (pane) {
            let wasShown = isSidePaneShown();
            paneObserver = new MutationObserver(() => {
                if (disposed) return;
                const shown = isSidePaneShown();
                if (shown && !wasShown) {
                    syncAstroLoop();
                    if (Date.now() - lastFetchAt > STALE_VISIBLE_MS) {
                        void refreshData({ force: true });
                    }
                } else if (!shown && wasShown) {
                    stopAstroLoop();
                }
                wasShown = shown;
            });
            paneObserver.observe(pane, {
                attributes: true,
                attributeFilter: ['aria-hidden', 'class'],
            });
        }

        if (typeof window.chatAPI?.onVCPStreamEvent === 'function') {
            unsubStream = window.chatAPI.onVCPStreamEvent((evt) => {
                if (disposed || !evt) return;
                if (evt.type === 'end') {
                    detailCache.delete(currentChatName);
                    scheduleRefresh(STREAM_DEBOUNCE_MS, true);
                }
            });
        }
    }

    function tryMount(attempts = 0) {
        if (disposed) return;
        const toolsSection = document.querySelector('#sidePaneViewLauncher section[data-launcher-section="tools"]');
        if (!toolsSection) {
            if (attempts < 40) {
                mountRetryTimer = setTimeout(() => tryMount(attempts + 1), 250);
            }
            return;
        }
        if (toolsSection.querySelector('.vcp-timegrain-side-group')) return;

        groupEl = buildDom();
        toolsSection.insertBefore(groupEl, toolsSection.firstChild);
        attachObservers();
        void refreshData({ force: true });
    }

    function onVisibilityChange() {
        if (document.hidden) {
            stopAstroLoop();
            stopCockpitLoop();
        } else {
            syncAstroLoop();
            syncCockpitLoop();
        }
    }

    let registeredCommand = false;

    function registerCommands() {
        const commands = window.VCPContributions?.commands;
        if (!commands?.register || commands.get?.('timegrain.open-cockpit')) return;
        try {
            commands.register({
                id: 'timegrain.open-cockpit',
                title: '打开岁月有痕全息星舱',
                handler: () => openCockpitModal(),
            });
            registeredCommand = true;
        } catch {
            // ignore duplicate or incompatible registry
        }
    }

    function destroy() {
        disposed = true;
        if (registeredCommand) {
            try {
                window.VCPContributions?.commands?.unregister?.('timegrain.open-cockpit');
            } catch { /* ignore */ }
            registeredCommand = false;
        }
        closeCockpitModal();
        stopAstroLoop();
        if (astroResizeObs) {
            astroResizeObs.disconnect();
            astroResizeObs = null;
        }
        document.removeEventListener('visibilitychange', onVisibilityChange);
        clearTimeout(refreshTimer);
        clearTimeout(mountRetryTimer);
        headerObserver?.disconnect();
        headerObserver = null;
        paneObserver?.disconnect();
        paneObserver = null;
        if (typeof unsubStream === 'function') {
            try { unsubStream(); } catch { /* ignore */ }
        } else if (typeof unsubStream?.dispose === 'function') {
            try { unsubStream.dispose(); } catch { /* ignore */ }
        }
        unsubStream = null;
        groupEl?.remove();
        groupEl = null;
        refs = null;
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    registerCommands();
    window.VCPFrontendPlugins?.register(PLUGIN_ID, {
        destroy,
        refresh: () => refreshData({ force: true }),
        openCockpit: () => openCockpitModal(),
    });
    tryMount(0);
})();
