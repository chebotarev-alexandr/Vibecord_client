const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  getSources: () => ipcRenderer.invoke('screen:getSources'),
  setScreenSource: (id) => ipcRenderer.invoke('screen:setSource', id),
  platform: () => ipcRenderer.invoke('app:platform'),
  setStreaming: (on) => ipcRenderer.invoke('app:streaming', !!on),
  version: () => ipcRenderer.invoke('app:version'),
  updater: {
    onState: (cb) => ipcRenderer.on('updater:state', (_ev, s) => cb(s)),
    check: () => ipcRenderer.invoke('updater:check'),
    install: () => ipcRenderer.invoke('updater:install'),
    state: () => ipcRenderer.invoke('updater:state'),
  },
});
