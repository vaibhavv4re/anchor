import test from 'node:test';
import assert from 'node:assert/strict';
import { TaxInvoicePrintModal } from '../restaurantos/frontend/capabilities/billing/ui/TaxInvoicePrintModal.js';

test('provisional customer copy renders FOOD and BAR fiscal totals separately', () => {
  const modal = Object.create(TaxInvoicePrintModal.prototype);
  const html = modal._fiscalTotalsHtml([
    {
      section: 'FOOD',
      label: 'Food & Non-Alcoholic Beverages',
      items: [{ name: 'Manchurian' }],
      subtotal: 825,
      taxableAmount: 825,
      taxLines: [
        { type: 'CGST', rate: 2.5, amount: 21.88 },
        { type: 'SGST', rate: 2.5, amount: 21.86 }
      ],
      sectionTotal: 868.74
    },
    {
      section: 'BAR',
      label: 'Bar & Liquor (Excise VAT)',
      items: [{ name: 'Jameson' }],
      subtotal: 170,
      taxableAmount: 170,
      taxLines: [{ type: 'LIQUOR_VAT', rate: 10, amount: 17 }],
      sectionTotal: 187
    }
  ], 49.75, 5, 1105.49);

  assert.match(html, /Food & Non-Alcoholic Beverages/);
  assert.match(html, /Bar & Liquor \(Excise VAT\)/);
  assert.match(html, /CGST \(2\.5%\)/);
  assert.match(html, /SGST \(2\.5%\)/);
  assert.match(html, /LIQUOR VAT \(10%\)/);
  assert.match(html, /868\.74/);
  assert.match(html, /187\.00/);
  assert.match(html, /SERVICE CHARGE \(5%\)/);
  assert.match(html, /49\.75/);
  assert.match(html, /GRAND TOTAL:/);
  assert.match(html, /1105\.49/);
  assert.equal((html.match(/49\.75/g) || []).length, 1, 'service charge must appear exactly once');
});
