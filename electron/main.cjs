const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { loadPrinterConfig, savePrinterConfig, testNetworkPrinter, printNetworkTicket, printProductionTicket, printWindowsTestTicket } = require('./printer-service.cjs');

const APP_ENTRY = path.join(__dirname, '..', 'index.html');
let mainWindow;
let updatePromptOpen = false;
let printerConfig;

function isTrustedAppFrame(frame) {
  try {
    return frame.url === pathToFileURL(APP_ENTRY).href;
  } catch {
    return false;
  }
}

function assertTrustedSender(event) {
  if (event.sender !== mainWindow?.webContents || !isTrustedAppFrame(event.senderFrame)) {
    throw new Error('Untrusted renderer');
  }
}

function assertPrinterRole(event, roleId) {
  assertTrustedSender(event);
  const canonical = String(roleId || '').toLowerCase();
  if (!['role-admin', 'role-owner', 'role-manager'].includes(canonical)) throw new Error('Printer settings require Admin, Owner or Manager access');
}


async function printHtmlToWindowsPrinter({ printerName, html, paperWidth }) {
  if (process.platform !== 'win32') throw new Error('Windows printer transport is only available on Windows');
  const targetName = String(printerName || '').trim();
  if (!targetName || targetName.length > 256) throw new Error('A valid Windows printer name is required');
  if (typeof html !== 'string' || html.length > 250000) throw new Error('Invalid Windows print document');

  const availablePrinters = await mainWindow.webContents.getPrintersAsync();
  const selectedPrinter = availablePrinters.find((printer) =>
    String(printer.name || '').trim().toLowerCase() === targetName.toLowerCase()
  );
  if (!selectedPrinter) {
    const names = availablePrinters.map((printer) => printer.name).filter(Boolean);
    throw new Error('Configured Windows printer is not available: "' + targetName + '". Detected: ' + (names.join(', ') || 'none'));
  }

  const printWindow = new BrowserWindow({
    show: false,
    width: Number(paperWidth) === 58 ? 300 : 420,
    height: 1000,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  const withTimeout = (promise, label, timeoutMs = 15000) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' timed out after ' + timeoutMs + ' ms')), timeoutMs);
      })
    ]).finally(() => clearTimeout(timer));
  };

  try {
    // Attach lifecycle listeners BEFORE navigation. Waiting for isLoading() after
    // loadURL() can miss did-finish-load if the event fires between those steps.
    const documentReady = new Promise((resolve, reject) => {
      const contents = printWindow.webContents;
      const cleanup = () => {
        contents.removeListener('did-finish-load', onFinish);
        contents.removeListener('did-fail-load', onFail);
        contents.removeListener('render-process-gone', onRendererGone);
      };
      const onFinish = () => {
        cleanup();
        resolve();
      };
      const onFail = (_event, code, description, validatedURL, isMainFrame) => {
        if (isMainFrame === false) return;
        cleanup();
        reject(new Error('Print document load failed (' + code + '): ' + description + (validatedURL ? ' [' + validatedURL + ']' : '')));
      };
      const onRendererGone = (_event, details = {}) => {
        cleanup();
        reject(new Error('Print document renderer exited: ' + (details.reason || 'unknown reason') + (details.exitCode != null ? ' (exit ' + details.exitCode + ')' : '')));
      };
      contents.once('did-finish-load', onFinish);
      contents.on('did-fail-load', onFail);
      contents.once('render-process-gone', onRendererGone);
    });

    const navigation = printWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    navigation.catch(() => {});
    await withTimeout(Promise.all([navigation, documentReady]), 'Loading print document');
    console.info('[Anchor printer] Print document loaded:', selectedPrinter.name, 'paper:', paperWidth);

    const result = await withTimeout(new Promise((resolve, reject) => {
      printWindow.webContents.print({
        silent: true,
        printBackground: true,
        deviceName: selectedPrinter.name,
        margins: { marginType: 'none' }
      }, (success, failureReason) => {
        if (success) resolve({ accepted: true, printerName: selectedPrinter.name, paperWidth });
        else reject(new Error(failureReason || 'Windows printer rejected the ticket'));
      });
    }), 'Windows print submission');
    console.info('[Anchor printer] Windows print accepted:', selectedPrinter.name, 'paper:', paperWidth);
    return result;
  } catch (error) {
    console.error('[Anchor printer] Windows print failed:', targetName, error);
    throw error;
  } finally {
    if (!printWindow.isDestroyed()) printWindow.destroy();
  }
}

function registerIpc() {
  ipcMain.handle('anchor:app-info', (event) => {
    assertTrustedSender(event);
    return { name: app.getName(), version: app.getVersion(), platform: process.platform, desktop: true };
  });

  ipcMain.handle('anchor:list-printers', async (event, roleId) => {
    assertPrinterRole(event, roleId);
    return mainWindow.webContents.getPrintersAsync();
  });

  ipcMain.handle('anchor:printer-config:get', (event, roleId) => {
    assertPrinterRole(event, roleId);
    return printerConfig;
  });

  ipcMain.handle('anchor:printer-config:save', (event, input, roleId) => {
    assertPrinterRole(event, roleId);
    printerConfig = savePrinterConfig(app.getPath('userData'), input);
    return printerConfig;
  });

  ipcMain.handle('anchor:printer:test', async (event, stationId, roleId) => {
    assertPrinterRole(event, roleId);
    if (typeof stationId !== 'string' || stationId.length > 32) throw new Error('Invalid printer station');
    const station = printerConfig.stations[stationId];
    if (station && station.transport === 'windows') {
      return printWindowsTestTicket(printerConfig, stationId, printHtmlToWindowsPrinter);
    }
    return testNetworkPrinter(printerConfig, stationId);
  });

  ipcMain.handle('anchor:printer:print-ticket', async (event, payload = {}) => {
    // Printing is an operational action available to authenticated POS workflows,
    // not a printer-configuration action restricted to managers.
    assertTrustedSender(event);
    if (!payload || typeof payload !== 'object' || !['kitchen', 'bar'].includes(payload.stationId)) {
      throw new Error('Invalid production printer station');
    }
    const expectedType = payload.stationId === 'kitchen' ? 'KOT' : 'BOT';
    const ticket = payload.ticket;
    console.info('[Anchor printer IPC] ticket received', {
      stationId: payload.stationId,
      expectedType,
      ticketType: ticket && ticket.ticketType,
      ticketId: ticket && (ticket.ticketId || ticket.id),
      orderNumber: ticket && (ticket.orderNumber || ticket.orderId),
      destination: ticket && ticket.destination,
      createdAt: ticket && ticket.createdAt,
      itemCount: Array.isArray(ticket && ticket.items) ? ticket.items.length : 0,
      transport: printerConfig.stations[payload.stationId] && printerConfig.stations[payload.stationId].transport,
      enabled: printerConfig.stations[payload.stationId] && printerConfig.stations[payload.stationId].enabled
    });
    if (!ticket || typeof ticket !== 'object' || ticket.ticketType !== expectedType) {
      console.error('[Anchor printer IPC] ticket rejected: type mismatch', { stationId: payload.stationId, expectedType, actualType: ticket && ticket.ticketType });
      throw new Error('Ticket type does not match the requested production station');
    }
    try {
      const result = await printProductionTicket(printerConfig, payload.stationId, ticket, {
        userDataPath: app.getPath('userData'),
        printWindowsTicket: printHtmlToWindowsPrinter
      });
      console.info('[Anchor printer IPC] print service accepted ticket', {
        stationId: payload.stationId,
        ticketId: ticket.ticketId || ticket.id,
        accepted: result && result.accepted,
        duplicate: result && result.duplicate,
        inProgress: result && result.inProgress,
        transport: result && result.transport,
        printerName: result && result.printerName
      });
      return result;
    } catch (error) {
      console.error('[Anchor printer IPC] print service failed', {
        stationId: payload.stationId,
        ticketId: ticket.ticketId || ticket.id,
        message: error && error.message ? error.message : String(error)
      });
      throw error;
    }
  });

  ipcMain.handle('anchor:printer:print-counter-copies', async (event, copies = []) => {
    assertTrustedSender(event);
    if (!Array.isArray(copies) || copies.length < 1 || copies.length > 2) throw new Error('Counter printing accepts one retry copy or the customer/hotel pair');
    const expected = copies.length === 2 ? ['CUSTOMER_COPY', 'HOTEL_COPY'] : ['CUSTOMER_COPY', 'HOTEL_COPY'];
    for (let i = 0; i < copies.length; i++) {
      if (!copies[i] || typeof copies[i] !== 'object' || !expected.includes(copies[i].ticketType) ||
          (copies.length === 2 && copies[i].ticketType !== expected[i]) ||
          !Array.isArray(copies[i].contentLines) || copies[i].contentLines.length > 400) {
        throw new Error('Invalid counter bill copy payload');
      }
    }
    const results = [];
    for (const ticket of copies) {
      try {
        results.push(await printNetworkTicket(printerConfig, 'counter', ticket));
      } catch (error) {
        return {
          accepted: false,
          printedCopies: results.length,
          failedCopy: ticket.ticketType,
          error: error.message,
          results
        };
      }
    }
    return { accepted: true, printedCopies: results.length, results };
  });

    ipcMain.handle('anchor:print-standard-dialog', async (event, options = {}) => {
    assertTrustedSender(event);

    const title = typeof options.title === 'string'
      ? options.title.slice(0, 120)
      : 'Anchor document';

    return new Promise((resolve, reject) => {
      mainWindow.webContents.print({
        silent: false,
        printBackground: true
      }, (success, failureReason) => {
        if (success) {
          resolve({ accepted: true, mode: 'electron-dialog', title });
        } else {
          reject(new Error(failureReason || 'Standard print submission failed'));
        }
      });
    });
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

function configureAutoUpdates() {
  // Updates are intentionally limited to packaged Windows builds. Development
  // builds and the hosted web application never contact the desktop updater.
  if (!app.isPackaged || process.platform !== 'win32') return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowDowngrade = false;

  autoUpdater.on('checking-for-update', () => {
    console.info('[Anchor updater] Checking for desktop updates');
  });

  autoUpdater.on('update-available', (info) => {
    console.info('[Anchor updater] Update available:', info.version);
  });

  autoUpdater.on('update-not-available', (info) => {
    console.info('[Anchor updater] Desktop app is current:', info.version);
  });

  autoUpdater.on('download-progress', (progress) => {
    console.info('[Anchor updater] Download progress:', Math.round(progress.percent), '%');
  });

  autoUpdater.on('update-downloaded', async (info) => {
    if (updatePromptOpen || !mainWindow || mainWindow.isDestroyed()) return;
    updatePromptOpen = true;

    try {
      const choice = await dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Anchor update ready',
        message: `Anchor RestaurantOS ${info.version} has been downloaded.`,
        detail: 'Install the update and restart now? You can choose Later and continue working.',
        buttons: ['Restart and install', 'Later'],
        defaultId: 1,
        cancelId: 1,
        noLink: true
      });

      if (choice.response === 0) {
        autoUpdater.quitAndInstall(false, true);
      }
    } finally {
      updatePromptOpen = false;
    }
  });

  autoUpdater.on('error', (error) => {
    // Update failures must never prevent the POS from opening or operating.
    console.error('[Anchor updater] Update check/download failed:', error);
  });

  // Do not block startup or the POS UI while checking for an update.
  setTimeout(() => {
    if (!app.isQuitting) autoUpdater.checkForUpdates().catch((error) => {
      console.error('[Anchor updater] Could not check for updates:', error);
    });
  }, 8000);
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
    if (targetUrl !== pathToFileURL(APP_ENTRY).href) event.preventDefault();
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadFile(APP_ENTRY);
}

app.whenReady().then(() => {
  app.setAppUserModelId('com.anchor.restaurantos');
  printerConfig = loadPrinterConfig(app.getPath('userData'));
  registerIpc();
  createWindow();
  configureAutoUpdates();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
