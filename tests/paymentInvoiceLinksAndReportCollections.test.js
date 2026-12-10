import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentModel } from '../businessos/platform/billing/paymentModel.js';
import { formatRecordForTable } from '../businessos/platform/cloud/supabaseClient.js';
import { includePaymentActivitySessions } from '../businessos/platform/billing/billReportingUtils.js';

test('payment REST payload persists the normalized invoice_numbers array', () => {
  const record = formatRecordForTable('payments', {
    tenantId: 'tenant-test',
    payload: {
      id: 'PAY-TEST-1',
      tenantId: 'tenant-test',
      sessionId: 'session-test',
      invoiceNumber: 'INV-FOOD',
      invoiceNumbers: ['INV-FOOD', 'INV-BAR'],
      amount: 100,
      paymentMethod: 'UPI'
    }
  });
  assert.deepEqual(record.invoice_numbers, ['INV-FOOD', 'INV-BAR']);
});

test('payment_invoice_links REST payload maps the composite relationship columns', () => {
  const record = formatRecordForTable('payment_invoice_links', {
    tenantId: 'tenant-test',
    payload: {
      tenantId: 'tenant-test',
      paymentId: 'PAY-TEST-1',
      sessionId: 'session-test',
      invoiceNumber: 'INV-BAR'
    }
  });
  assert.deepEqual(record, {
    tenant_id: 'tenant-test',
    payment_id: 'PAY-TEST-1',
    session_id: 'session-test',
    invoice_number: 'INV-BAR'
  });
});

test('REST payment fallback writes one idempotent link request per invoice reference', async () => {
  const calls = [];
  const dg = {
    create: async (collection, record) => {
      calls.push({ collection, record });
      return record;
    }
  };
  const payment = {
    id: 'PAY-TEST-FALLBACK',
    paymentId: 'PAY-TEST-FALLBACK',
    tenantId: 'tenant-test',
    sessionId: 'session-test',
    invoiceNumber: 'INV-FOOD',
    invoiceNumbers: ['INV-FOOD', 'INV-BAR', 'INV-FOOD'],
    amount: 100,
    paymentMethod: 'UPI',
    receivedByName: 'Test Cashier',
    correlationId: 'CID-TEST-FALLBACK'
  };

  paymentModel._syncPaymentToCloud(dg, payment, payment.id, 'tenant-test', payment.correlationId, new Date().toISOString());
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const links = calls.filter(call => call.collection === 'payment_invoice_links');
  assert.equal(calls.filter(call => call.collection === 'payments').length, 1);
  assert.deepEqual(links.map(call => call.record.invoiceNumber), ['INV-FOOD', 'INV-BAR']);
  assert.ok(calls.some(call => call.collection === 'offline_journal'));
});

test('collection-period payment adds its prior-invoice session to the bill report exactly once', () => {
  const priorInvoice = { sessionId: 'session-prior', invoiceNumber: 'INV-PRIOR' };
  const groups = new Map();
  const invoicesBySession = new Map([['session-prior', [priorInvoice]]]);
  const sessionsById = new Map([['session-prior', { id: 'session-prior', tableNumber: 8 }]]);
  const periodPayments = [
    { sessionId: 'session-prior', amount: 250, receivedAt: '2026-12-09T07:00:00Z' },
    { sessionId: 'session-prior', amount: 50, receivedAt: '2026-12-09T08:00:00Z' }
  ];

  includePaymentActivitySessions(groups, periodPayments, invoicesBySession, sessionsById);
  includePaymentActivitySessions(groups, periodPayments, invoicesBySession, sessionsById);

  assert.equal(groups.size, 1);
  assert.deepEqual(groups.get('session-prior').invoices, [priorInvoice]);
  assert.equal(groups.get('session-prior').session.tableNumber, 8);
});

test('collection activity without a known invoice group does not invent a bill row', () => {
  const groups = new Map();
  includePaymentActivitySessions(
    groups,
    [{ sessionId: 'session-without-invoice', amount: 100 }],
    new Map(),
    new Map()
  );
  assert.equal(groups.size, 0);
});
