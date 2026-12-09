'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const methods = ['search', 'save', 'list', 'createFolder', 'move', 'download', 'read', 'pdfBytes', 'keyStatus', 'setKey', 'listDiscussion', 'openPaperFolder', 'parsePdf', 'readEdition', 'readingImage', 'translateBlock', 'parseTex', 'translateTex', 'listCorrections', 'proposeCorrection', 'decideCorrection', 'taskSettings', 'setTaskSettings', 'startComparison', 'getTask', 'radarState', 'saveSubscription', 'removeSubscription', 'scanRadar', 'stopRadar', 'startRadarReview', 'stopRadarReview', 'saveRadarCandidate', 'dismissRadarCandidate'];
methods.push('buildIndex', 'semanticSearch', 'suggestIndexTags', 'withdraw', 'translationView', 'updateLocalTags');
contextBridge.exposeInMainWorld('scholar', {
    ...Object.fromEntries(methods.map(method => [method, request => ipcRenderer.invoke('scholar:request', method, request)])),
    mineruKeyStatus: () => ipcRenderer.invoke('scholar:request', 'mineruKeyStatus'),
    translationSettings: () => ipcRenderer.invoke('scholar:request', 'translationSettings'),
    setTranslationQuality: quality => ipcRenderer.invoke('scholar:request', 'setTranslationQuality', quality),
    setMineruKey: value => ipcRenderer.invoke('scholar:request', 'setMineruKey', value),
    importPdf: () => ipcRenderer.invoke('scholar:request', 'importPdf'),
    isMac: process.platform === 'darwin',
    onLocalTagsChanged: callback => {
        ipcRenderer.on('scholar:local-tags-changed', (_event, rows) => callback(rows));
    },
    onThemeStylesheetUpdated: callback => {
        ipcRenderer.on('theme-stylesheet-updated', (_event, revision) => callback(revision));
    }
});
