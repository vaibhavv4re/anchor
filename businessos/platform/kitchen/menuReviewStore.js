/**
 * Local-only Menu Review Store.
 *
 * Keeps workbook changes in a separate browser-persisted namespace until an
 * explicit manager sync. It deliberately never uses DataGateway while staging.
 */
import { offlineStore } from '../offline_store/offlineStore.js';

const SESSION_KEY = 'menu_review_session';
const MANIFEST_KEY = 'menu_review_sync_manifest';

function read(key) {
  return offlineStore.getCollection(key);
}
function write(key, value) {
  offlineStore.setCollection(key, value);
  return value;
}
function clone(value) {
  return JSON.parse(JSON.stringify(value ?? []));
}

export const menuReviewStore = {
  isActive(tenantId = null) {
    const s = read(SESSION_KEY);
    return Boolean(s?.active && (!tenantId || !s.tenantId || s.tenantId === tenantId));
  },

  getSession() {
    return read(SESSION_KEY) || null;
  },

  begin({ tenantId, menuItems, categories, recipes, source = 'MASTER_WORKBOOK' }) {
    const existing = read(SESSION_KEY);
    if (existing?.active && read(MANIFEST_KEY)?.sessionId === existing.id) {
      throw new Error('A sync attempt has already started. Retry or discard this review before making further edits.');
    }
    if (existing?.active && existing.tenantId !== tenantId) {
      throw new Error('A Menu Review session is already active for another tenant. Finish or discard it first.');
    }
    const baseline = existing?.baseline || {
      kitchen_menu_items: clone(menuItems),
      menu_categories: clone(categories),
      recipes: clone(recipes)
    };
    const session = {
      id: existing?.id || `menu-review-${Date.now()}`,
      tenantId,
      active: true,
      source,
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      baseline,
      draft: existing?.draft || {
        kitchen_menu_items: clone(menuItems),
        menu_categories: clone(categories),
        recipes: clone(recipes)
      }
    };
    write(SESSION_KEY, session);
    return session;
  },

  getCollection(collection, tenantId = null) {
    const s = read(SESSION_KEY);
    if (!s?.active || (tenantId && s.tenantId && tenantId !== s.tenantId)) return null;
    return clone(s.draft?.[collection] ?? []);
  },

  setCollection(collection, data, tenantId = null) {
    const s = read(SESSION_KEY);
    if (!s?.active || (tenantId && s.tenantId && tenantId !== s.tenantId)) {
      throw new Error('Menu Review is not active for this tenant.');
    }
    if (read(MANIFEST_KEY)?.sessionId === s.id) {
      throw new Error('Menu Review is locked after sync starts. Retry the sync, or discard and re-import to change the draft.');
    }
    s.draft = { ...(s.draft || {}), [collection]: clone(data) };
    s.updatedAt = new Date().toISOString();
    write(SESSION_KEY, s);
    return data;
  },

  getManifest() {
    return read(MANIFEST_KEY) || null;
  },

  setManifest(manifest) {
    write(MANIFEST_KEY, manifest);
    return manifest;
  },

  discard() {
    write(SESSION_KEY, null);
    write(MANIFEST_KEY, null);
  },

  finish() {
    const s = read(SESSION_KEY);
    if (s?.active) {
      // Promote to the normal local cache only after every cloud operation is verified.
      Object.entries(s.draft || {}).forEach(([collection, records]) => {
        offlineStore.setCollection(collection, clone(records));
      });
    }
    write(SESSION_KEY, null);
    write(MANIFEST_KEY, null);
  },

  /**
   * Build deterministic operations. Existing records update by canonical keys;
   * creates use the stable IDs assigned by the workbook importer.
   */
  buildOperations() {
    const s = read(SESSION_KEY);
    if (!s?.active) throw new Error('There is no active Menu Review session.');
    const operations = [];
    const addCollection = (collection, keyOf, cloudCollection = collection) => {
      const before = s.baseline?.[collection] || [];
      const after = s.draft?.[collection] || [];
      const beforeMap = new Map(before.map(x => [String(keyOf(x)), x]));
      after.forEach(record => {
        const key = String(keyOf(record) || '');
        if (!key) throw new Error(`Cannot sync ${collection}: a record has no stable identity.`);
        const prior = beforeMap.get(key);
        if (prior && JSON.stringify(prior) === JSON.stringify(record)) return;
        const op = prior ? 'UPDATE' : 'CREATE';
        const identity = collection === 'kitchen_menu_items'
          ? (record.itemCode || record.item_code || record.id)
          : record.id;
        operations.push({
          id: `${cloudCollection}:${identity}`,
          collection: cloudCollection,
          op,
          key: identity,
          record: clone(record),
          status: 'PENDING',
          attempts: 0,
          error: null
        });
      });
    };
    addCollection('kitchen_menu_items', x => x.itemCode || x.item_code || x.id);
    addCollection('recipes', x => x.id);
    return operations;
  },

  async syncApproved({ onProgress } = {}) {
    const s = read(SESSION_KEY);
    if (!s?.active) throw new Error('No active Menu Review session to sync.');
    const dg = typeof window !== 'undefined' ? window.__APP__?.platform?.dataGateway : null;
    const cloud = dg?.cloudAdapter;
    if (!dg || !cloud) throw new Error('Cloud connection is not initialized. Your review remains safely local.');
    if (dg.isOnline !== true) throw new Error('Cloud connectivity is not confirmed. Reconnect and wait for Anchor to show online before syncing; your review remains local.');

    let manifest = read(MANIFEST_KEY);
    if (!manifest || manifest.sessionId !== s.id) {
      manifest = {
        id: `menu-sync-${s.id}`,
        sessionId: s.id,
        tenantId: s.tenantId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        operations: this.buildOperations()
      };
      write(MANIFEST_KEY, manifest);
    }

    const lookupExisting = async (operation, tenantId) => {
      if (typeof cloud.getCollection !== 'function') throw new Error('Cloud adapter cannot verify existing records safely. Sync has been stopped to prevent duplicates.');
      const response = await cloud.getCollection(operation.collection, tenantId);
      if (response?.success === false || response?.error) throw new Error(response.error || 'Unable to verify cloud records safely.');
      const rows = Array.isArray(response) ? response : (Array.isArray(response?.data) ? response.data : null);
      if (!rows) throw new Error('Cloud lookup returned an unverifiable response. No create was attempted.');
      return rows.find(row => row.id === operation.key || row.itemCode === operation.key || row.item_code === operation.key) || null;
    };

    const report = () => {
      const counts = { total: manifest.operations.length, synced: 0, failed: 0, pending: 0, verifying: 0 };
      manifest.operations.forEach(o => {
        if (o.status === 'SYNCED') counts.synced++;
        else if (o.status === 'FAILED') counts.failed++;
        else if (o.status === 'VERIFY') counts.verifying++;
        else counts.pending++;
      });
      onProgress?.(counts);
      return counts;
    };

    for (const operation of manifest.operations) {
      if (operation.status === 'SYNCED') continue;
      operation.status = 'SYNCING';
      operation.attempts = (operation.attempts || 0) + 1;
      operation.lastAttemptAt = new Date().toISOString();
      manifest.updatedAt = new Date().toISOString();
      write(MANIFEST_KEY, manifest);
      try {
        const tenantId = s.tenantId;
        // Always inspect first. This handles a previous timeout after the server
        // committed but before the browser received its acknowledgement.
        const existing = await lookupExisting(operation, tenantId);
        if (existing) {
          await cloud.update(operation.collection, operation.key, { ...operation.record, tenantId });
        } else {
          try {
            await cloud.create(operation.collection, { ...operation.record, tenantId });
          } catch (createError) {
            // A duplicate-key response can mean the prior timed-out attempt
            // actually committed. Verify and update that exact stable identity.
            const afterCreateError = await lookupExisting(operation, tenantId);
            if (!afterCreateError) throw createError;
            await cloud.update(operation.collection, operation.key, { ...operation.record, tenantId });
          }
        }
        // Acknowledgement is not enough for ambiguous CREATE outcomes: verify the
        // canonical row exists before marking the manifest operation complete.
        const verified = await lookupExisting(operation, tenantId);
        if (!verified) throw new Error('Write returned without a verifiable cloud record.');
        operation.status = 'SYNCED';
        operation.error = null;
        operation.syncedAt = new Date().toISOString();
      } catch (error) {
        operation.status = 'FAILED';
        operation.error = String(error?.message || error);
      }
      manifest.updatedAt = new Date().toISOString();
      write(MANIFEST_KEY, manifest);
      report();
    }

    const counts = report();
    if (counts.failed || counts.pending || counts.verifying) {
      return { success: false, counts, manifest };
    }
    return { success: true, counts, manifest };
  },

  async retryFailed({ onProgress } = {}) {
    const manifest = read(MANIFEST_KEY);
    if (!manifest) throw new Error('There is no previous sync attempt to retry.');
    manifest.operations.forEach(o => {
      if (o.status === 'FAILED' || o.status === 'VERIFY' || o.status === 'PENDING') o.status = 'PENDING';
    });
    write(MANIFEST_KEY, manifest);
    return this.syncApproved({ onProgress });
  }
};
