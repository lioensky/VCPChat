'use strict';
const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('topicLibrary', {
    isMac: process.platform === 'darwin',
    owners: () => ipcRenderer.invoke('topic-library:owners'),
    onThemeUpdated: callback => subscribe('theme-updated', callback),
    onThemeStylesheetUpdated: callback => subscribe('theme-stylesheet-updated', callback),
    onFontScaleUpdated: callback => subscribe('appearance-font-scale-updated', callback),
    query: request => ipcRenderer.invoke('topic-library:query', request),
    select: request => ipcRenderer.invoke('topic-library:select', request),
    moveArchive: request => ipcRenderer.invoke('topic-library:archive-move', request),
    startBatch: request => ipcRenderer.invoke('topic-library:batch-start', request),
    batchStatus: () => ipcRenderer.invoke('topic-library:batch-status'),
    classificationPreview: request => ipcRenderer.invoke('topic-library:classification-preview', request),
    startClassification: request => ipcRenderer.invoke('topic-library:classification-start', request),
    classificationStatus: () => ipcRenderer.invoke('topic-library:classification-status'),
    controlClassification: request => ipcRenderer.invoke('topic-library:classification-control', request),
    controlBatch: request => ipcRenderer.invoke('topic-library:batch-control', request),
    preview: scope => ipcRenderer.invoke('topic-library:preview', scope),
    categories: scope => ipcRenderer.invoke('topic-library:categories', scope),
    categoryDistribution: scope => ipcRenderer.invoke('topic-library:category-distribution', scope),
    changeCategory: request => ipcRenderer.invoke('topic-library:category-change', request),
    reorder: request => ipcRenderer.invoke('topic-library:reorder', request),
    migrationPreview: scope => ipcRenderer.invoke('topic-library:migration-preview', scope),
    migrationChange: request => ipcRenderer.invoke('topic-library:migration-change', request),
    onOwnerChanged: callback => subscribe('topic-library:owner-changed', callback),
    onSortChanged: callback => subscribe('topic-library:sort-changed', callback),
});
