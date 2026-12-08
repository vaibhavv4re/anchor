import test from 'node:test';
import assert from 'node:assert/strict';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';
import { invoiceCorrectionModel } from '../businessos/platform/billing/invoiceCorrectionModel.js';

test('invoice correction is append-only and creates accountant review work', () => {
  offlineStore.setCollection('invoice_corrections', []);
  const correction = invoiceCorrectionModel.submit({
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
    }]
  });

  assert.equal(correction.reviewStatus, 'ACCOUNTANT_REVIEW_PENDING');
  assert.equal(correction.correctionDelta, 21);
  assert.equal(correction.settlementStatus, 'MATCHED');
  assert.equal(invoiceCorrectionModel.getPendingReview('tenant-correction-test').length, 1);
  assert.equal(invoiceCorrectionModel.getForSession('session-correction-1', 'tenant-correction-test')[0].id, correction.id);
});

test('correction submission is idempotent and accountant review is tenant-scoped', () => {
  offlineStore.setCollection('invoice_corrections', []);
  const input = {
    sessionId: 'session-correction-2', invoiceNumbers: ['INV/26-27/1002'],
    reason: 'Incorrect item price', originalGrandTotal: 220, correctedGrandTotal: 200,
    actualPaidAmount: 200, submittedBy: 'cashier-1', submittedByName: 'Test Cashier',
    tenantId: 'tenant-a', operationId: 'same-operation',
    lineChanges: [{ itemName: 'Soup', quantity: 1, originalUnitPrice: 220, correctedUnitPrice: 200 }]
  };
  const first = invoiceCorrectionModel.submit(input);
  const retry = invoiceCorrectionModel.submit(input);
  assert.equal(retry.id, first.id);
  assert.throws(() => invoiceCorrectionModel.markReviewed(first.id, {
    reviewerId: 'accountant-1', reviewerName: 'Accountant', tenantId: 'tenant-b'
  }), /not found for this tenant/);
  const reviewed = invoiceCorrectionModel.markReviewed(first.id, {
    reviewerId: 'accountant-1', reviewerName: 'Accountant', notes: 'Checked source invoice',
    tenantId: 'tenant-a'
  });
  assert.equal(reviewed.reviewStatus, 'ACCOUNTANT_REVIEWED');
  assert.equal(invoiceCorrectionModel.getPendingReview('tenant-a').length, 0);
  assert.equal(reviewed.audit.length, 2);
});

test('invalid correction requests are rejected before persistence', () => {
  offlineStore.setCollection('invoice_corrections', []);
  assert.throws(() => invoiceCorrectionModel.submit({
    sessionId: 'session-invalid', invoiceNumbers: ['INV-1'], reason: '',
    originalGrandTotal: 220, correctedGrandTotal: 200, actualPaidAmount: 200,
    submittedBy: 'cashier-1', submittedByName: 'Cashier',
    lineChanges: [{ itemName: 'Soup' }]
  }), /reason is required/);
  assert.equal(offlineStore.getCollection('invoice_corrections').length, 0);
});
