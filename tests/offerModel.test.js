import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';
import { platformEventBus } from '../businessos/platform/events/platformEvents.js';
import { offerModel } from '../businessos/platform/offers/offerModel.js';
import { OfferWindowWatcher } from '../businessos/platform/offers/offerWindowWatcher.js';
import { catalogHasPermission } from '../businessos/platform/authorization/roleCatalog.js';
import { canAccessCollection } from '../server/src/security/collectionPermissions.mjs';

const TENANT = 'tenant-test';

let previousOffers = null;

beforeEach(() => {
  previousOffers = offlineStore.getCollection('offers');
  offlineStore.setCollection('offers', []);
  delete globalThis.window;
});

afterEach(() => {
  delete globalThis.window;
  offlineStore.setCollection('offers', previousOffers || []);
});

test('saveOffer creates a normalized tenant-scoped offer and persists locally without a gateway', async () => {
  const events = [];
  const unsubscribe = platformEventBus.subscribe('offers:changed', (envelope) => events.push(envelope.payload));
  try {
    const { record, status } = await offerModel.saveOffer({
      name: 'Happy Hour 20%',
      code: 'hh20',
      type: 'PERCENT',
      percent: 20,
      timeWindows: [{ start: '18:00', end: '23:00' }],
      daysOfWeek: '4,5'
    }, { tenantId: TENANT, actor: 'Admin' });

    assert.equal(status, 'local');
    assert.ok(record.id.startsWith('offer-'));
    assert.equal(record.code, 'HH20');
    assert.equal(record.tenantId, TENANT);
    assert.equal(record.tenant_id, TENANT);
    assert.equal(record.version, 1);
    assert.equal(record.createdBy, 'Admin');
    assert.deepEqual(record.schedule.daysOfWeek, [4, 5]);
    assert.equal(record.benefit.percent, 20);
    assert.equal(record.allowWithCashierDiscount, true);
    assert.ok(record.createdAt);
    assert.equal(record.created_at, record.createdAt);

    const stored = offlineStore.getCollection('offers');
    assert.equal(stored.length, 1);
    assert.equal(stored[0].id, record.id);

    assert.equal(offerModel.getAll(TENANT).length, 1);
    assert.equal(offerModel.getAll('other-tenant').length, 0);
    assert.equal(offerModel.getById(record.id, TENANT).name, 'Happy Hour 20%');
    assert.equal(offerModel.getById(record.id, 'other-tenant'), null);

    assert.equal(events.length, 1);
    assert.equal(events[0].action, 'created');
    assert.equal(events[0].offerId, record.id);
    assert.equal(events[0].source, 'local');
  } finally {
    unsubscribe();
  }
});

test('saveOffer updates an existing offer, bumps version and preserves createdAt', async () => {
  const { record: first } = await offerModel.saveOffer({
    name: 'Flat V1', type: 'FLAT', amount: 25
  }, { tenantId: TENANT });

  const { record: second, status } = await offerModel.saveOffer({
    id: first.id, name: 'Flat V2', type: 'FLAT', amount: 40
  }, { tenantId: TENANT });

  assert.equal(status, 'local');
  assert.equal(second.id, first.id);
  assert.equal(second.version, 2);
  assert.equal(second.createdAt, first.createdAt);
  assert.equal(second.name, 'Flat V2');
  assert.equal(second.benefit.amount, 40);
  assert.equal(offlineStore.getCollection('offers').length, 1);
  assert.equal(offerModel.getById(first.id, TENANT).version, 2);
});

test('duplicate codes are rejected among active offers and freed after archive', async () => {
  const { record: first } = await offerModel.saveOffer({
    name: 'First', code: 'DUP', type: 'PERCENT', percent: 10
  }, { tenantId: TENANT });

  await assert.rejects(
    () => offerModel.saveOffer({ name: 'Second', code: 'dup', type: 'PERCENT', percent: 5 }, { tenantId: TENANT }),
    /OFFER_CODE_DUPLICATE/
  );
  assert.equal(offlineStore.getCollection('offers').length, 1);

  await offerModel.setStatus(first.id, 'ARCHIVED', { tenantId: TENANT });

  const { record: third } = await offerModel.saveOffer({
    name: 'Third', code: 'DUP', type: 'PERCENT', percent: 5
  }, { tenantId: TENANT });
  assert.equal(third.code, 'DUP');
  assert.equal(offlineStore.getCollection('offers').length, 2);
});

test('validation failures reject and leave the collection untouched', async () => {
  await assert.rejects(
    () => offerModel.saveOffer({ name: '   ' }, { tenantId: TENANT }),
    /OFFER_NAME_REQUIRED/
  );
  await assert.rejects(
    () => offerModel.saveOffer({ name: 'Bad %', type: 'PERCENT', percent: 0 }, { tenantId: TENANT }),
    /OFFER_PERCENT_INVALID/
  );
  assert.equal(offlineStore.getCollection('offers').length, 0);
});

test('setStatus updates lifecycle, bumps version and publishes offers:changed', async () => {
  const events = [];
  const unsubscribe = platformEventBus.subscribe('offers:changed', (envelope) => events.push(envelope.payload));
  try {
    const { record } = await offerModel.saveOffer({
      name: 'Pause Me', type: 'PERCENT', percent: 10
    }, { tenantId: TENANT });

    const paused = await offerModel.setStatus(record.id, 'paused', { tenantId: TENANT });
    assert.equal(paused.record.status, 'PAUSED');
    assert.equal(paused.record.version, 2);
    assert.equal(paused.status, 'local');
    assert.equal(offerModel.getById(record.id, TENANT).status, 'PAUSED');
    assert.equal(events.at(-1).action, 'status');
    assert.equal(events.at(-1).offerId, record.id);
    assert.equal(events.at(-1).status, 'PAUSED');

    await assert.rejects(
      () => offerModel.setStatus(record.id, 'RUNNING', { tenantId: TENANT }),
      /OFFER_STATUS_INVALID/
    );
    await assert.rejects(
      () => offerModel.setStatus('missing-id', 'PAUSED', { tenantId: TENANT }),
      /OFFER_NOT_FOUND/
    );

    const archived = await offerModel.archiveOffer(record.id, { tenantId: TENANT });
    assert.equal(archived.record.status, 'ARCHIVED');
    assert.equal(archived.record.version, 3);
  } finally {
    unsubscribe();
  }
});

test('getOffersWithState orders running offers first by priority and reports derived state', async () => {
  const { record: low } = await offerModel.saveOffer({
    name: 'Low', type: 'PERCENT', percent: 10, priority: 1
  }, { tenantId: TENANT });
  const { record: high } = await offerModel.saveOffer({
    name: 'High', type: 'PERCENT', percent: 10, priority: 10
  }, { tenantId: TENANT });
  const { record: paused } = await offerModel.saveOffer({
    name: 'Paused', type: 'PERCENT', percent: 10, priority: 50, status: 'PAUSED'
  }, { tenantId: TENANT });

  const now = new Date('2026-01-15T05:00:00Z');
  const rows = offerModel.getOffersWithState(TENANT, now);
  assert.deepEqual(rows.map((r) => r.offer.id), [high.id, low.id, paused.id]);
  assert.equal(rows[0].state.phase, 'RUNNING');
  assert.equal(rows[0].state.active, true);
  assert.equal(rows[2].state.phase, 'PAUSED');
  assert.equal(rows[2].state.active, false);

  const active = offerModel.getActiveOffers(TENANT, now);
  assert.deepEqual(active.map((o) => o.id), [high.id, low.id]);
});

test('cloud DataGateway owns the local mirror and sync status is surfaced', async () => {
  const calls = [];
  const fakeGateway = {
    async createWithStatus(entity, record) {
      calls.push({ op: 'create', entity, id: record.id });
      return { status: 'queued' };
    },
    async updateWithStatus(entity, id, patch) {
      calls.push({ op: 'update', entity, id, patch });
      return { status: 'synced' };
    }
  };
  globalThis.window = { __APP__: { platform: { dataGateway: fakeGateway } } };

  const { record, status } = await offerModel.saveOffer({
    name: 'Cloud Offer', code: 'CLD', type: 'PERCENT', percent: 15
  }, { tenantId: TENANT });
  assert.equal(status, 'queued');
  assert.deepEqual(calls.map((c) => [c.op, c.entity, c.id]), [['create', 'offers', record.id]]);
  // The model must NOT write offlineStore directly when DataGateway is present;
  // the gateway's localAdapter owns the mirror (here the fake does not write it).
  assert.equal(offlineStore.getCollection('offers').length, 0);

  // Seed the mirror the way the gateway's localAdapter would, then update.
  offlineStore.setCollection('offers', [{ ...record }]);
  const { record: updated, status: updateStatus } = await offerModel.saveOffer({
    id: record.id, name: 'Cloud Offer v2', code: 'CLD', type: 'PERCENT', percent: 15
  }, { tenantId: TENANT });
  assert.equal(updateStatus, 'synced');
  assert.equal(updated.version, 2);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].op, 'update');
  assert.equal(calls[1].entity, 'offers');
  assert.equal(calls[1].id, record.id);
});

test('LAN-authoritative gateway failure rejects without phantom local write or event', async () => {
  const fakeGateway = {
    async createWithStatus() { throw new Error('LAN server unreachable: split-brain write rejected'); },
    async updateWithStatus() { throw new Error('LAN server unreachable: split-brain write rejected'); }
  };
  globalThis.window = { __APP__: { platform: { dataGateway: fakeGateway } } };

  const events = [];
  const unsubscribe = platformEventBus.subscribe('offers:changed', (envelope) => events.push(envelope.payload));
  try {
    await assert.rejects(
      () => offerModel.saveOffer({ name: 'Offline LAN', type: 'PERCENT', percent: 10 }, { tenantId: TENANT }),
      /LAN server unreachable/
    );
    assert.equal(offlineStore.getCollection('offers').length, 0);
    assert.equal(events.length, 0);
  } finally {
    unsubscribe();
  }
});

test('OfferWindowWatcher schedules at the next boundary and publishes offer:window_changed', () => {
  const offer = {
    id: 'offer-hh',
    name: 'Happy Hour',
    type: 'PERCENT',
    status: 'ACTIVE',
    schedule: {
      daysOfWeek: [4],
      timeWindows: [{ start: '18:00', end: '23:00' }],
      timezone: 'Asia/Kolkata'
    }
  };
  let scheduled = null;
  let cleared = null;
  let current = new Date('2026-01-15T12:00:00Z'); // Thu 17:30 IST, 30 min before the 18:00 start
  const published = [];
  const fakeBus = { publish: (type, payload) => published.push({ type, payload }) };

  const watcher = new OfferWindowWatcher({
    getOffers: () => [offer],
    eventBus: fakeBus,
    nowProvider: () => current,
    setTimeoutFn: (fn, delay) => { scheduled = { fn, delay }; return 42; },
    clearTimeoutFn: (handle) => { cleared = handle; }
  }).start();

  // Boundary start 18:00 IST == 12:30Z; now 12:00Z -> 30 min + 250ms grace.
  assert.ok(scheduled);
  assert.equal(scheduled.delay, 1800000 + 250);

  // Fire the tick just past the boundary: the offer is now running, so the next
  // boundary is its 23:00 IST (17:30Z) end.
  current = new Date('2026-01-15T12:30:01Z');
  scheduled.fn();
  assert.equal(published.length, 1);
  assert.equal(published[0].type, 'offer:window_changed');
  assert.equal(published[0].payload.offerId, 'offer-hh');
  assert.equal(published[0].payload.offerName, 'Happy Hour');
  assert.equal(published[0].payload.kind, 'END');
  assert.equal(scheduled.delay, (Date.parse('2026-01-15T17:30:00Z') - Date.parse('2026-01-15T12:30:01Z')) + 250);

  watcher.stop();
  assert.equal(cleared, 42);

  // A stopped watcher ignores any late tick.
  scheduled.fn();
  assert.equal(published.length, 1);
});

test('manager is granted offer authoring alongside admin/owner/superadmin; read-only roles stay view-only', () => {
  for (const roleId of ['role-superadmin', 'role-admin', 'role-owner', 'role-manager']) {
    assert.equal(catalogHasPermission(roleId, 'offer.view'), true, `${roleId} offer.view`);
    assert.equal(catalogHasPermission(roleId, 'offer.manage'), true, `${roleId} offer.manage`);
    for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
      assert.equal(canAccessCollection(roleId, 'offers', method).allowed, true, `${roleId} ${method} offers`);
    }
  }
  for (const roleId of ['role-waiter', 'role-cashier', 'role-chef', 'role-bartender', 'role-inventory', 'role-retail-manager', 'role-ca']) {
    assert.equal(catalogHasPermission(roleId, 'offer.view'), true, `${roleId} offer.view`);
    assert.equal(catalogHasPermission(roleId, 'offer.manage'), false, `${roleId} offer.manage`);
    assert.equal(canAccessCollection(roleId, 'offers', 'GET').allowed, true, `${roleId} GET offers`);
    assert.equal(canAccessCollection(roleId, 'offers', 'POST').allowed, false, `${roleId} POST offers`);
    assert.equal(canAccessCollection(roleId, 'offers', 'PATCH').allowed, false, `${roleId} PATCH offers`);
  }
});
