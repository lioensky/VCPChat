'use strict';

const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { replaceFile } = require('../utils/atomicReplace');

const DEFAULT_TOPIC_MARKER_PRESETS = Object.freeze([
    Object.freeze({ id: 'knowledge', color: '#8b5cf6', label: '知识路标' }),
    Object.freeze({ id: 'project', color: '#3b82f6', label: '工程项目' }),
    Object.freeze({ id: 'archived', color: '#10b981', label: '定案归档' }),
    Object.freeze({ id: 'pending', color: '#f59e0b', label: '待续未完' }),
    Object.freeze({ id: 'pinned', color: '#ef4444', label: '重点置顶' }),
]);

const DEFAULT_TOPIC_MARKER_SETTINGS = Object.freeze({
    presets: DEFAULT_TOPIC_MARKER_PRESETS.map(preset => ({ ...preset })),
    showHoverTooltip: true,
    confirmColoredDelete: true,
});

const MAX_PRESETS = 24;
const MAX_LABEL_LENGTH = 40;
const MAX_NOTE_LENGTH = 1000;

function normalizeHexColor(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
    if (/^#[0-9a-f]{3}$/.test(trimmed)) {
        const [, r, g, b] = trimmed;
        return `#${r}${r}${g}${g}${b}${b}`;
    }
    return null;
}

function normalizeLabel(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_LENGTH);
}

function normalizeNote(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\r\n?/g, '\n').trim().slice(0, MAX_NOTE_LENGTH);
}

function normalizeTopicMarker(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const color = normalizeHexColor(raw.color);
    const label = normalizeLabel(raw.label);
    const note = normalizeNote(raw.note);
    const deleteProtected = raw.deleteProtected === true;
    if (!color && !label && !note && !deleteProtected) return null;
    const marker = {
        color,
        label,
        note,
        deleteProtected,
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
    };
    return marker;
}

function normalizePresets(rawPresets) {
    if (!Array.isArray(rawPresets)) {
        return DEFAULT_TOPIC_MARKER_PRESETS.map(preset => ({ ...preset }));
    }
    const seenIds = new Set();
    const normalized = [];
    for (const item of rawPresets) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const color = normalizeHexColor(item.color);
        if (!color) continue;
        const label = normalizeLabel(item.label) || '未命名标记';
        let id = typeof item.id === 'string' ? item.id.trim().replace(/[^a-zA-Z0-9_-]/g, '') : '';
        if (!id || seenIds.has(id)) {
            id = `preset_${crypto.randomBytes(4).toString('hex')}`;
        }
        seenIds.add(id);
        normalized.push({ id, color, label });
        if (normalized.length >= MAX_PRESETS) break;
    }
    return normalized;
}

function normalizeTopicMarkerSettings(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return {
        presets: normalizePresets(source.presets),
        showHoverTooltip: source.showHoverTooltip !== false,
        confirmColoredDelete: source.confirmColoredDelete !== false,
    };
}

function cloneTopicMarkerSettings(settings) {
    return {
        presets: (settings.presets || []).map(preset => ({ ...preset })),
        showHoverTooltip: settings.showHoverTooltip !== false,
        confirmColoredDelete: settings.confirmColoredDelete !== false,
    };
}

function createTopicMarkerStore({ settingsPath }) {
    if (!settingsPath || typeof settingsPath !== 'string') {
        throw new TypeError('createTopicMarkerStore requires settingsPath');
    }

    let cachedSettings = null;
    let writeChain = Promise.resolve();

    async function readSettings({ fresh = false } = {}) {
        if (!fresh && cachedSettings) {
            return cloneTopicMarkerSettings(cachedSettings);
        }
        try {
            if (!await fs.pathExists(settingsPath)) {
                cachedSettings = normalizeTopicMarkerSettings(DEFAULT_TOPIC_MARKER_SETTINGS);
                return cloneTopicMarkerSettings(cachedSettings);
            }
            const raw = await fs.readJson(settingsPath);
            cachedSettings = normalizeTopicMarkerSettings(raw);
            return cloneTopicMarkerSettings(cachedSettings);
        } catch (error) {
            console.warn('[TopicMarkerStore] Failed to read settings, using defaults:', error.message);
            cachedSettings = normalizeTopicMarkerSettings(DEFAULT_TOPIC_MARKER_SETTINGS);
            return cloneTopicMarkerSettings(cachedSettings);
        }
    }

    function updateSettings(nextSettingsOrUpdater) {
        const task = writeChain.then(async () => {
            const current = await readSettings({ fresh: true });
            const candidate = typeof nextSettingsOrUpdater === 'function'
                ? await nextSettingsOrUpdater(current)
                : nextSettingsOrUpdater;
            const normalized = normalizeTopicMarkerSettings(candidate);
            await fs.ensureDir(path.dirname(settingsPath));
            await replaceFile(settingsPath, `${JSON.stringify(normalized, null, 2)}\n`);
            cachedSettings = normalized;
            return cloneTopicMarkerSettings(normalized);
        });
        writeChain = task.catch(() => {});
        return task;
    }

    return {
        readSettings,
        updateSettings,
    };
}

module.exports = {
    DEFAULT_TOPIC_MARKER_PRESETS,
    DEFAULT_TOPIC_MARKER_SETTINGS,
    normalizeHexColor,
    normalizeTopicMarker,
    normalizeTopicMarkerSettings,
    createTopicMarkerStore,
};
