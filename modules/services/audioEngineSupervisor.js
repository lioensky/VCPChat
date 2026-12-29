'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const audioEngineEndpoint = require('./audioEngineEndpoint');
const { launchAudioEngine, describeExit: describeAudioEngineExit } = require('./audioEngineLauncher');
const audioEngineOrphan = require('./audioEngineOrphan');

function createAudioEngineSupervisor({ app, musicHandlers, projectRoot, appDataRoot }) {
    let audioEngineProcess = null;
    let audioEngineOrphanChecked = false;
    let audioEngineStopPromise = null;
    let isAudioEngineStopping = false;
    let audioEngineStartPromise = null;

    // 引擎在用着的时候崩了（音乐窗口开着）：一秒后自动重启，音乐窗口收到「就绪」后会重新加载那首歌、
    // 回到原来的位置。五分钟内最多自动重启三次，再崩就停下，由窗口顶部的提示说明原因。
    const AUDIO_ENGINE_RESTART_WINDOW_MS = 5 * 60 * 1000;
    const AUDIO_ENGINE_RESTART_LIMIT = 3;
    let audioEngineRestarts = [];
    let audioEngineRestartTimer = null;
    function scheduleAudioEngineRestart() {
        const musicWindow = musicHandlers.getMusicWindow?.();
        if (!musicWindow || musicWindow.isDestroyed() || app.isQuitting) return false;
        const now = Date.now();
        audioEngineRestarts = audioEngineRestarts.filter(at => now - at < AUDIO_ENGINE_RESTART_WINDOW_MS);
        if (audioEngineRestarts.length >= AUDIO_ENGINE_RESTART_LIMIT) return false;
        audioEngineRestarts.push(now);
        clearTimeout(audioEngineRestartTimer);
        audioEngineRestartTimer = setTimeout(() => {
            audioEngineRestartTimer = null;
            if (app.isQuitting) return;
            console.warn('[Main] Restarting the audio engine after an unexpected exit.');
            startAudioEngine().catch(err => console.error('[Main] Audio engine restart failed:', err?.message || err));
        }, 1000);
        return true;
    }

    function startAudioEngine() {
        if (app.isQuitting) return Promise.resolve();
        if (audioEngineProcess && !audioEngineProcess.killed && audioEngineEndpoint.getStatus().state === 'ready') {
            console.log('[Main] Audio Engine process is already running.');
            return Promise.resolve();
        }
        // 预热和打开音乐窗口可能同时调用，共用同一次启动。
        if (audioEngineStartPromise) return audioEngineStartPromise;

        audioEngineStartPromise = (async () => {
            if (audioEngineStopPromise) await audioEngineStopPromise.catch(() => {});

            // Use the Rust audio server binary (moved to audio_engine directory)
            const binaryName = process.platform === 'win32' ? 'audio_server.exe' : 'audio_server';
            const platformDirectory = `${process.platform}-${process.arch}`;
            const audioRoot = app.isPackaged
                ? path.join(process.resourcesPath, 'app.asar.unpacked', 'audio_engine')
                : path.join(projectRoot, 'audio_engine');
            const platformBinaryPath = path.join(audioRoot, 'bin', platformDirectory, binaryName);
            const legacyBinaryPath = path.join(audioRoot, binaryName);
            const legacyMatchesPlatform = process.platform === 'win32' || (process.platform === 'linux' && process.arch === 'x64');
            const rustBinaryPath = fs.existsSync(platformBinaryPath)
                ? platformBinaryPath
                : legacyMatchesPlatform ? legacyBinaryPath : platformBinaryPath;
            console.log(`[Main] Starting Rust Audio Engine from: ${rustBinaryPath}`);

            // Check if the binary exists
            if (!fs.existsSync(rustBinaryPath)) {
                const errorMsg = `Rust audio engine binary not found at: ${rustBinaryPath}. Please run 'cargo build --release' in rust_audio_engine directory.`;
                console.error(`[Main] ${errorMsg}`);
                audioEngineEndpoint.markFailed(`找不到音频引擎程序：${rustBinaryPath}`);
                throw new Error(errorMsg);
            }

            audioEngineStopPromise = null;
            isAudioEngineStopping = false;

            // 上次 VCPChat 被强行结束时留下的引擎：确认是它以后先结束掉，免得一直占内存、端口，还可能在出声。
            const enginePidFile = path.join(appDataRoot, 'audio-engine.pid.json');
            if (!audioEngineOrphanChecked) {
                audioEngineOrphanChecked = true;
                await audioEngineOrphan.reapOrphan(enginePidFile, { binaryPath: rustBinaryPath }).catch((error) => {
                    console.warn('[Main] Leftover audio engine check failed:', error?.message || error);
                });
            }

            if (app.isQuitting) return;
            const { port } = await launchAudioEngine({
                binaryPath: rustBinaryPath,
                spawnProcess: spawn,
                onStdout: (text) => console.log(`[AudioEngine STDOUT]: ${text.trim()}`),
                onProcess: (child, attemptPort) => {
                    audioEngineProcess = child;
                    if (child.pid) audioEngineOrphan.writeRecord(enginePidFile, { pid: child.pid, ownerPid: process.pid, binary: rustBinaryPath, at: Date.now() });
                    child.stderr.on('data', (data) => {
                        const logLine = data.toString().trim();
                        if (logLine && !logLine.includes('GET /state HTTP/1.1')) {
                            const logMethod = isAudioEngineStopping ? console.warn : console.error;
                            logMethod(`[AudioEngine STDERR]: ${logLine}`);
                        }
                    });
                    child.on('close', (code, signal) => {
                        console.log(`[Main] Audio Engine process on port ${attemptPort} exited with code ${code}`);
                        audioEngineOrphan.clearRecord(enginePidFile, child.pid);
                        if (audioEngineProcess !== child) return;
                        const wasReady = audioEngineEndpoint.getStatus().state === 'ready';
                        const wasStopping = isAudioEngineStopping;
                        audioEngineProcess = null;
                        audioEngineStopPromise = null;
                        isAudioEngineStopping = false;
                        if (wasStopping) {
                            audioEngineEndpoint.markStopped();
                        } else if (wasReady) {
                            const restarting = scheduleAudioEngineRestart();
                            audioEngineEndpoint.markFailed(restarting
                                ? `音频引擎意外退出（${describeAudioEngineExit(code, signal)}），正在重新启动…`
                                : `音频引擎意外退出（${describeAudioEngineExit(code, signal)}），重新打开音乐窗口会再启动一次。`);
                        }
                    });
                    child.on('error', (err) => {
                        console.error('[Main] Failed to start Audio Engine process.', err);
                    });
                },
            });
            console.log(`[Main] Rust Audio Engine is ready on port ${port}.`);
        })().finally(() => {
            audioEngineStartPromise = null;
        });

        return audioEngineStartPromise;
    }

    async function stopAudioEngine() {
        if (audioEngineRestartTimer) {
            clearTimeout(audioEngineRestartTimer);
            audioEngineRestartTimer = null;
        }
        if (!audioEngineProcess || audioEngineProcess.killed) {
            return;
        }

        if (audioEngineStopPromise) {
            return audioEngineStopPromise;
        }

        console.log('[Main] Stopping Rust Audio Engine...');
        isAudioEngineStopping = true;
        const processRef = audioEngineProcess;
        const exitPromise = new Promise((resolve) => {
            processRef.once('close', () => resolve());
        });

        audioEngineStopPromise = (async () => {
            try {
                const controller = new AbortController();
                const shutdownTimer = setTimeout(() => controller.abort(), 2000);
                try {
                    await fetch(`${audioEngineEndpoint.getBaseUrl()}/shutdown`, {
                        method: 'POST',
                        signal: controller.signal
                    });
                } catch (error) {
                    if (error.name !== 'AbortError') {
                        console.warn(`[Main] Audio Engine shutdown request failed: ${error.message}`);
                    }
                } finally {
                    clearTimeout(shutdownTimer);
                }

                await Promise.race([
                    exitPromise,
                    new Promise((resolve) => setTimeout(resolve, 2500))
                ]);

                if (audioEngineProcess === processRef && !processRef.killed) {
                    console.warn('[Main] Audio Engine did not exit after graceful shutdown request. Force killing process.');
                    processRef.kill();
                    await Promise.race([
                        exitPromise,
                        new Promise((resolve) => setTimeout(resolve, 2000))
                    ]);
                }
            } finally {
                if (audioEngineProcess !== processRef || processRef.killed) {
                    audioEngineStopPromise = null;
                }
            }
        })();

        return audioEngineStopPromise;
    }

    return { startAudioEngine, stopAudioEngine };
}

module.exports = { createAudioEngineSupervisor };
