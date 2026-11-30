const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');

const APP_ENTRY = path.join(__dirname, '..', 'index.html');
let mainWindow;

function isTrustedAppFrame(frame) {
  try {
    const framePath = path.resolve(decodeURIComponent(new URL(frame.url).pathname));
    return frame.url.startsWith('file://') && framePath === path.resolve(APP_ENTRY);
  } catch {
    return false;
  }
}

function assertTrustedSender(event) {
  if (event.sender !== mainWindow?.webContents || !isTrustedAppFrame(event.senderFrame)) {
    throw new Error('Untrusted renderer');
  }
}

function registerIpc() {
  ipcMain.handle('anchor:app-info', (event) => {
    assertTrustedSender(event);
    return { name: app.getName(), version: app.getVersion(), platform: process.platform, desktop: true };
  });

  ipcMain.handle('anchor:list-printers', async (event) => {
    assertTrustedSender(event);
    return mainWindow.webContents.getPrintersAsync();
  });

  ipcMain.handle('anchor:print-current-page', async (event, options = {}) => {
    assertTrustedSender(event);
    const printerName = typeof options.printerName === 'string' ? options.printerName.trim() : '';
    if (!printerName || printerName.length > 256) throw new Error('A valid Windows printer name is required');

    return new Promise((resolve, reject) => {
      mainWindow.webContents.print({
        silent: true,
        printBackground: true,
        deviceName: printerName
      }, (success, failureReason) => {
        if (success) resolve({ accepted: true, printerName });
        else reject(new Error(failureReason || 'Windows print submission failed'));
      });
    });
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440, height: 960, minWidth: 1024, minHeight: 700,
    show: false, backgroundColor: '#090f17', autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!targetUrl.startsWith('file://')) event.preventDefault();
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadFile(APP_ENTRY);
}

app.whenReady().then(() => {
  app.setAppUserModelId('com.anchor.restaurantos');
  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
