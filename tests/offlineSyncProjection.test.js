import test from 'node:test';
import assert from 'node:assert/strict';
import { formatRecordForTable, formatPatchForTable } from '../businessos/platform/cloud/supabaseClient.js';

test('storage_locations CREATE projection excludes the non-existent status column', () => {
  const row = formatRecordForTable('storage_locations', {
    tenantId: 'tenant-test',
    payload: { id: 'loc-test', tenantId: 'tenant-test', locationCode: 'LOC-1', locationName: 'Main Store', status: 'ACTIVE' }
  });
  assert.equal(row.location_code, 'LOC-1');
  assert.equal(row.location_name, 'Main Store');
  assert.equal(row.storage_type, 'Store');
  assert.equal(Object.hasOwn(row, 'status'), false);
  assert.equal(row.data.status, 'ACTIVE');
});

test('inventory_uoms CREATE and UPDATE use PostgreSQL snake_case columns', () => {
  const row = formatRecordForTable('inventory_uoms', {
    tenantId: 'tenant-test',
    payload: { id: 'uom-test', uomCode: 'ML', uomName: 'Millilitre', uomFamily: 'VOLUME', isBaseUnit: false, conversionFactor: 0.001 }
  });
  assert.equal(row.uom_code, 'ML');
  assert.equal(row.conversion_factor, 0.001);
  assert.equal(row.is_base_unit, false);

  const patch = formatPatchForTable('inventory_uoms', { uomCode: 'ML', conversionFactor: 0.002 });
  assert.deepEqual(patch, { uom_code: 'ML', conversion_factor: 0.002, data: { uomCode: 'ML', conversionFactor: 0.002 } });
});

test('offline UPDATE projection maps common operational entity keys', () => {
  assert.deepEqual(formatPatchForTable('storage_locations', {
    locationCode: 'LOC-1', locationName: 'Updated Store'
  }), {
    location_code: 'LOC-1', location_name: 'Updated Store',
    data: { locationCode: 'LOC-1', locationName: 'Updated Store' }
  });
  assert.equal(formatPatchForTable('employees', { employeeCode: 'EMP-1', roleId: 'role-manager' }).employee_code, 'EMP-1');
  assert.equal(formatPatchForTable('recipe_ingredients', { inventoryItemCode: 'INV-1', quantity: 2 }).inventory_item_code, 'INV-1');
});

test('unknown UPDATE entity fails closed instead of sending raw camelCase columns', () => {
  assert.throws(
    () => formatPatchForTable('unmapped_entity', { tenantId: 'tenant-test', someField: 'value' }),
    /NO_PATCH_PROJECTION_FOR_ENTITY:unmapped_entity/
  );
});

test('unknown CREATE entity fails closed instead of raw camelCase passthrough', () => {
  assert.throws(
    () => formatRecordForTable('unmapped_entity', { tenantId: 'tenant-test', payload: { tenantId: 'tenant-test', someField: 'value' } }),
    /NO_RECORD_PROJECTION_FOR_ENTITY:unmapped_entity/
  );
});
