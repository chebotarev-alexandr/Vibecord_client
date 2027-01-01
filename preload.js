const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  getSources: () => ipcRenderer.invoke('screen:getSources'),
  setScreenSource: (id) => ipcRenderer.invoke('screen:setSource', id),
  platform: () => ipcRenderer.invoke('app:platform'),
});
