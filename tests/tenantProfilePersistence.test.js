import test from 'node:test';
import assert from 'node:assert/strict';

import { DataGateway } from '../businessos/platform/data/dataGateway.js';
import { formatPatchForTable } from '../businessos/platform/cloud/supabaseClient.js';

test('tenant profile PATCH merges changed sections into JSONB data', () => {
  const mapped = formatPatchForTable('tenants', {
    tenant_id: 'tenant-test',
    name: 'Anchor Updated',
    legalName: 'Anchor Hospitality Pvt Ltd',
    profileVersion: 4,
    lastUpdated: '2026-12-03T10:00:00.000Z',
    data: {
      identity: { shortDesc: 'Old description' },
      contact: { email: 'old@example.com' },
      receipts: { footer: 'Keep this footer' }
    },
    identity: { shortDesc: 'Updated description' },
    contact: { email: 'new@example.com' }
  });

  assert.equal(mapped.tenant_id, 'tenant-test');
  assert.equal(mapped.name, 'Anchor Updated');
  assert.equal(mapped.legal_name, 'Anchor Hospitality Pvt Ltd');
  assert.equal(mapped.profile_version, 4);
  assert.deepEqual(mapped.data.identity, { shortDesc: 'Updated description' });
  assert.deepEqual(mapped.data.contact, { email: 'new@example.com' });
  assert.deepEqual(mapped.data.receipts, { footer: 'Keep this footer' });
  assert.equal(mapped.data.name, 'Anchor Updated');
  assert.equal(mapped.data.profileVersion, 4);
});

test('tenant profile PATCH preserves unchanged sections and strips credential fields', () => {
  const mapped = formatPatchForTable('tenants', {
    data: {
      identity: { shortDesc: 'Existing' },
      address: { city: 'Mumbai' },
      adminPin: '1234',
      pin: '1234'
    },
    branding: { primaryColor: '#123456' },
    admin_pin: '1234'
  });

  assert.deepEqual(mapped.data.identity, { shortDesc: 'Existing' });
  assert.deepEqual(mapped.data.address, { city: 'Mumbai' });
  assert.deepEqual(mapped.data.branding, { primaryColor: '#123456' });
  assert.equal('adminPin' in mapped.data, false);
  assert.equal('admin_pin' in mapped.data, false);
  assert.equal('pin' in mapped.data, false);
});

test('updateWithStatus reports cloud acknowledgement as synced', async () => {
  const localWrites = [];
  const gateway = new DataGateway({
    isOnline: true,
    localAdapter: { update: (...args) => localWrites.push(args) },
    cloudAdapter: {
      update: async (_collection, _id, patch) => ({ ...patch, cloudVersion: 1 })
    }
  });

  const patch = { tenantId: 'tenant-test', name: 'Updated' };
  const result = await gateway.updateWithStatus('tenants', 'tenant-test', patch);

  assert.equal(result.status, 'synced');
  assert.equal(result.record.cloudVersion, 1);
  assert.equal(localWrites.length, 1);
});

test('updateWithStatus reports a queued cloud failure instead of claiming success', async () => {
  const gateway = new DataGateway({
    isOnline: true,
    localAdapter: { update() {} },
    cloudAdapter: { update: async () => { throw new Error('network unavailable'); } }
  });
  let queued = 0;
  gateway._recordOfflineMutation = () => { queued++; };
  gateway._scheduleFastFlush = () => {};

  const patch = { tenantId: 'tenant-test', contact: { email: 'new@example.com' } };
  const result = await gateway.updateWithStatus('tenants', 'tenant-test', patch);

  assert.equal(result.status, 'queued');
  assert.equal(result.record, patch);
  assert.match(result.error.message, /network unavailable/);
  assert.equal(queued, 1);
});

test('legacy update keeps its existing record return contract', async () => {
  const gateway = new DataGateway({
    isOnline: true,
    localAdapter: { update() {} },
    cloudAdapter: { update: async (_collection, _id, patch) => ({ ...patch, confirmed: true }) }
  });

  const result = await gateway.update('tenants', 'tenant-test', { name: 'Legacy caller' });
  assert.equal(result.confirmed, true);
});
