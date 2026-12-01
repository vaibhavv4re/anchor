const test = require('node:test');
const assert = require('node:assert/strict');
const {
  defaultPrinterConfig, validatePrinterConfig, buildEscPosTicket
} = require('../electron/printer-service.cjs');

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

test('ticket formatter emits ESC/POS framing and real line breaks', () => {
  const data = buildEscPosTicket({
    title: 'ANCHOR KITCHEN',
    orderNumber: 'KOT-101',
    table: 'T-04',
    items: [{ quantity: 2, name: 'Paneer Tikka', notes: 'Medium spice' }]
  }, 80);
  const output = data.toString('utf8');
  assert.equal(data[0], 0x1b);
  assert.match(output, /ANCHOR KITCHEN\\nKOT-101\\nTable: T-04/);
  assert.match(output, /2 x Paneer Tikka\\n  - Medium spice/);
  assert.equal(data[data.length - 1], 0x00);
});
