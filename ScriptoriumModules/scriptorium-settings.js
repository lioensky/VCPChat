'use strict';

(() => {
    const STORAGE_KEY = 'scriptorium:settings';
    const PERSIST_DEBOUNCE_MS = 150;

    const SCHEMA = Object.freeze({
        trustNetworkFonts: Object.freeze({
            type: 'boolean',
            default: false,
        }),
        reduceBlur: Object.freeze({
            type: 'boolean',
            default: false,
        }),
        fsToolbar: Object.freeze({
            type: 'number',
            default: 11,
            min: 10,
            max: 18,
            step: 1,
            precision: 0,
        }),
        fsSidebar: Object.freeze({
            type: 'number',
            default: 12,
            min: 10,
            max: 24,
            step: 1,
            precision: 0,
        }),
        fsInspector: Object.freeze({
            type: 'number',
            default: 11,
            min: 10,
            max: 24,
            step: 1,
            precision: 0,
        }),
        fsPopup: Object.freeze({
            type: 'number',
            default: 12,
            min: 10,
            max: 20,
            step: 1,
            precision: 0,
        }),
        fsMicro: Object.freeze({
            type: 'number',
            default: 7,
            min: 7,
            max: 18,
            step: 1,
            precision: 0,
        }),
        fsReading: Object.freeze({
            type: 'number',
            default: 14,
            min: 12,
            max: 28,
            step: 1,
            precision: 0,
        }),
        fsCode: Object.freeze({
            type: 'number',
            default: 12,
            min: 10,
            max: 26,
            step: 1,
            precision: 0,
        }),
        fsHeading: Object.freeze({
            type: 'number',
            default: 22,
            min: 16,
            max: 36,
            step: 1,
            precision: 0,
        }),
        fontUi: Object.freeze({
            type: 'string',
            default: '',
            maxLength: 240,
        }),
        fontSerif: Object.freeze({
            type: 'string',
            default: '',
            maxLength: 240,
        }),
        fontMono: Object.freeze({
            type: 'string',
            default: '',
            maxLength: 240,
        }),
    });

    const APPEARANCE_KEYS = Object.freeze([
        'reduceBlur',
        'fsToolbar',
        'fsSidebar',
        'fsInspector',
        'fsPopup',
        'fsMicro',
        'fsReading',
        'fsCode',
        'fsHeading',
        'fontUi',
        'fontSerif',
        'fontMono',
    ]);

    const FONT_SIZE_KEYS = Object.freeze([
        'fsToolbar',
        'fsSidebar',
        'fsInspector',
        'fsPopup',
        'fsMicro',
        'fsReading',
        'fsCode',
        'fsHeading',
    ]);

    const DEFAULTS = Object.freeze(
        Object.fromEntries(
            Object.entries(SCHEMA).map(([key, spec]) => [key, spec.default])
        )
    );

    function normalizeSetting(name, raw) {
        const spec = SCHEMA[name];
        if (!spec) {
            throw new TypeError(`Unknown Scriptorium setting: ${name}`);
        }
        if (spec.type === 'boolean') {
            return raw === true;
        }
        if (spec.type === 'string') {
            if (typeof raw !== 'string') return spec.default;
            return raw
                .replace(/[\r\n;{}<>]/g, ' ')
                .trim()
                .slice(0, spec.maxLength || 240);
        }
        if (
            raw === null ||
            raw === undefined ||
            raw === '' ||
            typeof raw === 'boolean' ||
            typeof raw === 'object'
        ) {
            return spec.default;
        }
        const num = Number(raw);
        if (!Number.isFinite(num)) {
            return spec.default;
        }
        const clamped = Math.min(spec.max, Math.max(spec.min, num));
        const stepped =
            spec.min + Math.round((clamped - spec.min) / spec.step) * spec.step;
        const bounded = Math.min(spec.max, Math.max(spec.min, stepped));
        return Number(bounded.toFixed(spec.precision ?? 0));
    }

    function normalizeSnapshot(raw) {
        const next = { ...DEFAULTS };
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const key of Object.keys(SCHEMA)) {
                if (Object.hasOwn(raw, key)) {
                    next[key] = normalizeSetting(key, raw[key]);
                }
            }
        }
        return next;
    }

    function createSettingsStore(options = {}) {
        const storage = options.storage || globalThis.localStorage;
        const onPersist = typeof options.onPersist === 'function' ? options.onPersist : null;
        const listeners = new Map();
        let values = { ...DEFAULTS };
        let disposed = false;
        let persistTimer = 0;
        let pendingPersist = false;
        let localDirty = false;

        function assertActive() {
            if (disposed) {
                throw new Error('Settings store has been disposed.');
            }
        }

        function clearPersistTimer() {
            if (persistTimer) {
                clearTimeout(persistTimer);
                persistTimer = 0;
            }
        }

        function readStored() {
            try {
                const rawText = storage?.getItem?.(STORAGE_KEY) || '{}';
                const stored = JSON.parse(rawText);
                values = normalizeSnapshot(stored);
            } catch (error) {
                console.warn(
                    '[ScriptoriumSettings] Stored settings could not be read:',
                    error
                );
                values = { ...DEFAULTS };
            }
            return snapshot();
        }

        function persist(opts = {}) {
            clearPersistTimer();
            pendingPersist = false;
            try {
                storage?.setItem?.(STORAGE_KEY, JSON.stringify(values));
                if (!opts?.silentRemote && onPersist) {
                    Promise.resolve(onPersist(snapshot())).catch((error) => {
                        console.warn('[ScriptoriumSettings] Remote preferences save failed:', error);
                    });
                }
                return true;
            } catch (error) {
                console.warn(
                    '[ScriptoriumSettings] Settings could not be persisted:',
                    error
                );
                return false;
            }
        }

        function schedulePersist() {
            pendingPersist = true;
            clearPersistTimer();
            persistTimer = setTimeout(() => {
                persistTimer = 0;
                if (pendingPersist && !disposed) {
                    persist();
                }
            }, PERSIST_DEBOUNCE_MS);
        }

        function flush() {
            clearPersistTimer();
            if (!pendingPersist) return false;
            return persist();
        }

        function applyPersistOption(persistOpt) {
            if (persistOpt === false) return;
            if (persistOpt === 'debounced') {
                schedulePersist();
                return;
            }
            persist();
        }

        function snapshot() {
            return Object.freeze({ ...values });
        }

        function notify(changedKeys, meta = {}) {
            if (!changedKeys.length) return;
            const current = snapshot();
            for (const name of changedKeys) {
                [...(listeners.get(name) || [])].forEach((listener) => {
                    try {
                        listener(current[name], current, meta);
                    } catch (error) {
                        console.error(
                            `[ScriptoriumSettings] ${name} listener failed:`,
                            error
                        );
                    }
                });
            }
            [...(listeners.get('*') || [])].forEach((listener) => {
                try {
                    listener(current, changedKeys, meta);
                } catch (error) {
                    console.error(
                        '[ScriptoriumSettings] wildcard listener failed:',
                        error
                    );
                }
            });
        }

        function applyPatch(patch, { persistOption = true, external = false, extraMeta = null } = {}) {
            assertActive();
            if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
                throw new TypeError('Settings patch must be a plain object.');
            }
            const next = { ...values };
            const changedKeys = [];
            for (const [name, rawValue] of Object.entries(patch)) {
                if (!Object.hasOwn(SCHEMA, name)) {
                    if (external) continue;
                    throw new TypeError(`Unknown Scriptorium setting: ${name}`);
                }
                const normalized = normalizeSetting(name, rawValue);
                if (next[name] !== normalized) {
                    next[name] = normalized;
                    changedKeys.push(name);
                }
            }
            if (!changedKeys.length) return snapshot();
            if (!external) localDirty = true;
            values = next;
            applyPersistOption(persistOption);
            notify(changedKeys, { external, ...(extraMeta || {}) });
            return snapshot();
        }

        function get(name) {
            assertActive();
            return values[name];
        }

        function setMany(patch, opts = {}) {
            const persistOption =
                opts.persist === false
                    ? false
                    : opts.persist === 'debounced'
                        ? 'debounced'
                        : true;
            return applyPatch(patch, {
                persistOption,
                external: false,
            });
        }

        function set(name, value, opts = {}) {
            assertActive();
            const normalized = normalizeSetting(name, value);
            if (values[name] === normalized) {
                if (opts.persist === true && pendingPersist) {
                    persist();
                }
                return normalized;
            }
            localDirty = true;
            values = {
                ...values,
                [name]: normalized,
            };
            applyPersistOption(opts.persist);
            notify([name], { external: false });
            return normalized;
        }

        function stepSetting(name, delta, opts = {}) {
            assertActive();
            const spec = SCHEMA[name];
            if (!spec || spec.type !== 'number') {
                return undefined;
            }
            const stepDelta = Number(delta);
            if (!Number.isFinite(stepDelta)) {
                return values[name];
            }
            return set(name, values[name] + stepDelta, opts);
        }

        function applyExternalSnapshot(rawSnapshot, meta = {}) {
            return applyPatch(normalizeSnapshot(rawSnapshot), {
                persistOption: false,
                external: true,
                extraMeta: meta,
            });
        }

        function resetAppearance() {
            clearPersistTimer();
            const hadPending = pendingPersist;
            pendingPersist = false;
            const prevValues = values;
            const defaultsPatch = Object.fromEntries(
                APPEARANCE_KEYS.map((key) => [key, DEFAULTS[key]])
            );
            const next = setMany(defaultsPatch);
            if (hadPending && values === prevValues) {
                persist();
            }
            return next;
        }

        function reload() {
            clearPersistTimer();
            pendingPersist = false;
            const prev = values;
            const loaded = readStored();
            const changedKeys = Object.keys(SCHEMA).filter(
                (key) => prev[key] !== loaded[key]
            );
            if (changedKeys.length) {
                notify(changedKeys, { external: true });
            }
            return loaded;
        }

        function subscribe(name, listener) {
            assertActive();
            if (typeof listener !== 'function') {
                throw new TypeError('Settings listener must be a function.');
            }
            const bucket = listeners.get(name) || new Set();
            bucket.add(listener);
            listeners.set(name, bucket);
            return () => {
                bucket.delete(listener);
                if (!bucket.size) listeners.delete(name);
            };
        }

        function dispose() {
            if (disposed) return;
            flush();
            listeners.clear();
            disposed = true;
        }

        readStored();

        return Object.freeze({
            get,
            set,
            setMany,
            stepSetting,
            persist,
            flush,
            reload,
            applyExternalSnapshot,
            resetAppearance,
            snapshot,
            hasLocalChanges: () => localDirty,
            subscribe,
            dispose,
        });
    }

    const api = Object.freeze({
        STORAGE_KEY,
        PERSIST_DEBOUNCE_MS,
        SCHEMA,
        APPEARANCE_KEYS,
        FONT_SIZE_KEYS,
        DEFAULTS,
        normalizeSetting,
        normalizeSnapshot,
        createSettingsStore,
    });

    if (typeof window !== 'undefined') {
        window.ScriptoriumSettings = api;
    } else if (typeof globalThis !== 'undefined') {
        globalThis.ScriptoriumSettings = api;
    }
})();
