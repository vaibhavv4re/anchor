import test from 'node:test';
import assert from 'node:assert/strict';
import { DataGateway } from '../businessos/platform/data/dataGateway.js';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';

function makeGateway(cloudAdapter) {
  const gateway = Object.create(DataGateway.prototype);
  gateway.isOnline = true;
  gateway.cloudAdapter = cloudAdapter;
  gateway._flushInFlight = false;
  gateway._authPaused = false;
  gateway.MAX_JOB_ATTEMPTS = 8;
  gateway.offlineJournal = null;
  return gateway;
}

test('permanent 4xx replay failures are dead-lettered once and retained', async () => {
  const previous = offlineStore.getCollection('offline_journal') || [];
  const job = {
    jobId: 'dead-letter-test', jobType: 'CREATE', entityName: 'inventory_uoms',
    payload: { id: 'uom-dead-test', uomCode: 'BAD' }, syncState: 'QUEUED', attempts: 0
  };
  offlineStore.setCollection('offline_journal', [job]);
  try {
    const gateway = makeGateway({
      async create() { const error = new Error('column does not exist'); error.status = 400; throw error; }
    });
    const result = await gateway.flushOfflineQueue();
    const retained = offlineStore.getCollection('offline_journal').find(x => x.jobId === job.jobId);
    assert.equal(result.failed, 1);
    assert.equal(retained.syncState, 'DEAD');
    assert.equal(retained.payload.uomCode, 'BAD');
    assert.equal(retained.failureClass, 'PERMANENT_4XX');
    assert.equal(retained.nextRetryAt, null);
  } finally {
    offlineStore.setCollection('offline_journal', previous);
  }
});

test('401 pauses the whole queue and successful re-auth resumes retained jobs', async () => {
  const previous = offlineStore.getCollection('offline_journal') || [];
  const job = {
    jobId: 'auth-required-test', jobType: 'CREATE', entityName: 'inventory_uoms',
    payload: { id: 'uom-auth-test', uomCode: 'EA' }, syncState: 'QUEUED', attempts: 0
  };
  offlineStore.setCollection('offline_journal', [job]);
  try {
    let calls = 0;
    const gateway = makeGateway({
      async create() {
        calls += 1;
        if (calls === 1) { const error = new Error('JWT expired'); error.status = 401; throw error; }
        return { id: 'uom-auth-test' };
      }
    });
    const first = await gateway.flushOfflineQueue();
    assert.equal(first.failed, 1);
    assert.equal(gateway._authPaused, true);
    assert.equal(offlineStore.getCollection('offline_journal')[0].syncState, 'AUTH_REQUIRED');

    const resumed = await gateway.resumeAfterAuthentication();
    assert.equal(resumed.flushed, 1);
    assert.equal(gateway._authPaused, false);
    assert.equal(offlineStore.getCollection('offline_journal')[0].syncState, 'SYNCED');
    assert.equal(calls, 2);
  } finally {
    offlineStore.setCollection('offline_journal', previous);
  }
});
