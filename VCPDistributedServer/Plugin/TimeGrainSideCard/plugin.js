/**
 * TimeGrainSideCard · VCPChat Right-Sidebar Home Soul Card (P20 v6 True-3D Edition)
 * pluginType: renderer | Zero core VCPChat file changes.
 *
 * Features:
 *   - Folded card: mini breathing nebula Tianshu emblem, clean short-word human mood,
 *     and a live Canvas2D phosphor mini ECG heartbeat strip driven by real arousal & rate.
 *   - Expanded card: True-3D WebGL (with seamless identical-matrix Canvas2D fallback)
 *     Oriental Armillary featuring dual counter-braided 5-line musical staves, translucent
 *     3D-parallax breathing nebula mist (zero opaque black disc), 64-segment emotion-character
 *     ECG heartbeat tethers, arched tension strings, and drag-to-rotate 3D interaction.
 *   - Strict single-context resource guard: WebGL context is created only when the card is
 *     expanded & side pane is visible, and explicitly released (`WEBGL_lose_context`) on
 *     collapse, pane hide, or destroy (0 idle VRAM, zero conflict with Live2D).
 */
(() => {
    'use strict';

    const PLUGIN_ID = 'TimeGrainSideCard';
    if (window.VCPFrontendPlugins?.get(PLUGIN_ID)) return;

    const EXPAND_KEY = 'vcpTimeGrainSideCard.expanded.v1';
    const LEGACY_EXPAND_KEY = 'vcpAgentSoulSideCard.expanded.v1';
    const HIDE_FAMILY_KEY = 'vcpTimeGrainSideCard.hideFamilyList.v1';
    const DETAIL_TTL_MS = 12_000;
    const STALE_VISIBLE_MS = 20_000;
    const STREAM_DEBOUNCE_MS = 1_800;
    const TAU = Math.PI * 2;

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
        soft_concerned: '#38bdf8',
        calm: '#38bdf8',
        neutral: '#2dd4bf',
    };

    const WARM_PALETTE = ['#f59e0b', '#fb923c', '#fb7185', '#fbbf24', '#f97316'];
    const COOL_PALETTE = ['#38bdf8', '#60a5fa', '#818cf8', '#94a3b8'];
    const SHY_PALETTE = ['#f472b6', '#fb7185', '#fda4af'];
    const NEUTRAL_PALETTE = ['#2dd4bf', '#5eead4'];
    const SHY_KINDS = new Set(['embarrassment', 'sheepish']);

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
        affection: ['依恋', 0.88, 0.42],
        playful: ['促狭', 0.78, 0.58],
        trust: ['信赖', 0.90, 0.28],
        bittersweet: ['百感交集', 0.12, 0.54],
        reluctance: ['不舍', -0.35, 0.44],
        sheepish: ['理亏', -0.18, 0.48],
    };

    const CLIENT_KIND_Z_AXIS = {
        affection: 0.92, trust: 0.86, warmth: 0.84, gratitude: 0.82, concern: 0.78,
        reluctance: 0.74, playful: 0.70, resonance: 0.66, admiration: 0.62, amusement: 0.58,
        delight: 0.55, joy: 0.52, pride: 0.48, vigor: 0.46, hope: 0.44, bittersweet: 0.40,
        embarrassment: 0.32, satisfaction: 0.28, sheepish: 0.24, relief: 0.20, surprise: 0.14,
        disappointment: -0.16, regret: -0.22, tension: -0.28, irritation: -0.36, sting: -0.42,
        frustration: -0.46, sadness: -0.50, uncertainty: -0.54, vigilance: -0.58, heaviness: -0.64,
        curiosity: -0.68, serenity: -0.74, clarity: -0.80, focus: -0.86,
    };

    const CLIENT_ALIAS_TO_KIND = {
        开心: 'joy', 快乐: 'joy', 喜悦: 'joy', 高兴: 'joy', 欢喜: 'joy', 欢快: 'joy', 欣喜: 'joy', 欣悦: 'joy',
        欢欣: 'joy', 欢愉: 'joy', 愉悦: 'joy', 愉快: 'joy', 喜滋滋: 'joy', 乐滋滋: 'joy', 乐呵: 'joy',
        雀跃: 'delight', 兴奋: 'delight', 激动: 'delight', 跃跃欲试: 'delight', 手痒: 'delight', 兴头: 'delight',
        带劲: 'delight', 过瘾: 'delight', 畅快: 'delight', 痛快: 'delight', 亢奋: 'delight',
        酣畅淋漓: 'vigor', 酣畅: 'vigor', 轻快: 'vigor', 干劲: 'vigor', 振奋: 'vigor', 昂扬: 'vigor', 清爽: 'vigor',
        忍俊不禁: 'amusement', 哭笑不得: 'amusement', 好笑: 'amusement', 莞尔: 'amusement', 逗乐: 'amusement', 俏皮: 'amusement',
        暖意融融: 'warmth', 暖融融: 'warmth', 暖乎乎: 'warmth', 暖洋洋: 'warmth', 甜丝丝: 'warmth', 甜滋滋: 'warmth',
        温暖: 'warmth', 温柔: 'warmth', 暖意: 'warmth', 暖心: 'warmth', 温润: 'warmth', 心软: 'warmth',
        亲昵: 'warmth', 熨帖: 'warmth', 甜蜜: 'warmth', 温存: 'warmth', 心热: 'warmth', 暖: 'warmth', 甜: 'warmth',
        心服口服: 'admiration', 欣赏: 'admiration', 佩服: 'admiration', 惊艳: 'admiration', 折服: 'admiration',
        赞叹: 'admiration', 赞赏: 'admiration', 钦佩: 'admiration', 服气: 'admiration', 心服: 'admiration',
        如释重负: 'relief', 踏实: 'relief', 踏实感: 'relief', 安心: 'relief', 释然: 'relief', 释怀: 'relief',
        心安: 'relief', 宽慰: 'relief', 笃定: 'relief', 松快: 'relief', 落定: 'relief', 松了口气: 'relief', 庆幸: 'relief', 松弛: 'relief',
        满足: 'satisfaction', 舒心: 'satisfaction', 惬意: 'satisfaction', 欣慰: 'satisfaction', 圆满: 'satisfaction',
        美滋滋: 'satisfaction', 充实: 'satisfaction', 知足: 'satisfaction', 顺心: 'satisfaction',
        沉静: 'serenity', 沉稳: 'serenity', 安静: 'serenity', 宁静: 'serenity', 平静: 'serenity', 安稳: 'serenity', 平和: 'serenity', 从容: 'serenity', 淡定: 'serenity',
        豁然开朗: 'clarity', 清醒: 'clarity', 通透: 'clarity', 明朗: 'clarity', 顿悟: 'clarity', 澄明: 'clarity',
        共鸣: 'resonance', 共振: 'resonance', 同频: 'resonance', 触动: 'resonance', 悸动: 'resonance', 震撼: 'resonance',
        默契: 'resonance', 合拍: 'resonance', 契合: 'resonance',
        专注: 'focus', 投入: 'focus', 沉浸: 'focus', 认真: 'focus', 钻研: 'focus',
        成就感: 'pride', 小得意: 'pride', 自豪: 'pride', 骄傲: 'pride', 得意: 'pride', 利落: 'pride', 有底气: 'pride',
        感激: 'gratitude', 感动: 'gratitude', 感谢: 'gratitude', 感恩: 'gratitude', 窝心: 'gratitude', 珍惜: 'gratitude',
        期待: 'hope', 期盼: 'hope', 期许: 'hope', 盼着: 'hope', 憧憬: 'hope', 向往: 'hope',
        兴致勃勃: 'curiosity', 好奇: 'curiosity', 兴致: 'curiosity', 着迷: 'curiosity', 入迷: 'curiosity', 新奇: 'curiosity', 心痒: 'curiosity',
        惊讶: 'surprise', 意外: 'surprise', 吃惊: 'surprise', 愣住: 'surprise',
        不好意思: 'embarrassment', 耳根发烫: 'embarrassment', 耳根发热: 'embarrassment', 害羞: 'embarrassment',
        微羞: 'embarrassment', 羞涩: 'embarrassment', 羞赧: 'embarrassment', 赧然: 'embarrassment',
        惭愧: 'embarrassment', 尴尬: 'embarrassment', 局促: 'embarrassment', 脸红: 'embarrassment', 脸热: 'embarrassment', 心虚: 'embarrassment',
        牵肠挂肚: 'concern', 舍不得: 'concern', 担心: 'concern', 担忧: 'concern', 牵挂: 'concern', 心疼: 'concern',
        揪心: 'concern', 惦记: 'concern', 惦念: 'concern', 挂念: 'concern', 思念: 'concern', 想念: 'concern', 眷恋: 'concern', 怜惜: 'concern', 不忍: 'concern',
        焦灼: 'tension', 焦虑: 'tension', 着急: 'tension', 紧绷: 'tension', 紧张: 'tension', 忐忑: 'tension', 不安: 'tension', 悬着: 'tension',
        警醒: 'vigilance', 警惕: 'vigilance', 审慎: 'vigilance', 谨慎: 'vigilance', 敬畏: 'vigilance',
        刺痛: 'sting', 扎心: 'sting', 阵痛: 'sting',
        沉重: 'heaviness', 压抑: 'heaviness', 疲惫: 'heaviness', 倦怠: 'heaviness', 心累: 'heaviness', 惆怅: 'heaviness', 感慨: 'heaviness',
        难过: 'sadness', 伤心: 'sadness', 悲伤: 'sadness', 难受: 'sadness', 心酸: 'sadness', 鼻酸: 'sadness', 酸楚: 'sadness', 苦涩: 'sadness', 落寞: 'sadness', 低落: 'sadness',
        委屈巴巴: 'disappointment', 酸溜溜: 'disappointment', 失落: 'disappointment', 失望: 'disappointment',
        遗憾: 'disappointment', 惋惜: 'disappointment', 怅惘: 'disappointment', 吃醋: 'disappointment', 小酸: 'disappointment', 别扭: 'disappointment',
        挫败: 'frustration', 委屈: 'frustration', 无力: 'frustration', 憋屈: 'frustration', 不甘: 'frustration', 苦恼: 'frustration',
        烦躁: 'irritation', 焦躁: 'irritation', 郁闷: 'irritation', 心烦: 'irritation', 头疼: 'irritation',
        生气: 'anger', 恼火: 'anger', 愤怒: 'anger', 气愤: 'anger', 火大: 'anger',
        懊恼: 'regret', 懊悔: 'regret', 后悔: 'regret', 愧疚: 'regret', 愧意: 'regret', 内疚: 'regret', 自责: 'regret', 歉疚: 'regret', 抱歉: 'regret',
        拿不准: 'uncertainty', 犹豫: 'uncertainty', 纠结: 'uncertainty', 迷茫: 'uncertainty', 困惑: 'uncertainty', 打鼓: 'uncertainty',
        依恋: 'affection', 宠溺: 'affection', 粘人: 'affection', 心头柔软: 'affection',
        促狭: 'playful', 小促狭: 'playful', 打趣: 'playful', 逗弄: 'playful', 坏笑: 'playful',
        信赖: 'trust', 托底: 'trust', 被托底: 'trust', 归属感: 'trust',
        百感交集: 'bittersweet', 悲喜交加: 'bittersweet', 五味杂陈: 'bittersweet',
        不舍: 'reluctance', 恋恋不舍: 'reluctance', 依依不舍: 'reluctance',
        理亏: 'sheepish', 露怯: 'sheepish', 嘴硬: 'sheepish',
    };

    const CLIENT_SORTED_ALIASES = Object.entries(CLIENT_ALIAS_TO_KIND).sort((a, b) => b[0].length - a[0].length);
    const CLIENT_DE_GUARD_WORDS = ['得意', '舍不得', '懂得', '值得', '哭笑不得', '求不得'];
    const PARTNER_CUE_RE = /(?:主人|对方|他干等|夸|来信|第一封信|陪你|哄|挂念|心疼)/;
    const SOLITARY_CUE_RE = /(?:检索|查资料|源码|单测|复盘|闲暇|论坛|重构)/;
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

    function unit(v) {
        return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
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

    function pickSideEmotionColor(valence, kind, counters) {
        const bucket = counters || { warm: 0, cool: 0, shy: 0, neutral: 0 };
        if (SHY_KINDS.has(kind)) {
            const c = SHY_PALETTE[bucket.shy % SHY_PALETTE.length];
            bucket.shy += 1;
            return c;
        }
        const v = Number(valence) || 0;
        if (v > 0.12) {
            const c = WARM_PALETTE[bucket.warm % WARM_PALETTE.length];
            bucket.warm += 1;
            return c;
        }
        if (v < -0.12) {
            const c = COOL_PALETTE[bucket.cool % COOL_PALETTE.length];
            bucket.cool += 1;
            return c;
        }
        const c = NEUTRAL_PALETTE[bucket.neutral % NEUTRAL_PALETTE.length];
        bucket.neutral += 1;
        return c;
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
                    if (def) matches.push({ pos: idx, alias, kind, def });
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

    function extractSideShortWords(label, fallbackKind) {
        const text = String(label || '').trim();
        if (!text) return fallbackKind && CLIENT_EMOTION_DEFS[fallbackKind] ? [CLIENT_EMOTION_DEFS[fallbackKind][0]] : [];
        if (Object.hasOwn(CLIENT_ALIAS_TO_KIND, text)) return [text === '暖' ? '暖心' : (text === '甜' ? '甜丝丝' : text)];
        const hits = scanClientMoodRoots(text);
        const words = [];
        const seen = new Set();
        for (const h of hits) {
            const w = h.alias === '暖' ? '暖心' : (h.alias === '甜' ? '甜丝丝' : h.alias);
            if (!w || seen.has(w)) continue;
            seen.add(w);
            words.push(w);
            if (words.length >= 2) break;
        }
        if (words.length > 0) return words;
        if (text.length <= 4) return [text];
        return fallbackKind && CLIENT_EMOTION_DEFS[fallbackKind] ? [CLIENT_EMOTION_DEFS[fallbackKind][0]] : [text.slice(0, 4)];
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

    function computeEmotionZAxis(kind, label = '', reason = '') {
        const base = Object.hasOwn(CLIENT_KIND_Z_AXIS, kind) ? CLIENT_KIND_Z_AXIS[kind] : 0;
        const text = `${label} ${reason}`;
        let z = base;
        if (PARTNER_CUE_RE.test(text)) z = Math.max(-1, Math.min(1, z + 0.28));
        else if (SOLITARY_CUE_RE.test(text)) z = Math.max(-1, Math.min(1, z - 0.16));
        return Number(Math.max(-0.92, Math.min(0.96, z)).toFixed(2));
    }

    function astroValAt(item, hrs) {
        const hl = Math.max(0.5, Number(item?.halfLifeHours ?? item?.halfLifeH) || 6);
        const base = Number(item?.initAtNow ?? item?.intensity) || 0;
        return Math.max(0, Math.min(1, base * Math.pow(0.5, Math.max(0, hrs) / hl)));
    }

    function astroHoursTo(item, threshold) {
        const base = Number(item?.initAtNow ?? item?.intensity) || 0;
        if (base <= threshold) return 0;
        const hl = Math.max(0.5, Number(item?.halfLifeHours ?? item?.halfLifeH) || 6);
        return Math.min(72, hl * Math.log2(base / Math.max(0.01, threshold)));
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
        const reason = String(item?.reason || '').trim();
        return {
            ...item,
            kind: coords.kind,
            moodLabel: label,
            label,
            reason,
            valence: coords.valence,
            arousal: coords.arousal,
            zAxis: Number.isFinite(Number(item?.zAxis)) ? Number(item.zAxis) : computeEmotionZAxis(coords.kind, label, reason),
            intensity: Math.max(0, Math.min(1, Number(item?.initAtNow ?? item?.intensity) || 0)),
            halfLifeHours: Math.max(0.5, Math.min(720, Number(halfLifeHours.toFixed(1)))),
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
            const reason = String(row.reason || '').trim();
            const coords = inferClientMoodCoords(moodLabel, row.valence, row.arousal, row.kind);
            const hlMs = Number(row.half_life_ms);
            const hlHours = Number.isFinite(hlMs) && hlMs > 0
                ? Math.max(0.5, hlMs / 3600000)
                : Math.max(0.5, Number(row.halfLifeHours ?? row.halfLifeH) || 6);
            candidates.push({
                ...row,
                id: String(row.id || moodLabel),
                kind: coords.kind,
                moodLabel,
                label: moodLabel,
                reason,
                valence: coords.valence,
                arousal: coords.arousal,
                zAxis: computeEmotionZAxis(coords.kind, moodLabel, reason),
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
        const colorCounters = { warm: 0, cool: 0, shy: 0, neutral: 0 };
        for (const item of candidates) {
            const key = item.moodLabel.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            picked.push({
                ...item,
                color: pickSideEmotionColor(item.valence, item.kind, colorCounters),
            });
            if (picked.length >= maxStars) break;
        }
        return picked;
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
            warmthHint = valence > 0.18 ? 'warm' : valence < -0.18 ? 'soft_concerned' : 'calm';
        }
        return {
            dominantMood,
            valence: Math.max(-1, Math.min(1, valence)),
            arousal: Math.max(0, Math.min(1, arousal)),
            warmthHint,
            intensity: list.length > 0 ? Number((list[0].initAtNow ?? list[0].intensity ?? 0).toFixed(2)) : (Number.isFinite(Number(mm.intensity)) ? Number(mm.intensity) : 0),
            mixed: Boolean(mm.mixed),
            spectrum: mm.spectrum && typeof mm.spectrum === 'object' ? mm.spectrum : null,
        };
    }

    function computeSideSpectrum(mm, items) {
        if (mm?.spectrum?.chipSummary) {
            return { headline: String(mm.spectrum.chipSummary) };
        }
        const list = Array.isArray(items) ? items.filter((x) => (x.initAtNow ?? x.intensity ?? 0) >= 0.10) : [];
        if (list.length === 0) {
            const label = String(mm?.dominantMood || '平静');
            if (label === '平静' || Number(mm?.intensity) <= 0.05) {
                return { headline: '澄明安然' };
            }
            return { headline: extractSideShortWords(label, mm?.dominantKind).join(' · ') || label };
        }
        const words = [];
        const seen = new Set();
        for (const n of list) {
            for (const w of extractSideShortWords(n.moodLabel || n.label, n.kind)) {
                if (seen.has(w)) continue;
                seen.add(w);
                words.push(w);
                if (words.length >= 3) break;
            }
            if (words.length >= 3) break;
        }
        return { headline: words.length > 0 ? words.join(' · ') : String(list[0].moodLabel || '澄明安然') };
    }

    function affectColor(item) {
        if (item?.color && /^#[0-9a-f]{6}$/i.test(item.color)) return item.color;
        return pickSideEmotionColor(item?.valence || 0, item?.kind || 'custom');
    }

    function hexToRgb01(hex) {
        const clean = String(hex || '#f59e0b').replace('#', '');
        const n = parseInt(clean.length === 3 ? clean.replace(/(.)/g, '$1$1') : clean, 16);
        if (!Number.isFinite(n)) return [0.96, 0.62, 0.04];
        return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    }

    function rgbCss(rgb, a) {
        return `rgba(${Math.round(rgb[0] * 255)},${Math.round(rgb[1] * 255)},${Math.round(rgb[2] * 255)},${a})`;
    }

    // -------------------------------------------------------------------------
    // Shared P20 v6 True-3D Math: Dual 5-Line Musical Staff, Breathing Nebula
    // Mist & Emotion-Character ECG Heartbeat Waveforms (parity with AdminPanel)
    // -------------------------------------------------------------------------
    const JADE_RADIUS = 0.28;
    const JADE_EXTENT = 1.38;
    const TETHER_PHASE_LEAD = 0.56;
    const TETHER_END_RADIUS = JADE_RADIUS * 0.78;
    const ARRIVAL_PHASE = 1.15 / 1.65 - TETHER_PHASE_LEAD;
    const STAFF_LINES_PER_BAND = 5;
    const BASE_YAW = 0.36;
    const BASE_PITCH = 0.43;

    const STAFF_BAND_SPECS = [
        { id: 'treble', baseRadius: 0.242, bandHalfWidth: 0.068, rx: 0.42, ry: 0.24, rz: 0.08, opacity: 0.74, veilOpacity: 0.095, phaseLag: 0.0, driftSpeed: 0.19, seed: 0.45, polarityBias: 0.34, braidSign: 1 },
        { id: 'bass', baseRadius: 0.242, bandHalfWidth: 0.062, rx: -0.58, ry: -0.42, rz: -0.16, opacity: 0.68, veilOpacity: 0.082, phaseLag: 0.08, driftSpeed: -0.16, seed: 3.18, polarityBias: -0.34, braidSign: -1 },
    ];

    const AXIS_POLES_DEF = [
        { id: 'px', label: '暖意', pos: [1.30, 0, 0], color: '#fbbf24' },
        { id: 'nx', label: '冷涩', pos: [-1.30, 0, 0], color: '#38bdf8' },
        { id: 'py', label: '跃动', pos: [0, 1.22, 0], color: '#fda4af' },
        { id: 'ny', label: '沉静', pos: [0, -1.22, 0], color: '#5eead4' },
        { id: 'pz', label: '牵系', pos: [0, 0, 1.26], color: '#fde68a' },
        { id: 'nz', label: '独思', pos: [0, 0, -1.26], color: '#818cf8' },
    ];

    const FIELD_STARS = Array.from({ length: 64 }, (_, i) => {
        const u = ((i * 73.137 + 19.3) % 100) / 100;
        const v = ((i * 41.779 + 31.7) % 100) / 100;
        const theta = u * TAU;
        const phi = Math.acos(2 * v - 1);
        const radius = 1.62 + (i % 7) * 0.22;
        const color = i % 5 === 0 ? [0.99, 0.90, 0.54] : i % 3 === 0 ? [0.65, 0.95, 0.99] : [0.85, 0.89, 0.96];
        return {
            pos: [radius * Math.sin(phi) * Math.cos(theta), radius * Math.cos(phi) * 0.72, radius * Math.sin(phi) * Math.sin(theta) - 0.55],
            size: 1.4 + (i % 4) * 0.7,
            phase: i * 1.37,
            color,
        };
    });

    function softPeak(d, width) {
        return Math.exp(-(d * d) / (width * width));
    }

    function systole(phase) {
        return softPeak(phase - 0.15, 0.052) + 0.52 * softPeak(phase - 0.335, 0.066)
            - 0.13 * softPeak(phase - 0.064, 0.032) - 0.08 * softPeak(phase - 0.246, 0.038);
    }

    function travelingPulse(u, phase) {
        const d = phase * 1.65 - 0.15 - u;
        return softPeak(d, 0.085) * 0.78 + softPeak(d - 0.115, 0.17) * 0.42;
    }

    function gauss(x, center, sigma) {
        const d = (x - center) / sigma;
        return Math.exp(-d * d);
    }

    function ecgWaveform(offset, arousal) {
        if (!Number.isFinite(offset)) return 0;
        const sharp = unit(arousal);
        const cardiac =
            0.22 * gauss(offset, 0.068, 0.023) -
            0.42 * gauss(offset, 0.021, 0.011) +
            1.08 * gauss(offset, 0.0, 0.013) -
            0.68 * gauss(offset, -0.023, 0.013) +
            0.36 * gauss(offset, -0.082, 0.032);
        const lyrical =
            0.72 * gauss(offset, 0.0, 0.048) -
            0.44 * gauss(offset, -0.056, 0.032) +
            0.26 * gauss(offset, -0.112, 0.040);
        return lyrical + (cardiac - lyrical) * sharp;
    }

    function ecgPhosphor(offset, arousal) {
        if (!Number.isFinite(offset)) return 0;
        const sharp = unit(arousal);
        const lead = gauss(offset, 0.0, 0.055 - 0.022 * sharp);
        const trail = offset < 0 ? Math.exp(offset * 7.5) * 0.45 : 0;
        return Math.min(1, lead * 0.92 + trail);
    }

    function readCoreSignal(stars, hours) {
        let total = 0; let arousal = 0; let warm = 0; let cool = 0; let quiet = 1; let peak = 0;
        for (const star of stars || []) {
            const v = astroValAt(star, hours);
            if (!Number.isFinite(v) || v <= 0) continue;
            const a = Number.isFinite(star.arousal) ? unit(star.arousal) : 0;
            const polarity = Number.isFinite(star.valence) ? Math.max(-1, Math.min(1, star.valence)) : 0;
            total += v;
            arousal += v * a;
            warm += v * Math.max(0, polarity);
            cool += v * Math.max(0, -polarity);
            quiet *= 1 - v;
            peak = Math.max(peak, v);
        }
        const weight = Math.max(total, 1e-6);
        const wNorm = warm / weight;
        const cNorm = cool / weight;
        const mass = wNorm + cNorm;
        const share = mass > 1e-6 ? wNorm / mass : 0.5;
        return {
            power: 1 - quiet,
            rate: 0.52 + Math.sqrt(peak) * (0.22 + 0.98 * arousal / weight),
            warm: wNorm,
            cool: cNorm,
            arousal: total > 1e-6 ? arousal / weight : 0,
            coexistence: mass > 1e-6 ? unit(4 * share * (1 - share) * Math.min(1, mass / 0.28)) : 0,
        };
    }

    function computeResolvedDirs(stars) {
        const dirs = new Map();
        for (const star of stars || []) {
            const x = Number.isFinite(star.valence) ? star.valence : 0;
            const y = Number.isFinite(star.arousal) ? (star.arousal - 0.5) * 1.72 : 0;
            const z = Number.isFinite(star.zAxis) ? star.zAxis : 0;
            const len = Math.hypot(x, y, z);
            dirs.set(star.id, len > 1e-6 ? [x / len, y / len, z / len] : [0, 0, 0]);
        }
        return dirs;
    }

    function starPos3DFromDir(dir, star, hours) {
        const val = astroValAt(star, hours);
        const r = 0.36 + (1 - val) * 0.66;
        return { pos: [dir[0] * r, dir[1] * r, dir[2] * r], val, r };
    }

    function mulMat4(a, b) {
        const out = new Float32Array(16);
        for (let c = 0; c < 4; c++) {
            for (let r = 0; r < 4; r++) {
                out[c * 4 + r] =
                    a[0 * 4 + r] * b[c * 4 + 0] +
                    a[1 * 4 + r] * b[c * 4 + 1] +
                    a[2 * 4 + r] * b[c * 4 + 2] +
                    a[3 * 4 + r] * b[c * 4 + 3];
            }
        }
        return out;
    }

    function perspectiveMat4(fovRad, aspect, near, far) {
        const f = 1 / Math.tan(fovRad / 2);
        const nf = 1 / (near - far);
        const m = new Float32Array(16);
        m[0] = f / Math.max(0.2, aspect);
        m[5] = f;
        m[10] = (far + near) * nf;
        m[11] = -1;
        m[14] = 2 * far * near * nf;
        return m;
    }

    function rotXMat4(a) {
        const c = Math.cos(a); const s = Math.sin(a);
        const m = new Float32Array(16);
        m[0] = 1; m[5] = c; m[6] = s; m[9] = -s; m[10] = c; m[15] = 1;
        return m;
    }

    function rotYMat4(a) {
        const c = Math.cos(a); const s = Math.sin(a);
        const m = new Float32Array(16);
        m[0] = c; m[2] = -s; m[5] = 1; m[8] = s; m[10] = c; m[15] = 1;
        return m;
    }

    function transMat4(x, y, z) {
        const m = new Float32Array(16);
        m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;
        m[12] = x; m[13] = y; m[14] = z;
        return m;
    }

    function rotateVec(p, rx, ry, rz) {
        let [x, y, z] = p;
        if (rz) { const cz = Math.cos(rz); const sz = Math.sin(rz); const nx = x * cz - y * sz; y = x * sz + y * cz; x = nx; }
        if (rx) { const cx = Math.cos(rx); const sx = Math.sin(rx); const ny = y * cx - z * sx; z = y * sx + z * cx; y = ny; }
        if (ry) { const cy = Math.cos(ry); const sy = Math.sin(ry); const nx = x * cy + z * sy; z = -x * sy + z * cy; x = nx; }
        return [x, y, z];
    }

    function projectPoint(p, mvp, w, h) {
        const x = mvp[0] * p[0] + mvp[4] * p[1] + mvp[8] * p[2] + mvp[12];
        const y = mvp[1] * p[0] + mvp[5] * p[1] + mvp[9] * p[2] + mvp[13];
        const z = mvp[2] * p[0] + mvp[6] * p[1] + mvp[10] * p[2] + mvp[14];
        const cw = mvp[3] * p[0] + mvp[7] * p[1] + mvp[11] * p[2] + mvp[15];
        if (cw <= 0.05) return { x: -999, y: -999, z: 99, scale: 0, visible: false };
        const ndcX = x / cw;
        const ndcY = y / cw;
        return {
            x: (ndcX * 0.5 + 0.5) * w,
            y: (-ndcY * 0.5 + 0.5) * h,
            z: z / cw,
            scale: Math.max(0.4, Math.min(2.4, 3.6 / cw)),
            visible: ndcX >= -1.25 && ndcX <= 1.25 && ndcY >= -1.25 && ndcY <= 1.25,
        };
    }

    function tetherRayScale(fraction, originW, starW) {
        const q = Math.min(1, Math.max(0, fraction));
        const denom = (1 - q) * starW + q * originW;
        if (!Number.isFinite(denom) || denom <= 1e-6) return 0;
        return q * originW / denom;
    }

    function jadeRadiusPx(height, mvp) {
        const w = Math.abs(mvp[15]);
        const projection = Math.hypot(mvp[1], mvp[5], mvp[9]);
        if (!Number.isFinite(w) || !Number.isFinite(projection) || w < 1e-6 || height <= 0) return 0;
        return (JADE_RADIUS * height * projection) / (2 * w);
    }

    function sampleStaffCrossSection3D(bandIndex, theta, time, signal, attractors, beat, wakeAngle, wakeOpacity, reduced) {
        const spec = STAFF_BAND_SPECS[bandIndex % STAFF_BAND_SPECS.length];
        const t = reduced ? 0 : time;
        const power = unit(signal.power);
        const warm = unit(signal.warm);
        const cool = unit(signal.cool);
        const arousal = unit(signal.arousal);
        const coex = unit(signal.coexistence);

        const flowSpeed = 0.55 + 0.85 * arousal + 0.25 * power;
        const angle = theta + t * spec.driftSpeed * flowSpeed;
        const rx = spec.rx + (reduced ? 0 : Math.sin(t * 0.22 + spec.seed) * 0.08 * (0.45 + arousal));
        const ry = spec.ry + (reduced ? 0 : Math.cos(t * 0.18 + spec.seed * 1.3) * 0.09 * (0.45 + arousal));
        const baseDir = rotateVec([Math.cos(angle), Math.sin(angle), 0], rx, ry, spec.rz);
        const planeNormal = rotateVec([0, 0, 1], rx, ry, spec.rz);

        const speed = 0.65 + 0.90 * arousal;
        const s = spec.seed;
        const braidWave = Math.sin(2 * theta - t * 0.46 * speed + s) * 0.072 * spec.braidSign;
        const w1 = Math.sin(theta + t * 0.39 * speed + s) * (0.036 + 0.028 * power);
        const w2 = Math.cos(2 * theta - t * 0.63 * speed + s * 1.7) * (0.044 + 0.052 * arousal);
        const w3 = Math.sin(3 * theta + t * 1.04 * speed + s * 2.3) * (0.016 + 0.068 * arousal + 0.036 * coex);
        const w5 = Math.cos(5 * theta - t * 1.37 * speed + s * 0.9) * (0.005 + 0.036 * arousal * arousal + 0.020 * coex);
        const liftWave =
            Math.cos(2 * theta - t * 0.46 * speed + s) * 0.092 * spec.braidSign +
            Math.sin(3 * theta + t * 0.84 * speed + s * 1.9) * (0.022 + 0.044 * arousal + 0.030 * coex);

        let starPull = 0; let normalPull = 0; let tintR = 0; let tintG = 0; let tintB = 0; let tintWeight = 0; let wakeCrest = 0;
        const wakeWave = Math.cos(wakeAngle);
        const wakeSpread = 0.19 + 0.15 * Math.sin(wakeAngle);
        for (let i = 0; i < attractors.length && i < 6; i++) {
            const a = attractors[i];
            if (!Number.isFinite(a.val) || a.val < 0.10) continue;
            const align = baseDir[0] * a.dir[0] + baseDir[1] * a.dir[1] + baseDir[2] * a.dir[2];
            if (align > 0) {
                const lobe = Math.pow(align, 2.0) * a.val;
                starPull += lobe * 0.165;
                const nAlign = planeNormal[0] * a.dir[0] + planeNormal[1] * a.dir[1] + planeNormal[2] * a.dir[2];
                normalPull += nAlign * lobe * 0.085;
                const ci = Math.pow(align, 1.6) * a.val;
                tintR += a.rgb[0] * ci;
                tintG += a.rgb[1] * ci;
                tintB += a.rgb[2] * ci;
                tintWeight += ci;
            } else {
                starPull -= Math.pow(-align, 2.0) * a.val * 0.040;
            }
            if (wakeOpacity > 0.001 && a.val >= 0.30) {
                const delta = Math.abs(align - wakeWave);
                if (delta < wakeSpread) {
                    const band = 1 - delta / wakeSpread;
                    wakeCrest = Math.max(wakeCrest, band * band * a.val * wakeOpacity);
                }
            }
        }
        starPull = Math.max(-0.075, Math.min(0.20, starPull));
        normalPull = Math.max(-0.11, Math.min(0.11, normalPull));

        const breathScale = reduced ? 1 : 1 + beat * (0.056 + bandIndex * 0.012) + 0.015 * Math.sin(t * 1.18 - spec.phaseLag * TAU);
        const radialFactor = Math.max(0.76, Math.min(1.28, 1 + braidWave + w1 + w2 + w3 + w5 + starPull));
        const r = spec.baseRadius * breathScale * radialFactor;
        const liftAmt = spec.baseRadius * (liftWave + normalPull);
        const center = [
            baseDir[0] * r + planeNormal[0] * liftAmt,
            baseDir[1] * r + planeNormal[1] * liftAmt,
            baseDir[2] * r + planeNormal[2] * liftAmt,
        ];

        const twistAngle = 0.52 * Math.sin(2 * theta - t * 0.34 * speed + s * 1.1) + 0.28 * spec.braidSign;
        const ct = Math.cos(twistAngle); const st = Math.sin(twistAngle);
        let ax = baseDir[0] * ct + planeNormal[0] * st;
        let ay = baseDir[1] * ct + planeNormal[1] * st;
        let az = baseDir[2] * ct + planeNormal[2] * st;
        const aLen = Math.hypot(ax, ay, az) || 1;
        ax /= aLen; ay /= aLen; az /= aLen;

        const halfWidth = spec.bandHalfWidth * (0.92 + 0.14 * Math.abs(Math.cos(2 * theta - t * 0.42 + s)))
            * (1 + (reduced ? 0 : beat * 0.08 + wakeCrest * 0.10));
        const pluck = reduced ? 0 : wakeCrest * 0.008 * Math.sin(theta * 9 + t * 14);
        const makeLine = (normOff) => {
            const d = normOff * halfWidth + pluck * (1 - Math.abs(normOff) * 0.4);
            return [center[0] + ax * d, center[1] + ay * d, center[2] + az * d];
        };
        const lines = [makeLine(-1.0), makeLine(-0.5), makeLine(0.0), makeLine(0.5), makeLine(1.0)];

        const mass = warm + cool;
        const share = mass > 1e-5 ? warm / mass : 0.5;
        const chroma = unit((mass - 0.015) / 0.24);
        const posShift = 0.24 * baseDir[0] + 0.14 * Math.sin(2 * theta - t * 0.36) + 0.24 * spec.polarityBias;
        const ratio = unit(share + coex * posShift);
        const cyan = [0.20 + 0.18 * (0.5 + 0.5 * Math.sin(theta * 2 + t * 0.4 + s)), 0.68 + 0.24 * (0.5 + 0.5 * Math.cos(theta - t * 0.3 + s)), 0.96];
        const gold = [0.99, 0.60 + 0.24 * (0.5 + 0.5 * Math.cos(theta * 2 - t * 0.35 - s)), 0.24 + 0.22 * (0.5 + 0.5 * Math.sin(theta + t * 0.28))];
        const neutral = [0.42, 0.78, 0.85];
        let finalR = neutral[0] + (cyan[0] + (gold[0] - cyan[0]) * ratio - neutral[0]) * chroma;
        let finalG = neutral[1] + (cyan[1] + (gold[1] - cyan[1]) * ratio - neutral[1]) * chroma;
        let finalB = neutral[2] + (cyan[2] + (gold[2] - cyan[2]) * ratio - neutral[2]) * chroma;
        if (tintWeight > 0.02) {
            const mk = Math.min(0.60, tintWeight * 0.65);
            finalR += (tintR / tintWeight - finalR) * mk;
            finalG += (tintG / tintWeight - finalG) * mk;
            finalB += (tintB / tintWeight - finalB) * mk;
        }
        return { center, lines, color: [unit(finalR), unit(finalG), unit(finalB)], wakeCrest };
    }

    const NEBULA_VS = `
        attribute vec2 aCorner;
        uniform vec2 uScale;
        varying mediump vec2 vPlane;
        void main() {
            vPlane = aCorner * 1.38;
            gl_Position = vec4(aCorner * uScale, 0.0, 1.0);
        }
    `;

    const NEBULA_FS = `
        #ifdef GL_FRAGMENT_PRECISION_HIGH
        precision highp float;
        #else
        precision mediump float;
        #endif
        varying mediump vec2 vPlane;
        uniform vec4 uLife;
        uniform vec4 uField;
        uniform vec2 uWake;
        uniform mat3 uCamBasis;
        uniform vec4 uAttractors[6];
        uniform vec3 uAttrColors[6];

        float wispNoise(vec3 p, float t) {
            float n1 = sin(p.x * 2.7 + t * 0.31) * cos(p.y * 2.4 - t * 0.27) * sin(p.z * 2.9 + t * 0.23);
            float n2 = cos((p.x + p.y) * 3.8 - t * 0.42) * sin((p.y - p.z) * 3.5 + t * 0.36);
            float n3 = sin((p.z - p.x) * 5.2 + t * 0.51) * 0.5;
            return 0.5 + 0.28 * n1 + 0.16 * n2 + 0.08 * n3;
        }

        void main() {
            float r = length(vPlane);
            if (r > 1.34) discard;
            float beat = uLife.x;
            float warm = uLife.y;
            float cool = uLife.z;
            float power = uLife.w;
            float time = uField.x;
            float arousal = uField.y;
            float coex = uField.z;
            float drift = uField.w;

            float breath = 1.0 + 0.065 * beat + drift;
            vec2 q = vPlane / breath;
            float qr = length(q);
            float zLift = sqrt(max(0.04, 1.0 - min(0.96, qr * qr * 0.62)));
            vec3 worldDir = normalize(uCamBasis * vec3(q.x, q.y, zLift));

            float flowT = time * (0.65 + 0.75 * arousal);
            vec3 warp = vec3(
                sin(worldDir.y * 3.1 + flowT * 0.34),
                cos(worldDir.z * 3.3 - flowT * 0.29),
                sin(worldDir.x * 2.9 + flowT * 0.38)
            ) * (0.24 + 0.14 * coex);
            float wispA = wispNoise(worldDir * 1.65 + warp, flowT);
            float wispB = wispNoise(worldDir * 2.85 - warp * 0.85, -flowT * 0.8);
            float cloud = smoothstep(0.24, 0.86, wispA * 0.62 + wispB * 0.38);

            float starBloom = 0.0;
            float wakeGlow = 0.0;
            vec3 starTint = vec3(0.0);
            float starTintW = 0.0;
            float wakeCos = cos(uWake.x);
            float wakeBand = 0.18 + 0.16 * sin(uWake.x);
            for (int i = 0; i < 6; i++) {
                vec4 att = uAttractors[i];
                if (att.w > 0.05) {
                    float align = dot(worldDir, att.xyz);
                    if (align > 0.0) {
                        float lobe = pow(align, 2.2) * att.w;
                        starBloom += lobe * 0.34;
                        starTint += uAttrColors[i] * lobe;
                        starTintW += lobe;
                    }
                    if (uWake.y > 0.001 && att.w >= 0.30) {
                        float d = abs(align - wakeCos);
                        wakeGlow = max(wakeGlow, (1.0 - smoothstep(0.0, wakeBand, d)) * att.w);
                    }
                }
            }
            wakeGlow *= uWake.y;

            float mass = warm + cool;
            float share = warm / max(mass, 0.00001);
            float chroma = smoothstep(0.015, 0.24, mass);
            float hueMix = clamp(share + coex * (0.28 * worldDir.x + 0.16 * (wispA - 0.5)), 0.0, 1.0);
            vec3 coolMist = mix(vec3(0.14, 0.42, 0.84), vec3(0.32, 0.82, 0.92), wispB);
            vec3 warmMist = mix(vec3(0.88, 0.44, 0.22), vec3(0.98, 0.78, 0.44), wispA);
            vec3 celadonMist = mix(vec3(0.24, 0.58, 0.72), vec3(0.46, 0.82, 0.80), wispA);
            vec3 mistColor = mix(celadonMist, mix(coolMist, warmMist, smoothstep(0.08, 0.92, hueMix)), chroma);
            if (starTintW > 0.02) mistColor = mix(mistColor, starTint / starTintW, min(0.55, starTintW * 0.65));

            float outerFade = 1.0 - smoothstep(0.68, 1.24, qr);
            float bodyEnvelope = exp(-qr * qr * 2.15) * outerFade;
            float silkRing = exp(-pow((qr - 0.44) * 2.6, 2.0)) * outerFade;
            float innerHeart = exp(-qr * qr * 7.8) * (0.10 + 0.06 * beat + 0.05 * power);

            float mistAlpha =
                bodyEnvelope * (0.070 + 0.135 * cloud + min(0.09, starBloom * 0.34)) +
                silkRing * (0.042 + 0.060 * cloud) +
                innerHeart;
            mistAlpha *= (0.76 + 0.24 * power + 0.12 * beat);

            float wakeShell = exp(-pow((qr - 0.56) * 3.1, 2.0)) * wakeGlow * 0.24;
            vec3 finalColor = mix(mistColor, vec3(0.88, 0.96, 1.0), clamp(wakeShell * 1.4, 0.0, 0.42));
            float finalAlpha = clamp(mistAlpha + wakeShell, 0.0, 0.34);
            gl_FragColor = vec4(finalColor, finalAlpha);
        }
    `;

    function compileShader(gl, type, src) {
        const sh = gl.createShader(type);
        if (!sh) return null;
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
            gl.deleteShader(sh);
            return null;
        }
        return sh;
    }

    function makeProgram(gl, vsSrc, fsSrc) {
        const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
        const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
        if (!vs || !fs) return null;
        const p = gl.createProgram();
        if (!p) return null;
        gl.attachShader(p, vs);
        gl.attachShader(p, fs);
        gl.linkProgram(p);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
            gl.deleteProgram(p);
            return null;
        }
        return p;
    }

    /**
     * Lightweight single-context True-3D Armillary renderer for the side card.
     * Supports native WebGL (auto-released via WEBGL_lose_context on collapse/hide/dispose)
     * and seamless identical-matrix Canvas2D fallback.
     */
    class SideArmillary3D {
        constructor(canvas, stageEl, onFrameUi) {
            this.canvas = canvas;
            this.stageEl = stageEl;
            this.onFrameUi = onFrameUi;
            this.gl = null;
            this.ctx2d = null;
            this.fallbackLayer = null;
            this.mode = 'canvas2d';
            this.lineProg = null;
            this.pointProg = null;
            this.nebulaProg = null;
            this.dynPosBuf = null;
            this.dynColBuf = null;
            this.dynSizeBuf = null;
            this.quadBuf = null;
            this.nebLoc = null;

            this.width = 260;
            this.height = 256;
            this.dpr = 1;
            this.yaw = BASE_YAW;
            this.pitch = BASE_PITCH;
            this.velYaw = 0;
            this.velPitch = 0;
            this.zoom = 1.0;
            this.targetZoom = 1.0;
            this.dragging = false;
            this.dragMoved = false;
            this.lastX = 0;
            this.lastY = 0;
            this.lastInteractMs = 0;

            this.stars = [];
            this.hours = 0;
            this.focusId = null;
            this.hoverId = null;
            this.hitNodes = [];
            this.animTime = 0;
            this.heartPhase = 0;
            this.coreBeat = 0;
            this.coreSignal = readCoreSignal([], 0);
            this.lastTs = 0;
            this.raf = 0;
            this.disposed = false;

            this.initRenderer();
            this.resize();
        }

        initRenderer() {
            let gl = null;
            try {
                const opts = { antialias: true, alpha: true, powerPreference: 'low-power' };
                gl = this.canvas.getContext('webgl2', opts) || this.canvas.getContext('webgl', opts);
                if (gl && this.setupWebGL(gl)) {
                    this.gl = gl;
                    this.mode = 'webgl';
                    return;
                }
            } catch {
                // fall back cleanly to 2D
            }
            if (gl) {
                this.releaseWebGL(gl);
                this.canvas.style.visibility = 'hidden';
                const layer = this.canvas.cloneNode(false);
                layer.setAttribute('aria-hidden', 'true');
                Object.assign(layer.style, {
                    position: 'absolute', inset: '0', width: '100%', height: '100%',
                    pointerEvents: 'none', visibility: 'visible', background: 'transparent',
                });
                this.canvas.insertAdjacentElement('afterend', layer);
                this.fallbackLayer = layer;
                this.ctx2d = layer.getContext('2d');
            } else {
                this.ctx2d = this.canvas.getContext('2d');
            }
            this.mode = 'canvas2d';
        }

        setupWebGL(gl) {
            const lineVS = `
                attribute vec3 aPos;
                attribute vec4 aCol;
                uniform mat4 uMvp;
                varying vec4 vCol;
                void main() { vCol = aCol; gl_Position = uMvp * vec4(aPos, 1.0); }`;
            const lineFS = `
                precision mediump float;
                varying vec4 vCol;
                void main() { gl_FragColor = vCol; }`;
            const pointVS = `
                attribute vec3 aPos;
                attribute vec4 aCol;
                attribute float aSize;
                uniform mat4 uMvp;
                uniform float uDpr;
                varying vec4 vCol;
                void main() {
                    vCol = aCol;
                    vec4 mv = uMvp * vec4(aPos, 1.0);
                    gl_Position = mv;
                    gl_PointSize = clamp(aSize * uDpr * (3.6 / max(1.2, mv.w)), 2.0, 72.0);
                }`;
            const pointFS = `
                precision mediump float;
                varying vec4 vCol;
                void main() {
                    vec2 uv = gl_PointCoord - 0.5;
                    float d = length(uv) * 2.0;
                    if (d > 1.0) discard;
                    float core = exp(-d * d * 7.5);
                    float halo = pow(max(0.0, 1.0 - d), 2.4);
                    vec3 col = mix(vCol.rgb, vec3(1.0), core * 0.65);
                    gl_FragColor = vec4(col, vCol.a * (core * 0.92 + halo * 0.58));
                }`;

            this.lineProg = makeProgram(gl, lineVS, lineFS);
            this.pointProg = makeProgram(gl, pointVS, pointFS);
            this.nebulaProg = makeProgram(gl, NEBULA_VS, NEBULA_FS);
            if (!this.lineProg || !this.pointProg || !this.nebulaProg) return false;

            this.dynPosBuf = gl.createBuffer();
            this.dynColBuf = gl.createBuffer();
            this.dynSizeBuf = gl.createBuffer();
            this.quadBuf = gl.createBuffer();
            if (!this.dynPosBuf || !this.dynColBuf || !this.dynSizeBuf || !this.quadBuf) return false;

            const loc = {
                corner: gl.getAttribLocation(this.nebulaProg, 'aCorner'),
                scale: gl.getUniformLocation(this.nebulaProg, 'uScale'),
                life: gl.getUniformLocation(this.nebulaProg, 'uLife'),
                field: gl.getUniformLocation(this.nebulaProg, 'uField'),
                wake: gl.getUniformLocation(this.nebulaProg, 'uWake'),
                camBasis: gl.getUniformLocation(this.nebulaProg, 'uCamBasis'),
                attractors: gl.getUniformLocation(this.nebulaProg, 'uAttractors[0]') || gl.getUniformLocation(this.nebulaProg, 'uAttractors'),
                attrColors: gl.getUniformLocation(this.nebulaProg, 'uAttrColors[0]') || gl.getUniformLocation(this.nebulaProg, 'uAttrColors'),
            };
            if (loc.corner < 0 || !loc.scale || !loc.life || !loc.field || !loc.wake || !loc.camBasis || !loc.attractors || !loc.attrColors) {
                return false;
            }
            this.nebLoc = loc;
            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
            gl.enable(gl.BLEND);
            gl.disable(gl.DEPTH_TEST);
            return true;
        }

        releaseWebGL(gl) {
            [this.dynPosBuf, this.dynColBuf, this.dynSizeBuf, this.quadBuf].forEach((b) => { if (b) gl.deleteBuffer(b); });
            [this.lineProg, this.pointProg, this.nebulaProg].forEach((p) => { if (p) gl.deleteProgram(p); });
            this.dynPosBuf = this.dynColBuf = this.dynSizeBuf = this.quadBuf = null;
            this.lineProg = this.pointProg = this.nebulaProg = null;
            this.nebLoc = null;
        }

        resize() {
            if (this.disposed || !this.stageEl) return;
            const rect = this.stageEl.getBoundingClientRect();
            const w = Math.max(180, Math.floor(rect.width));
            const h = Math.max(220, Math.floor(rect.height));
            this.width = w;
            this.height = h;
            this.dpr = Math.min(2, window.devicePixelRatio || 1);
            const tw = Math.floor(w * this.dpr);
            const th = Math.floor(h * this.dpr);
            if (this.canvas.width !== tw || this.canvas.height !== th) {
                this.canvas.width = tw;
                this.canvas.height = th;
            }
            if (this.gl) this.gl.viewport(0, 0, tw, th);
            if (this.fallbackLayer) {
                if (this.fallbackLayer.width !== tw) this.fallbackLayer.width = tw;
                if (this.fallbackLayer.height !== th) this.fallbackLayer.height = th;
            }
            if (this.ctx2d) this.ctx2d.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        }

        updateState(stars, hours, focusId, hoverId) {
            this.stars = Array.isArray(stars) ? stars : [];
            this.hours = Number(hours) || 0;
            this.focusId = focusId || null;
            this.hoverId = hoverId || null;
            this.coreSignal = readCoreSignal(this.stars, this.hours);
            this.renderFrame();
        }

        startDrag(clientX, clientY) {
            this.dragging = true;
            this.dragMoved = false;
            this.lastX = clientX;
            this.lastY = clientY;
            this.velYaw = 0;
            this.velPitch = 0;
            this.lastInteractMs = performance.now();
            this.stageEl?.classList.add('is-dragging');
        }

        dragMove(clientX, clientY) {
            if (!this.dragging) return;
            const dx = clientX - this.lastX;
            const dy = clientY - this.lastY;
            if (Math.hypot(dx, dy) > 2) this.dragMoved = true;
            this.lastX = clientX;
            this.lastY = clientY;
            this.yaw += dx * 0.0085;
            this.pitch = Math.max(-0.95, Math.min(0.95, this.pitch + dy * 0.0072));
            const reduced = Boolean(reduceMotionQuery?.matches);
            this.velYaw = reduced ? 0 : dx * 0.0045;
            this.velPitch = reduced ? 0 : dy * 0.0035;
            this.lastInteractMs = performance.now();
            if (reduced) this.renderFrame();
        }

        endDrag() {
            this.dragging = false;
            this.lastInteractMs = performance.now();
            this.stageEl?.classList.remove('is-dragging');
        }

        nudgeZoom(delta) {
            this.targetZoom = Math.max(0.84, Math.min(1.36, this.targetZoom + delta));
            this.lastInteractMs = performance.now();
        }

        resetView() {
            this.yaw = BASE_YAW;
            this.pitch = BASE_PITCH;
            this.velYaw = 0;
            this.velPitch = 0;
            this.zoom = this.targetZoom = 1.0;
            this.lastInteractMs = 0;
            this.renderFrame();
        }

        findHit(localX, localY) {
            for (const n of this.hitNodes) {
                if (Math.hypot(localX - n.x, localY - n.y) <= n.r) return n.id;
            }
            return null;
        }

        start() {
            if (this.disposed || this.raf) return;
            this.lastTs = 0;
            this.raf = requestAnimationFrame(this.step);
        }

        stop() {
            if (this.raf) {
                cancelAnimationFrame(this.raf);
                this.raf = 0;
            }
            this.lastTs = 0;
        }

        step = (ts) => {
            this.raf = 0;
            if (this.disposed || document.hidden || !isSidePaneShown() || !expanded) return;
            if (!this.lastTs) this.lastTs = ts;
            const dt = Math.min(0.05, (ts - this.lastTs) / 1000);
            this.lastTs = ts;
            const reduced = Boolean(reduceMotionQuery?.matches);
            if (!reduced) {
                this.animTime += dt;
                this.heartPhase = (this.heartPhase + dt * this.coreSignal.rate) % 1;
                this.coreBeat = systole(this.heartPhase) * this.coreSignal.power;
            } else {
                this.coreBeat = 0;
            }

            if (!this.dragging) {
                this.yaw += this.velYaw;
                this.pitch = Math.max(-0.95, Math.min(0.95, this.pitch + this.velPitch));
                this.velYaw *= 0.91;
                this.velPitch *= 0.91;
                const idleMs = this.lastInteractMs ? performance.now() - this.lastInteractMs : 99999;
                if (!reduced && idleMs > 4500) {
                    // Gentle organic breathing sway around home angle when idle
                    const targetYaw = BASE_YAW + Math.sin(this.animTime * 0.22) * 0.14;
                    const targetPitch = BASE_PITCH + Math.cos(this.animTime * 0.17) * 0.06;
                    this.yaw += (targetYaw - this.yaw) * Math.min(1, dt * 1.4);
                    this.pitch += (targetPitch - this.pitch) * Math.min(1, dt * 1.4);
                }
            }
            this.zoom += (this.targetZoom - this.zoom) * Math.min(1, dt * 6.0);
            this.renderFrame();
            if (!reduced) {
                this.raf = requestAnimationFrame(this.step);
            }
        };

        buildMvp() {
            const aspect = this.width / Math.max(1, this.height);
            const fov = (36 * Math.PI) / 180;
            const shortAspect = Math.max(0.001, Math.min(1, aspect));
            const halfAngle = Math.atan(Math.tan(fov * 0.5) * shortAspect);
            const dist = 1.38 / (Math.sin(halfAngle) * this.zoom);
            const proj = perspectiveMat4(fov, aspect, 0.2, Math.max(20, dist + 6));
            const view = transMat4(0, 0, -dist);
            const model = mulMat4(rotXMat4(this.pitch), rotYMat4(this.yaw));
            return { mvp: mulMat4(proj, mulMat4(view, model)), model };
        }

        collectScene() {
            const { mvp, model } = this.buildMvp();
            const reduced = Boolean(reduceMotionQuery?.matches);
            const t = reduced ? 0 : this.animTime;
            const trisPos = []; const trisCol = [];
            const linesPos = []; const linesCol = [];
            const coreFrontTrisPos = []; const coreFrontTrisCol = [];
            const coreFrontLinesPos = []; const coreFrontLinesCol = [];
            const ptsPos = []; const ptsCol = []; const ptsSize = [];

            const pushSegTo = (lp, lc, a, b, ca, cb) => {
                lp.push(a[0], a[1], a[2], b[0], b[1], b[2]);
                const c2 = cb || ca;
                lc.push(ca[0], ca[1], ca[2], ca[3], c2[0], c2[1], c2[2], c2[3]);
            };
            const pushQuadTo = (tp, tc, a, b, c, d, ca, cb, cc, cd) => {
                tp.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2], a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2]);
                tc.push(...ca, ...cb, ...cc, ...ca, ...cc, ...cd);
            };
            const pushFlowTo = (tp, tc, lp, lc, a, b, color, opacity, width, crest) => {
                const dx = b[0] - a[0]; const dy = b[1] - a[1]; const dz = b[2] - a[2];
                const nx = dy * model[10] - dz * model[6];
                const ny = dz * model[2] - dx * model[10];
                const nz = dx * model[6] - dy * model[2];
                const len = Math.hypot(nx, ny, nz);
                const light = unit(crest);
                const blend = light * 0.66;
                const shade = [
                    color[0] + (1 - color[0]) * blend,
                    color[1] + (1 - color[1]) * blend,
                    color[2] + (1 - color[2]) * blend,
                    Math.min(1, opacity + light * 0.72),
                ];
                pushSegTo(lp, lc, a, b, shade);
                if (len < 1e-7) return;
                const spread = width * (0.48 + light * 1.85) / len;
                const ox = nx * spread; const oy = ny * spread; const oz = nz * spread;
                const edge = [color[0], color[1], color[2], 0.012 + light * 0.040];
                const inner = [shade[0], shade[1], shade[2], opacity * 0.30 + light * 0.48];
                const ap = [a[0] + ox, a[1] + oy, a[2] + oz];
                const am = [a[0] - ox, a[1] - oy, a[2] - oz];
                const bp = [b[0] + ox, b[1] + oy, b[2] + oz];
                const bm = [b[0] - ox, b[1] - oy, b[2] - oz];
                pushQuadTo(tp, tc, am, a, b, bm, edge, inner, inner, edge);
                pushQuadTo(tp, tc, a, ap, bp, b, inner, edge, edge, inner);
            };
            const ringInk = (p, color, radius) => {
                const z = (model[2] * p[0] + model[6] * p[1] + model[10] * p[2]) / Math.max(radius, 0.001);
                const intensity = 0.76 + 0.32 * Math.max(-1, Math.min(1, z));
                return [color[0], color[1], color[2], Math.min(1, color[3] * intensity)];
            };
            const pushRing = (radius, segs, rx, ry, rz, colFn) => {
                for (let i = 0; i < segs; i++) {
                    const u0 = i / segs; const u1 = (i + 1) / segs;
                    const a0 = u0 * TAU; const a1 = u1 * TAU;
                    const p0 = rotateVec([Math.cos(a0) * radius, Math.sin(a0) * radius, 0], rx, ry, rz);
                    const p1 = rotateVec([Math.cos(a1) * radius, Math.sin(a1) * radius, 0], rx, ry, rz);
                    pushSegTo(linesPos, linesCol, p0, p1, ringInk(p0, colFn(u0), radius), ringInk(p1, colFn(u1), radius));
                }
            };

            // 1. Three delicate 3D armillary rings (X warm-cool, Y lively-calm, Z bond-solitary)
            pushRing(1.04, 72, Math.PI * 0.5 + 0.085, 0, 0, (u) => {
                const s = Math.cos(u * TAU) * 0.5 + 0.5;
                return [0.22 + 0.74 * s, 0.72 + 0.04 * s, 0.96 - 0.80 * s, 0.44];
            });
            pushRing(1.10, 64, -0.105, Math.PI * 0.5 + 0.13 + Math.sin(t * 0.13) * 0.028, 0, (u) => {
                const s = Math.sin(u * TAU) * 0.5 + 0.5;
                return [0.38 + 0.58 * s, 0.84 - 0.26 * s, 0.82 - 0.12 * s, 0.34];
            });
            pushRing(0.96, 60, 0.52, -0.89 + Math.cos(t * 0.11) * 0.035, 0, (u) => {
                const s = Math.sin(u * TAU) * 0.5 + 0.5;
                return [0.48 + 0.48 * s, 0.54 + 0.32 * s, 0.96 - 0.44 * s, 0.34];
            });

            // 2. Feathered hollow 3D axes (open center sanctuary for breathing nebula mist)
            const pushHollowAxis = (axis, extent, negCol, posCol) => {
                const pt = (s) => [axis[0] * s, axis[1] * s, axis[2] * s];
                const n0 = [negCol[0], negCol[1], negCol[2], 0];
                const p0 = [posCol[0], posCol[1], posCol[2], 0];
                pushSegTo(linesPos, linesCol, pt(-extent), pt(-0.42), negCol, negCol);
                pushSegTo(linesPos, linesCol, pt(-0.42), pt(-0.27), negCol, n0);
                pushSegTo(linesPos, linesCol, pt(0.27), pt(0.42), p0, posCol);
                pushSegTo(linesPos, linesCol, pt(0.42), pt(extent), posCol, posCol);
            };
            pushHollowAxis([1, 0, 0], 1.18, [0.22, 0.74, 0.97, 0.34], [0.98, 0.75, 0.14, 0.40]);
            pushHollowAxis([0, 1, 0], 1.12, [0.18, 0.83, 0.75, 0.28], [0.98, 0.52, 0.62, 0.34]);
            pushHollowAxis([0, 0, 1], 1.14, [0.51, 0.55, 0.97, 0.30], [0.99, 0.90, 0.54, 0.38]);

            const jadePx = jadeRadiusPx(this.height, mvp);
            const rimPx = jadePx * (TETHER_END_RADIUS / JADE_RADIUS);

            // 3. Soft ambient field stars outside the nebula heart
            for (const fs of FIELD_STARS) {
                const p = projectPoint(fs.pos, mvp, this.width, this.height);
                const dist = Math.hypot(p.x - this.width * 0.5, p.y - this.height * 0.5);
                const clr = unit((dist - jadePx * 0.8) / Math.max(1, jadePx * 0.5));
                if (clr <= 0 || !p.visible) continue;
                const tw = Math.max(0, 0.22 + 0.34 * Math.sin(t * 1.15 + fs.phase));
                ptsPos.push(fs.pos[0], fs.pos[1], fs.pos[2]);
                ptsCol.push(fs.color[0], fs.color[1], fs.color[2], tw * clr);
                ptsSize.push(fs.size);
            }

            // 4. Real 3D emotion stars & emotion-character 64-seg ECG heartbeat tethers
            const dirMap = computeResolvedDirs(this.stars);
            const starEntries = [];
            const activeId = this.hoverId || this.focusId || this.stars[0]?.id || null;
            const hitNodes = [];

            for (let i = 0; i < this.stars.length; i++) {
                const star = this.stars[i];
                const dir = dirMap.get(star.id) || [0, 0, 0];
                const { pos, val } = starPos3DFromDir(dir, star, this.hours);
                const rgb = hexToRgb01(affectColor(star));
                const isFocus = star.id === activeId;
                starEntries.push({ star, dir, pos, val, rgb });

                // Remaining radial decay dashed line
                const endT = Math.min(24, Math.max(this.hours, astroHoursTo(star, 0.10)));
                for (let s = 0; endT > this.hours && s < 14; s += 2) {
                    const p0 = starPos3DFromDir(dir, star, this.hours + ((endT - this.hours) * s) / 14).pos;
                    const p1 = starPos3DFromDir(dir, star, this.hours + ((endT - this.hours) * (s + 1)) / 14).pos;
                    pushSegTo(linesPos, linesCol, p0, p1, [rgb[0], rgb[1], rgb[2], isFocus ? 0.42 : 0.16]);
                }

                const proj = projectPoint(pos, mvp, this.width, this.height);
                const projDist = Math.hypot(proj.x - this.width * 0.5, proj.y - this.height * 0.5);
                if (val >= 0.30 && projDist >= Math.max(1, jadePx * 0.82) && jadePx > 0) {
                    const parts = 56;
                    const endFrac = rimPx / projDist;
                    const originW = mvp[15];
                    const starW = mvp[3] * pos[0] + mvp[7] * pos[1] + mvp[11] * pos[2] + originW;
                    const endScale = tetherRayScale(endFrac, originW, starW);
                    const rayDx = pos[0] * (endScale - 1);
                    const rayDy = pos[1] * (endScale - 1);
                    const rayDz = pos[2] * (endScale - 1);
                    const chordLen = Math.hypot(rayDx, rayDy, rayDz);

                    let perpX = rayDy * model[10] - rayDz * model[6];
                    let perpY = rayDz * model[2] - rayDx * model[10];
                    let perpZ = rayDx * model[6] - rayDy * model[2];
                    const pLen = Math.hypot(perpX, perpY, perpZ);
                    if (pLen > 1e-6) {
                        perpX /= pLen; perpY /= pLen; perpZ /= pLen;
                        if (perpX * model[1] + perpY * model[5] + perpZ * model[9] < 0) {
                            perpX = -perpX; perpY = -perpY; perpZ = -perpZ;
                        }
                    } else {
                        perpX = model[1]; perpY = model[5]; perpZ = model[9];
                    }

                    const starArousal = Number.isFinite(star.arousal) ? unit(star.arousal) : 0.5;
                    const phaseOffset = i === 0 ? 0 : (i * 0.085) % 0.255;
                    const phase = (this.heartPhase + TETHER_PHASE_LEAD - phaseOffset + 1) % 1;
                    const frontU = phase * 1.24 - 0.12;
                    const echoFrontU = ((phase + 0.52) % 1) * 1.24 - 0.12;
                    const ecgAmp = Math.min(0.19, (0.095 + val * 0.085) * Math.min(1, chordLen / 0.28));

                    let prev = pos;
                    for (let j = 1; j <= parts; j++) {
                        const u = j / parts;
                        const scale = tetherRayScale(1 - u * (1 - endFrac), originW, starW);
                        let px = pos[0] * scale; let py = pos[1] * scale; let pz = pos[2] * scale;
                        let crest = 0;
                        if (!reduced) {
                            const env = Math.min(1, Math.sin(Math.PI * u) * 2.25);
                            const wave = ecgWaveform(u - frontU, starArousal) + 0.42 * ecgWaveform(u - echoFrontU, starArousal);
                            const murmur = Math.sin(u * 22 - t * 3.6 + i * 1.9) * 0.065 * (0.4 + 0.6 * starArousal);
                            const disp = (wave + murmur) * ecgAmp * env;
                            px += perpX * disp; py += perpY * disp; pz += perpZ * disp;
                            const midU = (j - 0.5) / parts;
                            const ph = Math.max(ecgPhosphor(midU - frontU, starArousal), ecgPhosphor(midU - echoFrontU, starArousal) * 0.48);
                            crest = Math.max(travelingPulse(midU, phase) * 0.52, ph) * (0.44 + 0.56 * val);
                        }
                        const pt = [px, py, pz];
                        pushFlowTo(trisPos, trisCol, linesPos, linesCol, prev, pt, rgb, (isFocus ? 0.40 : 0.22) + val * 0.14, 0.0078 + val * 0.0046, crest);
                        prev = pt;
                    }
                }

                const vis = Math.min(1, val / 0.10);
                if (val >= 0.10 && Math.hypot(...pos) > 0.001) {
                    ptsPos.push(pos[0], pos[1], pos[2]);
                    ptsCol.push(rgb[0], rgb[1], rgb[2], Math.min(1, val + 0.34) * vis);
                    ptsSize.push((16 + val * 26 + (isFocus ? 9 : 0)) * (0.45 + 0.55 * vis));
                }
                if (proj.visible) {
                    hitNodes.push({ id: star.id, x: proj.x, y: proj.y, r: Math.max(15, (10 + val * 9) * proj.scale) });
                }
            }

            // 5. Dual-color arched tension strings between opposite-polarity coexisting stars
            let tensionDrawn = 0;
            for (let i = 0; i < starEntries.length && tensionDrawn < 2; i++) {
                for (let j = i + 1; j < starEntries.length && tensionDrawn < 2; j++) {
                    const a = starEntries[i]; const b = starEntries[j];
                    if (a.val < 0.14 || b.val < 0.14) continue;
                    const opp = (a.star.valence >= 0.15 && b.star.valence <= -0.15) || (b.star.valence >= 0.15 && a.star.valence <= -0.15);
                    if (!opp) continue;
                    tensionDrawn++;
                    const mx = a.pos[0] + b.pos[0];
                    const my = a.pos[1] + b.pos[1] + 0.40;
                    const mz = a.pos[2] + b.pos[2] + 0.42;
                    const mLen = Math.hypot(mx, my, mz) || 1;
                    const archR = Math.max(1.04, Math.max(Math.hypot(...a.pos), Math.hypot(...b.pos)) * 1.22);
                    const ctrl = [(mx / mLen) * archR, (my / mLen) * archR, (mz / mLen) * archR];
                    const arcPhase = (this.heartPhase + 0.18) % 1;
                    let prevPt = a.pos;
                    for (let s = 1; s <= 36; s++) {
                        const u = s / 36; const inv = 1 - u;
                        const cur = [
                            inv * inv * a.pos[0] + 2 * inv * u * ctrl[0] + u * u * b.pos[0],
                            inv * inv * a.pos[1] + 2 * inv * u * ctrl[1] + u * u * b.pos[1],
                            inv * inv * a.pos[2] + 2 * inv * u * ctrl[2] + u * u * b.pos[2],
                        ];
                        const midU = (s - 0.5) / 36;
                        const progress = 1 - Math.abs(midU * 2 - 1);
                        const crest = reduced ? 0 : travelingPulse(progress, arcPhase) * 0.72;
                        const blend = unit((midU - 0.30) / 0.40);
                        const rgb = [a.rgb[0] * (1 - blend) + b.rgb[0] * blend, a.rgb[1] * (1 - blend) + b.rgb[1] * blend, a.rgb[2] * (1 - blend) + b.rgb[2] * blend];
                        pushFlowTo(trisPos, trisCol, linesPos, linesCol, prevPt, cur, rgb, 0.32, 0.0085, crest);
                        prevPt = cur;
                    }
                }
            }

            // 6. Dual counter-braided 3D 5-line musical staves split across camera depth
            const attractors = starEntries
                .filter((e) => e.val >= 0.10 && Math.hypot(...e.dir) > 1e-5)
                .sort((a, b) => b.val - a.val)
                .slice(0, 6);
            const activeCount = attractors.filter((a) => a.val >= 0.30).length;
            const age = ((this.heartPhase - ARRIVAL_PHASE) % 1 + 1) % 1;
            const prog = unit(age / 0.52);
            const wakeAngle = prog * 2.18;
            const wakeOpacity = reduced || activeCount === 0 ? 0 : Math.sin(Math.PI * Math.sqrt(prog)) * (1 - prog) * Math.sqrt(unit(this.coreSignal.power));

            const staffSegs = 68;
            const corePowerGain = 0.72 + 0.28 * unit(this.coreSignal.power);
            const staffLineWeights = [1.0, 0.76, 0.92, 0.76, 1.0];
            for (let bi = 0; bi < STAFF_BAND_SPECS.length; bi++) {
                const spec = STAFF_BAND_SPECS[bi];
                let prev = sampleStaffCrossSection3D(bi, 0, t, this.coreSignal, attractors, this.coreBeat, wakeAngle, wakeOpacity, reduced);
                for (let j = 1; j <= staffSegs; j++) {
                    const theta = j === staffSegs ? 0 : (j / staffSegs) * TAU;
                    const cur = sampleStaffCrossSection3D(bi, theta, t, this.coreSignal, attractors, this.coreBeat, wakeAngle, wakeOpacity, reduced);
                    const mx = (prev.center[0] + cur.center[0]) * 0.5;
                    const my = (prev.center[1] + cur.center[1]) * 0.5;
                    const mz = (prev.center[2] + cur.center[2]) * 0.5;
                    const camZ = model[2] * mx + model[6] * my + model[10] * mz;
                    const depthNorm = Math.max(-1, Math.min(1, camZ / Math.max(0.08, spec.baseRadius)));
                    const depthFade = 0.52 + 0.48 * (depthNorm * 0.5 + 0.5);
                    const midColor = [(prev.color[0] + cur.color[0]) * 0.5, (prev.color[1] + cur.color[1]) * 0.5, (prev.color[2] + cur.color[2]) * 0.5];
                    const impact = Math.max(prev.wakeCrest, cur.wakeCrest);
                    const isFront = camZ >= 0;
                    const tp = isFront ? coreFrontTrisPos : trisPos;
                    const tc = isFront ? coreFrontTrisCol : trisCol;
                    const lp = isFront ? coreFrontLinesPos : linesPos;
                    const lc = isFront ? coreFrontLinesCol : linesCol;

                    const veilA = spec.veilOpacity * corePowerGain * depthFade * (1 + impact * 0.9);
                    const edgeCol = [midColor[0], midColor[1], midColor[2], veilA * 0.25];
                    const midCol = [
                        midColor[0] + (1 - midColor[0]) * impact * 0.25,
                        midColor[1] + (1 - midColor[1]) * impact * 0.25,
                        midColor[2] + (1 - midColor[2]) * impact * 0.25,
                        veilA,
                    ];
                    pushQuadTo(tp, tc, prev.lines[0], prev.lines[2], cur.lines[2], cur.lines[0], edgeCol, midCol, midCol, edgeCol);
                    pushQuadTo(tp, tc, prev.lines[2], prev.lines[4], cur.lines[4], cur.lines[2], midCol, edgeCol, edgeCol, midCol);

                    const baseOp = spec.opacity * corePowerGain * depthFade * (isFront ? 1.0 : 0.84);
                    const baseCrest = impact * 0.90 + Math.max(0, depthNorm) * 0.14;
                    for (let li = 0; li < STAFF_LINES_PER_BAND; li++) {
                        const isOuter = li === 0 || li === STAFF_LINES_PER_BAND - 1;
                        const lw = (isOuter ? 0.0046 : 0.0034) * (0.88 + 0.20 * (depthNorm * 0.5 + 0.5));
                        pushFlowTo(tp, tc, lp, lc, prev.lines[li], cur.lines[li], midColor, baseOp * staffLineWeights[li], lw, baseCrest * (isOuter ? 1.0 : 0.82));
                    }
                    prev = cur;
                }
            }

            // 7. Nebula uniforms & projected 3D axis poles
            const camBasis = new Float32Array([model[0], model[4], model[8], model[1], model[5], model[9], model[2], model[6], model[10]]);
            const attractors3D = new Float32Array(24);
            const attractorColors = new Float32Array(18);
            for (let i = 0; i < attractors.length && i < 6; i++) {
                const a = attractors[i];
                attractors3D[i * 4] = a.dir[0];
                attractors3D[i * 4 + 1] = a.dir[1];
                attractors3D[i * 4 + 2] = a.dir[2];
                attractors3D[i * 4 + 3] = unit(a.val);
                attractorColors[i * 3] = unit(a.rgb[0]);
                attractorColors[i * 3 + 1] = unit(a.rgb[1]);
                attractorColors[i * 3 + 2] = unit(a.rgb[2]);
            }

            const axes = AXIS_POLES_DEF.map((def) => {
                const p = projectPoint(def.pos, mvp, this.width, this.height);
                const cz = model[2] * def.pos[0] + model[6] * def.pos[1] + model[10] * def.pos[2];
                const d = cz / Math.max(1e-6, Math.hypot(...def.pos));
                return {
                    id: def.id,
                    label: def.label,
                    color: def.color,
                    x: Math.max(18, Math.min(this.width - 18, p.x)),
                    y: Math.max(24, Math.min(this.height - 20, p.y)),
                    opacity: p.visible ? 0.86 + 0.12 * Math.max(-1, Math.min(1, d)) : 0,
                };
            });

            this.hitNodes = hitNodes;
            return {
                mvp, trisPos, trisCol, linesPos, linesCol,
                coreFrontTrisPos, coreFrontTrisCol, coreFrontLinesPos, coreFrontLinesCol,
                ptsPos, ptsCol, ptsSize, axes, jadePx,
                nebula: {
                    radius: jadePx, time: t, beat: this.coreBeat,
                    warm: unit(this.coreSignal.warm), cool: unit(this.coreSignal.cool),
                    power: unit(this.coreSignal.power), arousal: unit(this.coreSignal.arousal),
                    coexistence: unit(this.coreSignal.coexistence), wakeAngle, wakeOpacity,
                    camBasis, attractors3D, attractorColors,
                },
            };
        }

        renderFrame() {
            if (this.disposed) return;
            const scene = this.collectScene();
            if (this.gl && this.mode === 'webgl') {
                this.renderWebGL(scene);
            } else if (this.ctx2d) {
                this.renderCanvas2D(scene);
            }
            this.onFrameUi?.({
                axes: scene.axes,
                coreLabelOffset: Math.round(scene.jadePx * 1.24) + 12,
                mode: this.mode,
            });
        }

        renderWebGL(scene) {
            const gl = this.gl;
            // Opaque deep cosmic navy so VCPChat theme stylesheets can never bleed white behind WebGL.
            gl.clearColor(0.020, 0.036, 0.078, 1.0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE);

            const drawTris = (pos, col) => {
                if (!pos.length) return;
                gl.useProgram(this.lineProg);
                gl.uniformMatrix4fv(gl.getUniformLocation(this.lineProg, 'uMvp'), false, scene.mvp);
                const pLoc = gl.getAttribLocation(this.lineProg, 'aPos');
                const cLoc = gl.getAttribLocation(this.lineProg, 'aCol');
                gl.bindBuffer(gl.ARRAY_BUFFER, this.dynPosBuf);
                gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.DYNAMIC_DRAW);
                gl.enableVertexAttribArray(pLoc);
                gl.vertexAttribPointer(pLoc, 3, gl.FLOAT, false, 0, 0);
                gl.bindBuffer(gl.ARRAY_BUFFER, this.dynColBuf);
                gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(col), gl.DYNAMIC_DRAW);
                gl.enableVertexAttribArray(cLoc);
                gl.vertexAttribPointer(cLoc, 4, gl.FLOAT, false, 0, 0);
                gl.drawArrays(gl.TRIANGLES, 0, pos.length / 3);
            };
            const drawLines = (pos, col) => {
                if (!pos.length) return;
                gl.useProgram(this.lineProg);
                gl.uniformMatrix4fv(gl.getUniformLocation(this.lineProg, 'uMvp'), false, scene.mvp);
                const pLoc = gl.getAttribLocation(this.lineProg, 'aPos');
                const cLoc = gl.getAttribLocation(this.lineProg, 'aCol');
                gl.bindBuffer(gl.ARRAY_BUFFER, this.dynPosBuf);
                gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.DYNAMIC_DRAW);
                gl.enableVertexAttribArray(pLoc);
                gl.vertexAttribPointer(pLoc, 3, gl.FLOAT, false, 0, 0);
                gl.bindBuffer(gl.ARRAY_BUFFER, this.dynColBuf);
                gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(col), gl.DYNAMIC_DRAW);
                gl.enableVertexAttribArray(cLoc);
                gl.vertexAttribPointer(cLoc, 4, gl.FLOAT, false, 0, 0);
                gl.drawArrays(gl.LINES, 0, pos.length / 3);
            };

            // 1. Armillary rings, ECG tethers, tension arcs & back-hemisphere 5-line staves
            drawTris(scene.trisPos, scene.trisCol);
            drawLines(scene.linesPos, scene.linesCol);

            // 2. Translucent 3D-parallax breathing nebula mist (zero opaque black disc)
            const neb = scene.nebula;
            if (neb.radius > 0 && this.nebLoc) {
                gl.useProgram(this.nebulaProg);
                gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
                gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
                gl.enableVertexAttribArray(this.nebLoc.corner);
                gl.vertexAttribPointer(this.nebLoc.corner, 2, gl.FLOAT, false, 0, 0);
                const ext = neb.radius * JADE_EXTENT * 2;
                gl.uniform2f(this.nebLoc.scale, ext / this.width, ext / this.height);
                gl.uniform4f(this.nebLoc.life, neb.beat, neb.warm, neb.cool, neb.power);
                gl.uniform4f(this.nebLoc.field, neb.time, neb.arousal, neb.coexistence, 0.014 * Math.sin(neb.time * 1.12));
                gl.uniform2f(this.nebLoc.wake, neb.wakeAngle, neb.wakeOpacity);
                gl.uniformMatrix3fv(this.nebLoc.camBasis, false, neb.camBasis);
                gl.uniform4fv(this.nebLoc.attractors, neb.attractors3D);
                gl.uniform3fv(this.nebLoc.attrColors, neb.attractorColors);
                gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
                gl.disableVertexAttribArray(this.nebLoc.corner);
            }

            // 3. Front-hemisphere 5-line staves floating crisply in front of the mist
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
            drawTris(scene.coreFrontTrisPos, scene.coreFrontTrisCol);
            drawLines(scene.coreFrontLinesPos, scene.coreFrontLinesCol);

            // 4. Foreground real emotion stars
            if (scene.ptsPos.length) {
                gl.useProgram(this.pointProg);
                gl.uniformMatrix4fv(gl.getUniformLocation(this.pointProg, 'uMvp'), false, scene.mvp);
                gl.uniform1f(gl.getUniformLocation(this.pointProg, 'uDpr'), this.dpr);
                const pLoc = gl.getAttribLocation(this.pointProg, 'aPos');
                const cLoc = gl.getAttribLocation(this.pointProg, 'aCol');
                const sLoc = gl.getAttribLocation(this.pointProg, 'aSize');
                gl.bindBuffer(gl.ARRAY_BUFFER, this.dynPosBuf);
                gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(scene.ptsPos), gl.DYNAMIC_DRAW);
                gl.enableVertexAttribArray(pLoc);
                gl.vertexAttribPointer(pLoc, 3, gl.FLOAT, false, 0, 0);
                gl.bindBuffer(gl.ARRAY_BUFFER, this.dynColBuf);
                gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(scene.ptsCol), gl.DYNAMIC_DRAW);
                gl.enableVertexAttribArray(cLoc);
                gl.vertexAttribPointer(cLoc, 4, gl.FLOAT, false, 0, 0);
                gl.bindBuffer(gl.ARRAY_BUFFER, this.dynSizeBuf);
                gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(scene.ptsSize), gl.DYNAMIC_DRAW);
                gl.enableVertexAttribArray(sLoc);
                gl.vertexAttribPointer(sLoc, 1, gl.FLOAT, false, 0, 0);
                gl.drawArrays(gl.POINTS, 0, scene.ptsPos.length / 3);
            }
        }

        renderCanvas2D(scene) {
            const ctx = this.ctx2d;
            ctx.save();
            ctx.globalCompositeOperation = 'source-over';
            const bg = ctx.createRadialGradient(
                this.width * 0.5, this.height * 0.5, 6,
                this.width * 0.5, this.height * 0.5, Math.max(this.width, this.height) * 0.72,
            );
            bg.addColorStop(0, '#0d1e42');
            bg.addColorStop(0.55, '#060c1b');
            bg.addColorStop(1, '#040710');
            ctx.fillStyle = bg;
            ctx.fillRect(0, 0, this.width, this.height);
            ctx.globalCompositeOperation = 'lighter';
            const drawMesh = (tp, tc, lp, lc) => {
                for (let i = 0; i < tp.length; i += 9) {
                    const p0 = projectPoint([tp[i], tp[i + 1], tp[i + 2]], scene.mvp, this.width, this.height);
                    const p1 = projectPoint([tp[i + 3], tp[i + 4], tp[i + 5]], scene.mvp, this.width, this.height);
                    const p2 = projectPoint([tp[i + 6], tp[i + 7], tp[i + 8]], scene.mvp, this.width, this.height);
                    if (!p0.visible && !p1.visible && !p2.visible) continue;
                    const ci = (i / 3) * 4;
                    ctx.fillStyle = rgbCss([tc[ci], tc[ci + 1], tc[ci + 2]], tc[ci + 3] * 0.72);
                    ctx.beginPath();
                    ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y);
                    ctx.closePath();
                    ctx.fill();
                }
                ctx.lineWidth = 1.2;
                for (let i = 0; i < lp.length; i += 6) {
                    const p0 = projectPoint([lp[i], lp[i + 1], lp[i + 2]], scene.mvp, this.width, this.height);
                    const p1 = projectPoint([lp[i + 3], lp[i + 4], lp[i + 5]], scene.mvp, this.width, this.height);
                    if (!p0.visible && !p1.visible) continue;
                    const ci = (i / 3) * 4;
                    ctx.strokeStyle = rgbCss([lc[ci], lc[ci + 1], lc[ci + 2]], lc[ci + 3]);
                    ctx.beginPath();
                    ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y);
                    ctx.stroke();
                }
            };

            drawMesh(scene.trisPos, scene.trisCol, scene.linesPos, scene.linesCol);
            // Soft translucent breathing nebula mist in 2D fallback (zero black disc)
            const neb = scene.nebula;
            if (neb.radius > 0) {
                const size = neb.radius * (1 + 0.065 * neb.beat + 0.014 * Math.sin(neb.time * 1.12));
                const mass = neb.warm + neb.cool;
                const share = mass > 1e-6 ? neb.warm / mass : 0.5;
                const chroma = unit((mass - 0.015) / 0.24);
                const lerp = (a, b, f) => a + (b - a) * f;
                const r = Math.round(lerp(96, lerp(62, 246, share), chroma));
                const g = Math.round(lerp(186, lerp(176, 166, share), chroma));
                const b = Math.round(lerp(202, lerp(236, 98, share), chroma));
                ctx.save();
                ctx.translate(this.width * 0.5, this.height * 0.5);
                ctx.globalCompositeOperation = 'lighter';
                const gr = ctx.createRadialGradient(0, 0, 0, 0, 0, size * 1.15);
                gr.addColorStop(0, `rgba(${r},${g},${b},${(0.14 + 0.08 * neb.power).toFixed(3)})`);
                gr.addColorStop(0.5, `rgba(${r},${g},${b},${(0.07 + 0.04 * neb.power).toFixed(3)})`);
                gr.addColorStop(1, 'rgba(0,0,0,0)');
                ctx.fillStyle = gr;
                ctx.beginPath();
                ctx.arc(0, 0, size * 1.15, 0, TAU);
                ctx.fill();
                ctx.restore();
            }
            drawMesh(scene.coreFrontTrisPos, scene.coreFrontTrisCol, scene.coreFrontLinesPos, scene.coreFrontLinesCol);

            for (let i = 0; i < scene.ptsPos.length; i += 3) {
                const p = projectPoint([scene.ptsPos[i], scene.ptsPos[i + 1], scene.ptsPos[i + 2]], scene.mvp, this.width, this.height);
                if (!p.visible) continue;
                const ci = (i / 3) * 4;
                const rad = Math.max(1.2, scene.ptsSize[i / 3] * 0.42 * p.scale);
                const g = ctx.createRadialGradient(p.x, p.y, 0.5, p.x, p.y, rad);
                g.addColorStop(0, `rgba(255,255,255,${Math.max(0, Math.min(0.95, scene.ptsCol[ci + 3]))})`);
                g.addColorStop(0.35, rgbCss([scene.ptsCol[ci], scene.ptsCol[ci + 1], scene.ptsCol[ci + 2]], scene.ptsCol[ci + 3] * 0.85));
                g.addColorStop(1, 'rgba(0,0,0,0)');
                ctx.fillStyle = g;
                ctx.beginPath();
                ctx.arc(p.x, p.y, rad, 0, TAU);
                ctx.fill();
            }
            ctx.restore();
        }

        dispose() {
            this.disposed = true;
            this.stop();
            if (this.gl) {
                this.releaseWebGL(this.gl);
                this.gl.getExtension('WEBGL_lose_context')?.loseContext();
                this.gl = null;
            }
            this.fallbackLayer?.remove();
            this.fallbackLayer = null;
            this.ctx2d = null;
        }
    }

    // -------------------------------------------------------------------------
    // Sidebar Card State & Mini Live ECG Strip
    // -------------------------------------------------------------------------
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
        try { localStorage.setItem(EXPAND_KEY, next ? '1' : '0'); } catch { /* ignore */ }
    }

    function readHideFamilyPref() {
        try {
            return localStorage.getItem(HIDE_FAMILY_KEY) === '1';
        } catch {
            return false;
        }
    }

    function saveHideFamilyPref(next) {
        try { localStorage.setItem(HIDE_FAMILY_KEY, next ? '1' : '0'); } catch { /* ignore */ }
    }

    function shouldHideFamilyStrip(hidePref, matchedAgentId) {
        return Boolean(hidePref && matchedAgentId);
    }

    function isSidePaneShown() {
        const pane = document.getElementById('vcpSidePane');
        if (!pane) return false;
        return pane.getAttribute('aria-hidden') !== 'true';
    }

    let disposed = false;
    let expanded = readExpandedPref();
    let hideFamilyList = readHideFamilyPref();
    let loading = false;
    let lastFetchAt = 0;
    let serverOrigin = '';
    let preferredPath = 'auto';
    let agentsList = [];
    let currentChatName = '';
    let peekAgentName = '';
    let activeFocus = null;
    const detailCache = new Map();

    let refreshTimer = 0;
    let mountRetryTimer = 0;
    let headerObserver = null;
    let paneObserver = null;
    let unsubCoreFinished = null;
    let groupEl = null;
    let refs = null;

    const reduceMotionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)') || null;
    let astroHours = 0;
    let astroFocusId = null;
    let astroHoverId = null;
    let astroStageEl = null;
    let astroCanvasEl = null;
    let astroResizeObs = null;
    let astroTickBtns = [];
    let astroAffectRowMap = new Map();
    let astroReasonEl = null;
    let astroTeleEl = null;
    let astroAxisEls = new Map();
    let astroTianshuEl = null;
    let side3D = null;

    // Mini ECG strip + live mini 5-line musical staff emblem inside folded summary card
    let miniEcgRaf = 0;
    let miniEcgLastTs = 0;
    let miniEcgPhase = 0;
    let miniEcgTime = 0;
    let miniEcgSignal = readCoreSignal([], 0);
    let miniEcgColor = '#f59e0b';

    function normalizeAgentKey(value) {
        return String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '');
    }

    function extractParentheticalTokens(value) {
        const text = String(value ?? '').normalize('NFKC');
        const tokens = [];
        const re = /\(([^()]*)\)/g;
        let match;
        while ((match = re.exec(text))) {
            const token = normalizeAgentKey(match[1]);
            if (token && !tokens.includes(token)) tokens.push(token);
        }
        return tokens;
    }

    function stripParentheticals(value) {
        return normalizeAgentKey(String(value ?? '').normalize('NFKC').replace(/\([^()]*\)/g, ''));
    }

    function buildAgentNameLookup(agent) {
        const values = [agent?.name, ...(Array.isArray(agent?.aliases) ? agent.aliases : [])]
            .filter((v) => typeof v === 'string' && v.trim());
        const full = new Set();
        const bases = new Set();
        const parens = new Set();
        for (const value of values) {
            const norm = normalizeAgentKey(value);
            if (!norm) continue;
            full.add(norm);
            const base = stripParentheticals(value);
            if (base) bases.add(base);
            for (const token of extractParentheticalTokens(value)) parens.add(token);
        }
        return { full, bases, parens };
    }

    function findAgentByName(list, rawName) {
        const query = String(rawName ?? '').trim();
        if (!query || !Array.isArray(list) || list.length === 0) return '';
        const exactId = list.find((a) => a?.name === query);
        if (exactId) return exactId.name;
        const exactAliasMatches = list.filter((a) => Array.isArray(a?.aliases) && a.aliases.includes(query));
        if (exactAliasMatches.length === 1) return exactAliasMatches[0].name;
        if (exactAliasMatches.length > 1) return '';

        const lookups = list.map((agent) => ({ agent, keys: buildAgentNameLookup(agent) }));
        const uniqueName = (matches) => (matches.length === 1 ? matches[0].agent.name : '');

        const qFull = normalizeAgentKey(query);
        if (qFull) {
            const fullMatches = lookups.filter(({ keys }) => keys.full.has(qFull));
            if (fullMatches.length > 0) return uniqueName(fullMatches);
        }

        const qBase = stripParentheticals(query);
        if (qBase) {
            const baseMatches = lookups.filter(({ keys }) => keys.bases.has(qBase));
            if (baseMatches.length > 0) return uniqueName(baseMatches);
        }

        const qParens = extractParentheticalTokens(query);
        if (qParens.length > 0) {
            const parenMatches = lookups.filter(({ keys }) =>
                qParens.some((token) => keys.full.has(token) || keys.parens.has(token) || keys.bases.has(token))
            );
            if (parenMatches.length > 0) return uniqueName(parenMatches);
        }
        return '';
    }

    function resolveTargetName(list) {
        if (peekAgentName) {
            const peeked = findAgentByName(list, peekAgentName);
            if (peeked) return peeked;
        }
        if (currentChatName) {
            const current = findAgentByName(list, currentChatName);
            if (current) return current;
        }
        return '';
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

    async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 4500) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            const resp = await fetch(url, { method: 'GET', headers, signal: ctrl.signal });
            if (!resp.ok) return { ok: false, status: resp.status, data: null };
            const data = await resp.json();
            return { ok: true, status: resp.status, data };
        } catch {
            return { ok: false, status: 0, data: null };
        } finally {
            clearTimeout(timer);
        }
    }

    async function fetchWithLegacyFallback(primaryUrl, legacyUrl, options, timeoutMs) {
        const res = await fetchJsonWithTimeout(primaryUrl, options, timeoutMs);
        if (!res.ok && res.status === 404 && legacyUrl) {
            return fetchJsonWithTimeout(legacyUrl, options, timeoutMs);
        }
        return res;
    }

    function syncOverviewMemberMood(focus) {
        if (!focus?.agentId || !focus.multimodal) return;
        const row = agentsList.find((a) => a.name === focus.agentId);
        if (row) row.multimodal = { ...(row.multimodal || {}), ...focus.multimodal };
    }

    function normalizeAdminFocus(det) {
        if (!det || typeof det !== 'object') return null;
        const now = Date.now();
        const rawList = Array.isArray(det.affects?.raw) ? det.affects.raw : [];
        const rawById = new Map(rawList.map((r) => [r.id, r]));
        const active = (Array.isArray(det.affects?.active) ? det.affects.active : []).map((a) => enrichAffect(a, rawById));
        const echo = (Array.isArray(det.affects?.echo) ? det.affects.echo : []).map((a) => enrichAffect(a, rawById));
        const astroItems = buildUnifiedAstroItems(rawList.length > 0 ? rawList : [...active, ...echo], now, 6);
        const mm = normalizeMultimodal(det.multimodal, astroItems);
        const openThreads = Array.isArray(det.threads) ? det.threads.filter((t) => t.status === 'open') : [];
        const works = Array.isArray(det.works) ? det.works.filter((w) => w.status !== 'withdrawn') : [];
        const normalized = {
            agentId: det.agentId,
            paused: Boolean(det.meta?.paused),
            multimodal: mm,
            astroItems,
            affects: { active: active.slice(0, 8), echo: echo.slice(0, 6) },
            threads: openThreads.slice(0, 4),
            pills: (Array.isArray(det.pills) ? det.pills : []).slice(0, 3),
            upcomingMilestones: (Array.isArray(det.upcomingMilestones) ? det.upcomingMilestones : []).slice(0, 2),
            latestLeisure: (Array.isArray(det.leisureLogs) ? det.leisureLogs : []).find((r) => r && r.trigger_kind !== 'baseline') || null,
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
            latestLeisure: f.latestLeisure && f.latestLeisure.trigger_kind !== 'baseline' ? f.latestLeisure : null,
            astroItems,
            affects: { active: active.slice(0, 8), echo: echo.slice(0, 6) },
            multimodal: normalizeMultimodal(f.multimodal, astroItems),
        };
        syncOverviewMemberMood(normalized);
        return normalized;
    }

    async function loadCredentials() {
        const api = window.chatAPI;
        let origin = ''; let apiKey = '';
        try {
            const settings = await api?.loadSettings?.();
            origin = normalizeOrigin(settings?.vcpServerUrl);
            apiKey = typeof settings?.vcpApiKey === 'string' ? settings.vcpApiKey.trim() : '';
        } catch { /* ignore */ }
        return { origin, apiKey };
    }

    async function loadForumAuth() {
        try {
            const cfg = await window.chatAPI?.loadForumConfig?.();
            const user = typeof cfg?.username === 'string' ? cfg.username : '';
            const pass = typeof cfg?.password === 'string' ? cfg.password : '';
            if (user && pass) return encodeBasicAuth(user, pass);
        } catch { /* ignore */ }
        return '';
    }

    async function refreshData({ force = false, onlyTarget = '' } = {}) {
        if (disposed || loading) return;
        const { origin, apiKey } = await loadCredentials();
        if (!origin) { hideCard(); return; }
        serverOrigin = origin;

        const targetHint = onlyTarget || resolveTargetName(agentsList);
        if (!force && targetHint && detailCache.has(targetHint)) {
            const cached = detailCache.get(targetHint);
            if (Date.now() - cached.at < DETAIL_TTL_MS && agentsList.length > 0) {
                activeFocus = cached.focus;
                renderCard();
                return;
            }
        }

        loading = true;
        refs?.refreshBtn?.classList.add('is-spinning');
        try {
            if (apiKey && preferredPath !== 'admin') {
                const qs = targetHint ? `?agent=${encodeURIComponent(targetHint)}` : '';
                const res = await fetchWithLegacyFallback(`${origin}/v1/timegrain/status${qs}`, `${origin}/v1/agentsoul/status${qs}`, {
                    Authorization: `Bearer ${apiKey}`,
                });
                if (res.ok && res.data?.status === 'success' && Array.isArray(res.data.agents)) {
                    preferredPath = 'bearer';
                    agentsList = res.data.agents;
                    const resolved = resolveTargetName(agentsList);
                    if (!resolved) {
                        activeFocus = null;
                        lastFetchAt = Date.now();
                        renderCard();
                        return;
                    }
                    let rawFocus = null;
                    if (res.data.focus && res.data.focus.agentId === resolved) {
                        rawFocus = res.data.focus;
                    } else {
                        const second = await fetchWithLegacyFallback(
                            `${origin}/v1/timegrain/status?agent=${encodeURIComponent(resolved)}`,
                            `${origin}/v1/agentsoul/status?agent=${encodeURIComponent(resolved)}`,
                            { Authorization: `Bearer ${apiKey}` },
                        );
                        if (second.ok && second.data?.focus) rawFocus = second.data.focus;
                    }

                    if (rawFocus) {
                        let f = null;
                        if (!Array.isArray(rawFocus.affects?.astrolabe)) {
                            const basic = await loadForumAuth();
                            if (basic) {
                                const detRes = await fetchWithLegacyFallback(
                                    `${origin}/admin_api/time-grain/agent/${encodeURIComponent(rawFocus.agentId)}`,
                                    `${origin}/admin_api/agent-soul-v8/agent/${encodeURIComponent(rawFocus.agentId)}`,
                                    { Authorization: basic },
                                );
                                if (detRes.ok && detRes.data?.status === 'success') f = normalizeAdminFocus(detRes.data);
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
                if (res.status === 404) preferredPath = 'admin';
            }

            const basic = await loadForumAuth();
            if (!basic) { hideCard(); return; }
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
                lastFetchAt = Date.now();
                renderCard();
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
            refs?.refreshBtn?.classList.remove('is-spinning');
        }
    }

    function disposeSide3D() {
        if (astroResizeObs) {
            astroResizeObs.disconnect();
            astroResizeObs = null;
        }
        if (side3D) {
            side3D.dispose();
            side3D = null;
        }
    }

    function stopMiniEcgLoop() {
        if (miniEcgRaf) {
            cancelAnimationFrame(miniEcgRaf);
            miniEcgRaf = 0;
        }
        miniEcgLastTs = 0;
    }

    function paintMiniTianshu(impactGlow = 0) {
        const canvas = refs?.miniOrbCanvas;
        if (!canvas) return;
        const size = 44;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const px = Math.floor(size * dpr);
        if (canvas.width !== px || canvas.height !== px) {
            canvas.width = px;
            canvas.height = px;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, size, size);

        const reduced = Boolean(reduceMotionQuery?.matches);
        const t = reduced ? 0 : miniEcgTime;
        const beat = reduced ? 0 : systole(miniEcgPhase) * unit(miniEcgSignal.power);
        const cx = size * 0.5;
        const cy = size * 0.5;
        const scale = size * 1.46;

        // Soft translucent breathing nebula mist in the center (zero black disc)
        const warm = unit(miniEcgSignal.warm);
        const cool = unit(miniEcgSignal.cool);
        const mass = warm + cool;
        const share = mass > 1e-5 ? warm / mass : 0.5;
        const chroma = unit((mass - 0.015) / 0.24);
        const lerp = (a, b, f) => a + (b - a) * f;
        const mr = Math.round(lerp(96, lerp(62, 246, share), chroma));
        const mg = Math.round(lerp(186, lerp(176, 166, share), chroma));
        const mb = Math.round(lerp(202, lerp(236, 98, share), chroma));

        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        const nebR = 13.5 * (1 + 0.08 * beat + 0.05 * impactGlow);
        const neb = ctx.createRadialGradient(cx, cy, 0.5, cx, cy, nebR);
        neb.addColorStop(0, `rgba(${mr},${mg},${mb},${(0.24 + 0.12 * beat + 0.14 * impactGlow).toFixed(2)})`);
        neb.addColorStop(0.58, `rgba(${mr},${mg},${mb},${(0.09 + 0.05 * beat).toFixed(2)})`);
        neb.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = neb;
        ctx.beginPath();
        ctx.arc(cx, cy, nebR, 0, TAU);
        ctx.fill();

        // Project miniature dual counter-braided 3D 5-line musical staves
        const yaw = BASE_YAW + t * 0.34;
        const pitch = BASE_PITCH + Math.sin(t * 0.24) * 0.16;
        const model = mulMat4(rotXMat4(pitch), rotYMat4(yaw));
        const segs = 36;
        const lineWeights = [0.95, 0.66, 0.84, 0.66, 0.95];

        for (let bi = 0; bi < STAFF_BAND_SPECS.length; bi++) {
            let prev = sampleStaffCrossSection3D(bi, 0, t, miniEcgSignal, [], beat, 0.6, impactGlow, reduced);
            for (let j = 1; j <= segs; j++) {
                const theta = j === segs ? 0 : (j / segs) * TAU;
                const cur = sampleStaffCrossSection3D(bi, theta, t, miniEcgSignal, [], beat, 0.6, impactGlow, reduced);
                const mx = (prev.center[0] + cur.center[0]) * 0.5;
                const my = (prev.center[1] + cur.center[1]) * 0.5;
                const mz = (prev.center[2] + cur.center[2]) * 0.5;
                const camZ = model[2] * mx + model[6] * my + model[10] * mz;
                const depthFade = 0.48 + 0.52 * (Math.max(-1, Math.min(1, camZ / 0.25)) * 0.5 + 0.5);
                const rgb = [
                    (prev.color[0] + cur.color[0]) * 0.5,
                    (prev.color[1] + cur.color[1]) * 0.5,
                    (prev.color[2] + cur.color[2]) * 0.5,
                ];
                const boost = impactGlow * 0.55;
                const cr = rgb[0] + (1 - rgb[0]) * boost;
                const cg = rgb[1] + (1 - rgb[1]) * boost;
                const cb = rgb[2] + (1 - rgb[2]) * boost;

                for (let li = 0; li < STAFF_LINES_PER_BAND; li++) {
                    const a = prev.lines[li];
                    const b = cur.lines[li];
                    const ax = cx + (model[0] * a[0] + model[4] * a[1] + model[8] * a[2]) * scale;
                    const ay = cy - (model[1] * a[0] + model[5] * a[1] + model[9] * a[2]) * scale;
                    const bx = cx + (model[0] * b[0] + model[4] * b[1] + model[8] * b[2]) * scale;
                    const by = cy - (model[1] * b[0] + model[5] * b[1] + model[9] * b[2]) * scale;
                    const op = (0.34 + 0.34 * unit(miniEcgSignal.power) + 0.24 * impactGlow) * depthFade * lineWeights[li];
                    ctx.strokeStyle = rgbCss([cr, cg, cb], Math.min(0.95, op));
                    ctx.lineWidth = li === 0 || li === 4 ? 0.95 : 0.7;
                    ctx.beginPath();
                    ctx.moveTo(ax, ay);
                    ctx.lineTo(bx, by);
                    ctx.stroke();
                }
                prev = cur;
            }
        }
        ctx.restore();
    }

    function paintMiniEcg() {
        const canvas = refs?.miniEcgCanvas;
        if (!canvas || !refs?.ecgRow) return;
        const rect = refs.ecgRow.getBoundingClientRect();
        const w = Math.max(80, Math.floor(rect.width));
        const h = Math.max(20, Math.floor(rect.height));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const tw = Math.floor(w * dpr);
        const th = Math.floor(h * dpr);
        if (canvas.width !== tw || canvas.height !== th) {
            canvas.width = tw;
            canvas.height = th;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        const midY = h * 0.56;
        const power = unit(miniEcgSignal.power);
        const arousal = unit(miniEcgSignal.arousal);
        const reduced = Boolean(reduceMotionQuery?.matches);
        const t = reduced ? 0 : miniEcgTime;

        // Exact same inward heartbeat physics as the 3D armillary tether:
        // u = 0 (right edge) -> u = 1 (left edge flowing straight into the mini 5-line staff emblem).
        const phase = (miniEcgPhase + TETHER_PHASE_LEAD) % 1;
        const frontU = reduced ? 0.54 : (phase * 1.24 - 0.12);
        const echoFrontU = reduced ? 0.12 : (((phase + 0.52) % 1) * 1.24 - 0.12);
        const amp = (h * 0.44) * (0.58 + 0.42 * Math.sqrt(power));
        const steps = Math.max(76, Math.min(136, Math.floor(w * 0.72)));
        const padX = 2;
        const spanW = w - padX * 2;
        const baseRgb = hexToRgb01(miniEcgColor);

        const pts = [];
        for (let i = 0; i <= steps; i++) {
            const u = i / steps; // 0 = right, 1 = left (toward mini Tianshu)
            const x = padX + (1 - u) * spanW;
            const env = Math.min(1, Math.sin(Math.PI * u) * 2.55);
            const off1 = u - frontU;
            const off2 = u - echoFrontU;
            let val = 0;
            let crest = 0;
            if (power > 0.02) {
                const wave = ecgWaveform(off1, arousal) + 0.42 * ecgWaveform(off2, arousal);
                const murmur = reduced ? 0 : Math.sin(u * 22 - t * 3.8) * 0.065 * (0.4 + 0.6 * arousal);
                val = (wave + murmur) * env;
                const ph = Math.max(ecgPhosphor(off1, arousal), ecgPhosphor(off2, arousal) * 0.50);
                crest = Math.max(travelingPulse(u, phase) * 0.52, ph) * (0.48 + 0.52 * power);
            } else {
                val = Math.sin(u * 14 - t * 2.2) * 0.12 * env;
                crest = 0.22;
            }
            const y = Math.max(2, Math.min(h - 2, midY - val * amp));
            const edgeAlpha = Math.min(1, Math.sin(Math.PI * u) * 4.5);
            pts.push({ x, y, crest, edgeAlpha });
        }

        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        // Pass 1: Soft luminous halo ribbon (matches 3D pushFlowTo outer glow)
        for (let i = 1; i < pts.length; i++) {
            const a = pts[i - 1];
            const b = pts[i];
            const light = (a.crest + b.crest) * 0.5;
            const fade = Math.min(a.edgeAlpha, b.edgeAlpha);
            const haloAlpha = (0.06 + light * 0.28) * fade;
            ctx.strokeStyle = rgbCss(baseRgb, haloAlpha);
            ctx.lineWidth = 3.8 + light * 5.2;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
        }

        // Pass 2: Crisp blazing core ridge (blends into white-hot on the traveling R-peak)
        for (let i = 1; i < pts.length; i++) {
            const a = pts[i - 1];
            const b = pts[i];
            const light = (a.crest + b.crest) * 0.5;
            const fade = Math.min(a.edgeAlpha, b.edgeAlpha);
            const mixW = light * 0.72;
            const col = [
                baseRgb[0] + (1 - baseRgb[0]) * mixW,
                baseRgb[1] + (1 - baseRgb[1]) * mixW,
                baseRgb[2] + (1 - baseRgb[2]) * mixW,
            ];
            ctx.strokeStyle = rgbCss(col, (0.28 + light * 0.72) * fade);
            ctx.lineWidth = 1.25 + light * 1.45;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.stroke();
        }

        // Pass 3: Luminous spark riding the R-peak head as it races into Tianshu
        if (!reduced && power > 0.02 && frontU > 0.04 && frontU < 0.96) {
            const idx = Math.max(0, Math.min(pts.length - 1, Math.round(frontU * steps)));
            const head = pts[idx];
            const sg = ctx.createRadialGradient(head.x, head.y, 0.5, head.x, head.y, 7.5);
            sg.addColorStop(0, 'rgba(255,253,242,0.95)');
            sg.addColorStop(0.4, rgbCss(baseRgb, 0.55));
            sg.addColorStop(1, 'rgba(0,0,0,0)');
            ctx.fillStyle = sg;
            ctx.beginPath();
            ctx.arc(head.x, head.y, 7.5, 0, TAU);
            ctx.fill();
        }
        ctx.restore();

        // Sync impact resonance on the mini 5-line musical staff right beside this ECG wire
        const impact = reduced || power <= 0.02 ? 0 : Math.exp(-Math.pow((frontU - 0.98) / 0.14, 2)) * power;
        paintMiniTianshu(impact);
    }

    function miniEcgStep(ts) {
        miniEcgRaf = 0;
        if (disposed || groupEl?.hidden || !isSidePaneShown() || document.hidden) {
            stopMiniEcgLoop();
            return;
        }
        if (!miniEcgLastTs) miniEcgLastTs = ts;
        const dt = Math.min(0.05, (ts - miniEcgLastTs) / 1000);
        miniEcgLastTs = ts;
        miniEcgTime += dt;
        // Full real heartbeat cadence matching the 3D armillary engine
        miniEcgPhase = (miniEcgPhase + dt * miniEcgSignal.rate) % 1;
        paintMiniEcg();
        if (!reduceMotionQuery?.matches) {
            miniEcgRaf = requestAnimationFrame(miniEcgStep);
        }
    }

    function syncMiniEcgLoop() {
        if (disposed || groupEl?.hidden || !refs?.miniEcgCanvas) {
            stopMiniEcgLoop();
            return;
        }
        paintMiniEcg();
        if (reduceMotionQuery?.matches || !isSidePaneShown() || document.hidden) {
            stopMiniEcgLoop();
            return;
        }
        if (!miniEcgRaf) miniEcgRaf = requestAnimationFrame(miniEcgStep);
    }

    function hideCard() {
        stopMiniEcgLoop();
        disposeSide3D();
        if (groupEl) groupEl.hidden = true;
    }

    function getAstroAffects() {
        if (!activeFocus) return [];
        if (Array.isArray(activeFocus.astroItems)) return activeFocus.astroItems;
        return buildUnifiedAstroItems([...(activeFocus.affects?.active || []), ...(activeFocus.affects?.echo || [])], Date.now(), 6);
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
            astroReasonEl.style.setProperty('--focus-tone', color);
            astroReasonEl.textContent = focused.reason
                ? `${focused.moodLabel} ${pct}%（t½ ${focused.halfLifeHours}h）· ${focused.reason}`
                : `${focused.moodLabel} ${pct}%（t½ ${focused.halfLifeHours}h）`;
        }
        if (astroTeleEl) {
            const eng = side3D?.mode === 'webgl' ? '3D' : '2.5D';
            astroTeleEl.textContent = `TG // ${eng} · ${astroHours <= 0.05 ? '此刻' : `+${astroHours.toFixed(0)}h`}`;
        }
    }

    function syncSide3DLifecycle() {
        const items = getAstroAffects();
        const shouldLive = !disposed && expanded && !groupEl?.hidden && isSidePaneShown() && !document.hidden && items.length > 0 && Boolean(astroCanvasEl) && Boolean(astroStageEl);
        if (!shouldLive) {
            // Explicitly release WebGL context whenever collapsed, hidden, or empty (0 idle VRAM)
            disposeSide3D();
            return;
        }
        if (!side3D) {
            side3D = new SideArmillary3D(astroCanvasEl, astroStageEl, ({ axes, coreLabelOffset }) => {
                for (const ax of axes) {
                    const node = astroAxisEls.get(ax.id);
                    if (!node) continue;
                    node.style.left = `${ax.x.toFixed(1)}px`;
                    node.style.top = `${ax.y.toFixed(1)}px`;
                    node.style.opacity = ax.opacity.toFixed(2);
                }
                if (astroTianshuEl) {
                    astroTianshuEl.style.top = `calc(50% + ${coreLabelOffset}px)`;
                }
            });
            if (typeof ResizeObserver !== 'undefined') {
                astroResizeObs = new ResizeObserver(() => {
                    side3D?.resize();
                    side3D?.renderFrame();
                });
                astroResizeObs.observe(astroStageEl);
            }
        }
        side3D.resize();
        side3D.updateState(items, astroHours, astroFocusId, astroHoverId);
        syncAstroSelectionUi();
        if (!reduceMotionQuery?.matches) {
            side3D.start();
        }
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
        refreshBtn.appendChild(svgIcon([{ d: 'M21 12a9 9 0 1 1-2.64-6.36' }, { d: 'M21 3v6h-6' }]));
        refreshBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            void refreshData({ force: true });
        });

        const openBtn = el('button', 'vcp-as-icon-btn');
        openBtn.type = 'button';
        openBtn.title = '打开 TimeGrain 管理端';
        openBtn.setAttribute('aria-label', '打开 TimeGrain 管理端');
        openBtn.appendChild(svgIcon([{ d: 'M7 17 17 7' }, { d: 'M7 7h10v10' }]));
        openBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openExternalManager(activeFocus?.agentId || resolveTargetName(agentsList), 'mood');
        });

        actions.append(refreshBtn, openBtn);
        header.append(headLeft, actions);

        const card = el('div', 'vcp-as-card');
        card.setAttribute('data-tone', 'neutral');

        const summaryBtn = el('div', 'vcp-as-summary-btn');
        summaryBtn.setAttribute('role', 'button');
        summaryBtn.setAttribute('tabindex', '0');
        summaryBtn.setAttribute('aria-expanded', String(expanded));
        const toggleDrawer = () => {
            expanded = !expanded;
            saveExpandedPref(expanded);
            card.classList.toggle('is-expanded', expanded);
            summaryBtn.setAttribute('aria-expanded', String(expanded));
            syncSide3DLifecycle();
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
        orb.setAttribute('aria-hidden', 'true');
        const miniOrbCanvas = el('canvas', 'vcp-as-orb-canvas');
        orb.appendChild(miniOrbCanvas);

        const heroBody = el('div', 'vcp-as-hero-body');
        const moodLine = el('div', 'vcp-as-mood-line');
        const moodTitle = el('span', 'vcp-as-mood-title', '读取中…');
        const stageChip = el('span', 'vcp-as-stage-chip', '澄明');
        moodLine.append(moodTitle, stageChip);

        const ecgRow = el('div', 'vcp-as-ecg-row');
        ecgRow.title = '实时心脉律动（随情绪起伏与强度变化）';
        const miniEcgCanvas = el('canvas', 'vcp-as-mini-ecg');
        miniEcgCanvas.setAttribute('aria-hidden', 'true');
        ecgRow.appendChild(miniEcgCanvas);

        heroBody.append(moodLine, ecgRow);

        const rightMeta = el('div', 'vcp-as-right-meta');
        const miniBadges = el('div', 'vcp-as-mini-badges');
        const chevron = svgIcon([{ d: 'm6 9 6 6 6-6' }]);
        chevron.classList.add('vcp-as-chevron');
        rightMeta.append(miniBadges, chevron);

        heroRow.append(orb, heroBody, rightMeta);
        const whisper = el('p', 'vcp-as-whisper');
        summaryBtn.append(heroRow, whisper);

        const drawerOuter = el('div', 'vcp-as-drawer-outer');
        const drawerInner = el('div', 'vcp-as-drawer-inner');
        const drawerContent = el('div', 'vcp-as-drawer-content');
        drawerInner.appendChild(drawerContent);
        drawerOuter.appendChild(drawerInner);

        const familyStrip = el('div', 'vcp-as-family-strip');
        card.append(summaryBtn, drawerOuter, familyStrip);
        card.classList.toggle('is-expanded', expanded);
        group.append(header, card);

        refs = {
            targetTag, refreshBtn, openBtn, card, summaryBtn,
            moodTitle, stageChip, ecgRow, miniEcgCanvas, miniOrbCanvas,
            miniBadges, whisper, drawerContent, familyStrip,
        };
        return group;
    }

    function renderDrawer(focus) {
        const container = refs.drawerContent;
        disposeSide3D();
        astroStageEl = null;
        astroCanvasEl = null;
        astroTickBtns = [];
        astroAffectRowMap = new Map();
        astroReasonEl = null;
        astroTeleEl = null;
        astroAxisEls = new Map();
        astroTianshuEl = null;
        container.replaceChildren();
        const agentId = focus.agentId;

        const allAffects = getAstroAffects();
        if (astroFocusId && !allAffects.some((a) => a.id === astroFocusId)) astroFocusId = null;

        // 1. Live True-3D Armillary (dual 5-line musical staves + breathing nebula + ECG tethers)
        const affSec = el('div', 'vcp-as-section');
        const affHead = el('div', 'vcp-as-sec-head');
        affHead.appendChild(el('span', 'vcp-as-sec-title', '三维心境星仪'));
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
                    side3D?.updateState(allAffects, astroHours, astroFocusId, astroHoverId);
                    syncAstroSelectionUi();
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
            canvas.setAttribute('aria-label', '三维心境星仪：双股五线谱天枢与心电心脉弦，拖拽旋转，双击归位');

            const hudTop = el('div', 'vcp-as-astro-hud-top');
            const resetBtn = el('button', 'vcp-as-astro-reset', '归位');
            resetBtn.type = 'button';
            resetBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                side3D?.resetView();
            });
            hudTop.append(resetBtn);

            const axisLayer = el('div', 'vcp-as-axis-layer');
            axisLayer.setAttribute('aria-hidden', 'true');
            for (const def of AXIS_POLES_DEF) {
                const pole = el('span', 'vcp-as-axis-pole', def.label);
                pole.style.color = def.color;
                axisLayer.appendChild(pole);
                astroAxisEls.set(def.id, pole);
            }

            const tianshuLbl = el('div', 'vcp-as-tianshu-lbl', '天枢');
            tianshuLbl.setAttribute('aria-hidden', 'true');
            const hint = el('div', 'vcp-as-astro-hint', '拖拽旋转 · 双击归位');

            // 3D drag / star pick / wheel zoom interactions
            stage.addEventListener('pointerdown', (e) => {
                if (e.target.closest('button')) return;
                e.stopPropagation();
                stage.setPointerCapture?.(e.pointerId);
                side3D?.startDrag(e.clientX, e.clientY);
            });
            stage.addEventListener('pointermove', (e) => {
                if (!side3D) return;
                if (side3D.dragging) {
                    side3D.dragMove(e.clientX, e.clientY);
                    return;
                }
                const rect = canvas.getBoundingClientRect();
                const hit = side3D.findHit(e.clientX - rect.left, e.clientY - rect.top);
                if (hit !== astroHoverId) {
                    astroHoverId = hit;
                    side3D.updateState(allAffects, astroHours, astroFocusId, astroHoverId);
                    syncAstroSelectionUi();
                }
            });
            stage.addEventListener('pointerup', (e) => {
                if (!side3D) return;
                const moved = side3D.dragMoved;
                side3D.endDrag();
                if (!moved && !e.target.closest('button')) {
                    const rect = canvas.getBoundingClientRect();
                    const hit = side3D.findHit(e.clientX - rect.left, e.clientY - rect.top);
                    if (hit) {
                        astroFocusId = hit;
                        side3D.updateState(allAffects, astroHours, astroFocusId, astroHoverId);
                        syncAstroSelectionUi();
                    }
                }
            });
            stage.addEventListener('pointercancel', () => side3D?.endDrag());
            stage.addEventListener('pointerleave', () => {
                if (astroHoverId) {
                    astroHoverId = null;
                    side3D?.updateState(allAffects, astroHours, astroFocusId, astroHoverId);
                    syncAstroSelectionUi();
                }
            });
            stage.addEventListener('dblclick', (e) => {
                e.stopPropagation();
                side3D?.resetView();
            });
            stage.addEventListener('wheel', (e) => {
                if (!e.shiftKey || !side3D) return;
                e.preventDefault();
                side3D.nudgeZoom(e.deltaY > 0 ? -0.09 : 0.09);
            }, { passive: false });

            stage.append(canvas, axisLayer, tianshuLbl, hudTop, hint);
            astroWrap.appendChild(stage);
            astroStageEl = stage;
            astroCanvasEl = canvas;
            astroTianshuEl = tianshuLbl;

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
                const name = el('span', 'vcp-as-affect-name', a.moodLabel || a.kind);
                const track = el('div', 'vcp-as-affect-track');
                const fill = el('div', 'vcp-as-affect-fill');
                fill.style.background = color;
                track.appendChild(fill);
                const pctEl = el('span', 'vcp-as-affect-pct', '0%');
                row.append(dot, name, track, pctEl);
                row.addEventListener('click', (e) => {
                    e.stopPropagation();
                    astroFocusId = a.id;
                    side3D?.updateState(allAffects, astroHours, astroFocusId, astroHoverId);
                    syncAstroSelectionUi();
                });
                row.addEventListener('pointerenter', () => {
                    astroHoverId = a.id;
                    side3D?.updateState(allAffects, astroHours, astroFocusId, astroHoverId);
                    syncAstroSelectionUi();
                });
                row.addEventListener('pointerleave', () => {
                    if (astroHoverId === a.id) {
                        astroHoverId = null;
                        side3D?.updateState(allAffects, astroHours, astroFocusId, astroHoverId);
                        syncAstroSelectionUi();
                    }
                });
                astroAffectRowMap.set(a.id, { row, fill, pct: pctEl });
                affSec.appendChild(row);
            }

            syncAstroSelectionUi();
            requestAnimationFrame(() => syncSide3DLifecycle());
        }
        container.appendChild(affSec);

        // 2. Open threads (no redundant manager link here; top-right ↗ handles manager navigation)
        const threads = Array.isArray(focus.threads) ? focus.threads.slice(0, 3) : [];
        if (threads.length > 0) {
            const thrSec = el('div', 'vcp-as-section');
            const thrHead = el('div', 'vcp-as-sec-head');
            thrHead.appendChild(el('span', 'vcp-as-sec-title', '心里惦记'));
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

        // 3. Pills / Milestones / Leisure / Latest Work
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
                let d = Number.isFinite(Number(m.daysUntil)) ? Number(m.daysUntil)
                    : Number.isFinite(Number(m.daysDiff)) ? Number(m.daysDiff) : NaN;
                if (!Number.isFinite(d) && typeof m.event_date === 'string') {
                    const parts = m.event_date.split('-').map(Number);
                    if (parts.length === 3 && parts.every(Number.isFinite)) {
                        const today = new Date();
                        today.setHours(0, 0, 0, 0);
                        const target = m.annual === 1
                            ? new Date(today.getFullYear(), parts[1] - 1, parts[2])
                            : new Date(parts[0], parts[1] - 1, parts[2]);
                        if (m.annual === 1 && target.getTime() < today.getTime() - 86400000) {
                            target.setFullYear(today.getFullYear() + 1);
                        }
                        d = Math.round((target.getTime() - today.getTime()) / 86400000);
                    }
                }
                const dayHint = !Number.isFinite(d)
                    ? (m.event_date || '纪念日')
                    : d === 0 ? '今天' : d === -1 ? '昨天' : d > 0 ? `${d}天后` : `${Math.abs(d)}天前`;
                row.append(el('span', 'vcp-as-kind-badge is-rose', dayHint), el('span', 'vcp-as-item-text', m.title));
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

        // 4. Footer launcher
        const foot = el('div', 'vcp-as-drawer-foot');
        const hideListBtn = el('button', 'vcp-as-foot-btn', '关闭列表');
        hideListBtn.type = 'button';
        hideListBtn.setAttribute('aria-pressed', String(hideFamilyList));
        hideListBtn.classList.toggle('is-active', hideFamilyList);
        hideListBtn.title = hideFamilyList ? '点击显示下方成员列表' : '点击隐藏下方成员列表';
        hideListBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            hideFamilyList = !hideFamilyList;
            saveHideFamilyPref(hideFamilyList);
            hideListBtn.setAttribute('aria-pressed', String(hideFamilyList));
            hideListBtn.classList.toggle('is-active', hideFamilyList);
            hideListBtn.title = hideFamilyList ? '点击显示下方成员列表' : '点击隐藏下方成员列表';
            renderFamilyStrip(agentId);
        });
        const extBtn = el('button', 'vcp-as-foot-btn is-primary', '打开完整管理端 ↗');
        extBtn.type = 'button';
        extBtn.addEventListener('click', () => openExternalManager(agentId, 'mood'));
        foot.append(hideListBtn, extBtn);
        container.appendChild(foot);
    }

    function renderFamilyStrip(activeName) {
        const strip = refs.familyStrip;
        const matchedAgentId = findAgentByName(agentsList, currentChatName);
        strip.replaceChildren();
        if (agentsList.length <= 1 || shouldHideFamilyStrip(hideFamilyList, matchedAgentId)) {
            strip.hidden = true;
            return;
        }
        strip.hidden = false;
        for (const member of agentsList) {
            const chip = el('button', 'vcp-as-chip');
            chip.type = 'button';
            const mTone = TONE_COLORS[member.multimodal?.warmthHint] || TONE_COLORS.neutral;
            chip.style.setProperty('--chip-tone', mTone);
            chip.classList.toggle('is-active', member.name === activeName);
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
                if (member.name === matchedAgentId) peekAgentName = '';
                else peekAgentName = member.name;
                astroFocusId = null;
                astroHoverId = null;
                void refreshData({ force: false, onlyTarget: member.name });
            });
            strip.appendChild(chip);
        }
    }

    function renderUnmatchedCard() {
        stopMiniEcgLoop();
        disposeSide3D();
        refs.targetTag.classList.remove('is-peek');
        refs.targetTag.textContent = '· 未匹配';
        refs.targetTag.title = '当前聊天对象未匹配到「岁月有痕」成员';
        refs.card.setAttribute('data-tone', 'neutral');
        refs.card.classList.remove('is-paused');
        refs.card.classList.toggle('is-expanded', expanded);
        refs.summaryBtn.setAttribute('aria-expanded', String(expanded));
        refs.moodTitle.textContent = '未匹配到当前成员';
        refs.stageChip.textContent = '—';
        refs.miniBadges.replaceChildren();
        refs.whisper.textContent = agentsList.length > 1
            ? '当前聊天的 Agent 未匹配到「岁月有痕」成员，可在下方切换查看。'
            : '当前聊天的 Agent 未匹配到「岁月有痕」成员。';
        refs.whisper.hidden = false;
        try {
            const canvas = refs.miniEcgCanvas;
            if (canvas) {
                const ctx = canvas.getContext('2d');
                if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
            }
        } catch { /* ignore */ }
        refs.drawerContent.replaceChildren();
        refs.drawerContent.appendChild(el('div', 'vcp-as-empty-line', '当前聊天的 Agent 未匹配到「岁月有痕」成员'));
        renderFamilyStrip('');
    }

    function renderCard() {
        if (!groupEl || !refs || agentsList.length === 0) {
            hideCard();
            return;
        }
        groupEl.hidden = false;

        const targetName = resolveTargetName(agentsList);
        if (!targetName) {
            renderUnmatchedCard();
            return;
        }
        const overviewRow = agentsList.find((a) => a.name === targetName);
        if (!overviewRow) {
            renderUnmatchedCard();
            return;
        }
        const focus = (activeFocus && activeFocus.agentId === targetName) ? activeFocus : {
            agentId: overviewRow.name,
            paused: overviewRow.paused,
            multimodal: normalizeMultimodal(overviewRow.multimodal, []),
            astroItems: [],
            affects: { active: [], echo: [] },
            threads: [],
            pills: [],
            upcomingMilestones: [],
            latestLeisure: null,
            latestWork: null,
        };

        const matchedAgentId = findAgentByName(agentsList, currentChatName);
        const matchedChat = Boolean(matchedAgentId && matchedAgentId === focus.agentId);
        const peekedAgentId = peekAgentName ? findAgentByName(agentsList, peekAgentName) : '';
        const isPeeking = Boolean(peekedAgentId && peekedAgentId === focus.agentId && !matchedChat);
        refs.targetTag.classList.toggle('is-peek', isPeeking);
        if (isPeeking) {
            refs.targetTag.textContent = `预览 ${focus.agentId} ×`;
            refs.targetTag.title = '点击回到当前聊天对象';
        } else if (matchedChat) {
            refs.targetTag.textContent = `· ${focus.agentId}`;
            refs.targetTag.title = '正跟随当前聊天对象';
        } else {
            refs.targetTag.textContent = `· ${focus.agentId}`;
            refs.targetTag.title = '点击下方脉搏条可切换成员';
        }

        const mm = focus.multimodal;
        const astroItems = Array.isArray(focus.astroItems) ? focus.astroItems : [];
        miniEcgSignal = readCoreSignal(astroItems, 0);
        miniEcgColor = astroItems[0] ? affectColor(astroItems[0]) : (TONE_COLORS[mm.warmthHint] || TONE_COLORS.neutral);

        const beatSec = Math.max(1.8, Math.min(4.6, 2.2 / Math.max(0.45, miniEcgSignal.rate)));
        groupEl.style.setProperty('--as-beat-dur', `${beatSec.toFixed(2)}s`);
        refs.card.setAttribute('data-tone', mm.warmthHint || 'neutral');
        refs.card.classList.toggle('is-paused', Boolean(focus.paused));
        refs.card.classList.toggle('is-expanded', expanded);
        refs.summaryBtn.setAttribute('aria-expanded', String(expanded));

        const spMain = computeSideSpectrum(mm, astroItems.length > 0 ? astroItems : (focus.affects?.active || []));
        refs.moodTitle.textContent = focus.paused ? `${spMain.headline}（已暂停）` : spMain.headline;

        const astroActiveCnt = astroItems.filter((a) => (a.initAtNow ?? a.intensity ?? 0) >= 0.30).length;
        const astroEchoCnt = astroItems.filter((a) => {
            const v = a.initAtNow ?? a.intensity ?? 0;
            return v >= 0.10 && v < 0.30;
        }).length;
        const activeCnt = Number.isFinite(Number(overviewRow.activeAffectsCount)) ? Number(overviewRow.activeAffectsCount) : astroActiveCnt;
        const echoCnt = Number.isFinite(Number(overviewRow.echoAffectsCount)) ? Number(overviewRow.echoAffectsCount) : astroEchoCnt;
        refs.stageChip.textContent = activeCnt > 0 || echoCnt > 0 ? `燃${activeCnt} · 余${echoCnt}` : '澄明';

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

        syncMiniEcgLoop();
        renderDrawer(focus);
        renderFamilyStrip(focus.agentId);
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
                astroFocusId = null;
                astroHoverId = null;
                void refreshData({ force: false });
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
                    syncMiniEcgLoop();
                    syncSide3DLifecycle();
                    if (Date.now() - lastFetchAt > STALE_VISIBLE_MS) {
                        void refreshData({ force: true });
                    }
                } else if (!shown && wasShown) {
                    stopMiniEcgLoop();
                    disposeSide3D();
                }
                wasShown = shown;
            });
            paneObserver.observe(pane, { attributes: true, attributeFilter: ['aria-hidden', 'class'] });
        }

        const onReplyEnd = () => {
            if (disposed) return;
            detailCache.delete(currentChatName);
            scheduleRefresh(STREAM_DEBOUNCE_MS, true);
        };
        // 回复由聊天核心结束（chat-core:finished）
        unsubCoreFinished = window.chatAPI?.onChatCoreFinished?.((evt) => {
            if (evt?.phase !== 'failed') onReplyEnd();
        });
    }

    function tryMount(attempts = 0) {
        if (disposed) return;
        const toolsSection = document.querySelector('#sidePaneViewLauncher section[data-launcher-section="tools"]');
        if (!toolsSection) {
            if (attempts < 40) mountRetryTimer = setTimeout(() => tryMount(attempts + 1), 250);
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
            stopMiniEcgLoop();
            disposeSide3D();
        } else {
            syncMiniEcgLoop();
            syncSide3DLifecycle();
        }
    }

    function openManagerShortcut() {
        openExternalManager(activeFocus?.agentId || resolveTargetName(agentsList), 'mood');
    }

    let registeredCommand = false;
    function registerCommands() {
        const commands = window.VCPContributions?.commands;
        if (!commands?.register || commands.get?.('timegrain.open-cockpit')) return;
        try {
            commands.register({
                id: 'timegrain.open-cockpit',
                title: '打开岁月有痕管理端',
                handler: () => openManagerShortcut(),
            });
            registeredCommand = true;
        } catch { /* ignore */ }
    }

    function destroy() {
        disposed = true;
        if (registeredCommand) {
            try { window.VCPContributions?.commands?.unregister?.('timegrain.open-cockpit'); } catch { /* ignore */ }
            registeredCommand = false;
        }
        stopMiniEcgLoop();
        disposeSide3D();
        clearTimeout(refreshTimer);
        clearTimeout(mountRetryTimer);
        headerObserver?.disconnect();
        headerObserver = null;
        paneObserver?.disconnect();
        paneObserver = null;
        unsubCoreFinished?.();
        unsubCoreFinished = null;
        document.removeEventListener('visibilitychange', onVisibilityChange);
        groupEl?.remove();
        groupEl = null;
        refs = null;
    }

    document.addEventListener('visibilitychange', onVisibilityChange);
    registerCommands();
    window.VCPFrontendPlugins?.register(PLUGIN_ID, {
        destroy,
        refresh: () => refreshData({ force: true }),
        openManager: openManagerShortcut,
        openCockpit: openManagerShortcut,
    });
    tryMount(0);
})();
