#!/usr/bin/env node
// ProjectForge 全链路 A/A 性能基准套件（只读、零落盘副作用）
// 用法：node scripts/bench-projectforge.mjs [--rounds 3] [--json] [root]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function parseArgs(argv) {
    let rounds = 3;
    let jsonOnly = false;
    let bin = null;
    let root = process.cwd();
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--rounds' && argv[i + 1]) {
            rounds = Math.max(1, Number(argv[++i]) || 3);
        } else if (a === '--bin' && argv[i + 1]) {
            bin = path.resolve(argv[++i]);
        } else if (a === '--json') {
            jsonOnly = true;
        } else if (!a.startsWith('-')) {
            root = path.resolve(a);
        }
    }
    return { rounds, jsonOnly, bin, root };
}

function median(nums) {
    if (!nums.length) return 0;
    const s = [...nums].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const sha256 = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function spawnValidation(workerPath, cwd, filePath, before, after) {
    return new Promise((resolve, reject) => {
        const t0 = performance.now();
        const child = spawn(process.execPath, [workerPath], {
            cwd,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let out = '';
        let err = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { err += d; });
        child.on('error', reject);
        child.on('close', code => {
            const ms = performance.now() - t0;
            let parsed = null;
            try { parsed = JSON.parse(out); } catch { /* ignore */ }
            resolve({ ms, code, ok: Boolean(parsed?.ok), err: parsed?.error?.message || err.slice(0, 120) });
        });
        child.stdin.end(JSON.stringify({
            protocolVersion: 1,
            filePath,
            before,
            after,
            beforeHash: sha256(before),
            afterHash: sha256(after),
        }));
    });
}

async function benchPersistentValidation(workerPath, cwd, targets, rounds) {
    const tStart = performance.now();
    const child = spawn(process.execPath, [workerPath, '--persistent'], {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
    });
    let buf = '';
    let stderr = '';
    const pending = new Map();
    let readyResolve;
    let readyReject;
    const readyPromise = new Promise((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
    });
    let isReady = false;

    const failAll = (err) => {
        if (!isReady) readyReject(err);
        for (const waiter of pending.values()) waiter.reject(err);
        pending.clear();
    };

    child.stdout.on('data', chunk => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch (e) { failAll(e); return; }
            if (!isReady && msg.type === 'ready') {
                isReady = true;
                readyResolve(performance.now() - tStart);
                continue;
            }
            const waiter = pending.get(msg.id);
            if (waiter) {
                pending.delete(msg.id);
                waiter.resolve(msg);
            }
        }
    });
    child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-1024); });
    child.once('error', failAll);
    child.once('close', code => failAll(new Error(`persistent validationWorker exited (${code}): ${stderr}`)));

    let nextId = 1;
    const sendReq = (filePath, text, hash) => {
        const id = nextId++;
        const t0 = performance.now();
        return new Promise((resolve, reject) => {
            pending.set(id, {
                resolve: msg => resolve({ ms: performance.now() - t0, ok: Boolean(msg?.ok) }),
                reject,
            });
            child.stdin.write(JSON.stringify({
                id,
                protocolVersion: 1,
                filePath,
                before: text,
                after: text,
                beforeHash: hash,
                afterHash: hash,
            }) + '\n');
        });
    };

    try {
        const startupMs = await readyPromise;
        const result = { startupMs: +startupMs.toFixed(1), targets: {} };
        for (const [label, filePath] of targets) {
            if (!fs.existsSync(filePath)) continue;
            const text = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
            const hash = sha256(text);
            const first = await sendReq(filePath, text, hash);
            const cachedSamples = [];
            let ok = first.ok;
            for (let i = 0; i < Math.max(1, rounds); i++) {
                const hit = await sendReq(filePath, text, hash);
                cachedSamples.push(hit.ms);
                ok = ok && hit.ok;
            }
            result.targets[label] = {
                firstMs: +first.ms.toFixed(1),
                cachedMedianMs: +median(cachedSamples).toFixed(2),
                ok,
            };
        }
        return result;
    } finally {
        const closed = new Promise(resolve => child.once('close', resolve));
        try { child.stdin.end(); } catch { /* ignore */ }
        const killTimer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 1500);
        killTimer.unref?.();
        await closed;
        clearTimeout(killTimer);
    }
}

async function main() {
    const { rounds, jsonOnly, bin, root } = parseArgs(process.argv.slice(2));
    const pfDir = path.join(root, 'VCPDistributedServer/Plugin/ProjectForge');
    const { IndexerClient } = require(path.join(pfDir, 'indexerClient'));
    const { findReferences } = require(path.join(pfDir, 'references'));
    const { createGraphCache, loadPreloadDecls, clearDeclCache } = require(path.join(pfDir, 'linkGraph'));
    const { runQuery } = require(path.join(pfDir, 'queryRunner'));
    const { disposeWarmWorker } = require(path.join(pfDir, 'queryPool.cjs'));
    const wi = require(path.join(root, 'modules/services/workspaceIndex'));
    const ignoreDirs = Array.from(wi.DEFAULT_IGNORED_DIRS || []);

    const report = {
        timestamp: new Date().toISOString(),
        root,
        nodeVersion: process.version,
        rounds,
        ignoreDirsCount: ignoreDirs.length,
        ignoresDotForge: ignoreDirs.includes('.forge'),
        metrics: {},
    };

    const indexer = new IndexerClient(bin ? { binaryPath: bin } : {});
    try {
        // 1. findSymbols cold & warm
        let t0 = performance.now();
        const sCold = await indexer.findSymbols(root, { name: 'processToolCall', limit: 20, ignoreDirs });
        const findSymbolsColdMs = performance.now() - t0;
        const warmSymSamples = [];
        let sWarm = null;
        for (let i = 0; i < rounds; i++) {
            const ts = performance.now();
            sWarm = await indexer.findSymbols(root, { name: 'processToolCall', limit: 20, ignoreDirs });
            warmSymSamples.push(performance.now() - ts);
        }
        report.metrics.findSymbols = {
            coldMs: +findSymbolsColdMs.toFixed(1),
            warmMedianMs: +median(warmSymSamples).toFixed(1),
            scanned: sWarm?.scanned ?? 0,
            parsedCold: sCold?.parsed ?? 0,
            parsedWarm: sWarm?.parsed ?? 0,
            total: sWarm?.total ?? 0,
            pending: sWarm?.pending ?? 0,
        };

        // 2. facts cold & warm + JSON payload size
        t0 = performance.now();
        const fCold = await indexer.facts(root, { ignoreDirs });
        const factsColdMs = performance.now() - t0;
        const warmFactsSamples = [];
        let fWarm = null;
        for (let i = 0; i < rounds; i++) {
            const ts = performance.now();
            fWarm = await indexer.facts(root, { ignoreDirs });
            warmFactsSamples.push(performance.now() - ts);
        }
        const factsJsonMB = Buffer.byteLength(JSON.stringify(fWarm || {})) / 1048576;
        report.metrics.facts = {
            coldMs: +factsColdMs.toFixed(1),
            warmMedianMs: +median(warmFactsSamples).toFixed(1),
            jsonMB: +factsJsonMB.toFixed(2),
            files: fWarm?.files?.length ?? 0,
            scanned: fWarm?.scanned ?? 0,
            parsedCold: fCold?.parsed ?? 0,
            parsedWarm: fWarm?.parsed ?? 0,
        };

        // 3. linkGraph cold & warm + loadPreloadDecls
        clearDeclCache();
        t0 = performance.now();
        const decls = await loadPreloadDecls(root);
        const preloadMs = performance.now() - t0;
        const gc = createGraphCache();
        t0 = performance.now();
        await gc.getGraph(root, { indexer, ignoreDirs });
        const graphColdMs = performance.now() - t0;
        const warmGraphSamples = [];
        for (let i = 0; i < rounds; i++) {
            const ts = performance.now();
            await gc.getGraph(root, { indexer, ignoreDirs });
            warmGraphSamples.push(performance.now() - ts);
        }
        report.metrics.linkGraph = {
            preloadMs: +preloadMs.toFixed(1),
            declStatus: decls.status,
            coldMs: +graphColdMs.toFixed(1),
            warmMedianMs: +median(warmGraphSamples).toFixed(2),
        };

        // 4. references.js
        const refSamples = [];
        let lastRef = null;
        for (let i = 0; i < Math.min(rounds, 2); i++) {
            const ts = performance.now();
            lastRef = await findReferences({ root, name: 'processToolCall', indexer, budgetMs: 8000 });
            refSamples.push(performance.now() - ts);
        }
        report.metrics.references = {
            medianMs: +median(refSamples).toFixed(1),
            scanned: lastRef?.filesScanned ?? 0,
            degraded: Boolean(lastRef?.degraded),
            counts: lastRef?.counts ?? {},
        };
        report.indexerCapabilities = [...(indexer.capabilities || [])];
        if (typeof indexer.writeImpact === 'function' && indexer.hasCapability?.('nativeL2')) {
            const wiSamples = [];
            let lastWi = null;
            for (let i = 0; i < rounds; i++) {
                const ts = performance.now();
                lastWi = await indexer.writeImpact(root, {
                    changedPaths: ['VCPDistributedServer/Plugin/ProjectForge/indexerClient.js'],
                    ignoreDirs,
                });
                wiSamples.push(performance.now() - ts);
            }
            report.metrics.nativeWriteImpact = {
                medianMs: +median(wiSamples).toFixed(2),
                brokenExports: lastWi?.brokenExports?.length ?? 0,
                affectedTests: lastWi?.affectedTests?.length ?? 0,
            };
        }

        // 5. Query (noop cold/warm, q.files, q.search, q.read x20)
        disposeWarmWorker();
        t0 = performance.now();
        await runQuery({ root, code: 'return 1;', indexer });
        const qColdMs = performance.now() - t0;
        const qWarmSamples = [];
        const qFilesSamples = [];
        const qSearchSamples = [];
        const qReadSamples = [];
        let filesLen = 0;
        let searchHits = 0;
        for (let i = 0; i < rounds; i++) {
            let ts = performance.now();
            await runQuery({ root, code: 'return 1;', indexer });
            qWarmSamples.push(performance.now() - ts);

            ts = performance.now();
            filesLen = await runQuery({ root, code: 'const f = await q.files(); return f.length;', indexer });
            qFilesSamples.push(performance.now() - ts);

            ts = performance.now();
            searchHits = await runQuery({ root, code: 'const r = await q.search("processToolCall", { max_results: 20 }); return r.length;', indexer });
            qSearchSamples.push(performance.now() - ts);

            ts = performance.now();
            await runQuery({ root, code: 'let n=0; for(let i=0;i<20;i++){ n += (await q.read("package.json:1-20")).length; } return n;', indexer });
            qReadSamples.push(performance.now() - ts);
        }
        report.metrics.query = {
            noopColdMs: +qColdMs.toFixed(1),
            noopWarmMedianMs: +median(qWarmSamples).toFixed(1),
            filesMedianMs: +median(qFilesSamples).toFixed(1),
            filesLen,
            searchMedianMs: +median(qSearchSamples).toFixed(1),
            searchHits,
            read20MedianMs: +median(qReadSamples).toFixed(1),
        };

        // 6. validationWorker.cjs spawn baselines (JS / CSS / JSON / PY)
        const workerPath = path.join(pfDir, 'validationWorker.cjs');
        const valTargets = [
            ['js', path.join(pfDir, 'ProjectForgeService.js')],
            ['css', path.join(root, 'ProjectForgemodules/projectforge.css')],
            ['json', path.join(root, 'package.json')],
            ['py', path.join(pfDir, 'evalWorker.py')],
        ];
        report.metrics.validationSpawn = {};
        for (const [label, filePath] of valTargets) {
            if (!fs.existsSync(filePath)) continue;
            const text = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
            const samples = [];
            let ok = true;
            for (let i = 0; i < Math.min(rounds, 2); i++) {
                const r = await spawnValidation(workerPath, root, filePath, text, text);
                samples.push(r.ms);
                ok = ok && r.ok;
            }
            report.metrics.validationSpawn[label] = { medianMs: +median(samples).toFixed(1), ok };
        }

        // 7. validationWorker.cjs --persistent (首次 + 缓存命中)
        report.metrics.valPersistent = await benchPersistentValidation(workerPath, root, valTargets, rounds);
    } finally {
        disposeWarmWorker();
        await indexer.stop();
    }

    if (jsonOnly) {
        console.log(JSON.stringify(report, null, 2));
        return;
    }
    console.log('=== ProjectForge Benchmark ===');
    console.log(`root=${report.root} node=${report.nodeVersion} rounds=${rounds} ignoresDotForge=${report.ignoresDotForge}`);
    console.log(JSON.stringify(report.metrics, null, 2));
}

main().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
