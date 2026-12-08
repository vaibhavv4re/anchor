import test from 'node:test';
import assert from 'node:assert/strict';
import { invoiceCorrectionDocumentModel } from '../businessos/platform/billing/invoiceCorrectionDocumentModel.js';

const originalWindow = globalThis.window;

function setupGateway() {
  const calls = [];
  globalThis.window = {
    __APP__: {
      platform: {
        dataGateway: {
          rpc: async (name, args) => {
            calls.push({ name, args });
            return { success: true, data: args.p_document_series + '/26-27/' + String(calls.length).padStart(4, '0') };
          }
        }
      }
    }
  };
  return calls;
}

const invoices = [
  {
    invoiceNumber: 'INV/26-27/1001',
    billClass: 'FOOD',
    issuedAt: '2026-12-08T10:00:00.000Z',
    restaurantName: 'Anchor Test Restaurant',
    address: 'Mumbai, Maharashtra',
    gstin: '27AAAAA0000A1Z5',
    taxConfigurationSnapshot: { barBilling: { vatTin: '27353237222V' } }
  },
  {
    invoiceNumber: 'INV/26-27/1002R',
    billClass: 'BAR',
    issuedAt: '2026-12-08T10:00:00.000Z',
    restaurantName: 'Anchor Test Restaurant',
    address: 'Mumbai, Maharashtra',
    gstin: '27AAAAA0000A1Z5',
    taxConfigurationSnapshot: { barBilling: { vatTin: '27353237222V' } }
  }
];

test('creates separate GST credit and Maharashtra VAT credit documents with independent sequences', async () => {
  const calls = setupGateway();
  const docs = await invoiceCorrectionDocumentModel.createDocuments({
    correction: {
      id: 'ICN-TEST-1',
      reason: 'Incorrect item price',
      lineChanges: [
        { itemName: 'Food item', quantity: 1, originalUnitPrice: 220, correctedUnitPrice: 200, fiscalClass: 'FOOD' },
        { itemName: 'Whisky', quantity: 1, originalUnitPrice: 500, correctedUnitPrice: 450, fiscalClass: 'BAR' }
      ],
      taxAdjustments: [
        { fiscalClass: 'FOOD', taxableDelta: -20, taxDelta: -1, serviceChargeDelta: -1, taxLineAdjustments: [{ type: 'CGST', rate: 2.5, amountDelta: -0.5 }, { type: 'SGST', rate: 2.5, amountDelta: -0.5 }] },
        { fiscalClass: 'BAR', taxableDelta: -50, taxDelta: -5, serviceChargeDelta: -2.5, taxLineAdjustments: [{ type: 'LIQUOR_VAT', rate: 10, amountDelta: -5 }] }
      ]
    },
    invoices,
    recipient: { name: 'Walk-in customer', address: 'Mumbai', state: 'Maharashtra', stateCode: '27' },
    issuedBy: 'Test Cashier',
    tenantId: 'tenant-test',
    taxIncidenceNotPassedOn: true
  });

  assert.equal(docs.length, 4);
  assert.equal(docs[0].documentType, 'GST_CREDIT_NOTE');
  assert.equal(docs[0].originalInvoiceNumber, 'INV/26-27/1001');
  assert.equal(docs[0].priceComponent, 20);
  assert.equal(docs[0].taxComponent, 1);
  assert.equal(docs[0].serviceChargeComponent, 0);
  assert.equal(docs[0].totalAdjustment, 21);
  assert.equal(docs[0].outputTaxAdjustmentStatus, 'ELIGIBILITY_ASSERTED_TAX_RETURN_ENTRY_REQUIRED');
  assert.equal(docs[1].documentType, 'SERVICE_CHARGE_CREDIT_ADJUSTMENT');
  assert.equal(docs[1].serviceChargeComponent, 1);
  assert.equal(docs[1].totalAdjustment, 1);
  assert.equal(docs[2].documentType, 'MAHARASHTRA_VAT_CREDIT_NOTE');
  assert.equal(docs[2].originalInvoiceNumber, 'INV/26-27/1002R');
  assert.equal(docs[2].priceComponent, 50);
  assert.equal(docs[2].taxComponent, 5);
  assert.equal(docs[2].serviceChargeComponent, 0);
  assert.equal(docs[3].documentType, 'SERVICE_CHARGE_CREDIT_ADJUSTMENT');
  assert.equal(docs[3].serviceChargeComponent, 2.5);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map(call => call.args.p_document_series), ['GSCN', 'SCAN', 'MVCN', 'SCAN']);
});

test('rejects missing recipient identity and refuses local-only numbering', async () => {
  setupGateway();
  await assert.rejects(() => invoiceCorrectionDocumentModel.createDocuments({
    correction: { id: 'ICN-TEST-2', reason: 'Price correction', taxAdjustments: [{ fiscalClass: 'FOOD', taxableDelta: -1, taxDelta: -0.05 }] },
    invoices: [invoices[0]], recipient: {}, tenantId: 'tenant-test'
  }), /CORRECTION_RECIPIENT_NAME_REQUIRED/);

  globalThis.window = { __APP__: { platform: { dataGateway: { rpc: async () => ({ success: false, error: 'RPC_UNAVAILABLE_OFFLINE' }) } } } };
  await assert.rejects(() => invoiceCorrectionDocumentModel.createDocuments({
    correction: { id: 'ICN-TEST-3', reason: 'Price correction', taxAdjustments: [{ fiscalClass: 'FOOD', taxableDelta: -1, taxDelta: -0.05 }] },
    invoices: [invoices[0]],
    recipient: { name: 'Customer', address: 'Mumbai', state: 'Maharashtra', stateCode: '27' },
    issuedBy: 'Authorised Signatory', tenantId: 'tenant-test'
  }), /CORRECTION_DOCUMENT_NUMBER_ALLOCATION_FAILED/);
});

test('service-charge-only delta creates an internal non-taxable adjustment, not a VAT note', async () => {
  const calls = setupGateway();
  const docs = await invoiceCorrectionDocumentModel.createDocuments({
    correction: {
      id: 'ICN-SC-1', reason: 'Bill-wide service charge allocation correction',
      lineChanges: [{ itemName: 'Food item', quantity: 1, originalUnitPrice: 220, correctedUnitPrice: 220, fiscalClass: 'BAR' }],
      taxAdjustments: [{ fiscalClass: 'BAR', taxableDelta: 0, taxDelta: 0, serviceChargeDelta: -1, taxLineAdjustments: [] }]
    },
    invoices: [invoices[1]],
    recipient: { name: 'Walk-in customer', address: 'Mumbai', state: 'Maharashtra', stateCode: '27' },
    issuedBy: 'Test Cashier', tenantId: 'tenant-test'
  });
  assert.equal(docs.length, 1);
  assert.equal(docs[0].documentType, 'SERVICE_CHARGE_CREDIT_ADJUSTMENT');
  assert.equal(docs[0].documentTitle, 'SERVICE CHARGE CREDIT ADJUSTMENT');
  assert.equal(docs[0].priceComponent, 0);
  assert.equal(docs[0].taxComponent, 0);
  assert.equal(docs[0].serviceChargeComponent, 1);
  assert.match(docs[0].legalBasis, /not a GST or Maharashtra VAT/);
  assert.equal(calls[0].args.p_document_series, 'SCAN');
});

test('correction print HTML escapes source text and includes original invoice reference', () => {
  const html = invoiceCorrectionDocumentModel.buildPrintHtml({
    documentTitle: 'GST CREDIT NOTE',
    documentNumber: 'GSCN/26-27/0001',
    issuedAt: '2026-12-09T00:00:00.000Z',
    originalInvoiceNumber: 'INV/26-27/1001',
    originalInvoiceDate: '2026-12-08',
    supplier: { name: '<script>bad</script>', address: 'Mumbai', gstin: '27AAAAA0000A1Z5', vatTin: '' },
    recipient: { name: 'Customer', address: 'Mumbai', gstin: '', state: 'Maharashtra' },
    reason: 'Incorrect price',
    lines: [{ itemName: 'Food', quantity: 1, originalUnitPrice: 220, correctedUnitPrice: 200 }],
    priceComponent: 20, taxComponent: 1, totalAdjustment: 21,
    direction: 'CREDIT', fiscalClass: 'FOOD', taxLines: [],
    legalBasis: 'CGST Act Section 34', issuedBy: 'Cashier'
  });
  assert.match(html, /INV\/26-27\/1001/);
  assert.doesNotMatch(html, /<script>bad/);
  assert.match(html, /&lt;script&gt;bad&lt;\/script&gt;/);
});

test.after(() => {
  if (originalWindow === undefined) delete globalThis.window;
  else globalThis.window = originalWindow;
});


test('service-charge-only adjustment does not require GSTIN or Maharashtra VAT TIN', async () => {
  const calls = setupGateway();
  const barInvoice = {
    ...invoices[1],
    gstin: '',
    taxConfigurationSnapshot: {
      gstRegistration: { legalName: 'Anchor Test Restaurant', address: 'Mumbai, Maharashtra', gstin: '' },
      barBilling: { separateExciseLicence: false, vatTin: '' }
    }
  };
  const docs = await invoiceCorrectionDocumentModel.createDocuments({
    correction: {
      id: 'ICN-SC-NO-TIN',
      reason: 'Service charge allocation correction',
      lineChanges: [],
      taxAdjustments: [{ fiscalClass: 'BAR', taxableDelta: 0, taxDelta: 0, serviceChargeDelta: -2, taxLineAdjustments: [] }]
    },
    invoices: [barInvoice],
    recipient: { name: 'Customer', address: 'Mumbai', state: 'Maharashtra', stateCode: '27' },
    issuedBy: 'Authorised Signatory',
    tenantId: 'tenant-test'
  });
  assert.equal(docs[0].documentType, 'SERVICE_CHARGE_CREDIT_ADJUSTMENT');
  assert.equal(docs[0].supplier.vatTin, '');
  assert.match(invoiceCorrectionDocumentModel.buildPrintHtml(docs[0]), /Internal non-taxable adjustment/);
  assert.equal(calls.length, 1);
});

test('does not attach a BAR correction to an unrelated FOOD invoice', async () => {
  setupGateway();
  await assert.rejects(() => invoiceCorrectionDocumentModel.createDocuments({
    correction: {
      id: 'ICN-WRONG-SOURCE',
      reason: 'Incorrect liquor price',
      lineChanges: [{ itemName: 'Whisky', quantity: 1, originalUnitPrice: 500, correctedUnitPrice: 450, fiscalClass: 'BAR' }],
      taxAdjustments: [{ fiscalClass: 'BAR', taxableDelta: -50, taxDelta: -5, serviceChargeDelta: 0, taxLineAdjustments: [] }]
    },
    invoices: [invoices[0]],
    recipient: { name: 'Customer', address: 'Mumbai', state: 'Maharashtra', stateCode: '27' },
    issuedBy: 'Authorised Signatory',
    tenantId: 'tenant-test'
  }), /SOURCE_BAR_INVOICE_REFERENCE_REQUIRED/);
});

test('validates all source invoices before consuming any correction document number', async () => {
  const calls = setupGateway();
  await assert.rejects(() => invoiceCorrectionDocumentModel.createDocuments({
    correction: {
      id: 'ICN-PREVALIDATE',
      reason: 'Mixed fiscal correction',
      lineChanges: [],
      taxAdjustments: [
        { fiscalClass: 'FOOD', taxableDelta: -10, taxDelta: -0.5, serviceChargeDelta: 0 },
        { fiscalClass: 'BAR', taxableDelta: -20, taxDelta: -2, serviceChargeDelta: 0 }
      ]
    },
    invoices: [invoices[0]],
    recipient: { name: 'Customer', address: 'Mumbai', state: 'Maharashtra', stateCode: '27' },
    issuedBy: 'Authorised Signatory',
    tenantId: 'tenant-test'
  }), /SOURCE_BAR_INVOICE_REFERENCE_REQUIRED/);
  assert.equal(calls.length, 0);
});
