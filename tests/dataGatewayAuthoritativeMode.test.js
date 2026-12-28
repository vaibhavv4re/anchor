import test from 'node:test';
import assert from 'node:assert/strict';
import { DataGateway } from '../businessos/platform/data/dataGateway.js';

class MemoryAdapter {
  constructor(seed = {}) { this.rows = new Map(Object.entries(seed)); }
  getCollection(name) { return this.rows.get(name) || []; }
  setCollection(name, rows) { this.rows.set(name, rows); return rows; }
  getById(name, id) { return (this.getCollection(name) || []).find(row => row.id === id) || null; }
  create(name, row) { const rows = [...this.getCollection(name), row]; this.rows.set(name, rows); return row; }
  update(name, id, patch) {
    const rows = this.getCollection(name).map(row => row.id === id ? { ...row, ...patch } : row);
    this.rows.set(name, rows);
    return rows.find(row => row.id === id) || patch;
  }
  delete(name, id) { this.rows.set(name, this.getCollection(name).filter(row => row.id !== id)); return true; }
}

function makeGateway({ cloud = {}, online = true, seed = {} } = {}) {
  const localAdapter = new MemoryAdapter(seed);
  const cloudAdapter = {
    getCollection: async name => {
      if (cloud.readError) throw cloud.readError;
      return { success: true, data: cloud.rows?.[name] || [] };
    },
    getById: async (name, id) => {
      if (cloud.readError) throw cloud.readError;
      return (cloud.rows?.[name] || []).find(row => row.id === id) || null;
    },
    create: async (name, row) => {
      if (cloud.writeError) throw cloud.writeError;
      return cloud.create ? cloud.create(name, row) : row;
    },
    update: async (name, id, patch) => {
      if (cloud.writeError) throw cloud.writeError;
      return cloud.update ? cloud.update(name, id, patch) : patch;
    },
    delete: async (name, id) => {
      if (cloud.writeError) throw cloud.writeError;
      return true;
    }
  };
  return { gateway: new DataGateway({ cloudAdapter, localAdapter, isOnline: online, authoritativeMode: true }), localAdapter };
}

test('authoritative create writes cloud first and only then updates cache', async () => {
  const { gateway, localAdapter } = makeGateway();
  const record = { id: 'ord-a', tenantId: 'tenant-a' };
  const saved = await gateway.create('orders', record);
  assert.equal(saved.id, 'ord-a');
  assert.equal(localAdapter.getById('orders', 'ord-a').id, 'ord-a');
});

test('failed authoritative create never mutates local cache or queues replay', async () => {
  const { gateway, localAdapter } = makeGateway({ cloud: { writeError: new Error('network down') } });
  await assert.rejects(gateway.create('orders', { id: 'ord-fail' }), /network down/);
  assert.deepEqual(localAdapter.getCollection('orders'), []);
  assert.equal(gateway.getSyncStatus().pending, 0);
  assert.deepEqual(gateway.getPendingJobs(), []);
  assert.equal((await gateway.flushOfflineQueue()).disabled, 'AUTHORITATIVE_MODE');
});

test('offline create fails closed without local mutation', async () => {
  const { gateway, localAdapter } = makeGateway({ online: false });
  await assert.rejects(gateway.create('orders', { id: 'ord-offline' }), /SUPABASE_REQUIRED/);
  assert.deepEqual(localAdapter.getCollection('orders'), []);
});

test('authoritative reads reject cloud failure instead of returning stale cache', async () => {
  const { gateway } = makeGateway({
    cloud: { readError: new Error('RLS denied') },
    seed: { orders: [{ id: 'stale-order' }] }
  });
  await assert.rejects(gateway.getCollection('orders'), /RLS denied/);
});

test('failed authoritative update preserves the last server-confirmed cache', async () => {
  const original = { id: 'ord-1', status: 'CONFIRMED' };
  const { gateway, localAdapter } = makeGateway({
    cloud: { writeError: new Error('write rejected') },
    seed: { orders: [original] }
  });
  await assert.rejects(gateway.update('orders', 'ord-1', { status: 'SERVED' }), /write rejected/);
  assert.equal(localAdapter.getById('orders', 'ord-1').status, 'CONFIRMED');
});
