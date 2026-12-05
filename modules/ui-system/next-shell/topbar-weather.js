(() => {
    const REFRESH_MS = 30 * 60_000;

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

    function renderForecast(panel, weather, now = Date.now()) {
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
            .slice(0, 3);
        const nodes = [];
        function addSection(label, entries) {
            if (!entries.length) return;
            const heading = doc.createElement('strong');
            heading.textContent = label;
            nodes.push(heading);
            for (const [when, code, text, range] of entries) {
                const row = doc.createElement('div');
                row.className = 'next-ui-weather-forecast-row';
                const time = doc.createElement('span');
                time.textContent = when;
                const icon = window.VCPIcons?.create?.(weatherIcon(code, text));
                const condition = doc.createElement('span');
                condition.className = 'next-ui-weather-forecast-condition';
                condition.textContent = text || '—';
                const temperature = doc.createElement('span');
                temperature.textContent = range || '—';
                row.append(time, icon || doc.createElement('span'), condition, temperature);
                nodes.push(row);
            }
        }
        addSection('未来约 8 小时', hours.map(({ item }) => [
            String(item.fxTime).slice(11, 16), item.icon, item.text, formatTemp(item.temp),
        ]));
        addSection('近 3 日', days.map(item => [
            item.fxDate.slice(5).replace('-', '/'), item.iconDay, item.textDay,
            [formatTemp(item.tempMin), formatTemp(item.tempMax)].filter(Boolean).join(' / '),
        ]));
        panel.replaceChildren(...nodes);
        panel.hidden = nodes.length === 0;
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
                    renderForecast(panel, weather);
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
