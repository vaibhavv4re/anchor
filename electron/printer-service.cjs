const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

const STATIONS = Object.freeze({
  counter: { label: 'Counter', port: 9100 },
  kitchen: { label: 'Kitchen', port: 9101 },
  bar: { label: 'Bar', port: 9102 }
});
const MAX_ITEMS = 80;

function defaultPrinterConfig() {
  return {
    version: 1,
    stations: Object.fromEntries(Object.entries(STATIONS).map(([id, station]) => [id, {
      enabled: true, transport: 'network-escpos', host: '127.0.0.1',
      port: station.port, paperWidth: 80, windowsPrinterName: ''
    }]))
  };
}

function validatePrinterConfig(input) {
  if (!input || typeof input !== 'object' || !input.stations || typeof input.stations !== 'object') throw new Error('Printer configuration must contain a stations object');
  const stations = {};
  for (const id of Object.keys(STATIONS)) {
    const value = input.stations[id];
    if (!value || typeof value !== 'object') throw new Error('Missing configuration for ' + id);
    const transport = value.transport;
    if (!['network-escpos', 'windows'].includes(transport)) throw new Error('Unsupported transport for ' + id);
    const port = Number(value.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid TCP port for ' + id);
    const host = typeof value.host === 'string' ? value.host.trim() : '';
    if (transport === 'network-escpos' && (!host || host.length > 253 || /[\s/]/.test(host))) throw new Error('Invalid printer host for ' + id);
    const windowsPrinterName = typeof value.windowsPrinterName === 'string' ? value.windowsPrinterName.trim() : '';
    if (transport === 'windows' && !windowsPrinterName) throw new Error('Windows printer name is required for ' + id);
    const paperWidth = Number(value.paperWidth);
    if (![58, 80].includes(paperWidth)) throw new Error('Paper width must be 58 or 80 mm for ' + id);
    stations[id] = { enabled: value.enabled !== false, transport, host: host || '127.0.0.1', port, paperWidth, windowsPrinterName: windowsPrinterName.slice(0, 256) };
  }
  return { version: 1, stations };
}

function loadPrinterConfig(userDataPath) {
  const filePath = path.join(userDataPath, 'printer-config.json');
  try {
    return validatePrinterConfig(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[Anchor printer] Could not load config; using defaults:', error.message);
    return defaultPrinterConfig();
  }
}

function savePrinterConfig(userDataPath, input) {
  const config = validatePrinterConfig(input);
  fs.mkdirSync(userDataPath, { recursive: true });
  const target = path.join(userDataPath, 'printer-config.json');
  const temporary = target + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, target);
  return config;
}

function cleanText(value, max) {
  return String(value ?? '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').replace(/\r?\n/g, ' ').slice(0, max);
}

function buildEscPosTicket(ticket, paperWidth = 80) {
  if (!ticket || typeof ticket !== 'object') throw new Error('Ticket data is required');
  if (![58, 80].includes(paperWidth)) throw new Error('Paper width must be 58 or 80 mm');
  const items = Array.isArray(ticket.items) ? ticket.items : [];
  if (items.length > MAX_ITEMS) throw new Error('Ticket contains too many items');
  const cols = paperWidth === 58 ? 32 : 48;
  const lines = [];
  const push = (value = '') => lines.push(cleanText(value, cols));
  if (Array.isArray(ticket.contentLines)) {
    if (ticket.contentLines.length > 400) throw new Error('Receipt contains too many lines');
    for (const entry of ticket.contentLines) {
      const isStructured = entry && typeof entry === 'object';
      const value = isStructured ? entry.text : entry;
      const align = isStructured && entry.align === 'center' ? 'center' : 'left';
      const raw = cleanText(value, 2000).trimEnd();
      if (!raw) { lines.push(''); continue; }
      const words = raw.split(/\\s+/);
      let current = '';
      const wrapped = [];
      for (const word of words) {
        if (!current) current = word;
        else if ((current + ' ' + word).length <= cols) current += ' ' + word;
        else { wrapped.push(current); current = word; }
        while (current.length > cols) {
          wrapped.push(current.slice(0, cols));
          current = current.slice(cols);
        }
      }
      if (current) wrapped.push(current);
      for (const row of wrapped) {
        lines.push(align === 'center' ? row.padStart(Math.floor((cols + row.length) / 2)).padEnd(cols) : row);
      }
    }
  } else {
    push(ticket.title || 'ANCHOR');
  push(ticket.orderNumber || 'ORDER');
  if (ticket.table) push('Table: ' + cleanText(ticket.table, 32));
  push('-'.repeat(cols));
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const quantity = Math.max(1, Math.min(999, Number(item.quantity) || 1));
    push(quantity + ' x ' + cleanText(item.name || 'Item', cols - 5));
    if (item.notes) push('  - ' + cleanText(item.notes, cols - 4));
  }
  push('-'.repeat(cols));
  if (ticket.total !== undefined && ticket.total !== null) push('TOTAL: ' + cleanText(ticket.total, 24));
  if (ticket.footer) push(ticket.footer);
  }
  const text = lines.join('\n') + '\n\n';
  return Buffer.concat([Buffer.from([0x1b, 0x40, 0x1b, 0x61, 0x00]), Buffer.from(text, 'utf8'), Buffer.from([0x1b, 0x64, 0x04, 0x1d, 0x56, 0x00])]);
}

function sendRaw(host, port, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve({ accepted: true, host, port, bytes: payload.length });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => socket.end(payload, () => finish(null)));
    socket.once('timeout', () => finish(new Error('Printer connection timed out after ' + timeoutMs + ' ms')));
    socket.once('error', (error) => finish(new Error('Printer connection failed: ' + error.message)));
    socket.connect({ host, port });
  });
}

async function testNetworkPrinter(config, stationId) {
  const station = config.stations[stationId];
  if (!station || !STATIONS[stationId]) throw new Error('Unknown printer station');
  if (!station.enabled) throw new Error(STATIONS[stationId].label + ' printer is disabled');
  if (station.transport !== 'network-escpos') throw new Error('Test connection is only available for network ESC/POS printers');
  return sendRaw(station.host, station.port, buildEscPosTicket({
    title: 'ANCHOR - ' + STATIONS[stationId].label.toUpperCase(),
    orderNumber: 'TEST ONLY - NOT A SALE', table: 'TEST',
    items: [{ quantity: 1, name: 'Printer connection test' }],
    footer: 'Network printer test successful'
  }, station.paperWidth));
}

async function printNetworkTicket(config, stationId, ticket) {
  const station = config.stations[stationId];
  if (!station || !STATIONS[stationId]) throw new Error('Unknown printer station');
  if (!station.enabled) throw new Error(STATIONS[stationId].label + ' printer is disabled');
  if (station.transport !== 'network-escpos') throw new Error('This station is not configured for network ESC/POS');
  return sendRaw(station.host, station.port, buildEscPosTicket(ticket, station.paperWidth));
}


function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[char]));
}

function buildWindowsTicketHtml(ticket, paperWidth = 80) {
  if (!ticket || typeof ticket !== 'object') throw new Error('Ticket data is required');
  if (![58, 80].includes(Number(paperWidth))) throw new Error('Paper width must be 58 or 80 mm');
  const type = String(ticket.ticketType || '').toUpperCase();
  if (!['KOT', 'BOT'].includes(type)) throw new Error('Windows production printing accepts KOT or BOT tickets only');
  const items = Array.isArray(ticket.items) ? ticket.items : [];
  if (items.length > MAX_ITEMS) throw new Error('Ticket contains too many items');
  const rows = items.map((item) => {
    if (!item || typeof item !== 'object') return '';
    const quantity = Math.max(1, Math.min(999, Number(item.quantity || item.qty) || 1));
    const name = escapeHtml(item.name || item.itemName || item.itemCode || 'Item');
    const notes = [item.notes, item.specialInstructions, item.instructions,
      Array.isArray(item.selectedModifiers) ? item.selectedModifiers.join(', ') : item.selectedModifiers]
      .filter(Boolean).map(escapeHtml).join(' · ');
    return '<li><div class="item"><b>' + quantity + ' ×</b> ' + name + '</div>' +
      (notes ? '<div class="note">' + notes + '</div>' : '') + '</li>';
  }).join('');
  const heading = type === 'KOT' ? 'KITCHEN ORDER TICKET' : 'BAR ORDER TICKET';
  const ticketId = escapeHtml(ticket.ticketId || ticket.id || ticket.orderNumber || '—');
  const orderNumber = escapeHtml(ticket.orderNumber || ticket.orderId || '—');
  const table = escapeHtml(ticket.tableCode || ticket.tableNumber || '—');
  const waiter = escapeHtml(ticket.waiterName || ticket.waiterId || '');
  const createdAt = escapeHtml(ticket.createdAt || new Date().toISOString());
  return '<!doctype html><html><head><meta charset="utf-8"><title>' + heading + '</title>' +
    '<style>@page{size:' + Number(paperWidth) + 'mm auto;margin:0}*{box-sizing:border-box}' +
    'html,body{margin:0;padding:0;background:#fff;color:#000;font-family:Arial,sans-serif}' +
    'body{width:' + Number(paperWidth) + 'mm;padding:3mm;font-size:11pt}' +
    'header{text-align:center;border-bottom:1px dashed #000;padding-bottom:2mm;margin-bottom:2mm}' +
    'h1{font-size:14pt;margin:0 0 2mm;font-weight:900}.type{font-size:18pt;font-weight:900;letter-spacing:1px}' +
    '.meta{font-size:9pt;margin:1mm 0}.table{font-size:17pt;font-weight:900;margin:2mm 0}' +
    'ul{list-style:none;margin:2mm 0;padding:0}li{padding:2mm 0;border-bottom:1px dashed #777;break-inside:avoid}' +
    '.item{font-size:12pt;font-weight:700;overflow-wrap:anywhere}.note{font-size:9pt;margin:1mm 0 0 4mm;overflow-wrap:anywhere}' +
    'footer{border-top:1px dashed #000;margin-top:2mm;padding-top:2mm;font-size:9pt}</style></head><body>' +
    '<header><div class="type">' + type + '</div><h1>' + heading + '</h1>' +
    '<div class="meta">Ticket: ' + ticketId + '</div><div class="meta">Order: ' + orderNumber + '</div>' +
    '<div class="table">TABLE ' + table + '</div></header>' +
    '<div class="meta">Created: ' + createdAt + '</div>' + (waiter ? '<div class="meta">Waiter: ' + waiter + '</div>' : '') +
    '<ul>' + (rows || '<li>No items</li>') + '</ul>' +
    (ticket.notes ? '<footer>' + escapeHtml(ticket.notes) + '</footer>' : '') +
    '<script>window.addEventListener("load",()=>document.documentElement.dataset.ready="true");</script>' +
    '</body></html>';
}

function getProductionPrintJobKey(stationId, ticket) {
  const identity = ticket && (ticket.orderNumber || ticket.orderId || ticket.ticketId || ticket.id);
  if (!identity) throw new Error('Production ticket must include an order or ticket identifier');
  const type = String(ticket.ticketType || '').toUpperCase();
  const expected = stationId === 'kitchen' ? 'KOT' : 'BOT';
  if (type !== expected) throw new Error('Ticket type does not match the requested production station');
  return stationId + ':' + type + ':' + String(identity).slice(0, 160);
}

function loadPrintLedger(userDataPath) {
  const filePath = path.join(userDataPath, 'production-print-ledger.json');
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (value && value.version === 1 && value.jobs && typeof value.jobs === 'object') return value;
  } catch (_) {}
  return { version: 1, jobs: {} };
}

function savePrintLedger(userDataPath, ledger) {
  fs.mkdirSync(userDataPath, { recursive: true });
  const target = path.join(userDataPath, 'production-print-ledger.json');
  const temporary = target + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(ledger, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporary, target);
}

async function printProductionTicket(config, stationId, ticket, options = {}) {
  const station = config && config.stations && config.stations[stationId];
  if (!station || !STATIONS[stationId] || !['kitchen', 'bar'].includes(stationId)) throw new Error('Unknown production printer station');
  if (!station.enabled) throw new Error(STATIONS[stationId].label + ' printer is disabled');
  const jobKey = getProductionPrintJobKey(stationId, ticket);
  const userDataPath = options.userDataPath;
  if (!userDataPath) throw new Error('A desktop user-data path is required for print deduplication');
  const ledger = loadPrintLedger(userDataPath);
  const previous = ledger.jobs[jobKey];
  const now = Date.now();
  if (previous && previous.status === 'printed') {
    return { accepted: true, duplicate: true, stationId, transport: station.transport, jobKey };
  }
  if (previous && previous.status === 'printing' && now - Number(previous.updatedAt || 0) < 120000) {
    return { accepted: true, duplicate: true, inProgress: true, stationId, transport: station.transport, jobKey };
  }

  ledger.jobs[jobKey] = { status: 'printing', updatedAt: now };
  const keys = Object.keys(ledger.jobs);
  if (keys.length > 5000) {
    keys.sort((a, b) => Number(ledger.jobs[a].updatedAt || 0) - Number(ledger.jobs[b].updatedAt || 0));
    for (const key of keys.slice(0, keys.length - 5000)) delete ledger.jobs[key];
  }
  savePrintLedger(userDataPath, ledger);

  try {
    let result;
    if (station.transport === 'network-escpos') {
      result = await sendRaw(station.host, station.port, buildEscPosTicket(ticket, station.paperWidth));
    } else if (station.transport === 'windows') {
      if (typeof options.printWindowsTicket !== 'function') throw new Error('Windows printer transport is unavailable');
      result = await options.printWindowsTicket({
        printerName: station.windowsPrinterName,
        paperWidth: station.paperWidth,
        html: buildWindowsTicketHtml(ticket, station.paperWidth)
      });
    } else {
      throw new Error('Unsupported production printer transport');
    }
    ledger.jobs[jobKey] = { status: 'printed', updatedAt: Date.now() };
    savePrintLedger(userDataPath, ledger);
    return { ...result, accepted: result && result.accepted !== false, duplicate: false, stationId, transport: station.transport, jobKey };
  } catch (error) {
    ledger.jobs[jobKey] = { status: 'failed', updatedAt: Date.now(), error: String(error && error.message || error).slice(0, 500) };
    savePrintLedger(userDataPath, ledger);
    throw error;
  }
}

async function printWindowsTestTicket(config, stationId, printWindowsTicket) {
  const station = config && config.stations && config.stations[stationId];
  if (!station || !STATIONS[stationId]) throw new Error('Unknown printer station');
  if (!station.enabled) throw new Error(STATIONS[stationId].label + ' printer is disabled');
  if (station.transport !== 'windows') throw new Error('This station is not configured for a Windows printer');
  if (!['kitchen', 'bar'].includes(stationId)) throw new Error('Windows test tickets are currently supported for Kitchen and Bar stations');
  if (typeof printWindowsTicket !== 'function') throw new Error('Windows printer transport is unavailable');
  const type = stationId === 'kitchen' ? 'KOT' : 'BOT';
  return printWindowsTicket({
    printerName: station.windowsPrinterName,
    paperWidth: station.paperWidth,
    html: buildWindowsTicketHtml({
      ticketType: type,
      ticketId: 'TEST-ONLY',
      orderNumber: 'TEST - NOT A SALE',
      tableCode: 'TEST',
      createdAt: new Date().toISOString(),
      items: [{ quantity: 1, name: 'Printer connection test', notes: 'No sale or inventory impact' }],
      notes: 'Windows printer test successful'
    }, station.paperWidth)
  });
}

module.exports = { STATIONS, defaultPrinterConfig, validatePrinterConfig, loadPrinterConfig, savePrinterConfig, buildEscPosTicket, sendRaw, testNetworkPrinter, printNetworkTicket, buildWindowsTicketHtml, getProductionPrintJobKey, printProductionTicket, printWindowsTestTicket };
