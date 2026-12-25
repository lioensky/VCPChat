'use strict';
// 构建流式数据面进程，并放到 modules/services/chatStreamCore/bin/<platform>-<arch>/chat_stream_core(.exe)。
// 只为当前系统和架构原生编译；构建目录跟随 CARGO_TARGET_DIR。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { resolveBinary } = require('../modules/services/chatStreamCore/client');

function fail(message) {
    console.error(`[StreamCore build] ${message}`);
    process.exit(1);
}

/** 决定二进制内容的全部源码的指纹；换行符不计，签出方式不影响结果。 */
function sourceFingerprint() {
    const hash = createHash('sha256');
    for (const file of ['Cargo.toml', 'Cargo.lock', ...fs.readdirSync(path.join(__dirname, 'src')).sort().map(name => `src/${name}`)]) {
        hash.update(`${file}\n${fs.readFileSync(path.join(__dirname, file), 'utf8').replaceAll('\r\n', '\n')}\0`);
    }
    return hash.digest('hex').slice(0, 32);
}

function buildAndDeploy() {
    const destination = resolveBinary();
    const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
    const local = path.join(cargoHome, 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo');
    // 产物进仓库，不留下构建机器的目录名。
    const flags = [process.env.CARGO_ENCODED_RUSTFLAGS, `--remap-path-prefix=${cargoHome}=cargo`, `--remap-path-prefix=${__dirname}=.`,
        // 不要求目标机器另装 VC++ 运行库
        process.platform === 'win32' ? '-Ctarget-feature=+crt-static' : ''];
    const cargo = spawnSync(fs.existsSync(local) ? local : 'cargo',
        ['build', '--release', '--locked', '--manifest-path', path.join(__dirname, 'Cargo.toml')],
        { cwd: __dirname, stdio: 'inherit', env: { ...process.env, CHAT_STREAM_CORE_SOURCE: sourceFingerprint(), CARGO_ENCODED_RUSTFLAGS: flags.filter(Boolean).join('\x1f') } });
    if (cargo.error) fail(`无法启动 Cargo：${cargo.error.message}`);
    if (cargo.status !== 0) fail(`Cargo 退出码 ${cargo.status}`);

    const source = path.join(process.env.CARGO_TARGET_DIR || path.join(__dirname, 'target'), 'release', path.basename(destination));
    const temporary = `${destination}.tmp-${process.pid}`;
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    for (const entry of fs.readdirSync(path.dirname(destination))) {
        if (!entry.includes('.running-old-')) continue;
        try { fs.rmSync(path.join(path.dirname(destination), entry), { force: true }); } catch { /* 仍在运行 */ }
    }
    fs.copyFileSync(source, temporary);
    if (process.platform !== 'win32') fs.chmodSync(temporary, 0o755);
    // Windows 不许覆盖正在运行的程序，但可以在同一目录改名。
    if (fs.existsSync(destination)) fs.renameSync(destination, `${destination}.running-old-${process.pid}`);
    fs.renameSync(temporary, destination);
    try { fs.rmSync(`${destination}.running-old-${process.pid}`, { force: true }); } catch { /* 仍在运行，下次构建时清理 */ }
    console.log(`[StreamCore build] ${destination}`);
}

if (require.main === module) buildAndDeploy();
module.exports = { buildAndDeploy, sourceFingerprint };
