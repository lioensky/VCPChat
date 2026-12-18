'use strict';
const {contextBridge,ipcRenderer} = require('electron');
const channel = new URL(location.href).searchParams.get('channel');
if (/^loom-shield:\d+$/.test(channel)) contextBridge.exposeInMainWorld('shield', (op,data)=>ipcRenderer.invoke(channel,op,data));
