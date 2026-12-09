import test from 'node:test';
import assert from 'node:assert/strict';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';
import { SupabaseRealtime } from '../businessos/platform/realtime/supabaseRealtime.js';

test('projects cloud commercial waivers into the local ledger without duplicates', () => {
  offlineStore.setCollection('commercial_waivers', []);
  const events = [];
  const realtime = Object.create(SupabaseRealtime.prototype);
  realtime.eventBus = { publish: (type, payload) => events.push({ type, payload }) };

  realtime._syncCloudCommercialWaivers([
    {
      id: 'WVR-1',
      tenant_id: 'tenant-a',
      session_id: 'session-1',
      bill_number: 'BILL-1',
      invoice_numbers: ['FOOD-1', 'BAR-1'],
      amount: 362.09,
      reason: 'Customer service recovery',
      cashier_id: 'cashier-1',
      cashier_name: 'Test Cashier',
      waiver_status: 'RECORDED',
      created_at: '2026-12-09T10:00:00.000Z'
    },
    {
      id: 'WVR-1',
      tenant_id: 'tenant-a',
      session_id: 'session-1',
      bill_number: 'BILL-1',
      invoice_numbers: ['FOOD-1', 'BAR-1'],
      amount: 362.09,
      reason: 'Customer service recovery',
      cashier_id: 'cashier-1',
      cashier_name: 'Test Cashier',
      waiver_status: 'RECORDED',
      created_at: '2026-12-09T10:00:00.000Z'
    },
    {
      id: 'WVR-OTHER-TENANT',
      tenant_id: 'tenant-b',
      session_id: 'session-2',
      amount: 10,
      reason: 'Should not cross tenant boundary'
    }
  ], 'tenant-a');

  const rows = offlineStore.getCollection('commercial_waivers');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tenantId, 'tenant-a');
  assert.equal(rows[0].sessionId, 'session-1');
  assert.equal(rows[0].billNumber, 'BILL-1');
  assert.deepEqual(rows[0].invoiceNumbers, ['FOOD-1', 'BAR-1']);
  assert.equal(rows[0].cashierName, 'Test Cashier');
  assert.equal(rows[0].status, 'RECORDED');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'commercial_waiver:updated');
});

test('does not emit a change when a realtime waiver is already projected', () => {
  offlineStore.setCollection('commercial_waivers', [{
    id: 'WVR-EXISTING',
    tenantId: 'tenant-a',
    tenant_id: 'tenant-a',
    sessionId: 'session-1',
    session_id: 'session-1',
    amount: 50,
    reason: 'Existing',
    status: 'RECORDED',
    createdAt: '2026-12-09T10:00:00.000Z'
  }]);
  const events = [];
  const realtime = Object.create(SupabaseRealtime.prototype);
  realtime.eventBus = { publish: (type, payload) => events.push({ type, payload }) };

  realtime._syncCloudCommercialWaivers([{
    id: 'WVR-EXISTING',
    tenant_id: 'tenant-a',
    session_id: 'session-1',
    amount: 50,
    reason: 'Existing',
    waiver_status: 'RECORDED',
    created_at: '2026-12-09T10:00:00.000Z'
  }], 'tenant-a');

  assert.equal(events.length, 0);
  assert.equal(offlineStore.getCollection('commercial_waivers').length, 1);
});
