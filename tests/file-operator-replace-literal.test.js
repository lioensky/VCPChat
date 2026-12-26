const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const pluginPath = path.resolve(__dirname, '../VCPDistributedServer/Plugin/FileOperator/FileOperator.js');
const source = fs.readFileSync(pluginPath, 'utf8');
const pluginRequire = createRequire(pluginPath);
const pluginEnvFiles = new Set(['config.env', '.env'].map(name => path.join(path.dirname(pluginPath), name)));

// Ignore any local config.env / .env so the test only sees the environment given here.
function loadPlugin(allowedDir) {
    const pluginFs = { ...fs, existsSync: file => !pluginEnvFiles.has(path.resolve(file)) && fs.existsSync(file) };
    const context = {
        module: { exports: {} },
        __dirname: path.dirname(pluginPath),
        process: {
            env: { ALLOWED_DIRECTORIES: allowedDir, DEBUG_MODE: 'false' },
            platform: process.platform,
            cwd: () => process.cwd()
        },
        Buffer, console,
        require: id => (id === 'fs' ? pluginFs : pluginRequire(id))
    };
    vm.runInNewContext(source, context, { filename: pluginPath });
    return context.module.exports;
}

function setup(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-operator-replace-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return { dir, plugin: loadPlugin(dir) };
}

test('ApplyDiff writes $&, $$, $` and $\' in the replace text literally', async t => {
    const { dir, plugin } = setup(t);
    const file = path.join(dir, 'script.ps1');
    for (const replace of [
        'Write-Host "$&"',
        '$price = "$$5"',
        'Write-Host "$`|$\'"',
        "return text.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&');"
    ]) {
        fs.writeFileSync(file, 'start\nTARGET\nend\n');
        await plugin.processToolCall({ command: 'ApplyDiff', filePath: file, target: 'TARGET', replace });
        assert.equal(fs.readFileSync(file, 'utf8'), `start\n${replace}\nend\n`);
    }
});

test('ApplyDiff diffContent and UpdateHistory also keep $& literally', async t => {
    const { dir, plugin } = setup(t);
    const file = path.join(dir, 'script.sh');
    fs.writeFileSync(file, 'start\nTARGET\nend\n');
    await plugin.processToolCall({
        command: 'ApplyDiff',
        filePath: file,
        diffContent: '<<<<<<< SEARCH\n-------\nTARGET\n=======\necho "$$ $&"\n>>>>>>> REPLACE'
    });
    assert.equal(fs.readFileSync(file, 'utf8'), 'start\necho "$$ $&"\nend\n');

    const history = path.join(dir, 'agent', 'topics', 'topic', 'history.json');
    fs.mkdirSync(path.dirname(history), { recursive: true });
    const request = { command: 'UpdateHistory', filePath: history, target: 'TARGET', replace: '"$&"' };
    await assert.rejects(plugin.processToolCall(request), /authority/);
    const callerContext = { agentId: 'agent', topicId: 'topic' };
    let count = 0;
    await plugin.initialize({ services: { pluginAgentOperationService: {
        async updateAssistantHistory(filePath, caller, apply) {
            assert.equal(filePath, history);
            assert.equal(caller, callerContext);
            assert.equal(apply('run TARGET now'), 'run "$&" now');
            count++;
        }
    } } });
    const context = { vcpContext: { callerContext } };
    await plugin.processToolCall(request, context);
    await plugin.processToolCall(Object.fromEntries(Object.entries(request).map(([k,v]) => [k+'1',v])), context);
    assert.equal(count, 2);
    assert.equal(fs.existsSync(history), false);
});

test('literal replacement still changes only the first match and keeps CRLF line endings', async t => {
    const { dir, plugin } = setup(t);
    const file = path.join(dir, 'crlf.txt');
    fs.writeFileSync(file, 'head\r\nTARGET\r\nTARGET\r\n');
    await plugin.processToolCall({ command: 'ApplyDiff', filePath: file, target: 'TARGET', replace: 'one\n$&' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'head\r\none\r\n$&\r\nTARGET\r\n');
});
