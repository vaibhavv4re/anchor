const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('anchorDesktop', Object.freeze({
  getInfo: () => ipcRenderer.invoke('anchor:app-info'),
  getPrinters: () => ipcRenderer.invoke('anchor:list-printers'),
  printCurrentPage: (options) => ipcRenderer.invoke('anchor:print-current-page', options),
  getPrinterConfig: () => ipcRenderer.invoke('anchor:printer-config:get'),
  savePrinterConfig: (config) => ipcRenderer.invoke('anchor:printer-config:save', config),
  testPrinter: (stationId) => ipcRenderer.invoke('anchor:printer:test', stationId),
  printNetworkTicket: (stationId, ticket) => ipcRenderer.invoke('anchor:printer:print-ticket', { stationId, ticket })
}));
