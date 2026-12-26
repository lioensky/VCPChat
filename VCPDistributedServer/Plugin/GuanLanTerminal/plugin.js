/**
 * GuanLanTerminal · VCPChat Renderer Plugin (v5.3.0)
 * pluginType: renderer | Zero core VCPChat file changes.
 *
 * Loaded by VCPDistributedServer/frontend-plugin-loader.js as a classic deferred script,
 * managed centrally by VCP 插件管理器 (plugin-manifest.json <-> plugin-manifest.json.block).
 *
 * Provides:
 *   1. Right-sidebar home "观澜看盘" 5-state animated pulse card.
 *   2. Right-sidebar "应用 → 观澜终端" launcher opening standalone window.html (CSP connect-src 'none').
 *   3. Trusted postMessage read-only gateway forwarding the 13 whitelisted GET endpoints to
 *      /api/plugins/GuanLan/api/* with Bearer vcpApiKey (loopback 404 fallback to 127.0.0.1:6088).
 */
(() => {
    'use strict';

    const PLUGIN_ID = 'GuanLanTerminal';
    const CSS_LINK_ID = 'vcp-guanlan-sidecard-css';
    const EXPAND_KEY = 'vcpGlSideCard.expanded.v1';
    const MASK_KEY = 'vcpGlSideCard.maskMoney.v1';
    const POLL_MS = 30_000;
    const STREAM_DEBOUNCE_MS = 2_000;
    const SETTINGS_TTL_MS = 5_000;
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const WINDOW_FEATURES = 'width=1520,height=940,minWidth=1080,minHeight=680,resizable=yes,autoHideMenuBar=true,backgroundColor=#0b1120';
    const ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-chart-no-axes-combined"><path d="M3 3v18h18"/><path d="m7 16 4-5 4 3 5-7"/></svg>';

    // Capture synchronously before any async callback so relative ./window.html resolves reliably.
    const SCRIPT_SRC = (typeof document !== 'undefined' && document.currentScript && document.currentScript.src)
        || (typeof window !== 'undefined' && window.location && window.location.href
            ? new URL('VCPDistributedServer/Plugin/GuanLanTerminal/plugin.js', window.location.href).href
            : '');

    // Strict route allowlist covering all terminal GET endpoints plus unified Studio/Archive endpoints.
    const ROUTE = /^\/(?:(?:overview|real|paper|market|sector-rotation|blotter|health|research|studio)(?:\?refresh=1)?|archive(?:\?(?:limit=\d{1,3}(?:&refresh=1)?|refresh=1))?|archive\/timeline\/\d{6}(?:\?refresh=1)?|(?:studio|archive)\/action|calibration(?:\?(?:month=\d{4}-\d{2}(?:&refresh=1)?|refresh=1))?|swap-compare\?[A-Za-z0-9_=&.%+-]{1,400}|stock\/\d{6}(?:\/extra)?(?:\?refresh=1)?|stock\/\d{6}\/sizing\?[A-Za-z0-9_=&.%+-]{1,320})$/;
    const POST_ROUTES = new Set(['/studio/action', '/archive/action']);
    const ALLOWED_TABS = new Set(['real', 'paper', 'calibration', 'market', 'blotter', 'research', 'health', 'archive', 'studio']);

    /* ═══════════════ Pure Signal Classification Model ═══════════════ */

    function finiteNum(val) {
        if (val === null || val === undefined || val === '') return null;
        const n = Number(val);
        return Number.isFinite(n) ? n : null;
    }

    function fmtPrice(val) {
        const n = finiteNum(val);
        if (n === null) return '--';
        return n.toFixed(2);
    }

    function fmtPct(val, digits = 2) {
        const n = finiteNum(val);
        if (n === null) return '--';
        return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}%`;
    }

    function clamp(val, min = 0, max = 100) {
        return Math.max(min, Math.min(max, val));
    }

    function classifyHolding(pos) {
        const symbol = String(pos?.symbol || '').slice(0, 6);
        const name = String(pos?.name || symbol || '--');
        const livePrice = finiteNum(pos?.live_price);
        const pctChg = finiteNum(pos?.pct_chg);
        const stop = finiteNum(pos?.effective_stop ?? pos?.hard_stop ?? pos?.stop_loss);
        const target = finiteNum(pos?.effective_target ?? pos?.target);
        const pnlPct = finiteNum(pos?.unrealized_pnl_pct);
        const rawDistStop = finiteNum(pos?.dist_to_stop_pct);
        const rawDistTarget = finiteNum(pos?.dist_to_target_pct);
        const distStop = rawDistStop !== null
            ? rawDistStop
            : (livePrice !== null && stop !== null && stop > 0 ? ((livePrice / stop - 1) * 100) : null);
        const distTarget = rawDistTarget !== null
            ? rawDistTarget
            : (livePrice !== null && target !== null && target > 0 ? ((livePrice / target - 1) * 100) : null);

        let state = 'normal';
        let rank = 5;
        let badge = pos?.exit_plan?.version ? `V${pos.exit_plan.version} 巡航` : '平稳';
        let iconGlyph = '·';
        let subText = `止 ${stop !== null ? fmtPrice(stop) : '--'} · 目 ${target !== null ? fmtPrice(target) : '--'}`;

        if (livePrice === null) {
            state = 'quote_missing';
            rank = 4;
            badge = '缺报价';
            iconGlyph = '?';
            subText = '实时行情暂缺';
        } else if (stop !== null && livePrice <= stop) {
            state = 'stop_hit';
            rank = 0;
            badge = '❗ 触止损';
            iconGlyph = '!';
            subText = `现 ${fmtPrice(livePrice)} ≤ 止 ${fmtPrice(stop)} · 核价纪律`;
        } else if (target !== null && livePrice >= target) {
            state = 'target_hit';
            rank = 1;
            badge = '✦ 达目标';
            iconGlyph = '✦';
            subText = `现 ${fmtPrice(livePrice)} ≥ 目 ${fmtPrice(target)} · 待复核`;
        } else if (distStop !== null && distStop > 0 && distStop <= 3) {
            state = 'near_stop';
            rank = 2;
            badge = '! 近止损';
            iconGlyph = '!';
            subText = `距止损 ${distStop.toFixed(1)}%（止 ${fmtPrice(stop)}）`;
        } else if (distTarget !== null && distTarget >= -5 && distTarget < 0) {
            state = 'near_target';
            rank = 3;
            badge = '↗ 冲目标';
            iconGlyph = '↗';
            subText = `距目标 ${Math.abs(distTarget).toFixed(1)}%（目 ${fmtPrice(target)}）`;
        }

        let progressPct = 50;
        if (state === 'stop_hit') {
            progressPct = 0;
        } else if (state === 'target_hit') {
            progressPct = 100;
        } else if (livePrice !== null && stop !== null && target !== null && target > stop) {
            progressPct = clamp(((livePrice - stop) / (target - stop)) * 100, 2, 98);
        } else if (livePrice === null) {
            progressPct = 0;
        }

        return {
            symbol,
            name,
            livePrice,
            pctChg,
            pnlPct,
            stop,
            target,
            distStop,
            distTarget,
            state,
            rank,
            badge,
            iconGlyph,
            subText,
            progressPct: Number(progressPct.toFixed(1)),
            planVersion: pos?.exit_plan?.version ?? null,
        };
    }

    function classifyHoldings(positions) {
        const list = Array.isArray(positions) ? positions : [];
        return list
            .map(classifyHolding)
            .sort((a, b) => a.rank - b.rank || (b.pctChg ?? -999) - (a.pctChg ?? -999) || a.symbol.localeCompare(b.symbol));
    }

    function classifyBuySignals(marketData) {
        const recs = Array.isArray(marketData?.recommendations) ? marketData.recommendations : [];
        const signals = [];
        for (const r of recs) {
            if (!r || r.watch_eligible !== true || r.in_position === true) continue;
            if (r.tier !== 'formal' && r.tier !== 'conditional') continue;
            const symbol = String(r.symbol || '').slice(0, 6);
            const name = String(r.name || symbol);
            const livePrice = finiteNum(r.live_price);
            const entryLow = finiteNum(r.entry_low);
            const entryHigh = finiteNum(r.entry_high);
            const stopLoss = finiteNum(r.stop_loss);
            const pctChg = finiteNum(r.pct_chg);
            if (livePrice === null) continue;

            let state = null;
            let rank = 9;
            let badge = '';
            if (entryLow !== null && entryHigh !== null && livePrice >= entryLow && livePrice <= entryHigh) {
                state = 'in_zone';
                rank = 0;
                badge = r.tier === 'formal' ? '🎯 进买点区' : '🎯 入观察区';
            } else if (entryLow === null && entryHigh !== null && livePrice <= entryHigh && (stopLoss === null || livePrice > stopLoss)) {
                state = 'in_zone';
                rank = 0;
                badge = r.tier === 'formal' ? '🎯 进买点区' : '🎯 入观察区';
            } else if (entryHigh !== null && livePrice > entryHigh && (livePrice - entryHigh) / entryHigh <= 0.025) {
                state = 'near_zone';
                rank = 1;
                badge = '◎ 近买点区';
            } else if (entryLow !== null && livePrice < entryLow && (entryLow - livePrice) / entryLow <= 0.02 && (stopLoss === null || livePrice > stopLoss)) {
                state = 'near_zone';
                rank = 1;
                badge = '◎ 近买点区';
            }
            if (!state) continue;

            const rangeText = entryLow !== null && entryHigh !== null
                ? `${fmtPrice(entryLow)}~${fmtPrice(entryHigh)}`
                : (entryHigh !== null ? `≤${fmtPrice(entryHigh)}` : '--');
            const zoneText = state === 'in_zone' ? `区间 ${rangeText}` : `参考 ${rangeText}`;

            signals.push({
                symbol,
                name,
                tier: r.tier,
                entryMode: r.entry_mode || null,
                livePrice,
                pctChg,
                entryLow,
                entryHigh,
                stopLoss,
                state,
                rank,
                badge,
                zoneText,
            });
        }

        signals.sort((a, b) => a.rank - b.rank || (a.tier === 'formal' ? -1 : 1) - (b.tier === 'formal' ? -1 : 1) || a.symbol.localeCompare(b.symbol));

        const po = marketData?.pool_overview || {};
        const lp = marketData?.left_pool || {};
        const poolSummary = {
            finalCount: finiteNum(po.final_pool) ?? 0,
            qualityCount: finiteNum(lp.quality_mispriced_count) ?? 0,
            reboundCount: finiteNum(lp.short_rebound_count) ?? 0,
        };
        return { signals, poolSummary };
    }

    function isChinaTradingWindow(nowMs = Date.now()) {
        const china = new Date(nowMs + 8 * 3600000);
        const day = china.getUTCDay();
        if (day === 0 || day === 6) return false;
        const mins = china.getUTCHours() * 60 + china.getUTCMinutes();
        return (mins >= 9 * 60 + 25 && mins <= 11 * 60 + 35)
            || (mins >= 12 * 60 + 58 && mins <= 15 * 60 + 5);
    }

    function describePulseHeartbeat(pulseHealth, tradingWindowOpen) {
        if (pulseHealth && pulseHealth.enabled === true) {
            const mode = pulseHealth.mode;
            const interval = Number(pulseHealth.interval_seconds) || 0;
            if (mode === 'fast') {
                return {
                    cls: 'is-fast',
                    dot: true,
                    text: `快心跳 ${interval || 25}s`,
                    title: `后台动态变频监控中（逼近关键位，${pulseHealth.nearest_symbol || ''} 距线 ${pulseHealth.min_key_distance_pct ?? '--'}%）`,
                };
            }
            if (mode === 'calm') {
                return {
                    cls: 'is-calm',
                    dot: true,
                    text: `慢呼吸 ${interval || 60}s`,
                    title: '后台平静期低频巡航中（关前端照常运行）',
                };
            }
            if (mode === 'error') {
                return {
                    cls: 'is-warn',
                    dot: false,
                    text: '行情退避',
                    title: `后台行情异常退避重试中：${pulseHealth.last_error || '待核'}`,
                };
            }
            if (mode === 'degraded') {
                return {
                    cls: 'is-warn',
                    dot: false,
                    text: '行情延迟',
                    title: `后台检测到行情源暂返旧报价或延迟，正在短周期重试（${pulseHealth.reason || 'degraded'}）`,
                };
            }
            return {
                cls: 'is-idle',
                dot: false,
                text: '休市待命',
                title: '休市期间后台已自动停刷，开盘恢复',
            };
        }
        if (tradingWindowOpen) {
            return { cls: '', dot: true, text: '盘中', title: '交易时段每 30s 自动刷新' };
        }
        return { cls: 'is-idle', dot: false, text: '休市', title: '非交易时段暂停自动轮询，可点右侧刷新' };
    }

    function formatWakeupSummary(wake) {
        if (!wake) return '';
        if (wake.ok === false) return String(wake.summary || '未完成复核（唤醒失败）');
        return String(wake.summary || '').replace(/（(?:待复核|待尾盘核判|请[^）]*?(?:复核|处置|下单|执行)[^）]*?)）/g, '（已复核）');
    }

    function describePulseWakeup(pulseHealth, { isDemo = false, nowMs = Date.now() } = {}) {
        if (!isDemo && (!pulseHealth || pulseHealth.enabled !== true)) {
            return { visible: false, cls: '', text: '', title: '' };
        }
        const agentLabel = typeof pulseHealth?.agent_name === 'string' && pulseHealth.agent_name.trim()
            ? pulseHealth.agent_name.trim() : '';
        const busy = Boolean(pulseHealth?.dispatcher?.agent_busy);
        const basketSize = Number(pulseHealth?.dispatcher?.basket_size || 0);
        const latestWake = Array.isArray(pulseHealth?.recent_wakeups) && pulseHealth.recent_wakeups.length
            ? pulseHealth.recent_wakeups[0] : null;
        const formattedSummary = formatWakeupSummary(latestWake);
        const todayPrefix = new Date(nowMs + 8 * 3600000).toISOString().slice(0, 10);
        const wakeMs = latestWake && typeof latestWake.at === 'string' ? Date.parse(latestWake.at) : NaN;
        const wakeToday = Number.isFinite(wakeMs) && new Date(wakeMs + 8 * 3600000).toISOString().slice(0, 10) === todayPrefix;
        if (busy) {
            return {
                visible: true,
                cls: 'is-busy',
                text: agentLabel ? ('⏳ ' + agentLabel + '复核中') : '⏳ 复核中',
                title: (agentLabel || 'Agent') + ' 正在后台静默复核中（篮子待派 ' + basketSize + ' 项）' + (formattedSummary ? ('\n上次记录：' + formattedSummary) : ''),
            };
        }
        if (isDemo && latestWake) {
            return {
                visible: true,
                cls: 'is-woke',
                text: '✅ 演示·1',
                title: '✅ 已复核 · ' + formattedSummary,
            };
        }
        if (wakeToday) {
            const tStr = new Date(wakeMs + 8 * 3600000).toISOString().slice(11, 16);
            const cnt = Math.max(1, Number(latestWake.count) || 1);
            if (latestWake.ok === false) {
                return {
                    visible: true,
                    cls: 'is-warn',
                    text: '⚠️ ' + tStr + '失败',
                    title: '今日内部唤醒未完成：' + tStr + '\n' + formattedSummary + '\n点击查看终端系统健康',
                };
            }
            return {
                visible: true,
                cls: 'is-woke',
                text: cnt > 1 ? ('✅ ' + tStr + '·' + cnt) : ('✅ ' + tStr),
                title: '今日最近内部唤醒（✅ 已完成复核）：' + tStr + '（合并 ' + cnt + ' 项' + (agentLabel ? (' · ' + agentLabel) : '') + '）\n触发事项：' + formattedSummary + (latestWake.conclusion ? ('\n复核结论：' + latestWake.conclusion) : '') + '\n点击查看终端系统健康',
            };
        }
        return {
            visible: true,
            cls: 'is-idle',
            text: '🔔 0次',
            title: '今日尚无内部唤醒（进入 ~' + (pulseHealth?.buffer_pct ?? 2.2) + '% 备战区或关键位时自动静默唤醒' + (agentLabel ? (' ' + agentLabel) : '') + '）',
        };
    }

    function computeBackoffMs(failCount, baseMs = 30_000, maxMs = 300_000) {
        const n = Number(failCount);
        if (!Number.isFinite(n) || n <= 0) return 0;
        const exp = Math.min(Math.floor(n) - 1, 4);
        return Math.min(maxMs, baseMs * (2 ** exp));
    }

    function buildDemoShowcase() {
        return {
            isDemo: true,
            overview: {
                status: 'ok',
                market: { trend: '震荡' },
                pulse_health: {
                    enabled: true, agent_name: '观澜', mode: 'fast', interval_seconds: 25,
                    nearest_symbol: '600900', min_key_distance_pct: 1.8,
                    dispatcher: { agent_busy: false, basket_size: 0 },
                    recent_wakeups: [{ at: new Date().toISOString(), count: 1, summary: '演示 · 600900 入备战区预研', ok: true }],
                },
                indices: {
                    items: [
                        { code: '000300', name: '沪深300', pct_chg: 0.62 },
                        { code: '000001', name: '上证指数', pct_chg: 0.41 },
                    ],
                },
            },
            real: {
                status: 'ok',
                account: {
                    total_assets: 128650.0,
                    total_pnl_pct: 4.18,
                    unrealized_pnl: 3240.0,
                    positions_updated: new Date().toISOString(),
                },
                positions: [
                    {
                        symbol: '600000',
                        name: '示例·触止损演练',
                        live_price: 9.46,
                        pct_chg: -2.47,
                        effective_stop: 9.50,
                        effective_target: 10.80,
                        unrealized_pnl_pct: -3.20,
                        exit_plan: { version: 2 },
                    },
                    {
                        symbol: '600036',
                        name: '示例·达目标演练',
                        live_price: 38.60,
                        pct_chg: 3.15,
                        effective_stop: 35.20,
                        effective_target: 38.20,
                        unrealized_pnl_pct: 8.60,
                        exit_plan: { version: 3 },
                    },
                    {
                        symbol: '601398',
                        name: '示例·近止损预警',
                        live_price: 6.11,
                        pct_chg: -0.97,
                        effective_stop: 6.00,
                        effective_target: 6.65,
                        dist_to_stop_pct: 1.83,
                        unrealized_pnl_pct: -1.10,
                        exit_plan: { version: 1 },
                    },
                    {
                        symbol: '600900',
                        name: '示例·冲刺目标区',
                        live_price: 29.55,
                        pct_chg: 1.41,
                        effective_stop: 27.60,
                        effective_target: 30.10,
                        dist_to_target_pct: -1.83,
                        unrealized_pnl_pct: 5.40,
                        exit_plan: { version: 2 },
                    },
                ],
            },
            market: {
                status: 'ok',
                pool_overview: { final_pool: 55 },
                left_pool: { quality_mispriced_count: 14, short_rebound_count: 8 },
                recommendations: [
                    {
                        symbol: '000333',
                        name: '示例·买点入区',
                        tier: 'formal',
                        watch_eligible: true,
                        in_position: false,
                        live_price: 68.40,
                        pct_chg: 0.85,
                        entry_low: 68.00,
                        entry_high: 69.20,
                        stop_loss: 64.80,
                    },
                ],
            },
        };
    }

    /* ═══════════════ Security, Gateway & Window Bridge ═══════════════ */

    function sanitizeOpenQuery(options) {
        if (!options || typeof options !== 'object') return {};
        const query = {};
        if (typeof options.tab === 'string' && ALLOWED_TABS.has(options.tab)) {
            query.tab = options.tab;
        }
        if (typeof options.drawer === 'string' && /^\d{6}$/.test(options.drawer)) {
            query.drawer = options.drawer;
        }
        return query;
    }

    function normalizeServerOrigin(rawUrl) {
        const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
        if (!raw) return '';
        const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `http://${raw}`;
        try {
            const parsed = new URL(candidate);
            if (!['http:', 'https:'].includes(parsed.protocol)) return '';
            if (parsed.username || parsed.password) return '';
            return parsed.origin;
        } catch {
            return '';
        }
    }

    function isLoopbackOrigin(origin) {
        try {
            const { hostname } = new URL(origin);
            return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
        } catch {
            return false;
        }
    }

    function createGateway({ readSettings, fetchImpl = globalThis.fetch, localFallbackPort = 6088, settingsTtlMs = SETTINGS_TTL_MS } = {}) {
        let cachedSettings = null;
        let cachedAt = 0;

        async function loadCachedSettings() {
            const now = Date.now();
            if (cachedSettings && (now - cachedAt) < settingsTtlMs) {
                return cachedSettings;
            }
            const next = await readSettings();
            cachedSettings = next && typeof next === 'object' ? next : {};
            cachedAt = now;
            return cachedSettings;
        }

        function buildFetchOptions(headers, method = 'GET', bodyObj = undefined) {
            const opts = {
                method,
                headers,
                redirect: 'error',
            };
            if (method === 'POST') {
                opts.headers = { ...headers, 'Content-Type': 'application/json', 'X-GuanLan-Client': '1' };
                opts.body = JSON.stringify(bodyObj && typeof bodyObj === 'object' ? bodyObj : {});
            }
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
                opts.signal = AbortSignal.timeout(45_000);
            }
            return opts;
        }

        async function request(route, options = {}) {
            if (typeof route !== 'string' || route.includes('..') || !ROUTE.test(route)) {
                return { success: false, message: '观澜终端请求路径不合法。' };
            }
            const method = options && String(options.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
            if (method === 'POST' && !POST_ROUTES.has(route)) {
                return { success: false, message: '仅允许对 Studio/Archive 动作端点发起 POST 请求。' };
            }
            if (method === 'GET' && POST_ROUTES.has(route)) {
                return { success: false, message: '该动作端点仅支持 POST 请求。' };
            }
            if (typeof readSettings !== 'function' || typeof fetchImpl !== 'function') {
                return { success: false, message: '观澜终端网关未正确初始化。' };
            }
            try {
                const settings = await loadCachedSettings();
                const origin = normalizeServerOrigin(settings?.vcpServerUrl);
                if (!origin) {
                    return { success: false, message: '请先在 VCPChat 设置中配置有效的 VCP Server URL。' };
                }
                const apiKey = typeof settings?.vcpApiKey === 'string' ? settings.vcpApiKey.trim() : '';
                const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
                let response = await fetchImpl(
                    new URL(`/api/plugins/GuanLan/api${route}`, origin).toString(),
                    buildFetchOptions(headers, method, options?.body),
                );
                if (response.status === 404 && localFallbackPort && isLoopbackOrigin(origin)) {
                    response = await fetchImpl(
                        new URL(`http://127.0.0.1:${localFallbackPort}/guanlan/api${route}`).toString(),
                        buildFetchOptions({}, method, options?.body),
                    );
                }
                const body = await response.json().catch(() => null);
                if (!response.ok || body == null) {
                    const fallback = response.status === 404
                        ? '后端 GuanLan 插件尚未启用或未挂载 API 路由（重启 VCPToolBox 后生效）。'
                        : (response.status === 401 || response.status === 403)
                            ? '后端鉴权未通过，请检查 VCP API Key 设置。'
                            : `读取观澜数据失败（HTTP ${response.status}）。`;
                    return {
                        success: false,
                        message: (body && typeof body.reason === 'string' && body.reason) || fallback,
                    };
                }
                return { success: true, data: body };
            } catch {
                return { success: false, message: '无法连接后端 GuanLan 插件，请确认 VCPToolBox 正在运行。' };
            }
        }

        request.invalidateSettings = () => {
            cachedSettings = null;
            cachedAt = 0;
        };

        return request;
    }

    function createBridgeMessageHandler({ isTrustedSource, request }) {
        return async function onMessage(event) {
            const source = event?.source;
            if (!source || typeof isTrustedSource !== 'function' || !isTrustedSource(source)) return false;
            const msg = event?.data;
            if (!msg || typeof msg !== 'object' || msg.type !== 'guanlan-terminal:req') return false;
            const id = typeof msg.id === 'string' ? msg.id : '';
            if (!id) return false;
            const result = await request(msg.route, { method: msg.method, body: msg.body });
            try {
                if (!source.closed && typeof source.postMessage === 'function') {
                    source.postMessage({
                        type: 'guanlan-terminal:res',
                        id,
                        success: Boolean(result?.success),
                        data: result?.success ? result.data : undefined,
                        message: result?.success ? undefined : (result?.message || '请求失败'),
                    }, '*');
                }
            } catch {
                /* popup may have closed during fetch */
            }
            return true;
        };
    }

    function createWindowLauncher({ windowBaseUrl, openImpl, trustedSources = new Set() } = {}) {
        let popupWin = null;

        function pruneClosed() {
            for (const src of [...trustedSources]) {
                if (!src || src.closed) trustedSources.delete(src);
            }
            if (popupWin && popupWin.closed) popupWin = null;
        }

        function buildTargetUrl(query) {
            const url = new URL(windowBaseUrl);
            if (query.tab) url.searchParams.set('tab', query.tab);
            if (query.drawer) url.searchParams.set('drawer', query.drawer);
            return url.toString();
        }

        function openWindow(options) {
            pruneClosed();
            const query = sanitizeOpenQuery(options);
            const hasQuery = Boolean(query.tab || query.drawer);
            if (popupWin && !popupWin.closed) {
                try { popupWin.focus?.(); } catch { /* ignore */ }
                if (hasQuery) {
                    try {
                        popupWin.postMessage({
                            type: 'guanlan-terminal:navigate',
                            tab: query.tab || null,
                            drawer: query.drawer || null,
                        }, '*');
                    } catch { /* ignore */ }
                }
                return { reused: true, window: popupWin, url: null };
            }
            if (!windowBaseUrl || typeof openImpl !== 'function') {
                return { reused: false, window: null, url: null };
            }
            const url = buildTargetUrl(query);
            // IMPORTANT: Do NOT pass noopener; window.open must return the live WindowProxy and keep window.opener.
            const win = openImpl(url, 'guanlan-terminal', WINDOW_FEATURES);
            if (win) {
                popupWin = win;
                trustedSources.add(win);
                try { win.focus?.(); } catch { /* ignore */ }
            }
            return { reused: false, window: win || null, url };
        }

        openWindow.isTrustedSource = (source) => {
            pruneClosed();
            return Boolean(source) && (source === popupWin || trustedSources.has(source));
        };
        openWindow.getWindow = () => {
            pruneClosed();
            return popupWin;
        };
        openWindow.close = () => {
            if (popupWin && !popupWin.closed) {
                try { popupWin.close?.(); } catch { /* ignore */ }
            }
            popupWin = null;
            trustedSources.clear();
        };

        return openWindow;
    }

    /* ═══════════════ Browser DOM Runtime ═══════════════ */

    function readBoolPref(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            if (raw === 'true') return true;
            if (raw === 'false') return false;
        } catch { /* ignore */ }
        return fallback;
    }

    function saveBoolPref(key, val) {
        try {
            localStorage.setItem(key, val ? 'true' : 'false');
        } catch { /* ignore */ }
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
    }

    function svgIcon(paths) {
        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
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

    function ensureCssLoaded() {
        if (document.querySelector(`link[data-vcp-plugin="${PLUGIN_ID}"]`) || document.getElementById(CSS_LINK_ID)) {
            return null;
        }
        if (!SCRIPT_SRC) return null;
        const link = document.createElement('link');
        link.id = CSS_LINK_ID;
        link.rel = 'stylesheet';
        link.href = new URL('./plugin.css', SCRIPT_SRC).href;
        document.head.appendChild(link);
        return link;
    }

    function pctClass(val) {
        if (val === null || val === undefined || !Number.isFinite(Number(val))) return 'vcp-gl-flat';
        const n = Number(val);
        if (n > 0) return 'vcp-gl-up';
        if (n < 0) return 'vcp-gl-down';
        return 'vcp-gl-flat';
    }

    function fmtMoney(val, masked) {
        if (masked) return '¥****';
        const n = Number(val);
        if (!Number.isFinite(n)) return '--';
        return `¥${n.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
    }

    function extractIndices(overview) {
        const raw = overview?.indices?.items || overview?.indices?.indices || overview?.indices;
        const list = Array.isArray(raw) ? raw : [];
        const pick = (codeOrName) => list.find((it) => (
            String(it?.code || it?.symbol || '').includes(codeOrName)
            || String(it?.name || '').includes(codeOrName)
        ));
        const hs = pick('000300') || pick('沪深300');
        const sh = pick('000001') || pick('上证');
        const out = [];
        if (hs) out.push({ label: '沪300', pct: Number(hs.pct_chg ?? hs.change_pct) });
        if (sh) out.push({ label: '上证', pct: Number(sh.pct_chg ?? sh.change_pct) });
        return out;
    }

    function installSideCard({ request, openWindow, chatAPI }) {
        let disposed = false;
        let expanded = readBoolPref(EXPAND_KEY, true);
        let maskMoney = readBoolPref(MASK_KEY, true);
        let demoMode = false;
        let loading = false;
        let pendingRefresh = true;
        let failCount = 0;
        let backoffUntil = 0;
        let lastSnapshot = null;
        let groupEl = null;
        let cssLinkEl = null;
        let refs = null;
        let mountRetryTimer = null;
        let pollTimer = null;
        let debounceTimer = null;
        let paneObserver = null;
        let launcherObserver = null;
        let onVisChange = null;
        let unsubStream = null;

        function isCardSurfaceShown() {
            if (document.hidden) return false;
            const pane = document.getElementById('vcpSidePane');
            if (!pane || pane.hidden || pane.getAttribute('aria-hidden') === 'true') return false;
            if (!pane.classList.contains('active')) return false;
            const launcher = document.getElementById('sidePaneViewLauncher');
            if (!launcher || launcher.hidden || !launcher.classList.contains('active')) return false;
            if (launcher.getAttribute('data-launcher-segment') === 'notifications') return false;
            return true;
        }

        function openDeepLink(tab, drawer) {
            const opts = {};
            if (tab) opts.tab = tab;
            if (drawer && /^\d{6}$/.test(drawer)) opts.drawer = drawer;
            try {
                openWindow(opts);
            } catch { /* ignore */ }
        }

        function renderSnapshot(snap) {
            if (!groupEl || !refs || !snap) return;
            groupEl.hidden = false;
            refs.card.classList.toggle('is-expanded', expanded);
            refs.summaryBtn.setAttribute('aria-expanded', String(expanded));
            refs.demoBtn.classList.toggle('is-active', demoMode);
            refs.maskBtn.title = maskMoney ? '显示总资产金额' : '隐藏总资产金额';
            refs.maskBtn.textContent = maskMoney ? '🙈' : '👁';

            refs.statusPill.replaceChildren();
            refs.statusPill.className = 'vcp-gl-status-pill';
            refs.statusPill.removeAttribute('style');
            if (snap.isDemo) {
                refs.statusPill.classList.add('is-demo');
                refs.statusPill.textContent = '动效预览 ×';
                refs.statusPill.title = '点击返回实时账户数据';
            } else {
                const hb = describePulseHeartbeat(snap.overview?.pulse_health || snap.real?.pulse_health, isChinaTradingWindow());
                if (hb.cls) refs.statusPill.classList.add(hb.cls);
                if (hb.cls === 'is-fast') {
                    refs.statusPill.style.cssText = 'border-color:color-mix(in srgb,var(--gl-amber) 50%,transparent);background:color-mix(in srgb,var(--gl-amber) 16%,transparent);color:var(--gl-amber)';
                } else if (hb.cls === 'is-warn') {
                    refs.statusPill.style.cssText = 'border-color:color-mix(in srgb,var(--gl-crimson) 45%,transparent);background:color-mix(in srgb,var(--gl-crimson) 14%,transparent);color:var(--gl-crimson)';
                }
                if (hb.dot) {
                    const dotEl = el('span', 'vcp-gl-live-dot');
                    if (hb.cls === 'is-fast') {
                        dotEl.style.cssText = 'background:var(--gl-amber);box-shadow:0 0 9px var(--gl-amber);animation-duration:0.85s';
                    }
                    refs.statusPill.append(dotEl, el('span', '', hb.text));
                } else {
                    refs.statusPill.textContent = hb.text;
                }
                refs.statusPill.title = hb.title;
            }
            if (refs.wakeupPill) {
                const wk = describePulseWakeup(snap.overview?.pulse_health || snap.real?.pulse_health, { isDemo: Boolean(snap.isDemo) });
                if (!wk.visible) {
                    refs.wakeupPill.hidden = true;
                    refs.wakeupPill.style.display = 'none';
                } else {
                    const baseStyle = 'display:inline-flex;min-width:0;max-width:118px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;flex:0 1 auto;';
                    let tone = '';
                    if (wk.cls === 'is-busy') {
                        tone = 'border-color:color-mix(in srgb,var(--gl-amber) 50%,transparent);background:color-mix(in srgb,var(--gl-amber) 15%,transparent);color:var(--gl-amber);';
                    } else if (wk.cls === 'is-woke') {
                        tone = 'border-color:color-mix(in srgb,var(--gl-gold) 45%,transparent);background:color-mix(in srgb,var(--gl-gold) 13%,transparent);color:var(--gl-gold);';
                    } else if (wk.cls === 'is-warn') {
                        tone = 'border-color:color-mix(in srgb,var(--gl-crimson) 45%,transparent);background:color-mix(in srgb,var(--gl-crimson) 14%,transparent);color:var(--gl-crimson);';
                    }
                    refs.wakeupPill.hidden = false;
                    refs.wakeupPill.className = 'vcp-gl-status-pill' + (wk.cls ? ' ' + wk.cls : '');
                    refs.wakeupPill.style.cssText = baseStyle + tone;
                    refs.wakeupPill.textContent = wk.text;
                    refs.wakeupPill.title = wk.title;
                }
            }

            const trendRaw = String(snap.overview?.market?.trend || '');
            let trendText = '震荡';
            let trendCls = 'vcp-gl-trend-chip';
            if (trendRaw.includes('多头')) {
                trendText = '多头';
                trendCls += ' is-bull';
            } else if (trendRaw.includes('空头')) {
                trendText = '空头';
                trendCls += ' is-bear';
            }
            refs.mktGroup.replaceChildren(el('span', trendCls, trendText));
            for (const idx of extractIndices(snap.overview)) {
                if (!Number.isFinite(idx.pct)) continue;
                const span = el('span', 'vcp-gl-idx-item', `${idx.label} `);
                span.appendChild(el('b', pctClass(idx.pct), fmtPct(idx.pct)));
                refs.mktGroup.appendChild(span);
            }

            const acc = snap.real?.account || {};
            const holdings = classifyHoldings(snap.real?.positions || []);
            const totalPnlPct = acc.total_pnl_pct;
            refs.portGroup.replaceChildren();
            const cntEl = el('span', 'vcp-gl-assets', `${holdings.length}仓`);
            const pnlEl = el('b', pctClass(totalPnlPct), Number.isFinite(Number(totalPnlPct)) ? fmtPct(totalPnlPct) : '--');
            const assetEl = el('span', 'vcp-gl-assets', fmtMoney(acc.total_assets, maskMoney));
            const chev = el('span', 'vcp-gl-chevron', '▾');
            refs.portGroup.append(cntEl, pnlEl, assetEl, chev);

            const hasStopAlert = holdings.some((h) => h.state === 'stop_hit');
            const hasTargetHit = holdings.some((h) => h.state === 'target_hit');
            refs.card.classList.toggle('has-stop-alert', hasStopAlert);
            refs.card.classList.toggle('has-target-hit', hasTargetHit);

            refs.holdingsList.replaceChildren();
            if (holdings.length === 0) {
                refs.holdingsList.appendChild(el('div', 'vcp-gl-empty', '当前无活跃实盘持仓'));
            } else {
                for (let idx = 0; idx < holdings.length; idx += 1) {
                    const h = holdings[idx];
                    const row = el('button', `vcp-gl-pos-row is-${h.state.replace('_', '-')}`);
                    row.type = 'button';
                    row.style.setProperty('--gl-stagger', `-${(idx % 5) * 0.32}s`);
                    row.title = `点击打开 ${h.name}(${h.symbol}) K 线与退出计划`;
                    row.addEventListener('click', (e) => {
                        e.stopPropagation();
                        openDeepLink('real', h.symbol);
                    });

                    const top = el('div', 'vcp-gl-pos-top');
                    const left = el('div', 'vcp-gl-pos-left');
                    left.append(el('span', 'vcp-gl-pos-icon', h.iconGlyph), el('span', 'vcp-gl-pos-name', h.name));

                    const right = el('div', 'vcp-gl-pos-right');
                    right.append(
                        el('span', 'vcp-gl-pos-price', fmtPrice(h.livePrice)),
                        el('span', `vcp-gl-pos-pct ${pctClass(h.pctChg)}`, fmtPct(h.pctChg)),
                    );
                    top.append(left, right);

                    const track = el('div', 'vcp-gl-range-track');
                    const fill = el('div', 'vcp-gl-range-fill');
                    fill.style.width = `${h.progressPct}%`;
                    fill.appendChild(el('span', 'vcp-gl-range-spark'));
                    const dot = el('span', 'vcp-gl-range-dot');
                    dot.style.left = `${h.progressPct}%`;
                    track.append(fill, dot);

                    const bottom = el('div', 'vcp-gl-pos-bottom');
                    bottom.append(
                        el('span', 'vcp-gl-pos-sub', h.subText),
                        el('span', 'vcp-gl-state-badge', h.badge),
                    );

                    row.append(top, track, bottom);
                    refs.holdingsList.appendChild(row);
                }
            }

            const { signals, poolSummary } = classifyBuySignals(snap.market);
            refs.radarWrap.replaceChildren();
            if (signals.length > 0) {
                for (const sig of signals.slice(0, 3)) {
                    const btn = el('button', `vcp-gl-buy-row is-${sig.state.replace('_', '-')}`);
                    btn.type = 'button';
                    btn.title = `点击查看 ${sig.name}(${sig.symbol}) 买点与算仓详情`;
                    btn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        openDeepLink('market', sig.symbol);
                    });

                    const sonar = el('span', 'vcp-gl-sonar-icon');
                    sonar.append(
                        el('span', 'vcp-gl-sonar-ring r1'),
                        el('span', 'vcp-gl-sonar-ring r2'),
                        el('span', 'vcp-gl-sonar-core'),
                    );

                    const body = el('div', 'vcp-gl-buy-body');
                    body.append(
                        el('span', 'vcp-gl-buy-title', `${sig.name} (${sig.symbol})`),
                        el('span', 'vcp-gl-buy-sub', `${fmtPrice(sig.livePrice)} · ${sig.zoneText}`),
                    );

                    const right = el('div', 'vcp-gl-buy-right');
                    right.append(
                        el('span', 'vcp-gl-buy-badge', sig.badge),
                        el('span', `vcp-gl-pos-pct ${pctClass(sig.pctChg)}`, fmtPct(sig.pctChg)),
                    );

                    btn.append(sonar, body, right);
                    refs.radarWrap.appendChild(btn);
                }
            } else {
                const idleBtn = el('button', 'vcp-gl-radar-idle');
                idleBtn.type = 'button';
                idleBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    openDeepLink('market');
                });
                idleBtn.append(
                    el('span', '', '🎯 买点雷达：暂无入区标的'),
                    el('span', '', `终池 ${poolSummary.finalCount} · 错杀 ${poolSummary.qualityCount} ↗`),
                );
                refs.radarWrap.appendChild(idleBtn);
            }
        }

        async function fetchLive({ force = false } = {}) {
            if (disposed || loading || demoMode) return;
            if (!force && backoffUntil > Date.now()) return;
            loading = true;
            refs?.refreshBtn.classList.add('is-spinning');
            const q = force ? '?refresh=1' : '';
            try {
                const [ovRes, realRes, mktRes] = await Promise.all([
                    request(`/overview${q}`),
                    request(`/real${q}`),
                    request(`/market${q}`),
                ]);
                if (disposed || demoMode) return;
                if (!realRes?.success && !ovRes?.success) {
                    failCount += 1;
                    backoffUntil = Date.now() + computeBackoffMs(failCount);
                    if (!lastSnapshot && groupEl) groupEl.hidden = true;
                    return;
                }
                failCount = 0;
                backoffUntil = 0;
                pendingRefresh = false;
                lastSnapshot = {
                    isDemo: false,
                    overview: ovRes?.success ? ovRes.data : null,
                    real: realRes?.success ? realRes.data : null,
                    market: mktRes?.success ? mktRes.data : null,
                };
                renderSnapshot(lastSnapshot);
            } catch {
                failCount += 1;
                backoffUntil = Date.now() + computeBackoffMs(failCount);
                if (!lastSnapshot && groupEl) groupEl.hidden = true;
            } finally {
                loading = false;
                refs?.refreshBtn.classList.remove('is-spinning');
            }
        }

        function toggleDemo(next) {
            demoMode = typeof next === 'boolean' ? next : !demoMode;
            if (demoMode) {
                renderSnapshot(buildDemoShowcase());
            } else if (lastSnapshot) {
                renderSnapshot(lastSnapshot);
            } else {
                void fetchLive({ force: true });
            }
        }

        function buildDom() {
            const group = el('div', 'side-pane-launcher-group vcp-gl-side-group');
            group.hidden = true;
            group.setAttribute('data-launcher-group', 'guanlan');

            const header = el('div', 'side-pane-launcher-group-header');
            const headLeft = el('div', 'vcp-gl-head-left');
            const title = el('h3', 'side-pane-launcher-group-title', '观澜看盘');
            title.style.flexShrink = '0';
            const statusPill = el('span', 'vcp-gl-status-pill is-idle', '休市');
            statusPill.style.flexShrink = '0';
            statusPill.addEventListener('click', (e) => {
                if (!demoMode) return;
                e.stopPropagation();
                toggleDemo(false);
            });
            const wakeupPill = el('span', 'vcp-gl-status-pill is-idle');
            wakeupPill.hidden = true;
            wakeupPill.style.cssText = 'display:none;min-width:0;max-width:118px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;flex:0 1 auto;';
            wakeupPill.addEventListener('click', (e) => {
                e.stopPropagation();
                if (demoMode) toggleDemo(false);
                else openDeepLink('health');
            });
            headLeft.append(title, statusPill, wakeupPill);

            const actions = el('div', 'vcp-gl-head-actions');

            const maskBtn = el('button', 'vcp-gl-icon-btn', maskMoney ? '🙈' : '👁');
            maskBtn.type = 'button';
            maskBtn.title = maskMoney ? '显示总资产金额' : '隐藏总资产金额';
            maskBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                maskMoney = !maskMoney;
                saveBoolPref(MASK_KEY, maskMoney);
                renderSnapshot(demoMode ? buildDemoShowcase() : lastSnapshot);
            });

            const demoBtn = el('button', 'vcp-gl-icon-btn', '✦');
            demoBtn.type = 'button';
            demoBtn.title = '一键预览全部告警与买点动效（演示数据）';
            demoBtn.setAttribute('aria-label', '切换动效预览');
            demoBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleDemo();
            });

            const refreshBtn = el('button', 'vcp-gl-icon-btn');
            refreshBtn.type = 'button';
            refreshBtn.title = '强制刷新实时行情';
            refreshBtn.setAttribute('aria-label', '刷新观澜看盘');
            refreshBtn.appendChild(svgIcon([
                { d: 'M21 12a9 9 0 1 1-2.64-6.36' },
                { d: 'M21 3v6h-6' },
            ]));
            refreshBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (demoMode) toggleDemo(false);
                else void fetchLive({ force: true });
            });

            const openBtn = el('button', 'vcp-gl-icon-btn');
            openBtn.type = 'button';
            openBtn.title = '打开观澜完整投研终端';
            openBtn.setAttribute('aria-label', '打开观澜完整投研终端');
            openBtn.appendChild(svgIcon([
                { d: 'M7 17 17 7' },
                { d: 'M7 7h10v10' },
            ]));
            openBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                openDeepLink('real');
            });

            actions.append(maskBtn, demoBtn, refreshBtn, openBtn);
            header.append(headLeft, actions);

            const card = el('div', 'vcp-gl-card');
            const summaryBtn = el('button', 'vcp-gl-summary-btn');
            summaryBtn.type = 'button';
            summaryBtn.setAttribute('aria-expanded', String(expanded));
            const mktGroup = el('div', 'vcp-gl-mkt-group');
            const portGroup = el('div', 'vcp-gl-port-group');
            summaryBtn.append(mktGroup, portGroup);
            summaryBtn.addEventListener('click', () => {
                expanded = !expanded;
                saveBoolPref(EXPAND_KEY, expanded);
                card.classList.toggle('is-expanded', expanded);
                summaryBtn.setAttribute('aria-expanded', String(expanded));
            });

            const body = el('div', 'vcp-gl-body');
            const holdingsList = el('div', 'vcp-gl-holdings-list');
            const radarWrap = el('div', 'vcp-gl-radar-wrap');
            body.append(holdingsList, radarWrap);

            card.append(summaryBtn, body);
            group.append(header, card);

            refs = {
                card,
                statusPill,
                maskBtn,
                demoBtn,
                refreshBtn,
                summaryBtn,
                mktGroup,
                portGroup,
                holdingsList,
                radarWrap,
                wakeupPill,
            };
            return group;
        }

        function startPolling() {
            stopPolling();
            pollTimer = setInterval(() => {
                if (disposed || demoMode || document.hidden) return;
                if (!isCardSurfaceShown()) return;
                if (!isChinaTradingWindow()) return;
                void fetchLive({ force: false });
            }, POLL_MS);
        }

        function stopPolling() {
            if (pollTimer) {
                clearInterval(pollTimer);
                pollTimer = null;
            }
        }

        function attachObservers() {
            let wasShown = isCardSurfaceShown();
            const syncSurfaceVisibility = () => {
                if (disposed) return;
                const shown = isCardSurfaceShown();
                groupEl?.classList.toggle('is-dormant', !shown);
                if (shown && !wasShown && !demoMode && (pendingRefresh || !lastSnapshot || isChinaTradingWindow())) {
                    void fetchLive({ force: false });
                }
                wasShown = shown;
            };
            const pane = document.getElementById('vcpSidePane');
            if (pane) {
                paneObserver = new MutationObserver(syncSurfaceVisibility);
                paneObserver.observe(pane, { attributes: true, attributeFilter: ['aria-hidden', 'class', 'hidden'] });
            }
            const launcher = document.getElementById('sidePaneViewLauncher');
            if (launcher) {
                launcherObserver = new MutationObserver(syncSurfaceVisibility);
                launcherObserver.observe(launcher, { attributes: true, attributeFilter: ['class', 'data-launcher-segment', 'hidden'] });
            }
            onVisChange = syncSurfaceVisibility;
            document.addEventListener('visibilitychange', onVisChange);
            if (typeof chatAPI?.onVCPStreamEvent === 'function') {
                unsubStream = chatAPI.onVCPStreamEvent((evt) => {
                    if (disposed || demoMode || !evt || evt.type !== 'end') return;
                    pendingRefresh = true;
                    if (!isCardSurfaceShown()) return;
                    clearTimeout(debounceTimer);
                    debounceTimer = setTimeout(() => {
                        if (!disposed && !demoMode && isCardSurfaceShown()) {
                            void fetchLive({ force: false });
                        }
                    }, STREAM_DEBOUNCE_MS);
                });
            }
            startPolling();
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
            const stale = toolsSection.querySelectorAll('.vcp-gl-side-group');
            stale.forEach((node) => node.remove());

            cssLinkEl = ensureCssLoaded();
            groupEl = buildDom();
            const soulCard = toolsSection.querySelector('.vcp-agentsoul-side-group');
            if (soulCard && soulCard.nextSibling) {
                toolsSection.insertBefore(groupEl, soulCard.nextSibling);
            } else if (soulCard) {
                toolsSection.appendChild(groupEl);
            } else {
                toolsSection.insertBefore(groupEl, toolsSection.firstChild);
            }
            attachObservers();
            const shown = isCardSurfaceShown();
            groupEl.classList.toggle('is-dormant', !shown);
            if (shown) {
                void fetchLive({ force: false });
            } else {
                pendingRefresh = true;
            }
        }

        tryMount(0);

        return function dispose() {
            disposed = true;
            stopPolling();
            clearTimeout(mountRetryTimer);
            clearTimeout(debounceTimer);
            paneObserver?.disconnect();
            paneObserver = null;
            launcherObserver?.disconnect();
            launcherObserver = null;
            if (onVisChange) {
                document.removeEventListener('visibilitychange', onVisChange);
                onVisChange = null;
            }
            if (typeof unsubStream === 'function') {
                try { unsubStream(); } catch { /* ignore */ }
            } else if (typeof unsubStream?.dispose === 'function') {
                try { unsubStream.dispose(); } catch { /* ignore */ }
            }
            unsubStream = null;
            groupEl?.remove();
            groupEl = null;
            cssLinkEl?.remove();
            cssLinkEl = null;
            refs = null;
        };
    }

    function createHotToggleController({
        checkEnabled,
        onActivate,
        onDeactivate,
        initialActive = true,
        minIntervalMs = 800,
        now = () => Date.now(),
    } = {}) {
        let active = Boolean(initialActive);
        let disposed = false;
        let checking = false;
        let lastCheckAt = 0;

        async function sync({ force = false } = {}) {
            if (disposed || checking || typeof checkEnabled !== 'function') return active;
            const ts = now();
            if (!force && lastCheckAt > 0 && (ts - lastCheckAt) < minIntervalMs) return active;
            checking = true;
            lastCheckAt = ts;
            let enabled = null;
            try {
                enabled = await checkEnabled();
            } catch {
                enabled = null;
            } finally {
                checking = false;
            }
            if (disposed || typeof enabled !== 'boolean') return active;
            if (enabled === false && active === true) {
                active = false;
                try { onDeactivate?.(); } catch { /* ignore */ }
            } else if (enabled === true && active === false) {
                active = true;
                try { onActivate?.(); } catch { /* ignore */ }
            }
            return active;
        }

        return {
            sync,
            isActive: () => active,
            dispose: () => { disposed = true; },
        };
    }

    function installBrowserPlugin() {
        if (window.VCPFrontendPlugins?.get(PLUGIN_ID)) return;

        const chatAPI = window.chatAPI || window.electronAPI || null;
        const request = createGateway({
            readSettings: async () => (await chatAPI?.loadSettings?.()) || {},
            fetchImpl: window.fetch ? window.fetch.bind(window) : undefined,
            localFallbackPort: 6088,
        });
        const windowBaseUrl = SCRIPT_SRC ? new URL('./window.html', SCRIPT_SRC).href : '';
        const openWindow = createWindowLauncher({
            windowBaseUrl,
            openImpl: (url, name, features) => window.open(url, name, features),
        });
        const onBridgeMessage = createBridgeMessageHandler({
            isTrustedSource: openWindow.isTrustedSource,
            request,
        });

        let runtimeActive = false;
        let unregisterApp = null;
        let disposeSideCard = null;

        function refreshSidePaneAppsIfVisible() {
            const launcher = document.getElementById('sidePaneViewLauncher');
            if (!launcher || launcher.getAttribute('data-launcher-segment') !== 'apps') return;
            const toolsTab = launcher.querySelector('[data-launcher-tab="tools"]');
            const appsTab = launcher.querySelector('[data-launcher-tab="apps"]');
            if (toolsTab && appsTab) {
                try {
                    toolsTab.click();
                    appsTab.click();
                } catch { /* ignore */ }
            }
        }

        const registerApp = () => {
            if (!window.nextUiApps?.register) return null;
            try {
                if (window.nextUiApps.get?.('guanlan-terminal')) {
                    window.nextUiApps.unregister?.('guanlan-terminal');
                }
            } catch { /* ignore */ }
            return window.nextUiApps.register({
                id: 'guanlan-terminal',
                title: '观澜终端',
                kind: 'internal',
                launchpadIcon: 'chart',
                iconSvg: ICON,
                openWindow,
                mount(_container, app) {
                    openWindow();
                    setTimeout(() => app?.close?.(), 0);
                    return () => {};
                },
            });
        };

        const onAppsReady = () => {
            if (!runtimeActive) return;
            unregisterApp = registerApp();
            refreshSidePaneAppsIfVisible();
        };

        function activateRuntime() {
            if (runtimeActive) return;
            runtimeActive = true;
            window.addEventListener('message', onBridgeMessage);
            if (window.nextUiApps?.register) {
                unregisterApp = registerApp();
                refreshSidePaneAppsIfVisible();
            } else {
                window.addEventListener('next-ui-apps-ready', onAppsReady, { once: true });
            }
            disposeSideCard = installSideCard({ request, openWindow, chatAPI });
        }

        function deactivateRuntime() {
            if (!runtimeActive) return;
            runtimeActive = false;
            window.removeEventListener('message', onBridgeMessage);
            window.removeEventListener('next-ui-apps-ready', onAppsReady);
            openWindow.close();
            if (typeof unregisterApp === 'function') {
                try { unregisterApp(); } catch { /* ignore */ }
            }
            try {
                if (window.nextUiApps?.get?.('guanlan-terminal')) {
                    window.nextUiApps.unregister?.('guanlan-terminal');
                }
            } catch { /* ignore */ }
            unregisterApp = null;
            refreshSidePaneAppsIfVisible();
            if (typeof disposeSideCard === 'function') {
                try { disposeSideCard(); } catch { /* ignore */ }
            }
            disposeSideCard = null;
        }

        async function checkEnabled() {
            if (typeof chatAPI?.listEnabledFrontendPlugins !== 'function') return null;
            try {
                const res = await chatAPI.listEnabledFrontendPlugins();
                if (!res || res.success !== true || !Array.isArray(res.plugins)) return null;
                return res.plugins.some((p) => p && p.id === PLUGIN_ID);
            } catch {
                return null;
            }
        }

        const hotToggle = createHotToggleController({
            checkEnabled,
            initialActive: true,
            minIntervalMs: 800,
            onActivate: activateRuntime,
            onDeactivate: deactivateRuntime,
        });

        let wasInternalAppOpen = Boolean(document.body?.classList?.contains('next-ui-internal-app-open'));
        let bodyObserver = null;
        if (document.body && typeof MutationObserver !== 'undefined') {
            bodyObserver = new MutationObserver(() => {
                const nowOpen = document.body.classList.contains('next-ui-internal-app-open');
                if (wasInternalAppOpen && !nowOpen) {
                    void hotToggle.sync({ force: true });
                }
                wasInternalAppOpen = nowOpen;
            });
            bodyObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        }

        let unsubEmbeddedApp = null;
        if (typeof chatAPI?.onEmbeddedVchatAppState === 'function') {
            unsubEmbeddedApp = chatAPI.onEmbeddedVchatAppState((evt) => {
                if (evt?.action === 'open-plugin-manager-window') {
                    void hotToggle.sync({ force: true });
                }
            });
        }

        const onWindowFocus = () => {
            void hotToggle.sync({ force: false });
        };
        const onPointerEnter = () => {
            void hotToggle.sync({ force: false });
        };
        const onBeforeUnload = () => {
            openWindow.close();
        };
        window.addEventListener('focus', onWindowFocus);
        document.documentElement?.addEventListener('pointerenter', onPointerEnter);
        window.addEventListener('beforeunload', onBeforeUnload);

        activateRuntime();

        let destroyed = false;
        function destroy() {
            if (destroyed) return;
            destroyed = true;
            hotToggle.dispose();
            bodyObserver?.disconnect();
            bodyObserver = null;
            if (typeof unsubEmbeddedApp === 'function') {
                try { unsubEmbeddedApp(); } catch { /* ignore */ }
            } else if (typeof unsubEmbeddedApp?.dispose === 'function') {
                try { unsubEmbeddedApp.dispose(); } catch { /* ignore */ }
            }
            unsubEmbeddedApp = null;
            window.removeEventListener('focus', onWindowFocus);
            document.documentElement?.removeEventListener('pointerenter', onPointerEnter);
            window.removeEventListener('beforeunload', onBeforeUnload);
            deactivateRuntime();
            window.VCPFrontendPlugins?.registry?.delete?.(PLUGIN_ID);
        }

        window.VCPFrontendPlugins?.register(PLUGIN_ID, {
            destroy,
            openWindow,
            request,
            syncEnabledState: () => hotToggle.sync({ force: true }),
        });
    }

    if (typeof module === 'object' && module.exports) {
        module.exports = {
            PLUGIN_ID,
            ROUTE,
            ALLOWED_TABS,
            WINDOW_FEATURES,
            fmtPrice,
            fmtPct,
            clamp,
            classifyHolding,
            classifyHoldings,
            classifyBuySignals,
            isChinaTradingWindow,
            describePulseHeartbeat,
            describePulseWakeup,
            computeBackoffMs,
            buildDemoShowcase,
            sanitizeOpenQuery,
            normalizeServerOrigin,
            isLoopbackOrigin,
            createGateway,
            createBridgeMessageHandler,
            createWindowLauncher,
            createHotToggleController,
        };
    }

    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        installBrowserPlugin();
    }
})();
