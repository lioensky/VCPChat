'use strict';

// 剪贴板、图片/文本查看器、外部链接、本地文件读取、拖拽文件真实路径、Python 执行。
// 主进程：modules/ipc/fileDialogHandlers.js、modules/ipc/windowHandlers.js（image-viewer:*）、modules/ipc/textViewerPython.js（execute-python-code）
const { invoke, send, on, custom } = require('../core/define');

module.exports = {
    handlers: ['modules/ipc/fileDialogHandlers.js', 'modules/ipc/windowHandlers.js', 'main.js'],
    roles: ['chat', 'utility'],
    api: {
        // 主进程返回 { success, data, extension }；页面只拿到 { data, extension } 或 null
        readImageFromClipboard: invoke('read-image-from-clipboard-main')
            .mapResult((result) => (result && result.success ? { data: result.data, extension: result.extension } : null)),
        // 主进程返回 { success, text }；页面只拿到字符串，失败时为 ''
        readTextFromClipboard: invoke('read-text-from-clipboard-main')
            .mapResult((result) => (result && result.success ? result.text : '')),

        showImageContextMenu: send('show-image-context-menu', 'imageUrl'),
        openImageViewer: send('open-image-viewer', 'data'),
        openImageInNewWindow: send('open-image-in-new-window', 'imageUrl', 'imageTitle'),
        // 大体积图片 payload 经主进程内存缓存中转，避免把 dataURL 塞进窗口 URL
        registerImageViewerPayload: invoke('image-viewer:register-payload', 'payload').roles('utility'),
        consumeImageViewerPayload: invoke('image-viewer:consume-payload', 'token').roles('utility'),
        setImageViewerOcrOpen: invoke('image-viewer:set-ocr-open', 'open').roles('utility'),
        copyGifToClipboard: invoke('image-viewer:copy-gif', 'gifBytes').roles('utility'),
        openTextInNewWindow: invoke('display-text-content-in-viewer', 'textContent', 'windowTitle', 'theme', 'assistantSegments'),
        openCanvasHtmlPreview: invoke('display-text-content-in-viewer',
            (text, title, theme) => [text, title, theme, null, 'canvas-html']).roles('utility'),
        openMessageInReader: invoke('text-viewer:open-message', 'request').roles('chat'),
        navigateFloor: invoke('text-viewer:navigate-floor', 'request').roles('utility'),
        getTextViewerToolRecords: invoke('text-viewer:get-tool-records', 'request').roles('utility'),
        consumeTextViewerPayload: invoke('text-viewer:consume-payload').roles('utility'),
        readDocumentAnimationLibrary: custom('query', null, () => {
            const cache = new Map();
            const names = { anime: ['anime.min.js'], pixi: ['pixi.min.js', 'pixi-unsafe-eval.min.js'], three: ['three.min.js'] };
            return name => {
                if (!Object.hasOwn(names, name)) return '';
                if (!cache.has(name)) {
                    const fs = require('node:fs');
                    const path = require('node:path');
                    cache.set(name, names[name].map(file => fs.readFileSync(path.join(__dirname, '../../vendor', file), 'utf8')).join('\n;\n'));
                }
                return cache.get(name);
            };
        }).roles('utility', 'desktop'),

        sendOpenExternalLink: send('open-external-link', 'url').roles('chat', 'utility', 'desktop'),

        getTextContent: invoke('get-text-content', 'filePath', 'fileType'),
        readLiveReference: invoke('read-live-reference', 'attachmentData').roles('chat', 'utility'),
        getFileAsBase64: invoke('get-file-as-base64', 'filePath').roles('chat'),
        openPythonAttachmentInTextEditor: invoke('open-python-attachment-in-text-editor', 'fileUrl').roles('chat'),
        queryAttachmentReferences: invoke('query-attachment-references', 'payload').roles('chat', 'utility'),
        openAttachmentForEdit: invoke('open-attachment-for-edit', 'payload').roles('chat'),
        commitImageViewerAttachmentEdit: invoke('commit-image-viewer-attachment-edit', 'payload').roles('utility', 'chat'),
        onAttachmentEditCommitted: on('attachment-edit-committed').roles('chat'),
        executePythonCode: invoke('execute-python-code', 'code').roles('utility'),

        // 同步返回拖拽 File 对应的本地路径；非本地文件（如浏览器拖入的数据）返回 ''。不经过 IPC。
        getPathForFile: custom('query', null, ({ webUtils }) => (file) => {
            try {
                return webUtils?.getPathForFile?.(file) || '';
            } catch {
                return '';
            }
        }).roles('chat', 'utility'),
    },
};