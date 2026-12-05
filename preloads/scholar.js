'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const methods = ['search', 'save', 'list', 'createFolder', 'move', 'download', 'read', 'pdfBytes', 'keyStatus', 'setKey', 'listDiscussion'];
contextBridge.exposeInMainWorld('scholar', {
    ...Object.fromEntries(methods.map(method => [method, request => ipcRenderer.invoke('scholar:request', method, request)])),
    importPdf: () => ipcRenderer.invoke('scholar:request', 'importPdf'),
    isMac: process.platform === 'darwin',
    onThemeStylesheetUpdated: callback => {
        ipcRenderer.on('theme-stylesheet-updated', (_event, revision) => callback(revision));
    }
});
