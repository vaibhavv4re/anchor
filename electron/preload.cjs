const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('anchorDesktop', Object.freeze({
  getInfo: () => ipcRenderer.invoke('anchor:app-info'),
  getPrinters: (roleId) => ipcRenderer.invoke('anchor:list-printers', roleId),
  printCurrentPage: (options) => ipcRenderer.invoke('anchor:print-current-page', options),
  getPrinterConfig: (roleId) => ipcRenderer.invoke('anchor:printer-config:get', roleId),
  savePrinterConfig: (config, roleId) => ipcRenderer.invoke('anchor:printer-config:save', config, roleId),
  testPrinter: (stationId, roleId) => ipcRenderer.invoke('anchor:printer:test', stationId, roleId),
  printNetworkTicket: (stationId, ticket, roleId) => ipcRenderer.invoke('anchor:printer:print-ticket', { stationId, ticket }, roleId)
}));
