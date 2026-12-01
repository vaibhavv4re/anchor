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
