const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { defaultPrinterConfig, validatePrinterConfig, buildEscPosTicket, printNetworkTicket } = require('../electron/printer-service.cjs');

test('default configuration provides separate network endpoints for all stations', () => {
  const config = defaultPrinterConfig();
  assert.equal(config.stations.counter.port, 9100);
  assert.equal(config.stations.kitchen.port, 9101);
  assert.equal(config.stations.bar.port, 9102);
  assert.equal(config.stations.bar.transport, 'network-escpos');
});

test('configuration rejects invalid ports and missing Windows printer names', () => {
  const config = defaultPrinterConfig();
  config.stations.counter.port = 70000;
  assert.throws(() => validatePrinterConfig(config), /Invalid TCP port/);
  const windowsConfig = defaultPrinterConfig();
  windowsConfig.stations.counter.transport = 'windows';
  assert.throws(() => validatePrinterConfig(windowsConfig), /Windows printer name is required/);
});

test('ticket formatter emits ESC/POS framing and actual newline characters', () => {
  const data = buildEscPosTicket({
    title: 'ANCHOR KITCHEN', orderNumber: 'KOT-101', table: 'T-04',
    items: [{ quantity: 2, name: 'Paneer Tikka', notes: 'Medium spice' }]
  }, 80);
  const output = data.toString('utf8');
  assert.equal(data[0], 0x1b);
  assert.match(output, /ANCHOR KITCHEN\nKOT-101\nTable: T-04/);
  assert.match(output, /2 x Paneer Tikka\n  - Medium spice/);
  assert.equal(data[data.length - 1], 0x00);
});


test('receipt formatter prints supplied customer and hotel copy lines', () => {
  const data = buildEscPosTicket({
    ticketType: 'CUSTOMER_COPY',
    contentLines: [
      'ANCHOR BISTRO',
      'CUSTOMER COPY',
      'Invoice: INV-101',
      '2 x Paneer Tikka',
      'GRAND TOTAL: Rs 850.00'
    ]
  }, 80);
  const output = data.toString('utf8');
  assert.match(output, /ANCHOR BISTRO\nCUSTOMER COPY\nInvoice: INV-101/);
  assert.match(output, /2 x Paneer Tikka/);
  assert.match(output, /GRAND TOTAL: Rs 850.00/);
});

test('counter receipt wraps long lines to the configured paper width and centers marked headings', () => {
  const data = buildEscPosTicket({
    contentLines: [
      { text: 'ANCHOR HARBOUR BAR & KITCHEN', align: 'center' },
      'Shop 4 and 5, Ocean Heights, Carter Road, Bandra West, Mumbai 400050',
      'GRAND TOTAL'
    ]
  }, 58);
  const output = data.toString('utf8').slice(5).split('\n');
  assert.equal(output[0].trim(), 'ANCHOR HARBOUR BAR & KITCHEN');
  assert.ok(output[0].startsWith(' '), 'centered heading should have left padding');
  assert.ok(output[1].length <= 32);
  assert.ok(output[2].length <= 32);
  assert.ok(output[3].length <= 32);
});

test('production ticket transport sends KOT payload to the configured kitchen endpoint', async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const received = new Promise((resolve, reject) => {
    server.once('connection', (socket) => {
      const chunks = [];
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('end', () => resolve(Buffer.concat(chunks)));
      socket.on('error', reject);
    });
  });

  try {
    const config = defaultPrinterConfig();
    config.stations.kitchen.host = '127.0.0.1';
    config.stations.kitchen.port = port;
    const result = await printNetworkTicket(config, 'kitchen', {
      ticketType: 'KOT',
      title: 'ANCHOR KITCHEN ORDER',
      orderNumber: 'TEST-KOT-1',
      table: 'T-04',
      items: [{ quantity: 2, name: 'Paneer Tikka', notes: 'No onion | Extra spicy' }]
    });
    const output = await received;
    const text = output.toString('utf8');

    assert.equal(result.accepted, true);
    assert.match(text, /ANCHOR KITCHEN ORDER/);
    assert.match(text, /TEST-KOT-1/);
    assert.match(text, /Table: T-04/);
    assert.match(text, /2 x Paneer Tikka/);
    assert.match(text, /No onion \| Extra spicy/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('production ticket transport sends BOT payload to the configured bar endpoint', async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const received = new Promise((resolve, reject) => {
    server.once('connection', (socket) => {
      const chunks = [];
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('end', () => resolve(Buffer.concat(chunks)));
      socket.on('error', reject);
    });
  });

  try {
    const config = defaultPrinterConfig();
    config.stations.bar.host = '127.0.0.1';
    config.stations.bar.port = port;
    const result = await printNetworkTicket(config, 'bar', {
      ticketType: 'BOT',
      title: 'ANCHOR BAR ORDER',
      orderNumber: 'TEST-BOT-1',
      table: 'T-05',
      items: [{ quantity: 1, name: 'Fresh Lime Soda', notes: 'Sweet and salted' }]
    });
    const output = await received;
    const text = output.toString('utf8');

    assert.equal(result.accepted, true);
    assert.match(text, /ANCHOR BAR ORDER/);
    assert.match(text, /TEST-BOT-1/);
    assert.match(text, /Table: T-05/);
    assert.match(text, /1 x Fresh Lime Soda/);
    assert.match(text, /Sweet and salted/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});


test('Windows production ticket HTML is station-specific and escapes untrusted ticket text', () => {
  const { buildWindowsTicketHtml } = require('../electron/printer-service.cjs');
  const html = buildWindowsTicketHtml({
    ticketType: 'KOT',
    ticketId: 'KOT-TEST-1',
    orderNumber: 'TEST-101',
    tableCode: 'T-04',
    items: [{ quantity: 2, name: '<script>bad()</script>', notes: 'No onion & extra spicy' }]
  }, 80);
  assert.match(html, /KITCHEN ORDER TICKET/);
  assert.match(html, /80mm auto/);
  assert.match(html, /&lt;script&gt;bad\\(\\)&lt;\\/script&gt;/);
  assert.match(html, /No onion &amp; extra spicy/);
  assert.doesNotMatch(html, /<script>bad/);
  assert.throws(() => buildWindowsTicketHtml({ ticketType: 'INVOICE', items: [] }, 80), /KOT or BOT/);
});

test('Windows production transport submits to the selected Windows queue and suppresses duplicate jobs', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { printProductionTicket } = require('../electron/printer-service.cjs');
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-printer-ledger-'));
  const config = defaultPrinterConfig();
  config.stations.kitchen.transport = 'windows';
  config.stations.kitchen.windowsPrinterName = 'Kitchen Thermal';
  const calls = [];
  const ticket = {
    ticketType: 'KOT',
    ticketId: 'KOT-TEST-2',
    orderNumber: 'ORDER-202',
    tableCode: 'T-09',
    createdAt: new Date().toISOString(),
    items: [{ quantity: 1, name: 'Test Dish' }]
  };
  const printWindowsTicket = async (payload) => {
    calls.push(payload);
    return { accepted: true, printerName: payload.printerName };
  };

  try {
    const first = await printProductionTicket(config, 'kitchen', ticket, { userDataPath, printWindowsTicket });
    const second = await printProductionTicket(config, 'kitchen', ticket, { userDataPath, printWindowsTicket });
    assert.equal(first.accepted, true);
    assert.equal(first.duplicate, false);
    assert.equal(first.printerName, 'Kitchen Thermal');
    assert.equal(second.accepted, true);
    assert.equal(second.duplicate, true);
    assert.equal(calls.length, 1);
    assert.match(calls[0].html, /Test Dish/);
  } finally {
    fs.rmSync(userDataPath, { recursive: true, force: true });
  }
});

test('KOT and BOT print jobs use separate station-specific idempotency keys', () => {
  const { getProductionPrintJobKey } = require('../electron/printer-service.cjs');
  const kot = { ticketType: 'KOT', orderNumber: 'ORDER-303' };
  const bot = { ticketType: 'BOT', orderNumber: 'ORDER-303' };
  assert.notEqual(getProductionPrintJobKey('kitchen', kot), getProductionPrintJobKey('bar', bot));
});
