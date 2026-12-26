// Group settings UI slots.
// GroupRenderer owns group state and persistence; this module owns DOM details.

(function installGroupSettingsSlots(global) {
    const defaultAvatar = agent => globalThis.vcpDefaultAvatar?.forAgent(agent.id) || 'assets/default_avatar.png';
    const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
    const scopedTextDrafts = new WeakMap();
    const scopedOrderDrafts = new WeakMap();

    function resolveScopeToken(scopeKey, groupConfig) {
        if (typeof scopeKey === 'string' && scopeKey) return scopeKey;
        if (typeof groupConfig?.id === 'string' && groupConfig.id) return `group:${groupConfig.id}`;
        return null;
    }

    function syncScopedTextDraft(container, selector, scopeToken) {
        if (!scopeToken) {
            scopedTextDrafts.delete(container);
            return null;
        }
        let state = scopedTextDrafts.get(container);
        if (!state || state.scopeToken !== scopeToken) {
            state = { scopeToken, values: Object.create(null) };
            scopedTextDrafts.set(container, state);
            return state;
        }
        Array.from(container.querySelectorAll(selector)).forEach(input => {
            const agentId = input.dataset.agentId;
            if (agentId) state.values[agentId] = input.value;
        });
        return state;
    }

    function clear(node) {
        node?.replaceChildren();
    }

    function message(node, text, tag = 'p') {
        if (!node) return;
        scopedTextDrafts.delete(node);
        scopedOrderDrafts.delete(node);
        clear(node);
        const wrapper = node.ownerDocument.createElement(tag);
        wrapper.textContent = text;
        node.appendChild(wrapper);
    }

    function ensureSettingsSurface({ document, settingsTab }) {
        if (!settingsTab) return null;
        let host = global.VCPSettingsSidebar?.getView?.('group') || document.getElementById('groupSettingsContainer');
        if (!host) {
            host = document.createElement('div');
            host.id = 'groupSettingsContainer';
            host.className = 'settings-sidebar-surface-view';
            settingsTab.appendChild(host);
        }
        if (!host.dataset.schemaRendered) {
            const schema = global.VCPSettingsSchema;
            if (!schema?.renderGroupSettingsSurface) return null;
            schema.renderGroupSettingsSurface(host, document);
            host.dataset.schemaRendered = 'true';
        }
        global.VCPSettingsSidebar?.register?.('group', host);
        return host;
    }

    function renderSummary(summary, value) {
        if (!summary) return;
        if (!value || value.kind !== 'identity') {
            summary.classList.remove('summary-with-avatar');
            summary.textContent = typeof value === 'string' ? value : '';
            return;
        }
        summary.classList.add('summary-with-avatar');
        clear(summary);
        const doc = summary.ownerDocument;
        const avatar = doc.createElement('img');
        avatar.className = 'group-settings-summary-avatar';
        avatar.src = value.avatarSrc || 'assets/default_group_avatar.png';
        avatar.alt = '';
        avatar.width = 30;
        avatar.height = 30;
        const copy = doc.createElement('div');
        copy.className = 'group-settings-summary-copy';
        const title = doc.createElement('span');
        title.className = 'group-settings-summary-label';
        title.textContent = value.text || '未命名群组';
        const meta = doc.createElement('span');
        meta.className = 'group-settings-summary-meta';
        meta.textContent = value.meta || '';
        copy.append(title, meta);
        summary.append(avatar, copy);
    }

    function readSelectedMemberIds(container) {
        return Array.from(container?.querySelectorAll('input[type="checkbox"]:checked') || [])
            .map(input => input.value);
    }

    function readSequentialSpeakerOrder(list) {
        return Array.from(list?.querySelectorAll('.sequential-speaker-order-item') || [])
            .map(item => item.dataset.agentId)
            .filter(Boolean);
    }

    function renderMemberList({ container, tagsContainer, jevStylesContainer, sequentialList, agents, groupConfig, onChange }) {
        if (!container) return;
        clear(container);
        if (tagsContainer) {
            scopedTextDrafts.delete(tagsContainer);
            clear(tagsContainer);
        }
        if (jevStylesContainer) {
            scopedTextDrafts.delete(jevStylesContainer);
            clear(jevStylesContainer);
        }
        if (sequentialList) {
            scopedOrderDrafts.delete(sequentialList);
            clear(sequentialList);
        }
        const doc = container.ownerDocument;
        (agents || []).forEach(agent => {
            const row = doc.createElement('div');
            row.className = 'group-member-item';
            const checkbox = doc.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.id = `member_agent_${agent.id}`;
            checkbox.value = agent.id;
            checkbox.checked = Boolean(groupConfig?.members?.includes(agent.id));
            checkbox.addEventListener('change', () => onChange?.());
            const label = doc.createElement('label');
            label.className = 'group-member-label';
            label.htmlFor = checkbox.id;
            const avatar = doc.createElement('img');
            avatar.src = agent.avatarUrl || defaultAvatar(agent);
            avatar.alt = agent.name || agent.id;
            avatar.className = 'avatar-small';
            const name = doc.createElement('span');
            name.className = 'group-member-name';
            name.textContent = agent.name || agent.id;
            label.append(avatar, name);
            row.append(checkbox, label);
            container.appendChild(row);
        });
    }

    function moveItem(list, item, direction, onChanged) {
        if (!item || !list) return;
        const sibling = direction < 0 ? item.previousElementSibling : item.nextElementSibling;
        if (!sibling) return;
        list.insertBefore(direction < 0 ? item : sibling, direction < 0 ? sibling : item);
        item.focus();
        onChanged?.();
    }

    // Lucide icons from the shared adapter, built in the caller's document.
    function buildLucideIcon(doc, name, size, className = '') {
        const icons = doc.defaultView?.VCPIcons || globalThis.VCPIcons;
        const markup = icons?.markup?.(name, { size, className });
        if (markup) {
            const holder = doc.createElement('template');
            holder.innerHTML = markup;
            return holder.content.firstElementChild;
        }
        const span = doc.createElement('span');
        span.className = `vcp-ui-icon${className ? ` ${className}` : ''}`;
        span.setAttribute('aria-hidden', 'true');
        span.style.setProperty('--vcp-ui-icon-size', `${size}px`);
        span.textContent = name;
        return span;
    }

    function buildChevronIcon(doc, direction = 'up') {
        return buildLucideIcon(doc, direction === 'up' ? 'chevron-up' : 'chevron-down', 12);
    }

    function buildJevControlIcon(doc, type) {
        return buildLucideIcon(doc, type === 'start' ? 'messages-square' : 'refresh-cw', 16, 'jev-group-control-icon');
    }

    function buildGripVerticalIcon(doc) {
        return buildLucideIcon(doc, 'grip-vertical', 12);
    }

    function createSequentialItem({ list, agent, onChanged }) {
        const doc = list.ownerDocument;
        const item = doc.createElement('div');
        item.className = 'sequential-speaker-order-item';
        item.dataset.agentId = agent.id;
        item.draggable = true;
        item.tabIndex = 0;
        item.setAttribute('role', 'listitem');
        item.setAttribute('aria-label', `${agent.name || agent.id}，可拖拽调整发言顺序`);

        const handle = doc.createElement('span');
        handle.className = 'sequential-speaker-drag-handle';
        handle.title = '拖拽调整顺序';
        handle.setAttribute('aria-hidden', 'true');
        handle.append(buildGripVerticalIcon(doc));
        const avatar = doc.createElement('img');
        avatar.className = 'avatar-small';
        avatar.src = agent.avatarUrl || defaultAvatar(agent);
        avatar.alt = '';
        const name = doc.createElement('span');
        name.className = 'sequential-speaker-name';
        name.textContent = agent.name || agent.id;
        const controls = doc.createElement('span');
        controls.className = 'sequential-speaker-order-controls';
        const up = doc.createElement('button');
        up.type = 'button';
        up.className = 'sequential-order-move-btn';
        up.title = '上移';
        up.setAttribute('aria-label', `上移 ${agent.name || agent.id}`);
        up.append(buildChevronIcon(doc, 'up'));
        up.addEventListener('click', () => moveItem(list, item, -1, onChanged));
        const down = doc.createElement('button');
        down.type = 'button';
        down.className = 'sequential-order-move-btn';
        down.title = '下移';
        down.setAttribute('aria-label', `下移 ${agent.name || agent.id}`);
        down.append(buildChevronIcon(doc, 'down'));
        down.addEventListener('click', () => moveItem(list, item, 1, onChanged));
        controls.append(up, down);
        item.append(handle, avatar, name, controls);

        item.addEventListener('dragstart', event => {
            item.classList.add('dragging');
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', agent.id);
        });
        item.addEventListener('dragend', () => {
            item.classList.remove('dragging');
            list.querySelectorAll('.drag-over').forEach(node => node.classList.remove('drag-over'));
            onChanged?.();
        });
        item.addEventListener('dragover', event => {
            event.preventDefault();
            if (!item.classList.contains('dragging')) item.classList.add('drag-over');
            event.dataTransfer.dropEffect = 'move';
        });
        item.addEventListener('dragleave', event => {
            if (!item.contains(event.relatedTarget)) {
                item.classList.remove('drag-over');
            }
        });
        item.addEventListener('drop', event => {
            event.preventDefault();
            item.classList.remove('drag-over');
            const draggedId = event.dataTransfer.getData('text/plain');
            const draggedItem = Array.from(list.querySelectorAll('.sequential-speaker-order-item'))
                .find(node => node.dataset.agentId === draggedId);
            if (!draggedItem || draggedItem === item) return;
            const bounds = item.getBoundingClientRect();
            list.insertBefore(draggedItem, event.clientY > bounds.top + bounds.height / 2 ? item.nextElementSibling : item);
            onChanged?.();
        });
        item.addEventListener('keydown', event => {
            if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
            event.preventDefault();
            moveItem(list, item, event.key === 'ArrowUp' ? -1 : 1, onChanged);
        });
        return item;
    }

    function renderSequentialSpeakerOrder({ list, membersContainer, agents, groupConfig = {}, scopeKey, onChanged }) {
        if (!list) return;
        const resolvedMembersContainer = membersContainer || list.ownerDocument.getElementById('groupMembersList');
        const selectedIds = readSelectedMemberIds(resolvedMembersContainer);
        const selectedSet = new Set(selectedIds);
        const scopeToken = resolveScopeToken(scopeKey, groupConfig);
        const currentDomOrder = readSequentialSpeakerOrder(list);
        const savedOrder = groupConfig.modeSettings?.sequential?.speakerOrder || groupConfig.sequentialSpeakerOrder || [];

        let orderState = scopeToken ? scopedOrderDrafts.get(list) : null;
        let preferredOrder;
        if (scopeToken) {
            if (!orderState || orderState.scopeToken !== scopeToken) {
                orderState = { scopeToken, order: [...savedOrder] };
                scopedOrderDrafts.set(list, orderState);
            } else if (currentDomOrder.length) {
                const domSet = new Set(currentDomOrder);
                orderState.order = [
                    ...currentDomOrder,
                    ...orderState.order.filter(id => !domSet.has(id))
                ];
            }
            preferredOrder = orderState.order;
        } else {
            scopedOrderDrafts.delete(list);
            preferredOrder = savedOrder;
        }

        const normalizedOrder = [
            ...preferredOrder.filter((id, index) => selectedSet.has(id) && preferredOrder.indexOf(id) === index),
            ...selectedIds.filter(id => !preferredOrder.includes(id))
        ];
        if (orderState) {
            const normalizedSet = new Set(normalizedOrder);
            orderState.order = [
                ...normalizedOrder,
                ...orderState.order.filter(id => !normalizedSet.has(id))
            ];
        }

        const notifyOrderChanged = () => {
            if (orderState) {
                const latestDomOrder = readSequentialSpeakerOrder(list);
                const latestSet = new Set(latestDomOrder);
                orderState.order = [
                    ...latestDomOrder,
                    ...orderState.order.filter(id => !latestSet.has(id))
                ];
            }
            onChanged?.();
        };

        clear(list);
        if (!normalizedOrder.length) {
            const empty = list.ownerDocument.createElement('div');
            empty.className = 'sequential-speaker-order-empty';
            empty.textContent = '请先勾选群组成员';
            list.appendChild(empty);
            return;
        }
        normalizedOrder.forEach(id => {
            const agent = (agents || []).find(candidate => candidate.id === id);
            if (agent) list.appendChild(createSequentialItem({ list, agent, onChanged: notifyOrderChanged }));
        });
    }

    function renderMemberTags({ container, membersContainer, agents, groupConfig = {}, scopeKey, onChanged }) {
        if (!container || !membersContainer) return;
        const scopeToken = resolveScopeToken(scopeKey, groupConfig);
        const draftState = syncScopedTextDraft(container, 'input[type="text"][data-agent-id]', scopeToken);
        clear(container);
        const persisted = groupConfig.modeSettings?.naturerandom?.memberTags || groupConfig.memberTags || {};
        const selectedIds = readSelectedMemberIds(membersContainer);
        const doc = container.ownerDocument;
        selectedIds.forEach(agentId => {
            const agent = (agents || []).find(candidate => candidate.id === agentId);
            if (!agent) return;
            const row = doc.createElement('div');
            row.className = 'member-tag-input-item';
            const label = doc.createElement('label');
            label.htmlFor = `tags_for_${agentId}`;
            const agentName = agent.name || agent.id;
            label.textContent = agentName;
            label.title = agentName;
            const input = doc.createElement('input');
            input.type = 'text';
            input.id = `tags_for_${agentId}`;
            input.dataset.agentId = agentId;
            input.placeholder = '例如: 猫娘,小克,科学';
            const initialValue = draftState && hasOwn(draftState.values, agentId)
                ? draftState.values[agentId]
                : (persisted[agentId] ?? '');
            input.value = initialValue;
            if (draftState) draftState.values[agentId] = initialValue;
            input.addEventListener('input', () => {
                if (draftState) draftState.values[agentId] = input.value;
                onChanged?.();
            });
            row.append(label, input);
            container.appendChild(row);
        });
    }

    function readMemberTags(container) {
        return Object.fromEntries(Array.from(container?.querySelectorAll('input[type="text"]') || [])
            .map(input => [input.dataset.agentId, input.value.trim()]));
    }

    function renderJevMemberStyles({ container, membersContainer, agents, groupConfig = {}, scopeKey, onChanged }) {
        if (!container || !membersContainer) return;
        const scopeToken = resolveScopeToken(scopeKey, groupConfig);
        const draftState = syncScopedTextDraft(container, 'textarea[data-agent-id]', scopeToken);
        const persisted = groupConfig.modeSettings?.jev?.memberStyles || {};
        const selectedIds = readSelectedMemberIds(membersContainer);
        const doc = container.ownerDocument;
        clear(container);

        selectedIds.forEach(agentId => {
            const agent = (agents || []).find(candidate => candidate.id === agentId);
            if (!agent) return;
            const row = doc.createElement('div');
            row.className = 'member-tag-input-item jev-member-style-item';
            const label = doc.createElement('label');
            label.htmlFor = `jev_style_for_${agentId}`;
            label.textContent = agent.name || agent.id;
            const input = doc.createElement('textarea');
            input.id = `jev_style_for_${agentId}`;
            input.dataset.agentId = agentId;
            input.rows = 3;
            input.placeholder = '例如：熟悉 VCP 与新技术；遇到相关问题、需要补充新信息或被点名时积极回应，避免重复他人结论。';
            const initialValue = draftState && hasOwn(draftState.values, agentId)
                ? draftState.values[agentId]
                : (persisted[agentId] ?? '');
            input.value = initialValue;
            if (draftState) draftState.values[agentId] = initialValue;
            input.addEventListener('input', () => {
                if (draftState) draftState.values[agentId] = input.value;
                onChanged?.();
            });
            row.append(label, input);
            if (doc.defaultView?.VCPTextZoom) {
                doc.defaultView.VCPTextZoom.attach(input, {
                    title: 'JEV 成员发言风格',
                    badge: agent.name || agent.id
                });
            }
            container.appendChild(row);
        });
    }

    function readJevMemberStyles(container) {
        return Object.fromEntries(
            Array.from(container?.querySelectorAll('textarea[data-agent-id]') || [])
                .map(input => [input.dataset.agentId, input.value.trim()])
        );
    }

    function setModeVisibility({ sequentialContainer, tagsContainer, jevContainer, mode }) {
        if (sequentialContainer) sequentialContainer.hidden = mode !== 'sequential';
        if (tagsContainer) tagsContainer.hidden = mode !== 'naturerandom';
        if (jevContainer) jevContainer.hidden = mode !== 'jev';
    }

    function renderTopicList({ topics, container, groupId, currentTopicId, avatarSrc, onSelect, onContextMenu }) {
        if (!container) return;
        clear(container);
        if (topics?.error) {
            const item = container.ownerDocument.createElement('li');
            item.textContent = `加载话题失败: ${topics.error}`;
            container.appendChild(item);
            return;
        }
        if (!topics?.length) {
            const item = container.ownerDocument.createElement('li');
            item.textContent = '此群组还没有话题。';
            container.appendChild(item);
            return;
        }
        [...topics].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).forEach(topic => {
            const item = container.ownerDocument.createElement('li');
            item.className = 'topic-item';
            item.dataset.itemId = groupId;
            item.dataset.itemType = 'group';
            item.dataset.topicId = topic.id;
            if (topic.id === currentTopicId) item.classList.add('active', 'active-topic-glowing');
            const avatar = container.ownerDocument.createElement('img');
            avatar.className = 'avatar';
            avatar.src = avatarSrc || 'assets/default_group_avatar.png';
            avatar.alt = '群组头像';
            const name = container.ownerDocument.createElement('span');
            name.className = 'topic-name';
            name.textContent = topic.name;
            item.append(avatar, name);
            item.addEventListener('click', () => onSelect?.(topic.id));
            item.addEventListener('contextmenu', event => {
                event.preventDefault();
                onContextMenu?.(event, topic);
            });
            container.appendChild(item);
        });
    }

    function renderInviteButtons({
        container,
        membersConfigs,
        groupConfig,
        groupId,
        topicId,
        onInvite,
        onStartJev,
        onContinueJev
    }) {
        if (!container) return;
        clear(container);
        if (
            !membersConfigs?.length
            || !groupConfig
            || !['invite_only', 'jev'].includes(groupConfig.mode)
        ) {
            container.hidden = true;
            return;
        }
        container.hidden = false;
        const doc = container.ownerDocument;

        if (groupConfig.mode === 'jev') {
            const startButton = doc.createElement('button');
            startButton.type = 'button';
            startButton.className = 'invite-agent-button jev-group-control-button';
            startButton.title = '随机选择一名成员开场，随后进入 JEV 自治裁决';
            const startLabel = doc.createElement('span');
            startLabel.textContent = '发起群聊';
            startButton.append(buildJevControlIcon(doc, 'start'), startLabel);
            startButton.addEventListener('click', () => onStartJev?.(groupId, topicId));

            const continueButton = doc.createElement('button');
            continueButton.type = 'button';
            continueButton.className = 'invite-agent-button jev-group-control-button';
            continueButton.title = '让 JEV 基于当前历史继续裁决';
            const continueLabel = doc.createElement('span');
            continueLabel.textContent = '继续群聊';
            continueButton.append(buildJevControlIcon(doc, 'continue'), continueLabel);
            continueButton.addEventListener('click', () => onContinueJev?.(groupId, topicId));
            container.append(startButton, continueButton);
        }

        membersConfigs.filter(member => member && !member.error).forEach(member => {
            const button = doc.createElement('button');
            button.type = 'button';
            button.className = 'invite-agent-button';
            button.dataset.agentId = member.id; // 邀请栏据此标出这一轮里正在发言与等着发言的成员
            button.title = groupConfig.mode === 'jev'
                ? `将 ${member.name} 插入 JEV 发言队列`
                : `邀请 ${member.name} 发言`;
            const avatar = doc.createElement('img');
            avatar.src = member.avatarUrl || defaultAvatar(member);
            avatar.alt = member.name || member.id;
            avatar.width = 24;
            avatar.height = 24;
            avatar.className = 'avatar-small';
            const name = doc.createElement('span');
            name.textContent = member.name || member.id;
            button.append(avatar, name);
            button.addEventListener('click', () => onInvite?.(groupId, topicId, member.id, member.name));
            container.appendChild(button);
        });
    }

    function clearInviteButtons(container) {
        if (!container) return;
        clear(container);
        container.hidden = true;
    }

    global.VCPGroupSettingsSlots = Object.freeze({
        ensureSettingsSurface,
        renderSummary,
        message,
        renderMemberList,
        readSelectedMemberIds,
        readSequentialSpeakerOrder,
        renderSequentialSpeakerOrder,
        renderMemberTags,
        readMemberTags,
        renderJevMemberStyles,
        readJevMemberStyles,
        setModeVisibility,
        renderTopicList,
        renderInviteButtons,
        clearInviteButtons,
    });
    if (typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') {
        global.dispatchEvent(new global.CustomEvent('vcp-group-settings-slots-ready'));
    }
})(typeof window !== 'undefined' ? window : globalThis);
