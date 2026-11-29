// Musicmodules/music-lyrics.js
// 歌词获取、解析、渲染、动画

function getScrollingLyricWordTexts(line) {
    const texts = line.words.map(word => word.text ?? '');
    const original = (line.original || line.fullText || '').trim();
    const joined = texts.join('');
    const collapse = text => text.trim().replace(/\s+/g, ' ');
    const strip = text => text.replace(/\s+/g, '');

    // 模拟逐词计时可能丢掉空格。只在正文和词元逐字符对齐时借用正文的词界。
    if (/\s/.test(original) && collapse(joined) !== collapse(original) && strip(joined) === strip(original)) {
        const characters = original.match(/\S\s*/gu);
        let cursor = 0;
        return texts.map(text => strip(text).replace(/\S/gu, () => characters[cursor++]));
    }
    return texts;
}

function setupLyrics(app) {
    app.disposeCurrentLyricsQuery = app.api?.onMusicCurrentLyricsRequest?.(({ requestId }) => {
        const cur = app.playlist?.[app.currentTrackIndex];
        const track = app.pendingTrackPath
            ? (cur && cur.path === app.pendingTrackPath ? cur : app.playlist.find(candidate => candidate.path === app.pendingTrackPath))
            : null;
        // 只选取正文，避免把逐字词元、音源路径或凭据带入工具结果。
        app.api?.sendMusicCurrentLyricsResponse?.({
            requestId,
            snapshot: {
                track: track ? {
                    title: app.stripAudioExtension?.(track.title) || track.title || '',
                    artist: track.artist || '',
                    album: track.album || ''
                } : null,
                lines: track ? app.currentLyrics.map(line => ({
                    original: line.original || line.fullText || '',
                    translation: line.translation || '',
                    romanization: line.romanization || ''
                })) : [],
                // 刚切歌、还在找词时别让 AI 以为这首没有歌词。
                loading: Boolean(track) && !app.currentLyrics.length
                    && app.lyricsLoadingToken != null && app.lyricsLoadingToken === app.lyricsRequestToken
            }
        });
    });

    const lyricSearchMisses = new Map();
    const LYRIC_MISS_TTL_MS = 10 * 60 * 1000;
    const LYRIC_SEARCH_SETTLE_MS = 500;
    let settleTimer = null;
    let settleResolve = null;
    const cancelSettleTimer = () => {
        if (settleTimer) {
            clearTimeout(settleTimer);
            settleTimer = null;
        }
        if (settleResolve) {
            const done = settleResolve;
            settleResolve = null;
            done();
        }
    };

    // 找词期间记下这次请求；被新请求或手选歌词取代后自然不算在找。
    app.fetchAndDisplayLyrics = async (...args) => {
        const run = loadLyrics(...args);
        const token = app.lyricsRequestToken;
        app.lyricsLoadingToken = token;
        try {
            return await run;
        } finally {
            if (app.lyricsLoadingToken === token) app.lyricsLoadingToken = null;
        }
    };

    const loadLyrics = async (artist, title, options = {}) => {
        app.resetLyrics();
        const requestToken = app.lyricsRequestToken;
        if (!app.api?.getMusicLyrics) return;

        const rawTitle = String(title || '').trim();
        const normalizedTitle = app.stripAudioExtension?.(rawTitle) || rawTitle;
        // 未知时长保持未知，不能借用上一首的播放状态参与匹配评分。
        const duration = Number.isFinite(Number(options.duration)) && Number(options.duration) > 0
            ? Number(options.duration) : 0;
        const album = options.album || '';

        // 先按原始标题读取，兼容历史上以“歌名.flac”保存的缓存；
        // 未命中时再读取规范化标题，新下载一律不携带音频扩展名。
        let cached = null;
        try {
            cached = await app.api.getMusicLyrics({
                artist,
                title: rawTitle,
                rawObject: true,
                // 歌曲文件旁边同名的 .ttml / .lrc 优先
                path: typeof options.path === 'string' ? options.path : undefined,
                serverId: options.serverId
            });
            if (requestToken !== app.lyricsRequestToken) return;
            if (!cached && normalizedTitle && normalizedTitle !== rawTitle) {
                cached = await app.api.getMusicLyrics({
                    artist,
                    title: normalizedTitle,
                    rawObject: true
                });
                if (requestToken !== app.lyricsRequestToken) return;
            }
        } catch (error) {
            // 读本地歌词本身出错：以前停在「正在加载歌词…」不动
            if (requestToken !== app.lyricsRequestToken) return;
            console.error('Failed to read saved lyrics:', error);
            app.lyricsList.innerHTML = '<li class="no-lyrics">歌词读取失败，可以点「获取歌词」重新找一份</li>';
            return;
        }

        if (cached) {
            if (typeof cached === 'object' && Array.isArray(cached.lines)) {
                app.currentLyricsData = cached;
                app.currentLyrics = app.normalizeStructuredLyrics(cached);
            } else if (typeof cached === 'string') {
                app.currentLyrics = app.parseLrc(cached);
            }
            if (!app.currentLyrics.length) {
                app.currentLyricsPlain = plainLyricCount(cached);
                // 有歌词文件，但里面一句带时间的都没有（纯文本歌词、乱码、只有标题信息）：以前歌词区一片空白
                app.lyricsList.innerHTML = '<li class="no-lyrics">这份歌词没有时间轴，没法跟着歌走；可以点「获取歌词」换一份</li>';
                return;
            }
            app.renderLyrics();
        } else {
            // 这首歌刚搜过且没有结果：短时间内不再重复联网搜一遍。
            const missKey = `${artist || ''}\u0000${normalizedTitle}`;
            if ((lyricSearchMisses.get(missKey) || 0) > Date.now()) {
                app.lyricsList.innerHTML = '<li class="no-lyrics">暂无歌词</li>';
                return;
            }

            // 自动下载与手动搜索严格复用同一条候选搜索、解析和写盘链路。
            // 这避免单体 fetchMusicLyrics 接口与手动候选接口出现 provider 行为差异。
            app.lyricsList.innerHTML = '<li class="no-lyrics">正在找歌词…</li>';
            // 连续切歌时路过的歌不联网：停留片刻仍是这首才开始搜索；切歌或卸载时立刻清掉等待计时器。
            cancelSettleTimer();
            await new Promise(resolve => {
                settleResolve = resolve;
                settleTimer = setTimeout(() => {
                    settleTimer = null;
                    settleResolve = null;
                    resolve();
                }, LYRIC_SEARCH_SETTLE_MS);
            });
            if (requestToken !== app.lyricsRequestToken) return;
            try {
                let fetched = null;
                // 搜索或下载本身失败（多半是断网）不算「这首没有歌词」：不记进短期不再搜的名单，
                // 网络好了再放这首就会重新找。
                let failed = false;
                if (app.api.searchMusicLyricsCandidates && app.api.applyMusicLyricsCandidate) {
                    const searchResult = await app.api.searchMusicLyricsCandidates({
                        artist,
                        title: normalizedTitle,
                        durationMs: Math.round(duration * 1000),
                        album
                    });
                    if (requestToken !== app.lyricsRequestToken) return;
                    if (searchResult?.success === false) failed = true;

                    const durationDifference = candidate => duration > 0 && candidate.durationMs > 0
                        ? Math.abs(candidate.durationMs - duration * 1000) : Infinity;
                    // 不依赖接口返回顺序；质量特性只能在匹配分相同时打破平局。
                    const bestCandidate = (searchResult?.success ? [...(searchResult.candidates || [])] : [])
                        .filter(candidate => candidate?.candidateKey
                            && Number.isFinite(Number(candidate.matchScore))
                            && Number(candidate.matchScore) >= 60)
                        .sort((a, b) => b.matchScore - a.matchScore
                            || Number(b.isWordByWord) - Number(a.isWordByWord)
                            || durationDifference(a) - durationDifference(b))[0];
                    if (bestCandidate?.candidateKey) {
                        const applyResult = await app.api.applyMusicLyricsCandidate({
                            candidateKey: bestCandidate.candidateKey,
                            artist,
                            title: normalizedTitle
                        });
                        if (requestToken !== app.lyricsRequestToken) return;
                        if (!applyResult?.success) failed = true;
                        if (applyResult?.success && applyResult.lyrics) {
                            fetched = applyResult.lyrics;
                            console.log(
                                '[MusicLyrics] Automatic candidate applied:',
                                bestCandidate.sourceLabel || bestCandidate.source,
                                `${bestCandidate.matchScore}%`,
                                bestCandidate.isWordByWord ? 'word-by-word' : 'line-level'
                            );
                        }
                    }
                } else if (app.api.fetchMusicLyrics) {
                    // 兼容尚未暴露候选 IPC 的旧预加载环境。
                    fetched = await app.api.fetchMusicLyrics({
                        artist,
                        title: normalizedTitle,
                        duration,
                        durationMs: Math.round(duration * 1000),
                        album,
                        rawObject: true
                    });
                    if (requestToken !== app.lyricsRequestToken) return;
                }

                if (fetched) {
                    if (typeof fetched === 'object' && Array.isArray(fetched.lines)) {
                        app.currentLyricsData = fetched;
                        app.currentLyrics = app.normalizeStructuredLyrics(fetched);
                    } else if (typeof fetched === 'string') {
                        app.currentLyrics = app.parseLrc(fetched);
                    }
                    if (app.currentLyrics.length) app.renderLyrics();
                    else {
                        app.currentLyricsPlain = plainLyricCount(fetched);
                        app.lyricsList.innerHTML = app.currentLyricsPlain ? '<li class="no-lyrics">这份歌词没有时间轴，没法跟着歌走；可以点「获取歌词」换一份</li>' : '<li class="no-lyrics">暂无歌词</li>';
                    }
                } else if (failed) {
                    app.lyricsList.innerHTML = '<li class="no-lyrics">歌词获取失败，检查网络后重新播放这首</li>';
                } else {
                    if (lyricSearchMisses.size >= 256) lyricSearchMisses.delete(lyricSearchMisses.keys().next().value);
                    lyricSearchMisses.set(missKey, Date.now() + LYRIC_MISS_TTL_MS);
                    app.lyricsList.innerHTML = '<li class="no-lyrics">暂无歌词</li>';
                }
            } catch (error) {
                if (requestToken !== app.lyricsRequestToken) return;
                console.error('Failed to fetch lyrics from network:', error);
                app.lyricsList.innerHTML = '<li class="no-lyrics">歌词获取失败，检查网络后重新播放这首</li>';
            }
        }
    };

    /**
     * 将后端返回的结构化 LyricData 转换为前端播放兼容的 currentLyrics 数组，
     * 同时保留 words 逐字元数据以供后续视觉特效与逐字渲染使用。
     */
    app.normalizeStructuredLyrics = (lyricData) => {
        if (!lyricData || !Array.isArray(lyricData.lines)) return [];
        const src = lyricData.lines;
        const speed = app.lyricSpeedFactor;
        const offset = app.lyricOffset;
        const isWbyw = Boolean(lyricData.isWordByWord);
        const out = [];
        for (let i = 0; i < src.length; i += 1) {
            const line = src[i];
            // 某些上游迁移数据会插入正文严格为“//”的独立占位行。
            // 仅过滤完整独立行，避免误伤 AC/DC、A/B 等正常歌词。
            if (String(line?.fullText || '').trim() === '//') continue;
            const start = line.startTime * speed + offset;
            const end = line.endTime * speed + offset;
            let words = [];
            if (Array.isArray(line.words) && line.words.length) {
                const rawWords = line.words;
                words = new Array(rawWords.length);
                for (let wi = 0; wi < rawWords.length; wi += 1) {
                    const w = rawWords[wi];
                    let syllables;
                    if (Array.isArray(w.syllables)) {
                        const rawSyls = w.syllables;
                        syllables = new Array(rawSyls.length);
                        for (let si = 0; si < rawSyls.length; si += 1) {
                            const syl = rawSyls[si];
                            syllables[si] = {
                                ...syl,
                                startTime: syl.startTime * speed + offset,
                                endTime: syl.endTime * speed + offset
                            };
                        }
                    }
                    words[wi] = {
                        ...w,
                        text: w.text,
                        startTime: w.startTime * speed + offset,
                        endTime: w.endTime * speed + offset,
                        syllables
                    };
                }
            }
            const hints = line.renderHints;
            out.push({
                ...line,
                startTime: start,
                time: start,
                endTime: end,
                original: line.fullText,
                translation: line.translation || '',
                romanization: line.romanization || '',
                words,
                renderHints: hints ? {
                    ...hints,
                    rawDuration: (line.endTime - line.startTime) * speed,
                    renderEndTime: Number.isFinite(hints.renderEndTime)
                        ? hints.renderEndTime * speed + offset
                        : end
                } : undefined,
                isWordByWord: isWbyw
            });
        }
        return out;
    };

    const BOM_RE = /^\uFEFF/;
    const LINE_SPLIT_RE = /\r?\n/;
    const OFFSET_TAG_RE = /^\[offset:\s*([+-]?\d+)\s*\]/im;
    const META_TAG_RE = /^\[[a-zA-Z]+:/;
    const BRACKET_STRIP_RE = /\[[^\]]*\]/g;
    const TIME_TAG_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

    const scriptOf = (text) => {
        const t = String(text);
        let hasHangul = false;
        let hasHan = false;
        let hasLatin = false;
        for (let i = 0, len = t.length; i < len; i += 1) {
            const c = t.charCodeAt(i);
            if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0x31f0 && c <= 0x31ff)) return 'kana';
            if ((c >= 0xac00 && c <= 0xd7af) || (c >= 0x1100 && c <= 0x11ff)) hasHangul = true;
            else if ((c >= 0x3400 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff)) hasHan = true;
            else if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) hasLatin = true;
        }
        if (hasHangul) return 'hangul';
        if (hasHan) return 'han';
        if (hasLatin) return 'latin';
        return 'other';
    };

    /**
     * 增强型传统 LRC 解析器：完美兼容单语、同时间戳双语、微小时差双语以及前后分段式双语歌词
     */
    app.parseLrc = (lrcContent) => {
        if (!lrcContent || typeof lrcContent !== 'string') return [];

        const lines = lrcContent.replace(BOM_RE, '').split(LINE_SPLIT_RE);
        const rawEntries = [];
        // 只有时间戳、没有字的行是「这一句到这里结束」（间奏开始），记下来用来算每句的结束时间。
        const breaks = [];
        // 文件自带的 [offset:+500]（毫秒，正数表示歌词提前出现），按 LRC 的约定从每个时间戳里减掉。
        let fileOffset = 0;
        const offsetTag = OFFSET_TAG_RE.exec(lrcContent);
        if (offsetTag) fileOffset = Math.max(-600, Math.min(600, Number(offsetTag[1]) / 1000)) || 0;
        const speed = app.lyricSpeedFactor;
        const offset = app.lyricOffset;
        const stamp = (match) => {
            const minutes = parseInt(match[1], 10);
            const seconds = parseInt(match[2], 10);
            const frac = match[3];
            let milliseconds = 0;
            if (frac) {
                const n = parseInt(frac, 10);
                const fl = frac.length;
                milliseconds = fl === 1 ? n * 100 : fl === 2 ? n * 10 : n;
            }
            const raw = Math.max(0, minutes * 60 + seconds + milliseconds / 1000 - fileOffset);
            return Math.round((raw * speed + offset) * 1000) / 1000;
        };

        for (let li = 0; li < lines.length; li += 1) {
            const trimmedLine = lines[li].trim();
            if (!trimmedLine || trimmedLine.indexOf('[') === -1) continue;
            // 忽略头部元数据（如 [ti:...], [ar:...], [offset:...] 等）
            if (META_TAG_RE.test(trimmedLine)) continue;

            TIME_TAG_RE.lastIndex = 0;
            const text = trimmedLine.replace(TIME_TAG_RE, '').trim();
            let match;
            TIME_TAG_RE.lastIndex = 0;
            if (!text) {
                while ((match = TIME_TAG_RE.exec(trimmedLine)) !== null) breaks.push(stamp(match));
                continue;
            }
            if (text === '//') continue;

            while ((match = TIME_TAG_RE.exec(trimmedLine)) !== null) {
                rawEntries.push({
                    time: stamp(match),
                    text
                });
            }
        }

        if (rawEntries.length === 0) return [];

        // 判定是否是前后分段式双语（前半段全部为原语言，后半段是全部翻译）
        // 比如前半段按时间升序排到结尾，后半段又从 0 附近重新升序排到结尾
        const isTimeDecreasingAtSomePoint = () => {
            let dropCount = 0;
            for (let i = 1; i < rawEntries.length; i++) {
                if (rawEntries[i].time < rawEntries[i - 1].time - 5.0) {
                    dropCount++;
                }
            }
            return dropCount === 1;
        };

        const resultLines = [];
        const isTranslationOf = (a, b) => {
            const gap = Math.abs(b.time - a.time);
            if (gap <= 0.05) return true;
            if (gap > 0.8) return false;
            const sa = scriptOf(a.text), sb = scriptOf(b.text);
            return sa !== sb && sa !== 'other' && sb !== 'other';
        };

        if (isTimeDecreasingAtSomePoint()) {
            // 前后分段型：找到分割点
            let splitIndex = -1;
            for (let i = 1; i < rawEntries.length; i++) {
                if (rawEntries[i].time < rawEntries[i - 1].time - 5.0) {
                    splitIndex = i;
                    break;
                }
            }

            const originalEntries = rawEntries.slice(0, splitIndex).sort((a, b) => a.time - b.time);
            const translationEntries = rawEntries.slice(splitIndex).sort((a, b) => a.time - b.time);
            const tLen = translationEntries.length;
            const used = new Uint8Array(tLen);
            let winStart = 0;

            for (let oi = 0; oi < originalEntries.length; oi += 1) {
                const orig = originalEntries[oi];
                // 两侧均按时间升序：推进左边界并只扫 [orig.time - 1.2, orig.time + 1.2) 窗口，免去 O(N^2) 与 splice 搬移
                while (winStart < tLen && (used[winStart] || translationEntries[winStart].time <= orig.time - 1.2)) {
                    winStart += 1;
                }
                let bestTrans = '';
                let minDiff = 1.2;
                let foundIndex = -1;

                for (let j = winStart; j < tLen; j += 1) {
                    if (used[j]) continue;
                    const tTime = translationEntries[j].time;
                    if (tTime >= orig.time + 1.2) break;
                    const diff = Math.abs(tTime - orig.time);
                    if (diff < minDiff) {
                        minDiff = diff;
                        bestTrans = translationEntries[j].text;
                        foundIndex = j;
                    }
                }

                if (foundIndex !== -1) used[foundIndex] = 1;

                resultLines.push({
                    time: orig.time,
                    original: orig.text,
                    translation: bestTrans,
                    romanization: '',
                    words: [],
                    isWordByWord: false
                });
            }
        } else {
            // 相邻型或同时间戳型：按时间升序排序
            rawEntries.sort((a, b) => a.time - b.time);

            // 遍历并智能聚合同时间或微小时差 (<= 0.8s) 的相邻行
            let i = 0;
            while (i < rawEntries.length) {
                const current = rawEntries[i];
                const next = rawEntries[i + 1];

                // 下一行是不是这一行的翻译：时间戳相同（常见的双语格式），或者差在 0.8 秒之内而且换了一种文字
                // （日文 → 中文、英文 → 中文）。同一种文字的两句挨得很近（快歌、重复的短句）是两句歌词，不合并，
                // 不然第二句会被当成翻译，关掉翻译时就看不到了。
                if (next && isTranslationOf(current, next)) {
                    resultLines.push({
                        time: current.time,
                        original: current.text,
                        translation: next.text,
                        romanization: '',
                        words: [],
                        isWordByWord: false
                    });
                    i += 2; // 合并处理两条
                } else {
                    resultLines.push({
                        time: current.time,
                        original: current.text,
                        translation: '',
                        romanization: '',
                        words: [],
                        isWordByWord: false
                    });
                    i += 1;
                }
            }
        }

        // 统一补全 endTime（方便后续计算）：到下一句开始为止；中间有空的时间戳行（间奏开始）就在那里结束。
        if (breaks.length > 1) breaks.sort((a, b) => a - b);
        let b = 0;
        for (let idx = 0; idx < resultLines.length; idx++) {
            const line = resultLines[idx];
            const next = resultLines[idx + 1];
            let end = next ? next.time : line.time + 5.0;
            while (b < breaks.length && breaks[b] <= line.time) b++;
            if (b < breaks.length && breaks[b] < end) end = breaks[b];
            line.endTime = end;
        }

        return resultLines;
    };

    // 当前该亮哪一句：最后一个开始时间不晚于 t 的句子（顺播 O(1) 快路径 + 二分查找），没有就是 -1。
    app.lyricIndexAt = (t, lines = app.currentLyrics, hint = -2) => {
        const len = lines?.length || 0;
        if (!len) return -1;
        if (hint >= -1 && hint < len) {
            const curOk = hint < 0 || lines[hint].time <= t;
            if (curOk) {
                const next = hint + 1;
                if (next >= len || lines[next].time > t) return hint;
                if (next + 1 >= len || lines[next + 1].time > t) return next;
            }
        }
        let lo = 0, hi = len - 1, at = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (lines[mid].time <= t) { at = mid; lo = mid + 1; } else hi = mid - 1;
        }
        return at;
    };
    // 间奏：上一句结束到下一句开始之间空了 5 秒以上（或者第一句前的前奏有 5 秒以上），
    // 返回 { index: 间奏之后那一句, start, end, progress }，否则 null。
    const INTERLUDE_MIN = 5;
    const LYRIC_DIST_OPACITY = ['1', '0.78', '0.56', '0.34', '0.12'];
    app.lyricInterlude = (t, lines = app.currentLyrics, knownAt = undefined) => {
        if (!lines?.length) return null;
        const at = typeof knownAt === 'number' ? knownAt : app.lyricIndexAt(t, lines);
        const next = lines[at + 1];
        if (!next) return null;
        const start = at < 0 ? 0 : Number(lines[at].endTime ?? next.time);
        if (!(t >= start) || next.time - start < INTERLUDE_MIN) return null;
        return { index: at + 1, start, end: next.time, progress: Math.min(1, Math.max(0, (t - start) / (next.time - start))) };
    };

    let lyricGapTpl = null;
    app.renderLyrics = () => {
        app.lyricsList.innerHTML = '';
        if (!lyricGapTpl) {
            lyricGapTpl = document.createElement('span');
            lyricGapTpl.className = 'lyric-gap';
            lyricGapTpl.setAttribute('aria-hidden', 'true');
            lyricGapTpl.innerHTML = '<i></i><i></i><i></i>';
        }
        const fragment = document.createDocumentFragment();
        app.currentLyrics.forEach((line, index) => {
            const li = document.createElement('li');
            li.dataset.index = index;

            // 1. 罗马音 / 拼音注音行
            if (line.romanization) {
                const romaSpan = document.createElement('span');
                romaSpan.textContent = line.romanization;
                romaSpan.className = 'lyric-romanization';
                li.appendChild(romaSpan);
            }

            // 2. 原文主歌词行（支持逐字词元 span）
            const originalSpan = document.createElement('span');
            originalSpan.className = 'lyric-original';

            if (line.isWordByWord && line.words && line.words.length > 0) {
                originalSpan.classList.add('is-wbyw');
                const wordTexts = getScrollingLyricWordTexts(line);
                line.words.forEach((w, wIdx) => {
                    const wordSpan = document.createElement('span');
                    wordSpan.textContent = wordTexts[wIdx];
                    wordSpan.className = 'lyric-word';
                    wordSpan.dataset.wordIndex = wIdx;
                    wordSpan.dataset.start = w.startTime;
                    wordSpan.dataset.end = w.endTime;
                    originalSpan.appendChild(wordSpan);
                });
            } else {
                originalSpan.textContent = line.original;
            }
            li.appendChild(originalSpan);
            if (originalSpan.classList.contains('is-wbyw')) li._wbywBox = originalSpan;

            // 3. 翻译行
            if (line.translation) {
                const translationSpan = document.createElement('span');
                translationSpan.textContent = line.translation;
                translationSpan.className = 'lyric-translation';
                li.appendChild(translationSpan);
            }

            // 间奏等待点：放在间奏之后那一句的上方，间奏期间依次亮起（克隆模板避免每句重复跑 HTML 解析器）
            li.insertBefore(lyricGapTpl.cloneNode(true), li.firstChild);

            if (typeof line.time === 'number' && app.formatTime) li.title = `从 ${app.formatTime(line.time)} 这句开始播放`;

            fragment.appendChild(li);
        });
        app.lyricsList.appendChild(fragment);

        // 重置滚动物理状态
        app.currentScrollY = 0;
        app.targetScrollY = 0;
        lyricsVpW = 0;
        lyricsVpH = 0;
    };

    // 缓存歌词容器尺寸并在尺寸变化时失效，避免 60fps animateLyrics 每帧读 clientWidth/clientHeight 触发同步布局
    let lyricsVpW = 0;
    let lyricsVpH = 0;
    let lyricsResizeObserver = null;
    const onLyricsWindowResize = () => { lyricsVpW = 0; lyricsVpH = 0; };
    if (app.lyricsContainer && typeof ResizeObserver === 'function') {
        lyricsResizeObserver = new ResizeObserver((entries) => {
            const rect = entries && entries[0] && entries[0].contentRect;
            if (rect && rect.width > 0 && rect.height > 0) {
                lyricsVpW = rect.width;
                lyricsVpH = rect.height;
            } else {
                lyricsVpW = 0;
                lyricsVpH = 0;
            }
        });
        lyricsResizeObserver.observe(app.lyricsContainer);
    } else if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', onLyricsWindowResize);
    }

    // 点击跳转播放 (Seek-on-Click) 走列表单委托，避免每首歌为每句歌词分配上百个闭包
    let lyricClickHandler = null;
    if (app.lyricsList && typeof app.lyricsList.addEventListener === 'function') {
        lyricClickHandler = (e) => {
            const li = e.target?.closest?.('li[data-index]');
            if (!li || !app.lyricsList.contains(li)) return;
            const index = Number(li.dataset.index);
            const line = app.currentLyrics[index];
            if (!line) return;
            e.stopPropagation();
            const picked = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
            if (picked && !picked.isCollapsed && li.contains(picked.anchorNode)) return;
            if (typeof line.time === 'number' && app.api?.seekMusic) {
                if (app.seekTo) app.seekTo(line.time); else app.api.seekMusic(line.time);
                if (app.lastKnownDuration > 0) {
                    if (app.progress) app.progress.style.width = `${(line.time / app.lastKnownDuration) * 100}%`;
                    if (app.currentTimeEl) app.currentTimeEl.textContent = app.formatTime(line.time);
                }
                app.lastKnownCurrentTime = line.time;
                app.lastStateUpdateTime = Date.now();
                app.currentLyricIndex = index;
                // 用户点击后暂时锁定手动滚动，强制恢复自动跟踪
                app.lyricUserScrolling = false;
                if (app.lyricUserScrollTimer) clearTimeout(app.lyricUserScrollTimer);
                // 暂停时点一句：跳过去并接着播（和主流播放器的歌词页一样，点了就从这句唱起）
                if (!app.isPlaying && !app.isTrackLoading && typeof app.playTrack === 'function') app.playTrack();
            }
        };
        app.lyricsList.addEventListener('click', lyricClickHandler);
    }

    // 监听用户在歌词容器的手动滚动，暂停自动视口吸附
    let lyricScrollHandler = null;
    if (!app._lyricScrollListenersAttached && app.lyricsContainer) {
        app._lyricScrollListenersAttached = true;
        lyricScrollHandler = () => {
            app.lyricUserScrolling = true;
            if (app.lyricUserScrollTimer) clearTimeout(app.lyricUserScrollTimer);
            // 用户停止滑动 3.5 秒后恢复自动居中跟随
            app.lyricUserScrollTimer = setTimeout(() => {
                app.lyricUserScrollTimer = null;
                app.lyricUserScrolling = false;
            }, 3500);
        };

        app.lyricsContainer.addEventListener('wheel', lyricScrollHandler, { passive: true });
        app.lyricsContainer.addEventListener('touchstart', lyricScrollHandler, { passive: true });
    }

    // seek 为真时是跳播之后（拖进度条、系统媒体浮层、点歌词行）：暂停中也要重新定位，往回跳一点也照跳。
    app.animateLyrics = (seek = false) => {
        if (app.currentLyrics.length === 0 || (!app.isPlaying && !seek) || app.isTrackLoading) return;

        const now = Date.now();
        const elapsedTime = app.isPlaying ? (now - app.lastStateUpdateTime) / 1000 : 0;
        const estimatedTime = app.lastKnownCurrentTime + elapsedTime;

        const rawLyricIndex = app.lyricIndexAt(estimatedTime, app.currentLyrics, seek ? -2 : app.currentLyricIndex);
        let newLyricIndex = rawLyricIndex;

        // 防回滚保护：当音乐正常向前播放时，如果只是一两帧估计时间的微小扰动，禁止行索引后退
        if (!seek && newLyricIndex < app.currentLyricIndex) {
            const currentLine = app.currentLyrics[app.currentLyricIndex];
            // 只有当播放进度比当前行开始时间倒退超过 1.5 秒（即用户确实做了拖动进度条倒退 Seek）时才允许回退
            if (currentLine && estimatedTime >= currentLine.time - 1.5) {
                newLyricIndex = app.currentLyricIndex;
            }
        }

        const prevLyricIndex = app.currentLyricIndex;
        if (newLyricIndex !== app.currentLyricIndex) {
            app.currentLyricIndex = newLyricIndex;
        }

        // 档案页或舞台激活时，经典视图的歌词列表完全隐藏：只保持 currentLyricIndex 同步，
        // 避免每帧或每次 seek 对隐藏 DOM 写入样式与触发布局测量。
        const bodyCls = typeof document !== 'undefined' ? document.body?.classList : null;
        if (bodyCls && (bodyCls.contains('music-archive-on') || bodyCls.contains('music-stage-active'))) return;

        const allLi = app.lyricsList.children;
        const totalLines = allLi.length;
        // 先读取容器与目标行几何尺寸（容器尺寸由 ResizeObserver 缓存），避免在修改逐字样式/类名之后读取 offsetTop/clientHeight 触发强制同步布局
        if ((!lyricsVpW || !lyricsVpH) && app.lyricsContainer) {
            const cw = app.lyricsContainer.clientWidth;
            const ch = app.lyricsContainer.clientHeight;
            if (cw > 0) lyricsVpW = cw;
            if (ch > 0) lyricsVpH = ch;
        }
        const viewportWidth = lyricsVpW;
        const viewportHeight = lyricsVpH;

        const layout = app._lyricLayout || (app._lyricLayout = {});
        const activeLineChanged = layout.head !== allLi[0] || layout.index !== app.currentLyricIndex || layout.count !== totalLines;
        if (app.currentLyricIndex > -1 && !app.lyricUserScrolling) {
            const currentLineLi = allLi[app.currentLyricIndex];
            if (currentLineLi && (seek
                || activeLineChanged
                || layout.measuredIndex !== app.currentLyricIndex
                || (now - layout.changedAt < 600 && now - (layout.measuredAt || 0) >= 64)
                || layout.viewportWidth !== viewportWidth
                || layout.viewportHeight !== viewportHeight)) {
                const nextLineLi = app.currentLyrics[app.currentLyricIndex + 1] ? allLi[app.currentLyricIndex + 1] : null;
                layout.measuredIndex = app.currentLyricIndex;
                layout.measuredAt = now;
                layout.viewportWidth = viewportWidth;
                layout.viewportHeight = viewportHeight;
                layout.currentOffset = currentLineLi.offsetTop;
                layout.nextOffset = nextLineLi ? nextLineLi.offsetTop : layout.currentOffset;
                layout.currentHeight = currentLineLi.clientHeight;
            }
        }

        // 整表的透明度、高亮和逐字复位只在“当前行变了”或“歌词重新渲染了”时做一遍。
        // 以前每一帧都对每一行写样式并查两次选择器，随后又读 offsetTop，
        // 等于每帧强制一次样式重算加布局，是播放时界面发卡的主要来源。
        if (activeLineChanged) {
            layout.head = allLi[0];
            layout.index = app.currentLyricIndex;
            layout.count = totalLines;
            layout.changedAt = now;
            layout.wordSpans = null;

            for (let i = 0; i < totalLines; i++) {
                const li = allLi[i];
                const lineData = app.currentLyrics[i];
                const hasWords = Boolean(lineData && lineData.isWordByWord && lineData.words && lineData.words.length > 0);
                if (i === app.currentLyricIndex) {
                    if (!li.classList.contains('active')) li.classList.add('active');
                    if (li._lyricOpacity !== '1') {
                        li._lyricOpacity = '1';
                        li.style.opacity = '1';
                    }
                    li._lyricWordState = 'active';
                    if (hasWords) {
                        const wordEls = li._wbywBox ? li._wbywBox.children : li.querySelectorAll('.lyric-word');
                        const wordSpans = new Array(wordEls.length);
                        for (let wi = 0; wi < wordEls.length; wi += 1) {
                            const span = wordEls[wi];
                            wordSpans[wi] = {
                                span,
                                start: parseFloat(span.dataset.start),
                                end: parseFloat(span.dataset.end),
                                state: '',
                                pctQ: -1
                            };
                        }
                        layout.wordSpans = wordSpans;
                    }
                    continue;
                }
                if (li.classList.contains('active')) li.classList.remove('active');
                const dist = Math.abs(i - app.currentLyricIndex);
                const nextOpacity = dist >= 5 ? '0.10' : LYRIC_DIST_OPACITY[dist];
                if (li._lyricOpacity !== nextOpacity) {
                    li._lyricOpacity = nextOpacity;
                    li.style.opacity = nextOpacity;
                }

                if (!hasWords) continue;
                // 已唱过或未唱到的行统一重置 word 状态，避免跳播时状态错乱；已处于目标状态的行直接跳过 DOM 查询
                if (i < app.currentLyricIndex) {
                    if (li._lyricWordState !== 'finished') {
                        li._lyricWordState = 'finished';
                        const wordEls = li._wbywBox ? li._wbywBox.children : li.querySelectorAll('.lyric-word:not(.finished)');
                        for (let wi = 0; wi < wordEls.length; wi += 1) {
                            const w = wordEls[wi];
                            if (w.classList.contains('finished')) continue;
                            w.style.setProperty('--word-progress', '100%');
                            w.classList.remove('singing');
                            w.classList.add('finished');
                        }
                    }
                } else if (li._lyricWordState && li._lyricWordState !== 'pending') {
                    li._lyricWordState = 'pending';
                    const wordEls = li._wbywBox ? li._wbywBox.children : li.querySelectorAll('.lyric-word.singing, .lyric-word.finished');
                    for (let wi = 0; wi < wordEls.length; wi += 1) {
                        const w = wordEls[wi];
                        if (!w.classList.contains('singing') && !w.classList.contains('finished')) continue;
                        w.style.setProperty('--word-progress', '0%');
                        w.classList.remove('singing', 'finished');
                    }
                }
            }
        }

        // 逐字 (Word-by-Word) 流光：每帧只动当前行，而且只写状态真的变了的字。
        if (layout.wordSpans) {
            const wordSpans = layout.wordSpans;
            for (let wi = 0; wi < wordSpans.length; wi += 1) {
                const word = wordSpans[wi];
                if (estimatedTime >= word.end) {
                    if (word.state === 'finished') continue;
                    word.state = 'finished';
                    word.pctQ = -1;
                    word.span.style.setProperty('--word-progress', '100%');
                    word.span.classList.remove('singing');
                    word.span.classList.add('finished');
                } else if (estimatedTime <= word.start) {
                    if (word.state === 'pending') continue;
                    word.state = 'pending';
                    word.pctQ = -1;
                    word.span.style.setProperty('--word-progress', '0%');
                    word.span.classList.remove('singing', 'finished');
                } else {
                    const wordDuration = Math.max(0.001, word.end - word.start);
                    const progress = Math.min(1, Math.max(0, (estimatedTime - word.start) / wordDuration));
                    const pctQ = Math.round(progress * 1000);
                    if (pctQ !== word.pctQ) {
                        word.pctQ = pctQ;
                        word.span.style.setProperty('--word-progress', `${(pctQ / 10).toFixed(1)}%`);
                    }
                    if (word.state !== 'singing') {
                        word.state = 'singing';
                        word.span.classList.add('singing');
                        word.span.classList.remove('finished');
                    }
                }
            }
        }

        // 间奏：下一句上方的三个点按间奏进度依次亮起，刚唱完的那句淡下去。只在进出间奏时改 class。
        const gap = app.lyricInterlude(estimatedTime, app.currentLyrics, rawLyricIndex);
        const gapIndex = gap ? gap.index : -1;
        if (layout.gapIndex !== gapIndex || layout.gapHead !== allLi[0]) {
            const prevGapMarked = layout.gapMarked;
            if (prevGapMarked && prevGapMarked.length) {
                for (let gi = 0; gi < prevGapMarked.length; gi += 1) prevGapMarked[gi].classList.remove('gap-on', 'gap-rest');
                prevGapMarked.length = 0;
            }
            if (gap) {
                const marked = prevGapMarked || (layout.gapMarked = []);
                const on = allLi[gap.index];
                const rest = allLi[gap.index - 1];
                if (on) { on.classList.add('gap-on'); marked.push(on); }
                if (rest) { rest.classList.add('gap-rest'); marked.push(rest); }
            }
            layout.gapIndex = gapIndex;
            layout.gapHead = allLi[0];
            layout.gapProgQ = -1;
        }
        if (gap) {
            const gapProgQ = Math.round(gap.progress * 1000);
            if (gapProgQ !== layout.gapProgQ) {
                layout.gapProgQ = gapProgQ;
                allLi[gap.index]?.style.setProperty('--gap-progress', (gapProgQ / 1000).toFixed(3));
            }
        }

        // --- 弹性阻尼平滑滚动引擎 (Spring Lerp Physics) ---
        if (app.currentLyricIndex > -1 && !app.lyricUserScrolling) {
            const currentLine = app.currentLyrics[app.currentLyricIndex];
            const nextLine = app.currentLyrics[app.currentLyricIndex + 1];
            const currentLineLi = allLi[app.currentLyricIndex];

            if (currentLineLi) {
                let progress = 0;
                if (nextLine) {
                    const timeIntoLine = estimatedTime - currentLine.time;
                    const lineDuration = nextLine.time - currentLine.time;
                    // 若两行时间相同或极度接近（如传统双语由于分行未完全聚合），progress 直接置 0，防止除以 0 导致突变
                    if (lineDuration > 0.3) {
                        progress = Math.max(0, Math.min(1, timeIntoLine / lineDuration));
                    }
                }

                const interpolatedOffset = layout.currentOffset + (layout.nextOffset - layout.currentOffset) * progress;

                const goldenRatioPoint = viewportHeight * 0.382;
                app.targetScrollY = interpolatedOffset - goldenRatioPoint + (layout.currentHeight / 2);
            }
        }

        // Lerp 阻尼平滑逼近目标位置，杜绝 CSS 竞态抖动
        if (app.currentScrollY === undefined) app.currentScrollY = 0;
        if (app.targetScrollY === undefined) app.targetScrollY = 0;

        if (!app.lyricUserScrolling) {
            const reduced = typeof globalThis !== 'undefined' && typeof globalThis.MusicMotion?.reduced === 'function'
                && globalThis.MusicMotion.reduced();
            if (reduced || Math.abs(app.targetScrollY - app.currentScrollY) < 0.05) app.currentScrollY = app.targetScrollY;
            else app.currentScrollY += (app.targetScrollY - app.currentScrollY) * 0.12;
            const transform = `translate3d(0, -${app.currentScrollY.toFixed(2)}px, 0)`;
            if (transform !== layout.transform) {
                layout.transform = transform;
                app.lyricsList.style.transform = transform;
            }
        }
    };

    // 跳播后歌词跟上。播放中由频谱循环每帧接着画；暂停时那个循环停着，这里自己补几十帧把滚动走完。
    let seekFrames = 0;
    let seekRafId = 0;
    const cancelSeekAnim = () => {
        seekFrames = 0;
        if (seekRafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(seekRafId);
        seekRafId = 0;
    };
    app.syncLyricsAfterSeek = () => {
        app.animateLyrics(true);
        if (app.isPlaying || typeof requestAnimationFrame !== 'function') { cancelSeekAnim(); return; }
        const bodyCls = typeof document !== 'undefined' ? document.body?.classList : null;
        if (bodyCls && (bodyCls.contains('music-archive-on') || bodyCls.contains('music-stage-active'))) return;
        if (Math.abs((app.targetScrollY || 0) - (app.currentScrollY || 0)) < 0.05) { cancelSeekAnim(); return; }
        const running = seekFrames > 0;
        seekFrames = 40;
        if (running) return;
        const step = () => {
            seekRafId = 0;
            if (app.isPlaying || --seekFrames <= 0) { seekFrames = 0; return; }
            app.animateLyrics(true);
            if (Math.abs((app.targetScrollY || 0) - (app.currentScrollY || 0)) < 0.05) { seekFrames = 0; return; }
            seekRafId = requestAnimationFrame(step);
        };
        seekRafId = requestAnimationFrame(step);
    };

    // 歌词文件里有字、但一句带时间的都没有（纯文本歌词）：记下有几行，首页歌词栏据此说明「没有时间轴」而不是「没有歌词」
    const plainLyricLines = (raw) => {
        if (typeof raw !== 'string' || !raw) return [];
        const parts = raw.split(LINE_SPLIT_RE);
        const out = [];
        for (let i = 0; i < parts.length && out.length < 400; i += 1) {
            const rawLine = parts[i];
            const line = (rawLine.indexOf('[') !== -1 ? rawLine.replace(BRACKET_STRIP_RE, '') : rawLine).trim();
            if (line) out.push(line);
        }
        return out;
    };
    // 纯文本行也留着（app.currentLyricsPlainLines），首页歌词栏把它们静静摆出来、能用滚轮翻
    const plainLyricCount = (raw) => {
        app.currentLyricsPlainLines = plainLyricLines(raw);
        return app.currentLyricsPlainLines.length;
    };

    app.resetLyrics = () => {
        cancelSettleTimer();
        cancelSeekAnim();
        app.lyricsRequestToken = (app.lyricsRequestToken || 0) + 1;
        app.currentLyricsData = null;
        app.currentLyrics = [];
        app.currentLyricsPlain = 0;
        app.currentLyricsPlainLines = [];
        app.currentLyricIndex = -1;
        app._lyricLayout = null;
        app.currentScrollY = 0;
        app.targetScrollY = 0;
        app.lyricUserScrolling = false;
        if (app.lyricUserScrollTimer) { clearTimeout(app.lyricUserScrollTimer); app.lyricUserScrollTimer = null; }
        const firstLi = app.lyricsList.firstElementChild;
        if (!(app.lyricsList.childElementCount === 1 && firstLi?.className === 'no-lyrics' && firstLi.textContent === '正在加载歌词…')) {
            app.lyricsList.innerHTML = '<li class="no-lyrics">正在加载歌词…</li>';
        }
        if (app.lyricsList.style.transform !== 'translate3d(0, 0px, 0)') {
            app.lyricsList.style.transform = 'translate3d(0, 0px, 0)';
        }
    };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('beforeunload', () => {
            cancelSettleTimer();
            cancelSeekAnim();
            if (typeof app.disposeCurrentLyricsQuery === 'function') {
                try { app.disposeCurrentLyricsQuery(); } catch (_) { /* 窗口卸载中 */ }
                app.disposeCurrentLyricsQuery = null;
            }
            if (app.lyricUserScrollTimer) { clearTimeout(app.lyricUserScrollTimer); app.lyricUserScrollTimer = null; }
            if (lyricScrollHandler && app.lyricsContainer) {
                app.lyricsContainer.removeEventListener('wheel', lyricScrollHandler);
                app.lyricsContainer.removeEventListener('touchstart', lyricScrollHandler);
                lyricScrollHandler = null;
                app._lyricScrollListenersAttached = false;
            }
            if (lyricClickHandler && app.lyricsList) {
                app.lyricsList.removeEventListener('click', lyricClickHandler);
                lyricClickHandler = null;
            }
            lyricsResizeObserver?.disconnect();
            lyricsResizeObserver = null;
            window.removeEventListener('resize', onLyricsWindowResize);
        }, { once: true });
    }
}
