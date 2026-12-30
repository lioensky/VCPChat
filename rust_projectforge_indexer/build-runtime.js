'use strict';
// 构建 ProjectForge AST 索引 sidecar，并部署到插件目录：
// VCPDistributedServer/Plugin/ProjectForge/bin/<platform>-<arch>/projectforge_indexer(.exe)
// 二进制随插件存放、由插件自行拉起；插件禁用时不会启动。

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SUPPORTED_PLATFORMS = new Set(['win32', 'darwin', 'linux']);
const SUPPORTED_ARCHITECTURES = new Set(['x64', 'arm64']);

function fail(message) {
    console.error(`[PF-Indexer build] ${message}`);
    process.exit(1);
}

function resolveRuntimeTarget(platform = process.platform, architecture = process.arch) {
    if (!SUPPORTED_PLATFORMS.has(platform)) {
        throw new Error(`Unsupported platform '${platform}'. Expected win32, darwin, or linux.`);
    }
    if (!SUPPORTED_ARCHITECTURES.has(architecture)) {
        throw new Error(`Unsupported architecture '${architecture}'. Expected x64 or arm64.`);
    }
    return {
        platform,
        architecture,
        runtimeDirectoryName: `${platform}-${architecture}`,
        executableName: platform === 'win32' ? 'projectforge_indexer.exe' : 'projectforge_indexer',
    };
}

function runCargo(args) {
    const cargo = spawnSync('cargo', args, {
        cwd: __dirname, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    if (cargo.error) throw cargo.error;
    if (cargo.status !== 0) throw Error(`Cargo exited with status ${cargo.status}.`);
    return cargo.stdout;
}

function releaseArtifact(output, target = resolveRuntimeTarget()) {
    const artifacts = output.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)).filter(m =>
        m.reason === 'compiler-artifact' && m.target?.name === 'projectforge_indexer' &&
        m.target.kind?.includes('bin') && !m.profile?.test && m.executable && path.isAbsolute(m.executable) &&
        path.basename(m.executable) === target.executableName && m.manifest_path &&
        fs.realpathSync(m.manifest_path) === fs.realpathSync(path.join(__dirname, 'Cargo.toml')));
    if (artifacts.length !== 1) throw Error(`Expected one ProjectForge release artifact, got ${artifacts.length}.`);
    return artifacts[0].executable;
}

function buildRelease() {
    return releaseArtifact(runCargo(['build', '--release', '--locked', '--bin', 'projectforge_indexer', '--message-format=json-render-diagnostics']));
}

function buildAndDeploy() {
    const target = resolveRuntimeTarget();
    const workspaceRoot = path.resolve(__dirname, '..');
    const sourcePath = buildRelease();
    console.log(`[PF-Indexer build] ${target.runtimeDirectoryName} release: ${sourcePath}`);

    const destinationDirectory = path.join(
        workspaceRoot, 'VCPDistributedServer', 'Plugin', 'ProjectForge', 'bin', target.runtimeDirectoryName,
    );
    const destinationPath = path.join(destinationDirectory, target.executableName);
    const temporaryPath = `${destinationPath}.tmp-${process.pid}`;

    fs.mkdirSync(destinationDirectory, { recursive: true });
    try {
        for (const entry of fs.readdirSync(destinationDirectory)) {
            if (entry.startsWith(`${target.executableName}.running-old-`)) {
                try { fs.rmSync(path.join(destinationDirectory, entry), { force: true }); } catch (_e) { /* still running */ }
            }
        }
    } catch (_e) { /* ignore sweep error */ }

    let displacedPath = null;
    try {
        fs.copyFileSync(sourcePath, temporaryPath);
        if (target.platform !== 'win32') fs.chmodSync(temporaryPath, 0o755);
        // Prefer atomic replacement. A locked Windows image may only allow a rename.
        try {
            fs.renameSync(temporaryPath, destinationPath);
        } catch (error) {
            if (target.platform !== 'win32' || !['EPERM','EBUSY','EACCES'].includes(error.code) || !fs.existsSync(destinationPath)) throw error;
            displacedPath = `${destinationPath}.running-old-${process.pid}-${Date.now()}`;
            fs.renameSync(destinationPath, displacedPath);
            fs.renameSync(temporaryPath, destinationPath);
        }
    } catch (deployErr) {
        if (displacedPath && !fs.existsSync(destinationPath) && fs.existsSync(displacedPath)) {
            try { fs.renameSync(displacedPath, destinationPath); } catch (_e) { /* best effort */ }
        }
        throw deployErr;
    } finally {
        fs.rmSync(temporaryPath, { force: true });
    }

    console.log(`[PF-Indexer build] Runtime binary deployed to ${destinationPath}.`);
    return destinationPath;
}

if (require.main === module) {
    try {
        const mode = process.argv[2];
        if (mode === '--print-source') console.log(buildRelease());
        else if (mode === '--candidate') {
            // Read-only diagnostic only. Never deploy from a guessed path.
            const meta = JSON.parse(runCargo(['metadata','--offline','--locked','--no-deps','--format-version','1']));
            console.log(path.join(meta.target_directory, 'release', resolveRuntimeTarget().executableName));
        } else if (mode === undefined) buildAndDeploy();
        else throw Error(`Unknown build mode: ${mode}`);
    } catch (error) { fail(error.message); }
}

module.exports = {
    SUPPORTED_PLATFORMS,
    SUPPORTED_ARCHITECTURES,
    resolveRuntimeTarget,
    releaseArtifact,
    buildAndDeploy,
};