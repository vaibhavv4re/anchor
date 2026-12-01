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

module.exports = { STATIONS, defaultPrinterConfig, validatePrinterConfig, loadPrinterConfig, savePrinterConfig, buildEscPosTicket, sendRaw, testNetworkPrinter, printNetworkTicket };
