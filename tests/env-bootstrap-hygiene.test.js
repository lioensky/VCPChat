'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const dotenv = require('dotenv');

const {
    ensureEnvFileSync,
    ensureEnvFileAsync,
    resolvePreferredEnvTargetNameSync,
} = require('../VCPDistributedServer/shared/envBootstrap');

const PROJECT_ROOT = path.resolve(__dirname, '..');

test('repository hygiene: git index tracks *.example templates instead of local env or runtime cache files', () => {
    const tracked = execFileSync(
        'git',
        ['--no-pager', 'ls-files', '--', 'VCPDistributedServer', 'rust_audio_engine/src/.claude'],
        { cwd: PROJECT_ROOT, encoding: 'utf8' }
    )
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);

    const forbiddenEnv = tracked.filter(file => /(?:^|\/)(?:config\.env|\.env)$/.test(file));
    assert.deepEqual(forbiddenEnv, [], 'no live config.env or .env under VCPDistributedServer may be tracked');

    const forbiddenRuntime = tracked.filter(file => (
        file.endsWith('/capture_strategy.json')
        || file.endsWith('/game_state.json')
        || file.endsWith('settings.local.json')
    ));
    assert.deepEqual(forbiddenRuntime, [], 'runtime caches and local CLI settings must not be tracked');

    const ignoredTargets = [
        'VCPDistributedServer/config.env',
        'VCPDistributedServer/Plugin/PowerShellExecutor/config.env',
        'VCPDistributedServer/Plugin/ProjectForge/config.env',
        'VCPDistributedServer/Plugin/VCPEverything/.env',
        'VCPDistributedServer/Plugin/ScreenPilot/capture_strategy.json',
        'VCPDistributedServer/Plugin/ScreenPilot/screenshots/probe.png',
        'VCPDistributedServer/Plugin/BladeGame/game_state.json',
        'VCPDistributedServer/Plugin/VCPMobileSync/logs/sync/probe.log',
        'audio_engine/AppData/audio_settings.json',
    ];
    for (const candidate of ignoredTargets) {
        const out = execFileSync('git', ['--no-pager', 'check-ignore', candidate], {
            cwd: PROJECT_ROOT,
            encoding: 'utf8',
        }).trim();
        assert.equal(out, candidate, `${candidate} must be covered by .gitignore`);
    }

    // Templates themselves must NEVER be ignored
    for (const template of [
        'VCPDistributedServer/config.env.example',
        'VCPDistributedServer/Plugin/PowerShellExecutor/config.env.example',
        'VCPDistributedServer/Plugin/VCPEverything/.env.example',
    ]) {
        assert.equal(fs.existsSync(path.join(PROJECT_ROOT, template)), true, `${template} must exist on disk`);
        assert.throws(
            () => execFileSync('git', ['--no-pager', 'check-ignore', template], { cwd: PROJECT_ROOT, stdio: 'pipe' }),
            `${template} must not be ignored by git`
        );
    }
});

test('consumer report baseline excludes private AppData directories while retaining official example-mobile', () => {
    const reportPath = path.join(PROJECT_ROOT, 'docs', 'contracts', 'generated', 'chat-kernel-consumer-report.json');
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.ok(report.ignoredProductionDirectoryPaths.includes('AppData'));
    assert.ok(report.ignoredProductionDirectoryPaths.includes('audio_engine/AppData'));
    const appDataFiles = report.productionFiles.filter(file => file.startsWith('AppData/'));
    assert.deepEqual(appDataFiles, ['AppData/LoomApps/example-mobile/inject.js']);
});

test('envBootstrap: sync & async first-run materialization, non-overwrite invariant, concurrency race and readonly fallback', async t => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-env-bootstrap-'));
    t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

    // 1. Sync materializes config.env from config.env.example with special Unicode & quoted characters
    const syncDir = path.join(sandbox, 'sync-plugin');
    fs.mkdirSync(syncDir);
    const rawTemplate = '# 琥珀测试\nPORT=5974\nSPECIAL_TOKEN="αβγ=123#not-a-comment"\n';
    fs.writeFileSync(path.join(syncDir, 'config.env.example'), rawTemplate, 'utf8');

    const first = ensureEnvFileSync(syncDir);
    assert.equal(first.bootstrapped, true);
    assert.equal(first.activePath, path.join(syncDir, 'config.env'));
    assert.equal(fs.readFileSync(first.activePath, 'utf8'), rawTemplate);

    // User customizes config.env -> subsequent calls must NEVER overwrite user changes
    const customized = 'PORT=6100\nSPECIAL_TOKEN="user-customized"\n';
    fs.writeFileSync(first.activePath, customized, 'utf8');
    const second = ensureEnvFileSync(syncDir);
    assert.equal(second.bootstrapped, false);
    assert.equal(fs.readFileSync(second.activePath, 'utf8'), customized);

    // 2. Async 16-way concurrent race on a fresh .env.example plugin directory
    const raceDir = path.join(sandbox, 'race-dotenv-plugin');
    fs.mkdirSync(raceDir);
    fs.writeFileSync(path.join(raceDir, '.env.example'), 'EVERYTHING_PORT=80\n', 'utf8');

    const raceResults = await Promise.all(
        Array.from({ length: 16 }, () => ensureEnvFileAsync(raceDir, fs.promises))
    );
    assert.equal(raceResults.filter(r => r.bootstrapped).length, 1, 'exactly one racer performs COPYFILE_EXCL creation');
    for (const res of raceResults) {
        assert.equal(res.activePath, path.join(raceDir, '.env'));
    }
    assert.equal(fs.readFileSync(path.join(raceDir, '.env'), 'utf8'), 'EVERYTHING_PORT=80\n');
    assert.equal(resolvePreferredEnvTargetNameSync(raceDir), '.env');
    assert.equal(resolvePreferredEnvTargetNameSync(syncDir), 'config.env');

    // 3. Readonly filesystem (e.g. app.asar) degrades gracefully to template path without throwing
    const roDir = path.join(sandbox, 'ro-plugin');
    fs.mkdirSync(roDir);
    fs.writeFileSync(path.join(roDir, 'config.env.example'), 'READONLY_MODE=true\n', 'utf8');
    const mockReadonlyFs = {
        access: (p) => fs.promises.access(p),
        async copyFile() {
            const err = new Error('read-only file system');
            err.code = 'EROFS';
            throw err;
        },
    };
    const roRes = await ensureEnvFileAsync(roDir, mockReadonlyFs);
    assert.equal(roRes.bootstrapped, false);
    assert.equal(roRes.activePath, path.join(roDir, 'config.env.example'));
});

test('Plugin.js discovery bootstraps both config.env.example and .env.example plugins without overwriting user edits', async t => {
    const tempDist = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-plugin-loader-'));
    t.after(() => fs.rmSync(tempDist, { recursive: true, force: true }));

    const pluginRoot = path.join(tempDist, 'Plugin');
    const pConfig = path.join(pluginRoot, 'AlphaPlugin');
    const pDotEnv = path.join(pluginRoot, 'BetaDotEnv');
    fs.mkdirSync(pConfig, { recursive: true });
    fs.mkdirSync(pDotEnv, { recursive: true });

    fs.writeFileSync(path.join(pConfig, 'plugin-manifest.json'), JSON.stringify({
        name: 'AlphaPlugin',
        displayName: 'Alpha',
        pluginType: 'static',
        entryPoint: { command: 'node alpha.js' },
    }));
    fs.writeFileSync(path.join(pConfig, 'config.env.example'), 'ALPHA_KEY=from_template\n', 'utf8');

    fs.writeFileSync(path.join(pDotEnv, 'plugin-manifest.json'), JSON.stringify({
        name: 'BetaDotEnv',
        displayName: 'Beta',
        pluginType: 'synchronous',
        entryPoint: { command: 'node beta.js' },
    }));
    fs.writeFileSync(path.join(pDotEnv, '.env.example'), 'BETA_PORT=9090\n', 'utf8');

    const source = fs.readFileSync(path.join(PROJECT_ROOT, 'VCPDistributedServer', 'Plugin.js'), 'utf8');
    const bootProfile = require('../modules/diagnostics/bootProfile');
    const context = {
        __dirname: tempDist,
        process: { env: {}, platform: process.platform },
        console: { log() {}, warn() {}, error() {} },
        setImmediate, setTimeout, clearTimeout,
        module: { exports: {} },
        require(id) {
            if (id === 'fs') return fs;
            if (id === 'path') return path;
            if (id === 'child_process') return { spawn() { throw new Error('no spawn'); } };
            if (id === 'node-schedule') return {};
            if (id === 'dotenv') return dotenv;
            if (id === '../modules/diagnostics/bootProfile') return bootProfile;
            throw new Error(`Unexpected require: ${id}`);
        },
    };
    vm.runInNewContext(source, context);
    const manager = context.module.exports;
    manager.initializeStaticPlugins = async () => {};

    await manager.loadPlugins();

    assert.equal(fs.existsSync(path.join(pConfig, 'config.env')), true, 'AlphaPlugin config.env materialized');
    assert.equal(manager.getPlugin('AlphaPlugin').pluginSpecificEnvConfig.ALPHA_KEY, 'from_template');
    assert.equal(fs.existsSync(path.join(pDotEnv, '.env')), true, 'BetaDotEnv .env materialized');

    // User modifies AlphaPlugin/config.env -> reload must preserve user value
    fs.writeFileSync(path.join(pConfig, 'config.env'), 'ALPHA_KEY=user_secret_value\n', 'utf8');
    manager.plugins.clear();
    await manager.loadPlugins();
    assert.equal(manager.getPlugin('AlphaPlugin').pluginSpecificEnvConfig.ALPHA_KEY, 'user_secret_value');
});
