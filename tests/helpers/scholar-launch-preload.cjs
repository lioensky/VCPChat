'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('openScholar', () => ipcRenderer.send('open-scholar'));
