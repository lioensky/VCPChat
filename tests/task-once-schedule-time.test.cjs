const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const moduleDir = join(__dirname, '../Agenttaskmodules');
const html = readFileSync(join(moduleDir, 'task.html'), 'utf8');
const source = readFileSync(join(moduleDir, 'task.js'), 'utf8');

async function withTimeZone(zone, run) {
    const original = process.env.TZ;
    process.env.TZ = zone;
    try {
        await run();
    } finally {
        if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
    }
}

async function openTaskPage(t, tasks) {
    const dom = new JSDOM(html, { runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const context = dom.getInternalVMContext();
    const posted = [];
    dom.window.fetch = async (url, options = {}) => {
        if (options.method === 'POST') {
            posted.push(JSON.parse(options.body));
            tasks = posted.at(-1).tasks;
        }
        return { ok: true, json: async () => (url.endsWith('/config') ? { config: { tasks } } : {}) };
    };
    vm.runInContext(source, context);
    vm.runInContext(`serverBaseUrl = 'http://test.invalid/'; apiAuthHeader = 'Basic stub'`, context);
    await vm.runInContext('fetchFAConfig()', context);
    return {
        posted,
        open: () => dom.window.openTaskModalByIndex(0),
        field: key => dom.window.document.querySelector(`#task-modal-body [data-keypath="${key}"]`),
        save: () => dom.window.document.getElementById('task-modal-save').click()
    };
}

const onceTask = runAt => ({ id: 'fa_1', name: '巡航', type: 'custom_prompt', enabled: true, schedule: { mode: 'once', runAt } });

for (const [zone, local] of [['Asia/Shanghai', '2027-01-02T09:00'], ['America/New_York', '2027-01-01T20:00'], ['UTC', '2027-01-02T01:00']]) {
    test(`editing a one-time task keeps its time in ${zone}`, t => withTimeZone(zone, async () => {
        const runAt = '2027-01-02T01:00:00.000Z';
        const page = await openTaskPage(t, [onceTask(runAt)]);
        page.open();
        assert.equal(page.field('schedule.runAt').value, local);
        page.field('name').value = '新名称';
        page.save();
        assert.equal(page.posted[0].tasks[0].name, '新名称');
        assert.equal(page.posted[0].tasks[0].schedule.runAt, runAt);
    }));
}

test('a time saved without a time zone is still read as local time', t => withTimeZone('Asia/Shanghai', async () => {
    const page = await openTaskPage(t, [onceTask('2027-01-02T09:00')]);
    page.open();
    assert.equal(page.field('schedule.runAt').value, '2027-01-02T09:00');
    page.field('schedule.runAt').value = '2027-01-02T10:30';
    page.save();
    assert.equal(page.posted[0].tasks[0].schedule.runAt, '2027-01-02T02:30:00.000Z');
}));

test('an empty or broken time leaves the field empty and saves null', async t => {
    for (const runAt of [undefined, null, '', 'soon']) {
        const page = await openTaskPage(t, [onceTask(runAt)]);
        page.open();
        assert.equal(page.field('schedule.runAt').value, '');
        page.save();
        assert.equal(page.posted[0].tasks[0].schedule.runAt, null);
    }
});
