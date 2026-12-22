/**
 * 渲染进程与主进程之间唯一的桥。只用 contextBridge 暴露固定几个能力，
 * **不开 nodeIntegration** —— 界面是纯静态 HTML，不需要任何 Node 能力。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bridge', {
  minimize: () => ipcRenderer.invoke('win:minimize'),
  close: () => ipcRenderer.invoke('win:close'),
  openPath: (target) => ipcRenderer.invoke('shell:open', String(target)),
  controlPort: () => ipcRenderer.invoke('control:port'),
});
