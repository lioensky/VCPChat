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

    function numeric(value) {
        return (typeof value === 'number' || (typeof value === 'string' && value.trim())) && Number.isFinite(Number(value));
    }

    function formatTemp(value) {
        return numeric(value) ? `${Number(value)}°` : '';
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

    function part(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        node.textContent = text ?? '';
        return node;
    }

    function degree(value) {
        const label = part('b', 'weather-degree', formatTemp(value) || '—');
        if (formatTemp(value)) label.style.setProperty('--degree', Number(value));
        return label;
    }

    function symbol(code, text, night = false, light) {
        let kind = weatherIcon(code, text);
        const clear = kind === 'sunny' || kind === 'dark_mode';
        if (clear && light) kind = light.kind;
        if (kind === 'cloud' && text !== '阴' && Number(code) !== 104) {
            kind = night || Number(code) >= 151 ? 'cloud-moon' : 'cloud-sun';
        }
        if (night && kind === 'sunny') kind = 'dark_mode';
        const icon = window.VCPIcons?.create?.(kind) || part('span');
        icon.dataset.sky = kind;
        if (clear && light) icon.style.setProperty('--sky-color', light.color);
        return icon;
    }

    function minutes(value) {
        if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return NaN;
        return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    }

    // Match sunrise and sunset to the nearest forecast hour; keep precipitation icons intact.
    function daylight(day, time) {
        const rise = minutes(day?.sunrise), set = minutes(day?.sunset), t = minutes(time);
        if (!(rise > 0 && rise < set)) return;
        const noon = (rise + set) / 2;
        const stops = [[0, 'night'], [rise * .75, 'blue'], [rise, 'rise'], [(rise + noon) / 2, 'gold'],
            [noon, 'noon'], [(noon + set) / 2, 'gold'], [set, 'set'], [set + (1440 - set) / 4, 'blue'], [1440, 'night']];
        const i = stops.findIndex(([at]) => at > t);
        const [start, from] = stops[i - 1], [end, to] = stops[i];
        const mix = 100 * (t - start) / (end - start);
        let kind = t < rise || t >= set ? 'dark_mode' : 'sunny';
        if (t === Math.round(rise / 60) * 60) kind = 'sunrise';
        if (t === Math.round(set / 60) * 60) kind = 'sunset';
        return { kind, color: `color-mix(in oklab, var(--sky-${from}), var(--sky-${to}) ${mix}%)` };
    }

    function renderHours(hours, days) {
        const rail = part('div', 'weather-rail');
        rail.tabIndex = 0;
        rail.setAttribute('role', 'region');
        rail.setAttribute('aria-label', '逐时预报');
        const grid = part('div', 'weather-hours');
        grid.style.setProperty('--hours', hours.length);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('viewBox', `0 0 ${100 * hours.length} 40`);
        svg.setAttribute('preserveAspectRatio', 'none');
        const path = document.createElementNS(svg.namespaceURI, 'path');
        path.setAttribute('vector-effect', 'non-scaling-stroke');
        svg.append(path);
        grid.append(svg);
        const values = hours.filter(h => formatTemp(h.temp)).map(h => Number(h.temp));
        const low = Math.min(...values), high = Math.max(...values);
        const validPop = v => numeric(v) && v >= 0 && v <= 100;
        const rain = hours.some(h => validPop(h.pop));
        let line = '';
        hours.forEach((h, i) => {
            const col = part('div', 'weather-hour');
            const at = Date.parse(h.fxTime);
            const temp = degree(h.temp);
            if (formatTemp(h.temp)) {
                const y = high === low ? 20 : 34 - (h.temp - low) * 28 / (high - low);
                const prev = hours[i - 1];
                const link = formatTemp(prev?.temp) && at - Date.parse(prev.fxTime) === 3600000;
                line += `${link ? 'L' : 'M'}${100 * i + 50} ${y}`;
                temp.style.setProperty('--point', `${y}px`);
            }
            const time = localClock.format(at);
            const light = daylight(days.find(d => d.fxDate === chinaDate.format(at)), time);
            const icon = symbol(h.icon, h.text, false, light);
            if (light) col.style.setProperty('--sky-color', light.color);
            col.append(temp, icon, part('span', 'weather-label', h.text || '—'));
            if (rain) {
                const pop = part('small', '', validPop(h.pop) ? `${Number(h.pop)}%` : '—');
                if (validPop(h.pop)) pop.style.setProperty('--pop', `${Number(h.pop)}%`);
                col.append(pop);
            }
            col.append(part('time', '', h.observation ? '实况' : time.replace(/:00$/, '时')));
            grid.append(col);
        });
        path.setAttribute('d', line);
        rail.append(grid);
        rail.addEventListener('pointerdown', event => {
            if (event.pointerType !== 'mouse' || event.button !== 0 || rail.scrollWidth <= rail.clientWidth) return;
            const origin = event.clientX + rail.scrollLeft;
            rail.setPointerCapture(event.pointerId);
            const drag = move => { rail.scrollLeft = origin - move.clientX; };
            rail.addEventListener('pointermove', drag);
            rail.addEventListener('lostpointercapture', () => rail.removeEventListener('pointermove', drag), { once: true });
        });
        return [part('strong', '', rain ? '逐时预报 · 气温与降水概率' : '逐时预报'), rail];
    }

    function renderDetail(panel, weather, current, observed) {
        const now = Date.now();
        const today = chinaDate.format(now);
        const list = rows => Array.isArray(rows) ? rows.filter(Boolean) : [];
        const days = list(weather.daily).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d.fxDate) && d.fxDate >= today)
            .sort((a, b) => a.fxDate.localeCompare(b.fxDate)).slice(0, 3);
        const day = days.find(d => d.fxDate === today);
        const header = part('div', 'weather-current');
        const at = Date.parse(observed ? current.obsTime : current.fxTime);
        header.append(part('strong', '', weather.city), symbol(current.icon, current.text), degree(current.temp),
            part('span', '', current.text), part('small', '', [Number.isFinite(at) && localClock.format(at), observed ? '实况' : '预报'].filter(Boolean).join(' ')));
        const metrics = part('div', 'weather-metrics');
        function metric(name, value, unit = '') {
            if (value == null || value === '') return;
            const cell = part('span', '', `${name} `);
            cell.append(part('b', '', `${value}${unit}`));
            metrics.append(cell);
        }
        if (numeric(current.feelsLike)) {
            const feels = part('span', '', '体感 ');
            feels.append(degree(current.feelsLike));
            metrics.append(feels);
        }
        metric('湿度', current.humidity, '%');
        metric(current.windDir || '风力', current.windScale, '级');
        if (numeric(day?.uvIndex) && day.uvIndex >= 0) metric('今日紫外线', day.uvIndex);
        metric('AQI', weather.airQuality?.aqi);
        metric('PM2.5', weather.airQuality?.pm2p5);
        metric('能见度', current.vis, ' km');
        metric('日出', day?.sunrise);
        metric('日落', day?.sunset);
        panel.replaceChildren(header);
        if (metrics.childElementCount) panel.append(metrics);
        for (const w of list(weather.warning)) {
            if (Date.parse(w.endTime) <= now || Date.parse(w.startTime) > now) continue;
            const alert = part('details');
            alert.append(part('summary', '', w.title || w.typeName || '气象预警'), part('div', '', w.text));
            panel.append(alert);
        }
        const start = Math.floor(now / 3600000) * 3600000;
        const hours = list(weather.hourly).filter(h => Date.parse(h.fxTime) >= start)
            .sort((a, b) => Date.parse(a.fxTime) - Date.parse(b.fxTime));
        if (hours.length) {
            if (observed && at >= start && at <= now && Date.parse(hours[0].fxTime) >= start + 3600000) {
                hours.unshift({ ...current, observation: true, fxTime: new Date(start).toISOString() });
            }
            panel.append(...renderHours(hours.slice(0, 24), days));
        }
        if (!days.length) return;
        const table = part('table');
        const titles = table.createTHead().insertRow();
        ['每日预报', '白天', '夜间', '白天风力', '最低', '最高'].forEach(title => titles.append(part('th', '', title)));
        const body = table.createTBody();
        for (const d of days) {
            const row = body.insertRow();
            row.insertCell().textContent = d.fxDate === today ? '今天' : d.fxDate.slice(5).replace('-', '/');
            for (const period of ['Day', 'Night']) {
                const cell = row.insertCell(), text = d[`text${period}`];
                const condition = part('span', 'weather-condition');
                if (text) condition.append(symbol(d[`icon${period}`], text, period === 'Night'));
                condition.append(text || '—');
                cell.append(condition);
            }
            row.insertCell().textContent = d.windScaleDay == null || d.windScaleDay === '' ? '—' : `${d.windScaleDay}级`;
            row.insertCell().append(degree(d.tempMin));
            row.insertCell().append(degree(d.tempMax));
        }
        panel.append(table);
    }

    function startPolling(element, api, initialSettings) {
        const temperature = element.querySelector('[data-weather-temperature]');
        const panel = element.querySelector('[role="tooltip"]');
        const chip = element.querySelector('.next-ui-weather-chip');
        const detail = element.querySelector('.next-weather-detail');
        const lifetime = new AbortController();
        const options = { signal: lifetime.signal };
        let snapshot, iconTimer;

        function syncIcons() {
            clearTimeout(iconTimer);
            const [weather, current] = snapshot;
            const now = Date.now();
            const date = chinaDate.format(now);
            const day = Array.isArray(weather.daily) && weather.daily.find(d => d?.fxDate === date);
            const light = daylight(day, localClock.format(now - now % 3600000));
            const icon = symbol(current.icon, current.text, false, light);
            (chip || element).querySelector('.vcp-ui-icon, [data-sky]')?.replaceWith(icon);
            detail?.querySelector('.weather-current [data-sky]')?.replaceWith(icon.cloneNode(true));
            if (light) iconTimer = setTimeout(syncIcons, 3600000 - now % 3600000);
        }

        function closeDetail() {
            if (!detail || detail.hidden) return;
            if (detail.contains(document.activeElement)) chip.focus({ preventScroll: true });
            detail.hidden = true;
            detail.replaceChildren();
            chip.setAttribute('aria-expanded', 'false');
            element.dataset.forecastDismissed = 'true';
        }

        function fitDetail() {
            if (!detail || detail.hidden) return;
            const space = element.getBoundingClientRect().right - 12;
            detail.style.setProperty('--weather-space', `${Math.max(0, space)}px`);
        }
        window.addEventListener('resize', fitDetail, options);
        chip?.addEventListener('click', () => {
            if (!detail || !snapshot) return;
            if (!detail.hidden) return closeDetail();
            renderDetail(detail, ...snapshot);
            syncIcons();
            detail.hidden = false;
            fitDetail();
            detail.scrollTop = 0;
            chip.setAttribute('aria-expanded', 'true');
        }, options);
        const outside = event => {
            if (!element.contains(event.target)) closeDetail();
        };
        document.addEventListener('pointerdown', outside, { ...options, capture: true });
        document.addEventListener('focusin', outside, options);
        window.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || !detail || detail.hidden) return;
            closeDetail();
            event.stopPropagation();
        }, { ...options, capture: true });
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
                const source = observed ? '天气实况' : `${String(current.fxTime).slice(11, 16)} 天气预报`;
                snapshot = [weather, current, observed];
                if (detail && !detail.hidden) renderDetail(detail, ...snapshot);
                syncIcons();
                (chip || element).setAttribute('aria-label', ['详细天气预报', source, weather.city, text, `${Number(current.temp)}摄氏度`].filter(Boolean).join('，'));
                if (panel) {
                    renderForecast(panel, weather, current, observed, now);
                    if (panel.hidden) (chip || element).removeAttribute('aria-describedby');
                    else (chip || element).setAttribute('aria-describedby', panel.id);
                }
                available = true;
            } catch {
                // The status is optional and must not disrupt the shell.
            } finally {
                if (!lifetime.signal.aborted) {
                    if (!available) closeDetail();
                    element.hidden = !available;
                    timer = setTimeout(refresh, REFRESH_MS);
                }
            }
        }

        void refresh(initialSettings);
        return () => {
            lifetime.abort();
            clearTimeout(timer);
            clearTimeout(iconTimer);
            closeDetail();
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
        element.addEventListener('focusin', resetDismissal, options);
        window.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || element.dataset.forecastDismissed || !element.matches(':hover, :has(.next-ui-weather-chip:focus-visible)')) return;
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
