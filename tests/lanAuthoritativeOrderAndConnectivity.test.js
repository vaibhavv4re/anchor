import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ConnectivityManager, NetworkStates, SyncStates } from '../businessos/platform/connectivity/connectivityManager.js';
import { runtimeConfig } from '../businessos/platform/cloud/runtimeConfig.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('LAN sync completion never changes the authoritative local PostgreSQL source to Supabase', () => {
  const previous = process.env.LAN_MODE;
  process.env.LAN_MODE = 'true';
  try {
    const manager = Object.create(ConnectivityManager.prototype);
    manager.networkState = NetworkStates.ONLINE;
    manager.syncState = SyncStates.SYNCING;
    manager.dataSource = 'LOCAL_PG';
    manager.pendingSyncCount = 7;
    manager._notifyListeners = () => {};

    manager.notifySyncComplete({ success: false, pendingCount: 7 });
    assert.equal(manager.networkState, NetworkStates.ONLINE);
    assert.equal(manager.syncState, SyncStates.IDLE);
    assert.equal(manager.dataSource, 'LOCAL_PG');
    assert.equal(manager.pendingSyncCount, 0);

    manager.notifySyncStart();
    manager.notifySyncError(new Error('cloud unavailable'));
    assert.equal(manager.syncState, SyncStates.IDLE);
    assert.equal(manager.dataSource, 'LOCAL_PG');
  } finally {
    if (previous === undefined) delete process.env.LAN_MODE;
    else process.env.LAN_MODE = previous;
  }
});

test('LAN UI keeps LAN reachability visible while ignoring cloud sync states', () => {
  const source = read('../businessos/platform/connectivity/connectivityComponent.js');
  assert.match(source, /!lanMode && diag\.syncState === SyncStates\.SYNCING/);
  assert.match(source, /!lanMode && diag\.syncState === SyncStates\.SYNC_ATTENTION/);
  assert.match(source, /LAN SERVER UNREACHABLE/);
  assert.match(source, /Local server unavailable; cached snapshot only/);
});

test('LAN order confirmation delegates ticket creation to the transactional LAN API', () => {
  const routing = read('../businessos/platform/ordering/productionRoutingEngine.js');
  const orderModel = read('../businessos/platform/ordering/orderModel.js');
  const adapter = read('../businessos/platform/data/adapters/lanDataAdapter.js');

  assert.match(routing, /if \(runtimeConfig\.isLanModeEnabled\(\)\) return;/);
  assert.match(adapter, /this\._request\('POST', '\/api\/orders'/);
  assert.match(orderModel, /Object\.assign\(orderRecord, persistedRecord\)/);
  assert.match(orderModel, /if \(!runtimeConfig\.isLanModeEnabled\(\) && tickets\.length > 0\)/);
});
