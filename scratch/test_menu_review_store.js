import assert from 'node:assert/strict';
import { offlineStore } from '../businessos/platform/offline_store/offlineStore.js';
import { menuReviewStore } from '../businessos/platform/kitchen/menuReviewStore.js';

const tenantId = 'tenant-menu-review-test';
const baselineItems = [{ id: 'menu-old', itemCode: 'MENU-OLD', itemName: 'Old Dish', tenantId }];
const baselineRecipes = [{ id: 'recipe-old', recipeName: 'Old Recipe', ingredients: [], tenantId }];
offlineStore.setCollection('kitchen_menu_items', baselineItems);
offlineStore.setCollection('recipes', baselineRecipes);
offlineStore.setCollection('menu_categories', []);

menuReviewStore.begin({
  tenantId,
  menuItems: baselineItems,
  categories: [],
  recipes: baselineRecipes
});

const draftItems = [{ ...baselineItems[0], sellingPrice: 120 }, {
  id: 'menu-new', itemCode: 'MENU-NEW', itemName: 'New Dish', tenantId
}, {
  id: 'menu-fail', itemCode: 'MENU-FAIL', itemName: 'Retry Dish', tenantId
}];
menuReviewStore.setCollection('kitchen_menu_items', draftItems, tenantId);
assert.equal(offlineStore.getCollection('kitchen_menu_items').length, 1,
  'staging must not mutate the live local menu collection');
assert.equal(menuReviewStore.getCollection('kitchen_menu_items', tenantId).length, 2,
  'review reads must return staged records');

const operations = menuReviewStore.buildOperations();
assert.equal(operations.filter(o => o.collection === 'kitchen_menu_items').length, 3);
assert.equal(operations.find(o => o.key === 'MENU-NEW').op, 'CREATE');
assert.equal(operations.find(o => o.key === 'MENU-OLD').op, 'UPDATE');

const cloud = new Map();
let firstCreate = true;
let failBeforeCreate = true;
globalThis.window = {
  __APP__: {
    platform: {
      dataGateway: {
        isOnline: true,
        cloudAdapter: {
          async getCollection(collection) {
            return { success: true, data: [...cloud.entries()].filter(([key]) => key.startsWith(collection + ':')).map(([, value]) => value) };
          },
          async create(collection, record) {
            if (collection === 'kitchen_menu_items' && record.itemCode === 'MENU-FAIL' && failBeforeCreate) {
              failBeforeCreate = false;
              throw new Error('simulated temporary network failure before commit');
            }
            cloud.set(collection + ':' + (record.itemCode || record.id || record.categoryCode), structuredClone(record));
            if (collection === 'kitchen_menu_items' && record.itemCode === 'MENU-NEW' && firstCreate) {
              firstCreate = false;
              throw new Error('simulated timeout after server commit');
            }
            return record;
          },
          async update(collection, id, record) {
            cloud.set(collection + ':' + id, structuredClone(record));
            return record;
          }
        }
      }
    }
  }
};

// Pre-existing cloud record for the old item means it must be updated, not duplicated.
cloud.set('kitchen_menu_items:MENU-OLD', { ...baselineItems[0], sellingPrice: 100 });
const firstResult = await menuReviewStore.syncApproved();
assert.equal(firstResult.success, false, 'a real failed create must remain visible in the manifest');
assert.equal(firstResult.counts.failed, 1);
const result = await menuReviewStore.retryFailed();
assert.equal(result.success, true, 'retry should complete the previously failed create');
assert.equal(result.counts.failed, 0);
assert.equal(cloud.size, 3, 'retry recovery must not create duplicate menu rows');
assert.equal(result.manifest.operations.every(o => o.status === 'SYNCED'), true);

menuReviewStore.finish();
assert.equal(offlineStore.getCollection('kitchen_menu_items').length, 2,
  'successful sync promotes the reviewed snapshot to the normal local cache');
assert.equal(menuReviewStore.isActive(tenantId), false);

console.log('PASS: local isolation, deterministic operations, timeout recovery, failed-item retry, and promotion');
