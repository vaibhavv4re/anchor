import test from 'node:test';
import assert from 'node:assert/strict';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';
import { invoiceCorrectionModel } from '../businessos/platform/billing/invoiceCorrectionModel.js';
import { paymentModel } from '../businessos/platform/billing/paymentModel.js';
import { taxConfigurationModel } from '../businessos/platform/accounting/taxConfigurationModel.js';
import { cashRegisterModel } from '../businessos/platform/retail/cashRegisterModel.js';
import { DataGateway } from '../businessos/platform/data/dataGateway.js';

const validInput = overrides => ({
  sessionId: 'session-correction-1',
  invoiceNumbers: ['INV/26-27/1001'],
  reason: 'Incorrect item price',
  originalGrandTotal: 231,
  correctedGrandTotal: 210,
  actualPaidAmount: 210,
  submittedBy: 'cashier-1',
  submittedByName: 'Test Cashier',
  tenantId: 'tenant-correction-test',
  operationId: 'correction-op-1',
  lineChanges: [{
    itemId: 'item-1', itemName: 'Pasta', quantity: 1,
    originalUnitPrice: 220, correctedUnitPrice: 200,
    originalLineTotal: 220, correctedLineTotal: 200,
    taxCategoryCode: 'GST5', fiscalClass: 'FOOD'
  }],
  ...overrides
});

test('correction is recorded immediately with reason and append-only audit; no review queue', () => {
  offlineStore.setCollection('invoice_corrections', []);
  const correction = invoiceCorrectionModel.submit(validInput());

  assert.equal(correction.status, 'RECORDED');
  assert.equal(correction.reviewStatus, undefined);
  assert.equal(correction.correctionDelta, 21);
  assert.equal(correction.settlementStatus, 'MATCHED');
  assert.equal(correction.audit.length, 1);
  assert.equal(correction.audit[0].action, 'CORRECTION_RECORDED');
  assert.equal(invoiceCorrectionModel.getForSession('session-correction-1', 'tenant-correction-test')[0].id, correction.id);
  assert.equal(invoiceCorrectionModel.getById(correction.id, 'tenant-correction-test').id, correction.id);
});

test('correction submission is idempotent and tenant-scoped', () => {
  offlineStore.setCollection('invoice_corrections', []);
  const input = validInput({
    sessionId: 'session-correction-2',
    invoiceNumbers: ['INV/26-27/1002'],
    originalGrandTotal: 220,
    correctedGrandTotal: 200,
    actualPaidAmount: 200,
    tenantId: 'tenant-a',
    operationId: 'same-operation',
    lineChanges: [{ itemName: 'Soup', quantity: 1, originalUnitPrice: 220, correctedUnitPrice: 200 }]
  });
  const first = invoiceCorrectionModel.submit(input);
  const retry = invoiceCorrectionModel.submit(input);
  assert.equal(retry.id, first.id);
  assert.equal(invoiceCorrectionModel.getById(first.id, 'tenant-b'), null);
});

test('correction settlement distinguishes matched, balance due and customer credit', () => {
  offlineStore.setCollection('invoice_corrections', []);
  const matched = invoiceCorrectionModel.submit(validInput({ operationId: 'matched' }));
  const due = invoiceCorrectionModel.submit(validInput({
    operationId: 'due', correctedGrandTotal: 220, actualPaidAmount: 200
  }));
  const credit = invoiceCorrectionModel.submit(validInput({
    operationId: 'credit', correctedGrandTotal: 200, actualPaidAmount: 210
  }));
  assert.equal(matched.settlementStatus, 'MATCHED');
  assert.equal(due.settlementStatus, 'BALANCE_DUE');
  assert.equal(due.balanceAfterCorrection, 20);
  assert.equal(credit.settlementStatus, 'CUSTOMER_CREDIT_DUE');
  assert.equal(credit.balanceAfterCorrection, -10);
});

test('invalid corrections are rejected before persistence', () => {
  offlineStore.setCollection('invoice_corrections', []);
  assert.throws(() => invoiceCorrectionModel.submit(validInput({ reason: '' })), /reason is required/);
  assert.throws(() => invoiceCorrectionModel.submit(validInput({
    lineChanges: [{ itemName: 'Soup', quantity: 0, originalUnitPrice: 220, correctedUnitPrice: 200 }]
  })), /positive quantity/);
  assert.equal(offlineStore.getCollection('invoice_corrections').length, 0);
});


test('payment correction appends reversal and actual collection without mutating original rows', () => {
  offlineStore.setCollection('payments', []);
  offlineStore.setCollection('cash_registers', []);
  offlineStore.setCollection('register_transactions', []);
  cashRegisterModel.openRegister({ tenantId: 'tenant-payment-correction', businessUnit: 'RESTAURANT', registerId: 'CASHIER-01', openingBalance: 100 }, null);
  offlineStore.setCollection('payments', [{
    id: 'PAY-ORIGINAL-1', paymentId: 'PAY-ORIGINAL-1',
    tenantId: 'tenant-payment-correction', tenant_id: 'tenant-payment-correction',
    sessionId: 'session-payment-correction', session_id: 'session-payment-correction',
    invoiceNumber: 'INV/26-27/2001', amount: 231, paymentMethod: 'CASH',
    status: 'SETTLED', receivedBy: 'cashier-1', receivedByName: 'Test Cashier'
  }]);
  const original = paymentModel.getPaymentsForSession('session-payment-correction', 'tenant-payment-correction')
    .filter(row => Number(row.amount) > 0 && !row.correctionId);
  const entries = paymentModel.recordCorrectionSettlement({
    correctionId: 'ICN-PAYMENT-1', sessionId: 'session-payment-correction',
    invoiceNumber: 'INV/26-27/2001', originalPayments: original,
    actualEntries: [{ paymentMethod: 'CASH', amount: 210 }],
    receivedBy: 'cashier-1', receivedByName: 'Test Cashier',
    tenantId: 'tenant-payment-correction', reason: 'Incorrect item price'
  });
  assert.equal(entries.length, 2);
  assert.equal(entries[0].entryType, 'CORRECTION_REVERSAL');
  assert.equal(entries[0].amount, -231);
  assert.equal(entries[1].entryType, 'CORRECTED_COLLECTION');
  assert.equal(entries[1].amount, 210);
  const ledger = paymentModel.getPaymentsForSession('session-payment-correction', 'tenant-payment-correction');
  assert.equal(ledger.reduce((sum, row) => sum + Number(row.amount), 0), 210);
  assert.equal(ledger.find(row => row.id === 'PAY-ORIGINAL-1').amount, 231);
  const replay = paymentModel.recordCorrectionSettlement({
    correctionId: 'ICN-PAYMENT-1', sessionId: 'session-payment-correction',
    invoiceNumber: 'INV/26-27/2001', originalPayments: original,
    actualEntries: [{ paymentMethod: 'CASH', amount: 210 }],
    receivedBy: 'cashier-1', receivedByName: 'Test Cashier',
    tenantId: 'tenant-payment-correction', reason: 'Incorrect item price'
  });
  assert.equal(replay.length, 2);
  assert.equal(paymentModel.getPaymentsForSession('session-payment-correction', 'tenant-payment-correction').length, 3);
  assert.equal((offlineStore.getCollection('register_transactions') || []).filter(row => row.correlationId === 'ICN-PAYMENT-1-TILL-CASH').length, 1);
});


test('correction preview reuses invoice-time tax snapshot and keeps GST / VAT fiscal sections separate', () => {
  const config = taxConfigurationModel.getDefaultConfiguration('tenant-preview-test');
  const preview = invoiceCorrectionModel.previewCorrection({
    tenantId: 'tenant-preview-test',
    config,
    includeServiceCharge: true,
    items: [
      { itemId: 'food-1', itemCode: 'FOOD-1', name: 'Food item', quantity: 1, price: 220, lineTotal: 220, fiscalClassification: 'FOOD' },
      { itemId: 'bar-1', itemCode: 'BAR-1', name: 'Beer', quantity: 1, price: 100, lineTotal: 100, fiscalClassification: 'BEER' }
    ],
    priceChanges: [{ itemId: 'food-1', correctedUnitPrice: 200 }]
  });
  assert.ok(preview.correctedGrandTotal < preview.originalGrandTotal);
  assert.equal(preview.taxAdjustments.find(row => row.fiscalClass === 'FOOD').taxableDelta, -20);
  assert.equal(preview.taxAdjustments.find(row => row.fiscalClass === 'FOOD').taxDelta, -1);
  assert.equal(preview.taxAdjustments.some(row => row.fiscalClass === 'BAR'), false);
  assert.ok(preview.taxAdjustments.find(row => row.fiscalClass === 'FOOD').serviceChargeDelta < 0);
  assert.equal(preview.corrected.fiscalSections.find(row => row.section === 'BAR').vatAmount, 10);
});


test('cash register signed correction adjustment reconciles drawer to actual collection without a refund', () => {
  offlineStore.setCollection('cash_registers', []);
  offlineStore.setCollection('register_transactions', []);
  const tenantId = 'tenant-cash-correction-test';
  const register = cashRegisterModel.openRegister({
    tenantId, businessUnit: 'RESTAURANT', registerId: 'TEST-CASHIER-01',
    openingBalance: 0, operatorName: 'Test Cashier'
  });
  cashRegisterModel.registerSale({
    tenantId, businessUnit: 'RESTAURANT', registerId: 'TEST-CASHIER-01',
    amount: 231, paymentMethod: 'CASH', referenceId: 'INV-TEST',
    correlationId: 'sale-before-correction', performedBy: 'Test Cashier'
  });
  cashRegisterModel.registerCorrectionAdjustment({
    tenantId, businessUnit: 'RESTAURANT', registerId: 'TEST-CASHIER-01',
    amount: -21, paymentMethod: 'CASH', correctionId: 'ICN-TILL-TEST',
    correlationId: 'ICN-TILL-TEST-CASH', performedBy: 'Test Cashier',
    reason: 'Incorrect item price'
  });
  const summary = cashRegisterModel.computeShiftSummary(register, tenantId, 'TEST-CASHIER-01');
  assert.equal(summary.expectedCash, 210);
  assert.equal(summary.totalRefunds, 0);
  assert.equal(summary.totalCorrectionAdjustments, -21);
  assert.equal(summary.netCollections, 210);
});


test('correction ledger preserves signed tax-line deltas for the issued adjustment document', () => {
  offlineStore.setCollection('invoice_corrections', []);
  const correction = invoiceCorrectionModel.submit(validInput({
    sessionId: 'session-tax-line-retention',
    operationId: 'tax-line-retention',
    taxAdjustments: [{
      fiscalClass: 'BAR',
      taxableDelta: -50,
      taxDelta: -5,
      serviceChargeDelta: -2.5,
      taxLines: [{ type: 'LIQUOR_VAT', rate: 10, amount: 45 }],
      originalTaxLines: [{ type: 'LIQUOR_VAT', rate: 10, amount: 50 }],
      taxLineAdjustments: [{ type: 'LIQUOR_VAT', rate: 10, amountDelta: -5 }]
    }]
  }));
  assert.deepEqual(correction.taxAdjustments[0].taxLineAdjustments, [
    { type: 'LIQUOR_VAT', rate: 10, amountDelta: -5 }
  ]);
  assert.equal(correction.taxAdjustments[0].originalTaxLines[0].amount, 50);
});


test('correction settlement refuses to append payment reversals when the till is closed', () => {
  offlineStore.setCollection('payments', [{
    id: 'PAY-CLOSED-REGISTER-1', paymentId: 'PAY-CLOSED-REGISTER-1',
    tenantId: 'tenant-closed-register', tenant_id: 'tenant-closed-register',
    sessionId: 'session-closed-register', session_id: 'session-closed-register',
    invoiceNumber: 'INV/26-27/3001', amount: 231, paymentMethod: 'CASH',
    status: 'SETTLED', receivedBy: 'cashier-1', receivedByName: 'Test Cashier'
  }]);
  offlineStore.setCollection('cash_registers', []);
  offlineStore.setCollection('register_transactions', []);
  assert.throws(() => paymentModel.recordCorrectionSettlement({
    correctionId: 'ICN-CLOSED-REGISTER',
    sessionId: 'session-closed-register',
    invoiceNumber: 'INV/26-27/3001',
    originalPayments: paymentModel.getPaymentsForSession('session-closed-register', 'tenant-closed-register'),
    actualEntries: [{ paymentMethod: 'CASH', amount: 210 }],
    receivedBy: 'cashier-1',
    receivedByName: 'Test Cashier',
    tenantId: 'tenant-closed-register',
    reason: 'Incorrect item price'
  }), /CORRECTION_REGISTER_NOT_OPEN/);
  assert.equal(offlineStore.getCollection('payments').length, 1);
});


test('DataGateway createWithStatus distinguishes acknowledged writes from queued writes', async () => {
  offlineStore.setCollection('offline_journal', []);
  const localAdapter = {
    rows: [],
    create(collection, record) { this.rows.push({ collection, ...record }); },
    getById(collection, id) { return this.rows.find(row => row.collection === collection && row.id === id) || null; },
    update(collection, id, record) {
      const index = this.rows.findIndex(row => row.collection === collection && row.id === id);
      if (index >= 0) this.rows[index] = { collection, ...record };
    }
  };
  const onlineGateway = new DataGateway({
    localAdapter,
    cloudAdapter: { create: async (_collection, record) => ({ ...record, cloudAcknowledged: true }) },
    isOnline: true
  });
  const synced = await onlineGateway.createWithStatus('invoice_corrections', {
    id: 'ICN-GATEWAY-1', tenantId: 'tenant-gateway-test'
  });
  assert.equal(synced.status, 'synced');
  assert.equal(synced.record.cloudAcknowledged, true);
  await onlineGateway.createWithStatus('invoice_corrections', {
    id: 'ICN-GATEWAY-1', tenantId: 'tenant-gateway-test'
  });
  assert.equal(localAdapter.rows.filter(row => row.id === 'ICN-GATEWAY-1').length, 1);

  const offlineGateway = new DataGateway({ localAdapter, cloudAdapter: null, isOnline: false });
  const queued = await offlineGateway.createWithStatus('invoice_corrections', {
    id: 'ICN-GATEWAY-2', tenantId: 'tenant-gateway-test'
  });
  assert.equal(queued.status, 'queued');
  assert.equal((offlineStore.getCollection('offline_journal') || []).some(row =>
    (row.entityName || row.entity_name) === 'invoice_corrections'
  ), true);
});


test('correction settlement retries through cloud acknowledgement for payments and till rows', async () => {
  const originalWindow = globalThis.window;
  const calls = [];
  const tenantId = 'tenant-correction-cloud-sync';
  offlineStore.setCollection('payments', [{
    id: 'PAY-CLOUD-ORIGINAL', paymentId: 'PAY-CLOUD-ORIGINAL',
    tenantId, tenant_id: tenantId,
    sessionId: 'session-correction-cloud-sync', session_id: 'session-correction-cloud-sync',
    invoiceNumber: 'INV/26-27/4001', amount: 231, paymentMethod: 'CASH',
    status: 'SETTLED', receivedBy: 'cashier-1', receivedByName: 'Test Cashier'
  }]);
  offlineStore.setCollection('cash_registers', []);
  offlineStore.setCollection('register_transactions', []);
  cashRegisterModel.openRegister({
    tenantId, businessUnit: 'RESTAURANT', registerId: 'CASHIER-01',
    openingBalance: 100, operatorName: 'Test Cashier'
  });
  let failFirstPaymentWrite = true;
  globalThis.window = {
    __APP__: {
      platform: {
        dataGateway: {
          isOnline: true,
          createWithStatus: async (collection, record) => {
            calls.push({ collection, record });
            if (collection === 'payments' && failFirstPaymentWrite) {
              failFirstPaymentWrite = false;
              return { status: 'queued', record, error: new Error('simulated temporary cloud failure') };
            }
            return { status: 'synced', record };
          }
        }
      }
    }
  };
  try {
    const params = {
      correctionId: 'ICN-CLOUD-SYNC',
      sessionId: 'session-correction-cloud-sync',
      invoiceNumber: 'INV/26-27/4001',
      originalPayments: paymentModel.getPaymentsForSession('session-correction-cloud-sync', tenantId),
      actualEntries: [{ paymentMethod: 'CASH', amount: 210 }],
      receivedBy: 'cashier-1',
      receivedByName: 'Test Cashier',
      tenantId,
      reason: 'Incorrect item price'
    };
    await assert.rejects(
      () => paymentModel.recordCorrectionSettlementAndSync(params),
      /CORRECTION_PAYMENT_SYNC_PENDING/
    );
    const rows = await paymentModel.recordCorrectionSettlementAndSync(params);
    assert.equal(rows.length, 2);
    assert.equal(calls.filter(call => call.collection === 'payments').length, 3);
    assert.equal(calls.filter(call => call.collection === 'register_transactions').length, 1);
    assert.equal(offlineStore.getCollection('payments').length, 3);
    assert.equal(offlineStore.getCollection('register_transactions').length, 1);
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});
