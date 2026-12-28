import test from 'node:test';
import assert from 'node:assert/strict';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';

test('blocks local-first mutations of authoritative business records', () => {
  const previous = globalThis.window;
  globalThis.window = { __APP__: { platform: { dataGateway: { authoritativeMode: true } } } };
  try {
    assert.throws(() => offlineStore.appendItem('orders', { id: 'local-order' }), /SUPABASE_REQUIRED/);
    assert.throws(() => offlineStore.setCollection('table_sessions', [{ id: 'local-session' }]), /SUPABASE_REQUIRED/);
    assert.throws(() => offlineStore.updateItem('payments', 'payment-1', { status: 'SETTLED' }), /SUPABASE_REQUIRED/);
    assert.equal((offlineStore.getCollection('orders') || []).some(row => row.id === 'local-order'), false);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

test('allows DataGateway to update local projections only through server snapshot methods', () => {
  const previous = globalThis.window;
  globalThis.window = { __APP__: { platform: { dataGateway: { authoritativeMode: true } } } };
  try {
    offlineStore.applyServerSnapshot('orders', [{ id: 'server-order', status: 'CONFIRMED' }]);
    offlineStore.applyServerUpdate('orders', 'server-order', { status: 'SERVED' });
    assert.equal(offlineStore.getCollection('orders').find(row => row.id === 'server-order').status, 'SERVED');
    offlineStore.applyServerDelete('orders', 'server-order');
    assert.equal(offlineStore.getCollection('orders').some(row => row.id === 'server-order'), false);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
    offlineStore.applyServerSnapshot('orders', []);
  }
});
