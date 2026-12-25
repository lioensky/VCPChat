/**
 * modules/renderer/mentionAutocomplete.js
 * Reusable `@keyword` & `@alias/path` floating autocomplete controller for
 * Notes & Workspace live-reference attachments.
 *
 * Mountable on any `<textarea>` (Sent User Message Edit boxes in Main/Group/Side-Chat,
 * Side-Chat composer, etc.) with automatic viewport-aware upward/downward positioning
 * and clean `dispose()` teardown.
 */

const WORKSPACE_CACHE_MS = 5000;
const MAX_SUGGESTIONS = 50;
const MENTION_PATTERN = /(?:^|[\s(（[【"'“‘，。、；：,;:])@([^\s@]*)$/;

function isInsideUnclosedBracePath(text, cursorPos) {
    if (globalThis.VCPBracePathMentions?.isCursorInsideBraceMention) {
        return globalThis.VCPBracePathMentions.isCursorInsideBraceMention(text, cursorPos);
    }
    const before = String(text || '').slice(0, cursorPos);
    const lastOpen = before.lastIndexOf('@{');
    if (lastOpen === -1) return false;
    return !before.slice(lastOpen + 2).includes('}');
}

function toNoteSuggestion(note) {
    return {
        kind: 'note',
        name: note.name,
        path: note.path,
        detail: String(note.path || '').replace(/\\/g, '/').split('/').slice(-3, -1).join('/'),
        badge: '笔记',
    };
}

function toWorkspaceSuggestion(file) {
    const rel = String(file.relPath || '');
    const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    return {
        kind: 'workspace',
        name: file.name,
        path: file.path,
        alias: file.alias,
        relPath: rel,
        detail: dir ? `${file.alias}/${dir}` : file.alias,
        badge: file.alias,
    };
}

export function mountMentionAutocomplete({
    textarea,
    chatAPI,
    getConversationOwner = () => null, // () => ({ type: 'agent' | 'group', id })
    getScope = () => null,             // () => ({ agentId, topicId })
    onAttachmentSelected = null,       // (rawFileManagerAttachment) => void
    onError = null,
    doc = null,
} = {}) {
    if (!textarea || !chatAPI) {
        return Object.freeze({ close() {}, isOpen: () => false, dispose() {} });
    }

    const ownerDoc = doc || textarea.ownerDocument || globalThis.document;
    const win = ownerDoc?.defaultView || globalThis.window || globalThis;

    let disposed = false;
    let popup = null;
    let activeIndex = -1;
    let mentionSeq = 0;
    let workspaceCache = { at: 0, owner: '', list: [], activeAlias: null };

    const ownerKeyOf = owner => (owner?.id ? `${owner.type || 'agent'}:${owner.id}` : '');

    function getMentionMatch() {
        const cursorPos = Number(textarea.selectionStart);
        if (!Number.isInteger(cursorPos) || cursorPos < 0) return null;
        const val = String(textarea.value || '');
        if (isInsideUnclosedBracePath(val, cursorPos)) return null;
        const before = val.substring(0, cursorPos);
        const match = before.match(MENTION_PATTERN);
        if (!match) return null;
        const query = match[1];
        return { query, start: cursorPos - query.length - 1, end: cursorPos };
    }

    async function loadWorkspaces() {
        if (typeof chatAPI.listWorkspaces !== 'function' && typeof chatAPI.resolveConversationContext !== 'function') {
            return [];
        }
        const owner = getConversationOwner?.() || null;
        const key = ownerKeyOf(owner);
        if (workspaceCache.owner === key && Date.now() - workspaceCache.at < WORKSPACE_CACHE_MS) {
            return workspaceCache.list;
        }
        try {
            const result = (owner?.id && typeof chatAPI.resolveConversationContext === 'function')
                ? await chatAPI.resolveConversationContext(owner)
                : await chatAPI.listWorkspaces?.();
            if (disposed || key !== ownerKeyOf(getConversationOwner?.() || null)) return [];
            const list = Array.isArray(result?.workspaces)
                ? result.workspaces.filter(ws => ws && ws.enabled !== false && typeof ws.alias === 'string')
                : [];
            const active = list.find(ws => ws.id === result?.activeWorkspaceId);
            workspaceCache = {
                at: Date.now(),
                owner: key,
                list,
                activeAlias: active ? active.alias : null,
            };
        } catch {
            workspaceCache = { at: Date.now(), owner: key, list: [], activeAlias: null };
        }
        return workspaceCache.list;
    }

    async function searchWorkspaceSafe(query, alias) {
        if (typeof chatAPI.searchWorkspaceFiles !== 'function') return [];
        try {
            const res = await chatAPI.searchWorkspaceFiles(query, { alias, limit: 30 });
            return Array.isArray(res?.results) ? res.results : [];
        } catch {
            return [];
        }
    }

    async function searchNotesSafe(query) {
        if (!query || typeof chatAPI.searchNotes !== 'function') return [];
        try {
            const notes = await chatAPI.searchNotes(query);
            return Array.isArray(notes) ? notes : [];
        } catch {
            return [];
        }
    }

    async function buildSuggestions(query) {
        const workspaces = await loadWorkspaces();
        const slash = query.indexOf('/');
        if (slash > 0) {
            const head = query.slice(0, slash).toLowerCase();
            const scoped = workspaces.find(ws => ws.alias.toLowerCase() === head);
            if (scoped) {
                const files = await searchWorkspaceSafe(query.slice(slash + 1), scoped.alias);
                return files.slice(0, MAX_SUGGESTIONS).map(toWorkspaceSuggestion);
            }
        }

        const activeAlias = workspaceCache.activeAlias;
        if (activeAlias) {
            const [notes, files] = await Promise.all([
                searchNotesSafe(query),
                query ? searchWorkspaceSafe(query, activeAlias) : Promise.resolve([]),
            ]);
            return [...notes.map(toNoteSuggestion), ...files.map(toWorkspaceSuggestion)].slice(0, MAX_SUGGESTIONS);
        }

        const lower = query.toLowerCase();
        const aliasItems = workspaces.length > 1
            ? workspaces
                .filter(ws => ws.alias.toLowerCase().startsWith(lower) && !query.includes('/'))
                .map(ws => ({ kind: 'alias', name: `${ws.alias}/`, alias: ws.alias, detail: ws.path, badge: '工作区' }))
            : [];
        const [notes, files] = await Promise.all([
            searchNotesSafe(query),
            query ? searchWorkspaceSafe(query, null) : Promise.resolve([]),
        ]);
        return [
            ...aliasItems,
            ...notes.map(toNoteSuggestion),
            ...files.map(toWorkspaceSuggestion),
        ].slice(0, MAX_SUGGESTIONS);
    }

    function hidePopup() {
        if (popup) {
            popup.style.display = 'none';
        }
        activeIndex = -1;
    }

    function updateHighlight() {
        if (!popup) return;
        const items = popup.querySelectorAll('.suggestion-item');
        items.forEach((item, idx) => {
            const active = idx === activeIndex;
            item.classList.toggle('active', active);
            item.setAttribute('aria-selected', active ? 'true' : 'false');
            if (active) item.scrollIntoView?.({ block: 'nearest' });
        });
    }

    function replaceMention(replacement) {
        const mention = getMentionMatch();
        if (!mention) return;
        const text = String(textarea.value || '');
        textarea.value = text.substring(0, mention.start) + replacement + text.substring(mention.end);
        const cursor = mention.start + replacement.length;
        textarea.selectionStart = cursor;
        textarea.selectionEnd = cursor;
    }

    async function selectSuggestion(suggestion) {
        if (disposed || !suggestion) return;
        if (suggestion.kind === 'alias') {
            replaceMention(`@${suggestion.alias}/`);
            const Evt = win?.Event || globalThis.Event;
            textarea.dispatchEvent(new Evt('input', { bubbles: true }));
            return;
        }

        const scope = getScope?.() || {};
        const agentId = scope.agentId || scope.itemId || getConversationOwner?.()?.id;
        const topicId = scope.topicId;
        const label = suggestion.kind === 'note' ? '笔记' : '工作区文件';
        if (!agentId || !topicId) {
            onError?.(`缺少会话上下文，无法附加${label}`);
            return;
        }

        replaceMention('');
        hidePopup();
        const Evt = win?.Event || globalThis.Event;
        textarea.dispatchEvent(new Evt('input', { bubbles: true }));

        try {
            const results = await chatAPI.handleFileDrop(agentId, topicId, [{
                path: suggestion.path,
                name: suggestion.name,
                liveReference: suggestion.kind === 'note',
            }]);
            if (disposed) return;
            if (Array.isArray(results) && results[0]?.success && results[0].attachment) {
                onAttachmentSelected?.(results[0].attachment);
            } else {
                const msg = (Array.isArray(results) && results[0]?.error) || results?.error || '未知错误';
                onError?.(`附加${label} "${suggestion.name}" 失败: ${msg}`);
            }
        } catch (err) {
            if (!disposed) {
                onError?.(`附加${label} "${suggestion.name}" 出错: ${err?.message || err}`);
            }
        }
    }

    function positionPopup(rect) {
        if (!popup) return;
        const viewportH = Number(win?.innerHeight) || 800;
        const viewportW = Number(win?.innerWidth) || 1200;
        const left = Math.max(8, Math.min(rect.left, viewportW - 320));
        popup.style.left = `${left}px`;
        // Adaptive flip: open upward when enough space above (>= 220px), otherwise open below textarea!
        if (rect.top >= 220 || rect.top > viewportH - rect.bottom) {
            popup.style.top = 'auto';
            popup.style.bottom = `${Math.max(8, viewportH - rect.top + 4)}px`;
        } else {
            popup.style.bottom = 'auto';
            popup.style.top = `${Math.min(viewportH - 80, rect.bottom + 4)}px`;
        }
    }

    function showSuggestions(suggestions) {
        if (disposed || !ownerDoc?.body) return;
        if (!popup) {
            popup = ownerDoc.createElement('div');
            // Reuse exact `#note-suggestion-popup` visual contract via class + inline fallback
            popup.className = 'vcp-mention-suggestion-popup';
            popup.id = popup.id || `vcp-mention-popup-${Date.now().toString(36)}`;
            popup.setAttribute('role', 'listbox');
            popup.setAttribute('aria-label', '笔记与工作区文件');
            ownerDoc.body.appendChild(popup);
        }

        popup.replaceChildren();
        suggestions.forEach((suggestion) => {
            const item = ownerDoc.createElement('div');
            item.className = `suggestion-item suggestion-kind-${suggestion.kind}`;
            item.setAttribute('role', 'option');

            const badge = ownerDoc.createElement('span');
            badge.className = 'suggestion-source';
            badge.textContent = suggestion.badge;
            const name = ownerDoc.createElement('span');
            name.className = 'suggestion-name';
            name.textContent = suggestion.name;
            const detail = ownerDoc.createElement('span');
            detail.className = 'suggestion-path';
            detail.textContent = suggestion.detail || '';
            item.append(badge, name, detail);

            if (suggestion.path) item.dataset.filePath = suggestion.path;
            item.title = suggestion.relPath
                ? `${suggestion.alias}/${suggestion.relPath}`
                : (suggestion.path || suggestion.detail || '');
            item.addEventListener('mousedown', e => e.preventDefault());
            item.addEventListener('click', () => { void selectSuggestion(suggestion); });
            popup.appendChild(item);
        });

        positionPopup(textarea.getBoundingClientRect());
        popup.style.display = 'block';
        activeIndex = 0;
        updateHighlight();
    }

    const isOpen = () => Boolean(popup && popup.style.display === 'block');

    const onInput = async () => {
        if (disposed) return;
        const mention = getMentionMatch();
        const seq = ++mentionSeq;
        if (!mention) {
            hidePopup();
            return;
        }
        const suggestions = await buildSuggestions(mention.query);
        if (disposed || seq !== mentionSeq) return;
        if (suggestions.length > 0) showSuggestions(suggestions);
        else hidePopup();
    };

    const onKeyDown = (e) => {
        if (disposed || e.isComposing || !isOpen()) return;
        const items = popup.querySelectorAll('.suggestion-item');
        if (items.length === 0) {
            hidePopup();
            return;
        }
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation?.();
            activeIndex = (activeIndex + 1) % items.length;
            updateHighlight();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation?.();
            activeIndex = (activeIndex - 1 + items.length) % items.length;
            updateHighlight();
        } else if (e.key === 'Enter' || e.key === 'Tab') {
            if (e.ctrlKey || e.metaKey) return;
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation?.();
            const targetIdx = activeIndex >= 0 ? activeIndex : 0;
            items[targetIdx]?.click();
        } else if (e.key === 'Escape') {
            // Swallow Escape so closing the autocomplete popup does NOT cancel the message edit session!
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation?.();
            hidePopup();
        }
    };

    const onDocumentPointerDown = (e) => {
        if (!isOpen()) return;
        if (popup?.contains(e.target) || e.target === textarea) return;
        hidePopup();
    };

    const onInvalidateWorkspaceCache = () => {
        workspaceCache = { at: 0, owner: '', list: [], activeAlias: null };
    };

    textarea.addEventListener('input', onInput);
    textarea.addEventListener('keydown', onKeyDown, true);
    ownerDoc?.addEventListener?.('mousedown', onDocumentPointerDown, true);
    win?.addEventListener?.('vcp-active-workspace-changed', onInvalidateWorkspaceCache);
    win?.addEventListener?.('vcp-conversation-overrides-changed', onInvalidateWorkspaceCache);

    return Object.freeze({
        isOpen,
        close: hidePopup,
        dispose() {
            if (disposed) return;
            disposed = true;
            mentionSeq += 1;
            textarea.removeEventListener('input', onInput);
            textarea.removeEventListener('keydown', onKeyDown, true);
            ownerDoc?.removeEventListener?.('mousedown', onDocumentPointerDown, true);
            win?.removeEventListener?.('vcp-active-workspace-changed', onInvalidateWorkspaceCache);
            win?.removeEventListener?.('vcp-conversation-overrides-changed', onInvalidateWorkspaceCache);
            popup?.remove?.();
            popup = null;
        },
    });
}
