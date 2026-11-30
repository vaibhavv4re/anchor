const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('anchorDesktop', Object.freeze({
  getInfo: () => ipcRenderer.invoke('anchor:app-info'),
  getPrinters: () => ipcRenderer.invoke('anchor:list-printers'),
  printCurrentPage: (options) => ipcRenderer.invoke('anchor:print-current-page', options)
}));
