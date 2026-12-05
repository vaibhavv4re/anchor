const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(
  path.join(__dirname, '../restaurantos/frontend/shared/printing/desktopProductionAutoPrint.js'),
  'utf8'
);
const helperModule = import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

test('KDS auto-print accepts a newly created KOT only', async () => {
  const { isEligibleDesktopProductionTicket } = await helperModule;
  const openedAt = Date.now();
  assert.equal(isEligibleDesktopProductionTicket({
    id: 'KOT-1', ticketType: 'KOT', orderNumber: '101',
    createdAt: new Date(openedAt).toISOString(), status: 'QUEUED'
  }, 'kitchen', openedAt), true);
});

test('Bar auto-print accepts a newly created BOT and rejects a KOT', async () => {
  const { isEligibleDesktopProductionTicket } = await helperModule;
  const openedAt = Date.now();
  const base = { id: 'BOT-1', orderNumber: '102', createdAt: new Date(openedAt).toISOString(), status: 'QUEUED' };
  assert.equal(isEligibleDesktopProductionTicket({ ...base, ticketType: 'BOT' }, 'bar', openedAt), true);
  assert.equal(isEligibleDesktopProductionTicket({ ...base, ticketType: 'KOT' }, 'bar', openedAt), false);
});

test('auto-print ignores tickets already on the board before the station workspace opened', async () => {
  const { isEligibleDesktopProductionTicket } = await helperModule;
  const openedAt = Date.now();
  assert.equal(isEligibleDesktopProductionTicket({
    id: 'KOT-OLD', ticketType: 'KOT', orderNumber: '100',
    createdAt: new Date(openedAt - 30000).toISOString(), status: 'QUEUED'
  }, 'kitchen', openedAt), false);
});

test('auto-print ignores cancelled, unidentified and timestamp-less tickets', async () => {
  const { isEligibleDesktopProductionTicket } = await helperModule;
  const openedAt = Date.now();
  const base = { id: 'KOT-2', ticketType: 'KOT', orderNumber: '103', createdAt: new Date(openedAt).toISOString() };
  assert.equal(isEligibleDesktopProductionTicket({ ...base, status: 'CANCELLED' }, 'kitchen', openedAt), false);
  assert.equal(isEligibleDesktopProductionTicket({ ...base, id: undefined }, 'kitchen', openedAt), false);
  assert.equal(isEligibleDesktopProductionTicket({ ...base, createdAt: undefined }, 'kitchen', openedAt), false);
});


test('auto-print retries a transient IPC failure and records success', async () => {
  const { createDesktopProductionAutoPrinter } = await helperModule;
  const originalWindow = global.window;
  let calls = 0;
  global.window = {
    anchorDesktop: {
      printNetworkTicket: async () => {
        calls += 1;
        if (calls === 1) throw new Error('temporary printer failure');
        return { accepted: true };
      }
    }
  };
  try {
    const printer = createDesktopProductionAutoPrinter('kitchen', { retryDelaysMs: [0] });
    const ticket = {
      id: 'KOT-RETRY', ticketType: 'KOT', orderNumber: '104',
      createdAt: new Date().toISOString(), status: 'QUEUED'
    };
    printer.scan([ticket]);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(calls, 2);
    assert.deepEqual(printer.getStatus('KOT-RETRY'), { status: 'printed', attempts: 2 });
    printer.scan([ticket]);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(calls, 2, 'successful tickets must not print again on later scans');
    printer.dispose();
  } finally {
    if (originalWindow === undefined) delete global.window;
    else global.window = originalWindow;
  }
});

test('auto-print exposes a clear skip reason for a ticket missing required metadata', async () => {
  const { getDesktopProductionTicketEligibilityError } = await helperModule;
  assert.equal(
    getDesktopProductionTicketEligibilityError({ id: 'KOT-MISSING', destination: 'KITCHEN' }, 'kitchen', Date.now()),
    'Ticket type does not match station'
  );
});
