'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, cb) {
  const fn = (_event, data) => cb(data);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

contextBridge.exposeInMainWorld('api', {
  getEnv: () => ipcRenderer.invoke('env:get'),
  listPorts: () => ipcRenderer.invoke('ports:list'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  discoverIpe: (settingPath) => ipcRenderer.invoke('ipe:discover', settingPath),
  testIpe: (ipePath) => ipcRenderer.invoke('ipe:test', ipePath),
  pickHex: () => ipcRenderer.invoke('dialog:hex'),
  pickIpe: () => ipcRenderer.invoke('dialog:ipe'),
  analyzeHex: (hexPath) => ipcRenderer.invoke('hex:analyze', hexPath),
  flashSnap: (opts) => ipcRenderer.invoke('flash:snap', opts),
  flashSerial: (opts) => ipcRenderer.invoke('flash:serial', opts),
  cancelFlash: () => ipcRenderer.invoke('flash:cancel'),
  openExternal: (url) => ipcRenderer.invoke('open:external', url),
  onLog: (cb) => subscribe('flash:log', cb),
  onProgress: (cb) => subscribe('flash:progress', cb),
  onDone: (cb) => subscribe('flash:done', cb),
});
