'use strict';

const { spawn } = require('node:child_process');
const { isApplicationPageUrl } = require('./applicationSender');

function registerViewerPython({
    ipcMain, projectRoot, spawnProcess = spawn, maxBytes = 10 * 1024 * 1024, timeoutMs = 60000,
}) {
    const running = new Set();
    let disposed = false;
    const denied = { stdout: '', stderr: '仅支持在文本查看器中运行。' };

    ipcMain.handle('execute-python-code', (event, code) => {
        const sender = event.sender;
        const frame = event.senderFrame;
        const pages = ['modules/text-viewer.html'];
        if (disposed || typeof code !== 'string' || !sender || sender.isDestroyed() ||
            !frame || frame.detached || frame !== sender.mainFrame ||
            !isApplicationPageUrl(frame.url, pages, projectRoot) ||
            !isApplicationPageUrl(sender.getURL(), pages, projectRoot)) return denied;

        return new Promise(resolve => {
            let child;
            try {
                child = spawnProcess('python', ['-u'], {
                    env: { ...process.env, PYTHONIOENCODING: 'UTF-8' },
                });
            } catch {
                resolve({ stdout: '', stderr: '无法启动 Python，请检查安装和 PATH。' });
                return;
            }
            let settled = false;
            let total = 0;
            const stdout = [], stderr = [];
            const timer = setTimeout(() => stop('Python 执行超时。'), timeoutMs);
            const onDestroyed = () => stop('查看器已关闭。');
            function finish(reason) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                running.delete(stop);
                sender.removeListener('destroyed', onDestroyed);
                resolve({
                    stdout: Buffer.concat(stdout).toString('utf8'),
                    stderr: reason || Buffer.concat(stderr).toString('utf8'),
                });
            }
            function stop(reason) {
                if (settled) return;
                finish(reason);
                if (child.exitCode == null && !child.killed) child.kill('SIGKILL');
            }
            function collect(chunks, chunk) {
                if (settled) return;
                total += chunk.length;
                if (total > maxBytes) return stop('Python 输出超过限制，已停止。');
                chunks.push(chunk);
            }
            running.add(stop);
            sender.once('destroyed', onDestroyed);
            child.stdout.on('data', chunk => collect(stdout, chunk));
            child.stderr.on('data', chunk => collect(stderr, chunk));
            child.once('error', () => finish('无法启动 Python，请检查安装和 PATH。'));
            child.once('close', () => finish());
            child.stdin.on('error', error => {
                if (error.code !== 'EPIPE') stop('无法写入 Python 输入流。');
            });
            child.stdin.end(code);
        });
    });

    return {
        dispose() {
            disposed = true;
            for (const stop of running) stop('应用正在退出。');
        },
    };
}

module.exports = { registerViewerPython };