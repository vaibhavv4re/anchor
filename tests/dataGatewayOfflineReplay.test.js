import test from 'node:test';
import assert from 'node:assert/strict';
import { DataGateway } from '../businessos/platform/data/dataGateway.js';

test('offline UPDATE replay passes the entity name string to cloud adapter', async () => {
  const calls = [];
  const gateway = Object.create(DataGateway.prototype);
  gateway.cloudAdapter = {
    async getById(entityName, id, tenantId) {
      calls.push({ method: 'getById', entityName, id, tenantId });
      return { id, version: 1 };
    },
    async update(entityName, id, patch) {
      calls.push({ method: 'update', entityName, id, patch });
      return { success: true };
    }
  };

  await gateway._flushJobWithRetry({
    jobType: 'UPDATE',
    entityName: 'orders',
    tenantId: 'tenant-test',
    payload: {
      id: 'order-123',
      patch: { id: 'order-123', version: 1, status: 'PAID' }
    }
  });

  assert.deepEqual(calls.map(call => [call.method, call.entityName]), [
    ['getById', 'orders'],
    ['update', 'orders']
  ]);
  assert.equal(calls[1].id, 'order-123');
  assert.equal(calls[1].patch.tenantId, 'tenant-test');
});

test('offline UPDATE replay preserves canonical kitchen menu item lookup', async () => {
  const calls = [];
  const gateway = Object.create(DataGateway.prototype);
  gateway.cloudAdapter = {
    async getById(entityName, id) {
      calls.push({ method: 'getById', entityName, id });
      return { id, version: 2 };
    },
    async update(entityName, id, patch) {
      calls.push({ method: 'update', entityName, id, patch });
      return { success: true };
    }
  };

  await gateway._flushJobWithRetry({
    jobType: 'UPDATE',
    entityName: 'kitchen_menu_items',
    tenantId: 'tenant-test',
    payload: {
      id: 'legacy-row-id',
      patch: { itemCode: 'MENU-001', version: 2, name: 'Updated item' }
    }
  });

  assert.deepEqual(calls.map(call => [call.method, call.entityName, call.id]), [
    ['getById', 'kitchen_menu_items', 'MENU-001'],
    ['update', 'kitchen_menu_items', 'MENU-001']
  ]);
});
