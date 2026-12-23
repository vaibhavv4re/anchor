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


test('DataGateway queues a failed online menu UPDATE instead of losing the mutation', async () => {
  const queued = [];
  const gateway = Object.create(DataGateway.prototype);
  gateway.isOnline = true;
  gateway.localAdapter = { update() {} };
  gateway.cloudAdapter = {
    async update() {
      throw new Error('simulated network failure');
    }
  };
  gateway._recordOfflineMutation = (...args) => queued.push(args);
  gateway._scheduleFastFlush = () => {};

  await gateway.update('kitchen_menu_items', 'MENU-IRC-004', {
    itemCode: 'MENU-IRC-004',
    tenantId: 'tenant-test',
    sellingPrice: 415
  });

  assert.equal(queued.length, 1);
  assert.equal(queued[0][0], 'UPDATE');
  assert.equal(queued[0][1], 'kitchen_menu_items');
  assert.equal(queued[0][2].id, 'MENU-IRC-004');
  assert.equal(queued[0][2].patch.sellingPrice, 415);
  assert.equal(queued[0][3], 'tenant-test');
});

test('DataGateway queues an offline menu UPDATE with the canonical itemCode', async () => {
  const queued = [];
  const gateway = Object.create(DataGateway.prototype);
  gateway.isOnline = false;
  gateway.localAdapter = { update() {} };
  gateway.cloudAdapter = { async update() { throw new Error('must not call cloud while offline'); } };
  gateway._recordOfflineMutation = (...args) => queued.push(args);

  await gateway.update('kitchen_menu_items', 'MENU-IRC-004', {
    itemCode: 'MENU-IRC-004',
    tenantId: 'tenant-test',
    sellingPrice: 415
  });

  assert.equal(queued.length, 1);
  assert.equal(queued[0][0], 'UPDATE');
  assert.equal(queued[0][1], 'kitchen_menu_items');
  assert.equal(queued[0][2].id, 'MENU-IRC-004');
  assert.equal(queued[0][2].patch.sellingPrice, 415);
});


test('offline_journal remains device-local and never creates recursive sync jobs', async () => {
  const cloudCalls = [];
  const gateway = Object.create(DataGateway.prototype);
  gateway.isOnline = true;
  gateway.localAdapter = {
    create(collection, record) { cloudCalls.push(['local-create', collection, record]); },
    update(collection, id, patch) { cloudCalls.push(['local-update', collection, id, patch]); },
    delete(collection, id) { cloudCalls.push(['local-delete', collection, id]); }
  };
  gateway.cloudAdapter = {
    async create(...args) { cloudCalls.push(['cloud-create', ...args]); },
    async update(...args) { cloudCalls.push(['cloud-update', ...args]); },
    async delete(...args) { cloudCalls.push(['cloud-delete', ...args]); }
  };
  gateway._recordOfflineMutation = () => { throw new Error('journal must not enqueue itself'); };

  await gateway.create('offline_journal', { jobId: 'job-a' });
  await gateway.update('offline_journal', 'job-a', { syncState: 'SYNCED' });
  await gateway.delete('offline_journal', 'job-a');

  assert.deepEqual(cloudCalls.map(call => call[0]), ['local-create', 'local-update', 'local-delete']);
});


test('DataGateway exposes cloud read failures while preserving the local cache', async () => {
  const cached = [{ id: 'revision-local', sessionId: 'session-1', grandTotal: 1250 }];
  const gateway = Object.create(DataGateway.prototype);
  gateway.isOnline = true;
  gateway.cloudAdapter = {
    async getCollection() {
      return { success: false, status: 401, error: 'AUTH_REQUIRED' };
    }
  };
  gateway.localAdapter = {
    getCollection() { return cached; }
  };
  gateway._lastCollectionReadErrors = new Map();
  gateway._shouldAttemptCloudRead = () => true;
  gateway.getCachedCollection = () => cached;
  gateway.getSyncStatus = () => ({ pending: 0 });

  const result = await gateway.getCollection('bill_revisions', 'tenant-test');

  assert.deepEqual(result, cached, 'failed cloud read must retain cached bill revisions');
  assert.deepEqual(gateway.getLastCollectionReadError('bill_revisions'), {
    status: 401,
    error: 'AUTH_REQUIRED',
    timestamp: gateway.getLastCollectionReadError('bill_revisions').timestamp
  });
  assert.equal(gateway.getLastCollectionReadError('invoices'), null);
});
