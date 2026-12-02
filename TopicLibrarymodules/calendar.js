'use strict';
(() => {
    const get = id => document.getElementById(id);
    const panel = get('calendar'), start = get('draft-from'), end = get('draft-until');
    let month, pickingEnd;
    const iso = d => [String(d.getFullYear()).padStart(4, '0'), ...[d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0'))].join('-');
    function draw() {
        const y = month.getFullYear(), m = month.getMonth();
        const today = iso(new Date());
        get('month-name').textContent = `${y} 年 ${m + 1} 月`;
        const grid = get('days');
        grid.replaceChildren();
        for (const label of '一二三四五六日') {
            const span = document.createElement('small');
            span.textContent = label;
            grid.append(span);
        }
        for (let i = 0; i < (month.getDay() + 6) % 7; i++) grid.append(document.createElement('span'));
        for (let n = 1; n <= new Date(y, m + 1, 0).getDate(); n++) {
            const value = iso(new Date(y, m, n));
            const b = document.createElement('button');
            b.type = 'button';
            b.textContent = n;
            b.setAttribute('aria-label', value);
            if (value === today) b.dataset.today = 'true';

            const isStart = value === start.value;
            const isEnd = value === end.value;
            const inRange = Boolean(start.value && end.value && start.value < value && value < end.value);
            const selected = isStart || isEnd || inRange;

            b.setAttribute('aria-pressed', String(selected));
            if (isStart && isEnd) b.dataset.range = 'single';
            else if (isStart) b.dataset.range = 'start';
            else if (isEnd) b.dataset.range = 'end';
            else if (inRange) b.dataset.range = 'in';

            b.addEventListener('click', () => {
                if (!pickingEnd || !start.value) {
                    start.value = value;
                    end.value = '';
                    pickingEnd = true;
                } else {
                    const pair = [start.value, value].sort();
                    [start.value, end.value] = pair;
                    pickingEnd = false;
                }
                draw();
                grid.querySelector(`[aria-label="${value}"]`)?.focus();
            });
            grid.append(b);
        }
        get('range-hint').textContent = pickingEnd
            ? '再选结束日，可跨月；直接应用则不限结束日。'
            : '点选起止两天，也可在下方输入日期。';
        end.min = start.value;
    }
    get('range-open').addEventListener('click', () => {
        start.value = get('date-from').value;
        end.value = get('date-until').value;
        pickingEnd = false;
        month = new Date(`${start.value || end.value || iso(new Date())}T12:00:00`);
        month.setDate(1);
        draw();
        panel.showModal();
    });
    for (const [id, step] of [['month-prev', -1], ['month-next', 1]]) {
        get(id).addEventListener('click', () => {
            month.setMonth(month.getMonth() + step);
            draw();
        });
    }
    for (const el of [start, end]) el.addEventListener('input', draw);
    get('range-clear').addEventListener('click', () => {
        start.value = end.value = '';
        pickingEnd = false;
        draw();
    });
    get('range-cancel').addEventListener('click', () => panel.close());
    get('range-form').addEventListener('submit', e => {
        e.preventDefault();
        get('date-from').value = start.value;
        get('date-until').value = end.value;
        const active = Boolean(start.value || end.value);
        get('range-label').textContent = active ? `${start.value || '不限'} — ${end.value || '不限'}` : '不限';
        get('range-open').dataset.active = String(active);
        panel.close();
        get('date-from').dispatchEvent(new Event('change'));
    });
})();