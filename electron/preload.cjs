const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('anchorDesktop', Object.freeze({
  getInfo: () => ipcRenderer.invoke('anchor:app-info'),
  getPrinters: (roleId) => ipcRenderer.invoke('anchor:list-printers', roleId),
  printCurrentPage: (options) => ipcRenderer.invoke('anchor:print-current-page', options),
  printStandardDialog: (options) =>
    ipcRenderer.invoke('anchor:print-standard-dialog', options),
  getPrinterConfig: (roleId) => ipcRenderer.invoke('anchor:printer-config:get', roleId),
  savePrinterConfig: (config, roleId) => ipcRenderer.invoke('anchor:printer-config:save', config, roleId),
  testPrinter: (stationId, roleId) => ipcRenderer.invoke('anchor:printer:test', stationId, roleId),
  printNetworkTicket: (stationId, ticket) => ipcRenderer.invoke('anchor:printer:print-ticket', { stationId, ticket }),
  printCounterBillCopies: (copies) => ipcRenderer.invoke('anchor:printer:print-counter-copies', copies)
}));
