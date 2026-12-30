import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateCashierDiscount } from '../restaurantos/frontend/capabilities/billing/ui/CashierWorkspaceView.js';

test('percentage discount preserves the existing cashier calculation and record type', () => {
  const result = calculateCashierDiscount({ mode: 'percentage', value: 10, grossSales: 10000, existingDiscounts: 500 });
  assert.equal(result.discountType, 'CASHIER_PERCENTAGE');
  assert.equal(result.discountPercent, 10);
  assert.equal(result.discountAmount, 1000);
});

test('fixed amount discount stores the entered rupee value without percentage conversion', () => {
  const result = calculateCashierDiscount({ mode: 'amount', value: 725.50, grossSales: 10000, existingDiscounts: 500 });
  assert.equal(result.discountType, 'CASHIER_AMOUNT');
  assert.equal(result.discountAmount, 725.50);
  assert.equal(Object.hasOwn(result, 'discountPercent'), false);
});

test('fixed amount and percentage discounts both respect prior discounts against gross sales', () => {
  assert.throws(
    () => calculateCashierDiscount({ mode: 'amount', value: 950, grossSales: 1000, existingDiscounts: 100 }),
    /cannot exceed the original pre-tax bill value/
  );
  assert.throws(
    () => calculateCashierDiscount({ mode: 'percentage', value: 95, grossSales: 1000, existingDiscounts: 100 }),
    /cannot exceed the original pre-tax bill value/
  );
});

test('percentage validation remains limited to zero through one hundred', () => {
  assert.throws(
    () => calculateCashierDiscount({ mode: 'percentage', value: 100.01, grossSales: 1000 }),
    /between 0 and 100/
  );
});

test('fixed amount discount rejects negative and non-finite values', () => {
  assert.throws(
    () => calculateCashierDiscount({ mode: 'amount', value: -1, grossSales: 1000 }),
    /valid discount amount/
  );
  assert.throws(
    () => calculateCashierDiscount({ mode: 'amount', value: 'not-a-number', grossSales: 1000 }),
    /valid discount amount/
  );
});

test('zero cashier discount remains valid and can clear an existing cashier discount', () => {
  const result = calculateCashierDiscount({ mode: 'amount', value: 0, grossSales: 1000, existingDiscounts: 200 });
  assert.equal(result.discountType, 'CASHIER_AMOUNT');
  assert.equal(result.discountAmount, 0);
});
