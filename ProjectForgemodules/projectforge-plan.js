// 施工台工作计划（工程首页）：按节阅读和就地修改。经典脚本，与 projectforge.js 共用 api、call、escapeHtml、state 和工程选择逻辑。
'use strict';

window.forgePlan = (() => {
    const required = ['目标', '当前工作', '已定要求', '尚未处理', '待用户回应'];
    const optional = ['路线', '暂缓', '已否定'];
    const label = key => key === '目标' ? '工作目标' : key;

    function summary(project) {
        const home = project.home;
        if (!home) return '';
        const main = home.mainTopicIds.length ? '<strong>主工作</strong> ' : '';
        const owner = project.created_by || project.maids?.find(Boolean) || '未署名';
        const current = home.current || '尚未填写当前工作';
        return `<div class="pf-plan-summary">${main}${escapeHtml(owner)} · ${escapeHtml(current)}</div>`;
    }

    async function read(projectId) {
        if (!api.projectForgeGetHome) return null;
        try {
            return await call(api.projectForgeGetHome(projectId));
        } catch (error) {
            return { error: error.message };
        }
    }

    function button(text, key, action) {
        const el = document.createElement('button');
        el.type = 'button';
        el.textContent = text;
        el.setAttribute('aria-label', text + label(key));
        el.addEventListener('click', action);
        return el;
    }

    function showRow(row, detail, key, message = '') {
        const { project, home } = detail;
        const body = home.sections[key] || '';
        const heading = document.createElement('h3');
        heading.textContent = label(key);
        const content = document.createElement('div');
        content.className = 'pf-plan-content';
        const actions = document.createElement('div');
        actions.className = 'pf-plan-actions';
        const result = document.createElement('div');
        result.className = 'pf-plan-result';
        result.setAttribute('role', 'status');
        result.textContent = message;
        row.replaceChildren(heading, content, actions, result);
        if (body) {
            // 只排版列表和行内代码，不把计划正文当 HTML。
            for (const line of body.split('\n')) {
                const part = document.createElement('div');
                const bullet = /^\s*[-*]\s+/.exec(line);
                if (bullet) part.className = 'pf-plan-point';
                const text = bullet ? line.slice(bullet[0].length) : line;
                for (const token of text.split(/(`[^`]+`)/g)) {
                    if (/^`[^`]+`$/.test(token)) {
                        const code = document.createElement('code');
                        code.textContent = token.slice(1, -1);
                        part.append(code);
                    } else part.append(token);
                }
                content.append(part);
            }
        } else {
            content.textContent = key === '目标' ? project.name : '暂无记录';
            content.classList.add('muted');
        }
        if (project.deleted_at) return;
        const edit = button('修改', key, () => {
            const input = document.createElement('textarea');
            input.setAttribute('aria-label', label(key));
            input.value = body;
            input.rows = Math.min(10, Math.max(3, body.split('\n').length + 1));
            row.dataset.editing = 'true';
            row.closest('#pf-plan').querySelector('.pf-plan-mode').disabled = true;
            content.replaceChildren(input);
            result.textContent = '';
            const cancel = button('取消', key, () => finish());
            const save = button('保存', key, async () => {
                input.readOnly = save.disabled = cancel.disabled = true;
                result.textContent = '正在保存';
                try {
                    const updated = await call(api.projectForgeUpdateHome(project.id, key, input.value));
                    if (state.currentId === project.id && row.isConnected) {
                        state.detail.home = { ...state.detail.home, ...updated };
                        finish(label(key) + '已保存');
                        selectProject(project.id, { keepTab: true });
                    }
                    loadProjects();
                } catch (error) {
                    input.readOnly = save.disabled = cancel.disabled = false;
                    result.textContent = '保存失败，' + error.message;
                    input.focus();
                }
            });
            function finish(notice) {
                delete row.dataset.editing;
                const mode = row.closest('#pf-plan')?.querySelector('.pf-plan-mode');
                if (mode) mode.disabled = !!row.closest('#pf-plan').querySelector('[data-editing]');
                if (!state.detail.home?.sections) {
                    render(state.detail);
                    return;
                }
                showRow(row, state.detail, key, notice);
                if (notice) setTimeout(() => {
                    const status = row.querySelector('.pf-plan-result');
                    if (status?.textContent === notice) status.textContent = '';
                }, 5000);
                row.querySelector('button')?.focus({ preventScroll: true });
            }
            actions.replaceChildren(cancel, save);
            input.focus();
        });
        actions.append(edit);
    }

    function render(detail) {
        const root = $('pf-plan');
        const { project, home } = detail;
        if (root.dataset.project !== project.id) {
            root.replaceChildren();
            root.dataset.project = project.id;
            delete root.dataset.manage;
            const scroller = root.closest('.tab-body');
            if (scroller && root.parentElement.classList.contains('active')) scroller.scrollTop = 0;
        }
        const editing = root.querySelector('[data-editing]');
        if (!home || home.error) {
            if (editing) return;
            root.hidden = !home;
            root.textContent = home ? '工作计划读取失败，' + home.error : '';
            return;
        }
        root.hidden = false;
        if (!root.querySelector('.pf-plan-layout')) {
            const layout = document.createElement('div');
            layout.className = 'pf-plan-layout';
            const mode = document.createElement('button');
            mode.type = 'button';
            mode.className = 'pf-plan-mode';
            mode.addEventListener('click', () => {
                const manage = root.dataset.manage !== 'true';
                root.dataset.manage = String(manage);
                mode.textContent = manage ? '返回阅读' : '编辑计划';
                for (const fold of layout.querySelectorAll('details')) {
                    if (manage) fold.dataset.wasOpen = String(fold.open);
                    fold.open = manage || fold.dataset.wasOpen === 'true';
                }
            });
            mode.textContent = '编辑计划';
            delete root.dataset.manage;
            root.replaceChildren(layout);
            layout.append(mode);
            for (const key of [...required, ...optional]) {
                const row = document.createElement('section');
                row.className = 'pf-plan-row';
                row.dataset.key = key;
                if (['目标', '当前工作', '待用户回应'].includes(key)) layout.append(row);
                else {
                    const fold = document.createElement('details');
                    const summaryEl = document.createElement('summary');
                    summaryEl.textContent = label(key);
                    fold.append(summaryEl);
                    fold.append(row);
                    layout.append(fold);
                }
            }
        }
        root.querySelector('.pf-plan-mode').hidden = !!project.deleted_at;
        for (const row of root.querySelectorAll('.pf-plan-row')) {
            if (row.dataset.editing) continue;
            const key = row.dataset.key;
            row.hidden = optional.includes(key) && !home.sections[key];
            if (row.parentElement.matches('details')) row.parentElement.hidden = row.hidden;
            if (!row.hidden) {
                const notice = row.querySelector('.pf-plan-result')?.textContent;
                showRow(row, detail, key, notice);
            }
        }
    }

    return { summary, read, render };
})();
