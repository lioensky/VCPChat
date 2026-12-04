'use strict';

// 消息图片（应用功能模块，见 feature.json 和 docs/app-features.md）的主进程入口。
// 主窗口静态收集目标消息的 HTML 与当前生效样式（renderer/index.js），这里通过原生离屏窗口光栅化并拼接为 PNG，复制到剪贴板或存成文件。
// 删掉整个 modules/messageImage 目录，或在插件管理器里停用，Chat 照常运行。

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ClipboardItem, clipboard, dialog, ipcMain, nativeImage, session } = require('electron');
const { createApplicationSenderGuard } = require('../ipc/applicationSender');
const { createCaptureSession } = require('./captureSession');
const { MAX_PIXELS } = require('./stitch');
const { createCaptureEngine } = require('./captureEngine');

// Inspect dimensions before allocating any decoded bitmaps.
function pngInfo(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 33 || bytes.length > 340_000_000) throw new Error('Invalid PNG size.');
    const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (png.readBigUInt64BE(0) !== 0x89504e470d0a1a0an || png.toString('ascii', 12, 16) !== 'IHDR') throw new Error('Invalid PNG header.');
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    if (!width || !height || width * height > MAX_PIXELS) throw new Error('PNG exceeds the image limit.');
    return { png, width, height };
}

function stamp(date = new Date()) {
    const two = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

async function output(event, action, bytes) {
    try {
        const { png, width, height } = pngInfo(bytes);
        if (action === 'copy') {
            await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
            return { ok: true, width, height };
        }
        if (action !== 'save') throw new Error('未知图片操作。');
        const owner = BrowserWindow.fromWebContents(event.sender) || undefined;
        const { canceled, filePath } = await dialog.showSaveDialog(owner, {
            title: '保存为图片',
            defaultPath: path.join(app.getPath('pictures'), `对话 ${stamp()}.png`),
            filters: [{ name: 'PNG 图片', extensions: ['png'] }],
        });
        if (canceled || !filePath) return { ok: false, canceled: true };
        await fs.promises.writeFile(filePath, png);
        return { ok: true, filePath, width, height };
    } catch (error) {
        return { ok: false, error: error.message };
    }
}

function register({ projectRoot, appDataRoot, readSettings }) {
    const isChat = createApplicationSenderGuard({ projectRoot });
    const fromChat = (handler) => (event, ...args) => {
        if (!isChat(event)) throw new Error('This action is only available in the main chat.');
        return handler(event, ...args);
    };

    const hostFilePath = path.join(__dirname, 'captureHost.html');
    const capture = createCaptureSession({ session, projectRoot, appDataRoot, hostFilePath });
    const engine = createCaptureEngine({
        BrowserWindow, nativeImage, hostFilePath, captureSession: capture.session,
        prepare: async (signal) => {
            const settings = await Promise.resolve().then(() => readSettings?.()).catch(() => null);
            signal.throwIfAborted();
            capture.setSettings(settings);
        },
    });
    const onBeforeQuit = () => engine.dispose();
    app.once('before-quit', onBeforeQuit);

    ipcMain.handle('message-image:render', fromChat((_event, payload) => engine.render(payload)));
    ipcMain.handle('message-image:abort', fromChat((_event, requestId) => engine.abort(requestId)));
    ipcMain.handle('message-image:output', fromChat(output));

    return {
        dispose() {
            app.removeListener('before-quit', onBeforeQuit);
            ipcMain.removeHandler('message-image:render');
            ipcMain.removeHandler('message-image:abort');
            ipcMain.removeHandler('message-image:output');
            engine.dispose();
        },
    };
}

module.exports = { register };
