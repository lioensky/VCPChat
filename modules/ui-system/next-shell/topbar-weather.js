(() => {
    const REFRESH_MS = 30 * 60_000;
    const chinaDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
    const localClock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

    function weatherIcon(code, text) {
        const icon = Number(code);
        if (icon === 100) return 'sunny';
        if (icon === 150) return 'dark_mode';
        if (icon === 104 || (icon >= 101 && icon <= 103) || (icon >= 151 && icon <= 154)) return 'cloud';
        if (icon >= 302 && icon <= 304) return 'cloud-lightning';
        if ((icon >= 300 && icon < 400) || /雨/.test(text) && !/雪/.test(text)) return 'rainy';
        if ((icon >= 400 && icon < 500) || /雪/.test(text)) return 'ac_unit';
        if ((icon >= 500 && icon < 600) || /雾|霾|沙/.test(text)) return 'foggy';
        if (text === '晴') return 'sunny';
        return /云|阴/.test(text) ? 'cloud' : 'thermometer';
    }

    function formatTemp(value) {
        return (typeof value === 'number' || (typeof value === 'string' && value.trim())) && Number.isFinite(Number(value))
            ? `${Number(value)}°` : '';
    }

    function renderForecast(panel, weather, current, observed, now) {
        const doc = panel.ownerDocument;
        const hourMs = 60 * 60_000;
        const future = (Array.isArray(weather.hourly) ? weather.hourly : [])
            .map(item => ({ item, at: Date.parse(item?.fxTime) }))
            .filter(({ at }) => at > now);
        const hours = [2, 5, 8].flatMap(offset => {
            const target = now + offset * hourMs;
            const nearest = future.reduce((best, entry) => {
                const distance = Math.abs(entry.at - target);
                if (distance > hourMs / 2) return best;
                if (!best || distance < best.distance || (distance === best.distance && entry.at > best.entry.at)) {
                    return { entry, distance };
                }
                return best;
            }, null);
            return nearest ? [nearest.entry] : [];
        });
        const days = (Array.isArray(weather.daily) ? weather.daily : [])
            .filter(item => /^\d{4}-\d{2}-\d{2}$/.test(item?.fxDate))
            .sort((a, b) => a.fxDate.localeCompare(b.fxDate))
            .slice(0, 3);
        const el = (tag, className, text) => {
            const node = doc.createElement(tag);
            if (className) node.className = className;
            if (text != null) node.textContent = text;
            return node;
        };
        const clock = value => {
            if (!Number.isFinite(Date.parse(value))) return '';
            return /[+-]\d{2}:?\d{2}$/.test(value) ? value.slice(11, 16) : localClock.format(new Date(value));
        };
        const icon = item => window.VCPIcons?.create?.(weatherIcon(item.icon, item.text)) || el('span');
        const today = chinaDate.format(now);
        const header = el('div', 'next-weather-header');
        const summary = el('div', 'next-weather-summary');
        const place = el('div', 'next-weather-place', [weather.city, observed ? '实况' : '逐时参考'].filter(Boolean).join(' · '));
        const reading = el('div', 'next-weather-reading');
        reading.append(el('strong', '', formatTemp(current.temp)), el('span', '', current.text));
        summary.append(place, reading);
        const meta = el('div', 'next-weather-meta');
        const aqi = weather.airQuality?.aqi;
        if (aqi != null && aqi !== '') meta.append(el('span', 'next-weather-aqi', `AQI ${aqi}`));
        if (observed) {
            const humidity = current.humidity != null && current.humidity !== '' ? `湿度 ${current.humidity}%` : '';
            const wind = [current.windDir, current.windScale != null && current.windScale !== '' ? `${current.windScale}级` : ''].filter(Boolean).join(' ');
            if (humidity || wind) meta.append(el('span', '', [humidity, wind].filter(Boolean).join(' / ')));
        }
        const stamp = clock(observed ? current.obsTime : current.fxTime);
        if (stamp) meta.append(el('span', '', `${stamp} ${observed ? '观测' : '预报'}`));
        header.append(summary, meta);
        const nodes = [header];
        function section(title, note, className) {
            const block = el('section', 'next-weather-section');
            const heading = el('div', 'next-weather-section-title');
            heading.append(el('span', '', title), el('span', '', note));
            const body = el('div', className);
            block.append(heading, body);
            nodes.push(block);
            return body;
        }
        if (hours.length) {
            const condition = hours[0].item.text;
            const same = hours.length > 1 && condition && hours.every(({ item }) => item.text === condition);
            const grid = section('每隔约 3 小时', same ? `均为${condition}` : '', 'next-weather-hours');
            for (const { item } of hours) {
                const tile = el('div', 'next-weather-hour');
                tile.append(el('span', '', clock(item.fxTime)), icon(item), el('strong', '', formatTemp(item.temp) || '—'), el('span', '', item.text || '—'));
                grid.append(tile);
            }
        }
        const ranges = days.map(day => {
            const low = formatTemp(day.tempMin);
            const high = formatTemp(day.tempMax);
            return { day, low, high, valid: Boolean(low && high && Number(day.tempMin) <= Number(day.tempMax)) };
        });
        const valid = ranges.filter(row => row.valid);
        const min = Math.min(...valid.map(({ day }) => Number(day.tempMin)));
        const max = Math.max(...valid.map(({ day }) => Number(day.tempMax)));
        if (days.length) {
            const list = section('近 3 日', valid.length ? `共轴温区 ${min}° ~ ${max}°` : '', 'next-weather-days');
            for (const { day, low, high, valid } of ranges) {
                const row = el('div', 'next-weather-day');
                const date = el(day.fxDate === today ? 'strong' : 'span', '', day.fxDate === today ? '今天' : day.fxDate.slice(5).replace('-', '/'));
                const symbol = icon({ icon: day.iconDay, text: day.textDay });
                const track = el('span', 'next-weather-track');
                if (day.textDay) {
                    const description = el('span', 'next-weather-sr', day.textDay);
                    track.append(description);
                    row.title = day.textDay;
                }
                if (valid) {
                    const bar = el('span', 'next-weather-range');
                    const scale = max - min || 1;
                    bar.style.setProperty('--range-start', `${max === min ? 50 : (Number(day.tempMin) - min) / scale * 100}%`);
                    bar.style.setProperty('--range-size', `${(Number(day.tempMax) - Number(day.tempMin)) / scale * 100}%`);
                    track.append(bar);
                }
                row.append(date, symbol, el('span', '', low || '—'), track, el('strong', '', high || '—'));
                list.append(row);
            }
        }
        const provider = { qweather: '和风天气', uapi: 'UAPI' }[weather.provider];
        const first = ranges[0];
        const last = ranges.at(-1);
        const drop = first?.valid && last?.valid && first !== last ? Number(first.day.tempMax) - Number(last.day.tempMax) : 0;
        if (provider || drop > 0) {
            const footer = el('div', 'next-weather-footer');
            footer.append(el('span', '', provider), el('strong', '', drop > 0 ? `↘ 最高温下降 ${drop}°` : ''));
            nodes.push(footer);
        }
        panel.replaceChildren(...nodes);
        panel.hidden = false;
    }

    function startPolling(element, api, initialSettings) {
        const temperature = element.querySelector('[data-weather-temperature]');
        const panel = element.querySelector('.next-ui-weather-forecast');
        const lifetime = new AbortController();
        let timer;

        async function refresh(settingsSnapshot) {
            let available = false;
            try {
                const [settings, credentials] = await Promise.all([settingsSnapshot ?? api.loadSettings(), api.loadForumConfig()]);
                if (lifetime.signal.aborted || !settings?.vcpServerUrl || !credentials?.username || !credentials?.password) return;
                const url = window.vcpServerRoutes.vcpServerEndpoint(settings.vcpServerUrl, 'weather');
                const bytes = new TextEncoder().encode(`${credentials.username}:${credentials.password}`);
                const auth = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
                const response = await fetch(url, {
                    headers: { Authorization: `Basic ${auth}` },
                    redirect: 'error',
                    credentials: 'omit',
                    signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(8_000)]),
                });
                if (!response.ok) return;
                const raw = await response.json();
                const weather = raw?.data ?? raw;
                if (lifetime.signal.aborted || !weather) return;
                const observed = Boolean(formatTemp(weather.now?.temp));
                const now = Date.now();
                const current = observed ? weather.now : (Array.isArray(weather.hourly) ? weather.hourly : [])
                    .reduce((nearest, item) => {
                        const at = Date.parse(item?.fxTime);
                        if (!(at >= now && at - now <= 2 * 60 * 60_000) || !formatTemp(item?.temp)) return nearest;
                        return !nearest || at < Date.parse(nearest.fxTime) ? item : nearest;
                    }, null);
                if (!current) return;
                const temp = formatTemp(current.temp);
                const text = typeof current.text === 'string' ? current.text : '';
                temperature.textContent = temp;
                window.VCPIcons?.set(element.querySelector('.vcp-ui-icon'), weatherIcon(current.icon, text));
                const source = observed ? '天气实况' : `${String(current.fxTime).slice(11, 16)} 天气预报`;
                element.setAttribute('aria-label', [source, weather.city, text, `${Number(current.temp)}摄氏度`].filter(Boolean).join('，'));
                if (panel) {
                    renderForecast(panel, weather, current, observed, now);
                    if (panel.hidden) element.removeAttribute('aria-describedby');
                    else element.setAttribute('aria-describedby', panel.id);
                }
                available = true;
            } catch {
                // The status is optional and must not disrupt the shell.
            } finally {
                if (!lifetime.signal.aborted) {
                    element.hidden = !available;
                    timer = setTimeout(refresh, REFRESH_MS);
                }
            }
        }

        void refresh(initialSettings);
        return () => {
            lifetime.abort();
            clearTimeout(timer);
            element.hidden = true;
        };
    }

    function mountTopbarWeather(element, api) {
        if (!element || !api?.loadSettings || !api?.loadForumConfig) return;
        let initialized = false;
        let stop = null;
        const lifetime = new AbortController();

        function sync(settings) {
            if (lifetime.signal.aborted || !settings || settings.error) return;
            initialized = true;
            if (settings.showTopbarWeather === false) {
                stop?.();
                stop = null;
            } else {
                stop ??= startPolling(element, api, settings);
            }
        }

        const options = { signal: lifetime.signal };
        window.addEventListener('global-settings-updated', event => sync(event.detail?.settings), options);
        const resetDismissal = () => { delete element.dataset.forecastDismissed; };
        element.addEventListener('pointerenter', resetDismissal, options);
        element.addEventListener('focus', resetDismissal, options);
        window.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || element.dataset.forecastDismissed || !element.matches(':hover, :focus-visible')) return;
            const panel = element.querySelector('.next-ui-weather-forecast');
            if (!panel || panel.hidden || element.hidden) return;
            element.dataset.forecastDismissed = 'true';
            event.stopPropagation();
        }, options);
        void (async () => {
            try {
                const settings = await api.loadSettings();
                if (!initialized) sync(settings);
            } catch {
                // A subsequent settings update can still start the widget.
            }
        })();
        return () => {
            lifetime.abort();
            stop?.();
        };
    }

    window.VCPNextShell = Object.freeze({ ...window.VCPNextShell, mountTopbarWeather });
})();
