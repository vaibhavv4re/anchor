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
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

test('allows server snapshot cache writes while blocking direct local writes', () => {
  const previous = globalThis.window;
  globalThis.window = { __APP__: { platform: { dataGateway: { authoritativeMode: true } } } };
  try {
    offlineStore.applyServerSnapshot('orders', [{ id: 'server-order', status: 'CONFIRMED' }]);
    offlineStore.applyServerUpdate('orders', 'server-order', { status: 'SERVED' });
    assert.equal(offlineStore.getCollection('orders').find(row => row.id === 'server-order').status, 'SERVED');
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
    offlineStore.applyServerSnapshot('orders', []);
  }
});
