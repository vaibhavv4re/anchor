import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OFFER_TYPES,
  OFFER_STACKING,
  OFFER_STATUSES,
  DEFAULT_TIMEZONE,
  normalizeOffer,
  getZonedParts,
  shiftDateKey,
  weekdayOfDateKey,
  zonedWallTimeToUtcMs,
  isOfferActiveAt,
  deriveOfferState,
  getNextOfferBoundary,
  getActiveOffers,
  resolveItemDomain,
  offerAppliesToItem,
  evaluateOfferForLine,
  evaluateLineOffers,
  evaluateMenuItemOffer,
  resolveOfferAddQuantity,
  evaluateCartOffers,
  computeMenuOverlay,
  buildLineDiscountRecord,
  buildOfferDiscountRecords
} from '../businessos/platform/offers/offerEngine.js';
import { TaxConfigurationModel } from '../businessos/platform/accounting/taxConfigurationModel.js';

// Asia/Kolkata is UTC+5:30. 2026-01-15 is a Thursday (weekday 4).
const THU = '2026-01-15';
const TZ = 'Asia/Kolkata';
const mk = (raw = {}) => normalizeOffer({
  name: 'Test Offer',
  type: OFFER_TYPES.PERCENT,
  percent: 10,
  ...raw
});

/* -------------------------------------------------------------------------- */
/* Normalization                                                              */
/* -------------------------------------------------------------------------- */

test('normalizeOffer produces the canonical record and defaults', () => {
  const normalized = normalizeOffer({
    name: '  Happy Hour  ',
    code: 'hh1',
    type: 'percent',
    percent: '20',
    categories: 'Cocktails, Mocktails',
    daysOfWeek: '5, 4, 4',
    timeWindows: [{ start: '18:00', end: '23:00' }],
    pricingModes: 'weight, piece'
  });

  assert.equal(normalized.name, 'Happy Hour');
  assert.equal(normalized.code, 'HH1');
  assert.equal(normalized.type, 'PERCENT');
  assert.equal(normalized.offerType, 'PERCENT');
  assert.equal(normalized.status, 'ACTIVE');
  assert.equal(normalized.stacking, 'EXCLUSIVE');
  assert.equal(normalized.benefit.percent, 20);
  assert.deepEqual(normalized.scope.categories, ['Cocktails', 'Mocktails']);
  assert.deepEqual(normalized.scope.pricingModes, ['WEIGHT', 'PIECE']);
  assert.deepEqual(normalized.schedule.daysOfWeek, [4, 5]);
  assert.equal(normalized.schedule.timezone, DEFAULT_TIMEZONE);
  assert.equal(normalized.scope.domain, 'ALL');
  assert.equal(normalized.scope.minLineQty, 1);
  assert.deepEqual(normalized.caps, { maxDiscountAmount: null, maxPerSession: null });
  assert.equal(normalized.allowWithCashierDiscount, true);
});

test('normalizeOffer rejects invalid input with coded errors', () => {
  assert.throws(() => normalizeOffer({ type: 'PERCENT', percent: 10 }), /OFFER_NAME_REQUIRED/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'MAGIC' }), /OFFER_TYPE_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', status: 'LIVE' }), /OFFER_STATUS_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', stacking: 'CHAIN' }), /OFFER_STACKING_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'BOGO', buyQty: 1, freeQty: 0 }), /OFFER_BOGO_QTY_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'BOGO', buyQty: 1.5, freeQty: 1 }), /OFFER_BOGO_QTY_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'PERCENT', percent: 0 }), /OFFER_PERCENT_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'PERCENT', percent: 150 }), /OFFER_PERCENT_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'FLAT', amount: 0 }), /OFFER_AMOUNT_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'FIXED_PRICE', fixedPrice: -1 }), /OFFER_FIXED_PRICE_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'PERCENT', percent: 10, startDate: '2026-02-30' }), /OFFER_DATE_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'PERCENT', percent: 10, startDate: '2026-02-10', endDate: '2026-02-01' }), /OFFER_DATE_RANGE_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'PERCENT', percent: 10, daysOfWeek: [7] }), /OFFER_DAY_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'PERCENT', percent: 10, timeWindows: [{ start: '25:00', end: '02:00' }] }), /OFFER_TIME_WINDOW_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'PERCENT', percent: 10, timezone: 'Mars/Olympus' }), /OFFER_TIMEZONE_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'PERCENT', percent: 10, domain: 'KITCHEN' }), /OFFER_SCOPE_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'PERCENT', percent: 10, minLineQty: 0 }), /OFFER_SCOPE_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'PERCENT', percent: 10, maxDiscountAmount: -5 }), /OFFER_CAP_INVALID/);
  assert.throws(() => normalizeOffer({ name: 'X', type: 'PERCENT', percent: 10, maxPerSession: 0 }), /OFFER_CAP_INVALID/);
});

/* -------------------------------------------------------------------------- */
/* Timezone helpers                                                           */
/* -------------------------------------------------------------------------- */

test('timezone helpers evaluate in Asia/Kolkata', () => {
  // IST midnight Jan 15 == 18:30Z Jan 14.
  const parts = getZonedParts(new Date('2026-01-14T18:30:00Z'), TZ);
  assert.equal(parts.dateKey, THU);
  assert.equal(parts.weekday, 4);
  assert.equal(parts.hour, 0);
  assert.equal(parts.minutesOfDay, 0);

  assert.equal(weekdayOfDateKey(THU), 4);
  assert.equal(shiftDateKey(THU, -1), '2026-01-14');
  assert.equal(shiftDateKey(THU, 1), '2026-01-16');
  assert.equal(zonedWallTimeToUtcMs(THU, 18 * 60, TZ), Date.parse('2026-01-15T12:30:00Z'));
  assert.equal(zonedWallTimeToUtcMs(THU, 0, TZ), Date.parse('2026-01-14T18:30:00Z'));
});

/* -------------------------------------------------------------------------- */
/* Window semantics                                                           */
/* -------------------------------------------------------------------------- */

test('time windows are start-inclusive and end-exclusive', () => {
  const happyHour = mk({ daysOfWeek: [4], timeWindows: [{ start: '18:00', end: '23:00' }] });

  assert.equal(isOfferActiveAt(happyHour, '2026-01-15T12:29:00Z'), false); // 17:59 IST
  assert.equal(isOfferActiveAt(happyHour, '2026-01-15T12:30:00Z'), true);  // 18:00 IST inclusive
  assert.equal(isOfferActiveAt(happyHour, '2026-01-15T17:29:00Z'), true);  // 22:59 IST
  assert.equal(isOfferActiveAt(happyHour, '2026-01-15T17:30:00Z'), false); // 23:00 IST exclusive
  // Friday 18:30 IST is not in daysOfWeek [4].
  assert.equal(isOfferActiveAt(happyHour, '2026-01-16T13:00:00Z'), false);
});

test('cross-midnight windows are anchored to their start day', () => {
  const lateNight = mk({ daysOfWeek: [4], timeWindows: [{ start: '22:00', end: '02:00' }] });

  assert.equal(isOfferActiveAt(lateNight, '2026-01-15T16:29:00Z'), false); // Thu 21:59 IST
  assert.equal(isOfferActiveAt(lateNight, '2026-01-15T17:30:00Z'), true);  // Thu 23:00 IST
  assert.equal(isOfferActiveAt(lateNight, '2026-01-15T19:30:00Z'), true);  // Fri 01:00 IST (Thu spillover)
  assert.equal(isOfferActiveAt(lateNight, '2026-01-15T20:30:00Z'), false); // Fri 02:00 IST exclusive
  // Wednesday anchor is not allowed, so neither Wed night nor Thu 01:00 is active.
  assert.equal(isOfferActiveAt(lateNight, '2026-01-14T17:30:00Z'), false); // Wed 23:00 IST
  assert.equal(isOfferActiveAt(lateNight, '2026-01-14T19:30:00Z'), false); // Thu 01:00 IST (Wed spillover)
});

test('start === end means all day and empty windows mean always on', () => {
  const allDayThu = mk({ daysOfWeek: [4], timeWindows: [{ start: '00:00', end: '00:00' }] });
  assert.equal(isOfferActiveAt(allDayThu, '2026-01-15T05:00:00Z'), true);  // Thu 10:30 IST
  assert.equal(isOfferActiveAt(allDayThu, '2026-01-15T18:29:00Z'), true);  // Thu 23:59 IST
  assert.equal(isOfferActiveAt(allDayThu, '2026-01-15T18:30:00Z'), false); // Fri 00:00 IST
  assert.equal(isOfferActiveAt(allDayThu, '2026-01-16T05:00:00Z'), false); // Fri 10:30 IST

  const always = mk({});
  assert.equal(isOfferActiveAt(always, '2020-01-01T00:00:00Z'), true);
});

test('date range is inclusive of start/end calendar days in the offer timezone', () => {
  const oneDay = mk({ startDate: '2026-01-15', endDate: '2026-01-15' });

  assert.equal(isOfferActiveAt(oneDay, '2026-01-14T18:29:00Z'), false); // Jan 14 23:59 IST
  assert.equal(isOfferActiveAt(oneDay, '2026-01-15T05:00:00Z'), true);  // Jan 15 10:30 IST
  assert.equal(isOfferActiveAt(oneDay, '2026-01-15T18:29:00Z'), true);  // Jan 15 23:59 IST
  assert.equal(isOfferActiveAt(oneDay, '2026-01-15T18:30:00Z'), false); // Jan 16 00:00 IST
});

/* -------------------------------------------------------------------------- */
/* Derived state & boundaries                                                 */
/* -------------------------------------------------------------------------- */

test('deriveOfferState reports PAUSED and ARCHIVED before evaluating schedule', () => {
  const paused = deriveOfferState({ id: 'offer-p', name: 'Paused', status: 'PAUSED' }, '2026-01-15T12:30:00Z');
  assert.equal(paused.phase, 'PAUSED');
  assert.equal(paused.active, false);
  assert.equal(paused.reason, 'OFFER_PAUSED');

  const archived = deriveOfferState({ id: 'offer-a', name: 'Archived', status: 'ARCHIVED' }, '2026-01-15T12:30:00Z');
  assert.equal(archived.phase, 'ARCHIVED');
  assert.equal(archived.active, false);
  assert.equal(archived.reason, 'OFFER_ARCHIVED');
});

test('deriveOfferState reports RUNNING with the current window and next end', () => {
  const offer = mk({ id: 'offer-hh', name: 'Happy Hour', daysOfWeek: [4], timeWindows: [{ start: '18:00', end: '23:00' }] });
  const state = deriveOfferState(offer, '2026-01-15T13:00:00Z'); // Thu 18:30 IST

  assert.equal(state.phase, 'RUNNING');
  assert.equal(state.active, true);
  assert.equal(state.reason, null);
  assert.equal(state.nextEndAt, '2026-01-15T17:30:00.000Z');
  assert.equal(state.nextStartAt, null);
  assert.deepEqual(state.currentWindow, {
    startAt: '2026-01-15T12:30:00.000Z',
    endAt: '2026-01-15T17:30:00.000Z'
  });
});

test('deriveOfferState reports OUTSIDE_WINDOW with the next start', () => {
  const offer = mk({ id: 'offer-hh', name: 'Happy Hour', daysOfWeek: [4], timeWindows: [{ start: '18:00', end: '23:00' }] });
  const state = deriveOfferState(offer, '2026-01-15T05:00:00Z'); // Thu 10:30 IST

  assert.equal(state.phase, 'OUTSIDE_WINDOW');
  assert.equal(state.active, false);
  assert.equal(state.reason, 'OUTSIDE_TIME_WINDOW');
  assert.equal(state.nextStartAt, '2026-01-15T12:30:00.000Z');
  assert.equal(state.nextEndAt, null);
});

test('deriveOfferState reports SCHEDULED before startDate and EXPIRED after endDate', () => {
  const future = mk({ id: 'offer-f', startDate: '2026-02-01' });
  const scheduled = deriveOfferState(future, '2026-01-15T05:00:00Z');
  assert.equal(scheduled.phase, 'SCHEDULED');
  assert.equal(scheduled.active, false);
  assert.equal(scheduled.reason, 'OFFER_NOT_STARTED');
  assert.equal(scheduled.nextStartAt, '2026-01-31T18:30:00.000Z'); // Feb 1 00:00 IST

  const past = mk({ id: 'offer-x', startDate: '2026-01-01', endDate: '2026-01-10' });
  const expired = deriveOfferState(past, '2026-01-15T05:00:00Z');
  assert.equal(expired.phase, 'EXPIRED');
  assert.equal(expired.active, false);
  assert.equal(expired.reason, 'OFFER_EXPIRED');
  assert.equal(expired.nextStartAt, null);
});

test('getNextOfferBoundary returns the earliest start or end across offers', () => {
  const happy = mk({ id: 'offer-hh', name: 'Happy Hour', daysOfWeek: [4], timeWindows: [{ start: '18:00', end: '23:00' }] });
  const late = mk({ id: 'offer-late', name: 'Late Night', daysOfWeek: [4], timeWindows: [{ start: '21:00', end: '22:00' }] });

  const both = getNextOfferBoundary([happy, late], '2026-01-15T13:00:00Z'); // Thu 18:30 IST
  assert.equal(both.kind, 'START');
  assert.equal(both.offerId, 'offer-late');
  assert.equal(both.offerName, 'Late Night');
  assert.equal(both.offerType, 'PERCENT');
  assert.equal(both.at, '2026-01-15T15:30:00.000Z'); // 21:00 IST
  assert.equal(both.timestamp, Date.parse('2026-01-15T15:30:00.000Z'));

  const endOnly = getNextOfferBoundary([happy], '2026-01-15T14:30:00Z'); // Thu 20:00 IST
  assert.equal(endOnly.kind, 'END');
  assert.equal(endOnly.offerId, 'offer-hh');
  assert.equal(endOnly.at, '2026-01-15T17:30:00.000Z');

  assert.equal(getNextOfferBoundary([], '2026-01-15T13:00:00Z'), null);
  assert.equal(getNextOfferBoundary([{ ...happy, status: 'PAUSED' }], '2026-01-15T13:00:00Z'), null);
  assert.equal(getNextOfferBoundary([mk({ id: 'offer-open' })], '2026-01-15T13:00:00Z'), null);
});

test('getActiveOffers filters by status/window and sorts by priority then id', () => {
  const low = mk({ id: 'offer-low', priority: 1 });
  const high = mk({ id: 'offer-high', priority: 10 });
  const paused = mk({ id: 'offer-paused', priority: 99, status: 'PAUSED' });
  const night = mk({ id: 'offer-night', priority: 50, daysOfWeek: [4], timeWindows: [{ start: '22:00', end: '23:00' }] });

  const morning = getActiveOffers([low, high, paused, night], '2026-01-15T05:00:00Z');
  assert.deepEqual(morning.map((o) => o.id), ['offer-high', 'offer-low']);

  const lateEvening = getActiveOffers([low, high, paused, night], '2026-01-15T17:00:00Z'); // Thu 22:30 IST
  assert.deepEqual(lateEvening.map((o) => o.id), ['offer-night', 'offer-high', 'offer-low']);

  const tieA = mk({ id: 'offer-a', priority: 0 });
  const tieB = mk({ id: 'offer-b', priority: 0 });
  assert.deepEqual(getActiveOffers([tieB, tieA], '2026-01-15T05:00:00Z').map((o) => o.id), ['offer-a', 'offer-b']);
});

/* -------------------------------------------------------------------------- */
/* Scope matching                                                             */
/* -------------------------------------------------------------------------- */

test('offer scope matches fiscal domain, categories, items, exclusions and pricing modes', () => {
  const foodItem = { itemCode: 'FOOD-1', category: 'BREADS' };
  const barItem = { itemCode: 'BAR-1', category: 'SINGLE MALT', fiscalClassification: 'ALCOHOL_SPIRITS' };

  assert.equal(resolveItemDomain(foodItem), 'FOOD');
  assert.equal(resolveItemDomain(barItem), 'BAR');
  assert.equal(resolveItemDomain({}, { domain: 'BAR' }), 'BAR');

  const barOnly = mk({ domain: 'BAR' });
  assert.equal(offerAppliesToItem(barOnly, barItem), true);
  assert.equal(offerAppliesToItem(barOnly, foodItem), false);

  const breadsOnly = mk({ categories: ['breads'] });
  assert.equal(offerAppliesToItem(breadsOnly, foodItem), true);
  assert.equal(offerAppliesToItem(breadsOnly, barItem), false);

  const itemOnly = mk({ itemCodes: ['food-1'] });
  assert.equal(offerAppliesToItem(itemOnly, foodItem), true);
  assert.equal(offerAppliesToItem(itemOnly, barItem), false);

  const excluded = mk({ itemCodes: ['FOOD-1'], excludeItemCodes: ['FOOD-1'] });
  assert.equal(offerAppliesToItem(excluded, foodItem), false);

  const union = mk({ categories: ['DRINKS'], itemCodes: ['FOOD-1'] });
  assert.equal(offerAppliesToItem(union, foodItem), true);
  assert.equal(offerAppliesToItem(union, { itemCode: 'X-1', category: 'drinks' }), true);
  assert.equal(offerAppliesToItem(union, barItem), false);

  const weightOnly = mk({ pricingModes: ['weight'] });
  assert.equal(offerAppliesToItem(weightOnly, { itemCode: 'K-1', pricingMode: 'WEIGHT' }), true);
  assert.equal(offerAppliesToItem(weightOnly, { itemCode: 'K-1', pricingMode: 'PIECE' }), false);
  assert.equal(offerAppliesToItem(weightOnly, { itemCode: 'K-1' }), false);

  const minQty = mk({ minLineQty: 2 });
  const line = { lineItemId: 'L1', itemCode: 'FOOD-1', category: 'BREADS', quantity: 1, unitPrice: 100 };
  assert.equal(evaluateOfferForLine(minQty, line, '2026-01-15T05:00:00Z'), null);
  assert.ok(evaluateOfferForLine(minQty, { ...line, quantity: 2 }, '2026-01-15T05:00:00Z'));
});

/* -------------------------------------------------------------------------- */
/* Benefit math                                                               */
/* -------------------------------------------------------------------------- */

test('BOGO computes free units from buy+free bundles', () => {
  const bogo11 = mk({ id: 'offer-bogo', code: 'BOGO11', name: 'Buy 1 Get 1', type: 'BOGO', buyQty: 1, freeQty: 1 });
  const now = '2026-01-15T05:00:00Z';
  const line = (quantity) => ({ lineItemId: 'L1', itemCode: 'PIZZA-1', category: 'PIZZA', quantity, unitPrice: 100 });

  const two = evaluateOfferForLine(bogo11, line(2), now);
  assert.equal(two.offerType, 'BOGO');
  assert.equal(two.freeUnits, 1);
  assert.equal(two.discountAmount, 100);
  assert.equal(two.discountPerUnit, 100);
  assert.equal(two.finalLineAmount, 100);
  assert.equal(two.finalUnitPrice, 50);
  assert.equal(two.buyQty, 1);
  assert.equal(two.freeQty, 1);

  assert.equal(evaluateOfferForLine(bogo11, line(1), now), null);
  assert.equal(evaluateOfferForLine(bogo11, line(3), now).discountAmount, 100);
  assert.equal(evaluateOfferForLine(bogo11, line(5), now).discountAmount, 200);
  assert.equal(evaluateOfferForLine(bogo11, line(5), now).freeUnits, 2);

  const bogo21 = mk({ type: 'BOGO', buyQty: 2, freeQty: 1 });
  assert.equal(evaluateOfferForLine(bogo21, line(3), now).discountAmount, 100);
  assert.equal(evaluateOfferForLine(bogo21, line(5), now).discountAmount, 100);
  assert.equal(evaluateOfferForLine(bogo21, line(6), now).discountAmount, 200);
});

test('PERCENT rounds to 2 decimals and clamps at line gross', () => {
  const pct10 = mk({ id: 'offer-pct', code: 'PCT10', name: '10% Off', type: 'PERCENT', percent: 10 });
  const now = '2026-01-15T05:00:00Z';
  const snap = evaluateOfferForLine(pct10, {
    lineItemId: 'L1', itemCode: 'FOOD-1', category: 'BREADS', quantity: 3, unitPrice: 333.33
  }, now);

  assert.equal(snap.offerId, 'offer-pct');
  assert.equal(snap.offerCode, 'PCT10');
  assert.equal(snap.scope, 'LINE');
  assert.equal(snap.lineItemId, 'L1');
  assert.equal(snap.lineGross, 999.99);
  assert.equal(snap.discountAmount, 100);
  assert.equal(snap.discountPerUnit, 33.33);
  assert.equal(snap.finalLineAmount, 899.99);
  assert.equal(snap.finalUnitPrice, 300);
  assert.equal(snap.label, '10% Off');
  assert.equal(snap.cappedBy, null);

  // Zero-quantity and zero-price lines never receive an offer snapshot.
  assert.equal(evaluateOfferForLine(pct10, { lineItemId: 'L1', quantity: 0, unitPrice: 100 }, now), null);
  assert.equal(evaluateOfferForLine(pct10, { lineItemId: 'L1', quantity: 2, unitPrice: 0 }, now), null);
  assert.equal(evaluateOfferForLine({ ...pct10, status: 'PAUSED' }, { lineItemId: 'L1', quantity: 2, unitPrice: 100 }, now), null);
});

test('FLAT clamps per-unit discount to the unit price', () => {
  const flat50 = mk({ type: 'FLAT', amount: 50 });
  const now = '2026-01-15T05:00:00Z';

  const normal = evaluateOfferForLine(flat50, { lineItemId: 'L1', quantity: 2, unitPrice: 100 }, now);
  assert.equal(normal.discountAmount, 100);
  assert.equal(normal.finalLineAmount, 100);

  const clamped = evaluateOfferForLine(flat50, { lineItemId: 'L1', quantity: 2, unitPrice: 30 }, now);
  assert.equal(clamped.discountPerUnit, 30);
  assert.equal(clamped.discountAmount, 60);
  assert.equal(clamped.finalLineAmount, 0);
});

test('FIXED_PRICE only discounts when the target is below the unit price', () => {
  const fixed50 = mk({ type: 'FIXED_PRICE', fixedPrice: 50 });
  const now = '2026-01-15T05:00:00Z';

  const snap = evaluateOfferForLine(fixed50, { lineItemId: 'L1', quantity: 2, unitPrice: 100 }, now);
  assert.equal(snap.discountPerUnit, 50);
  assert.equal(snap.discountAmount, 100);
  assert.equal(snap.finalLineAmount, 100);
  assert.equal(snap.finalUnitPrice, 50);

  assert.equal(evaluateOfferForLine(fixed50, { lineItemId: 'L1', quantity: 1, unitPrice: 50 }, now), null);
  assert.equal(evaluateOfferForLine(fixed50, { lineItemId: 'L1', quantity: 1, unitPrice: 30 }, now), null);

  const free = mk({ type: 'FIXED_PRICE', fixedPrice: 0 });
  const zero = evaluateOfferForLine(free, { lineItemId: 'L1', quantity: 2, unitPrice: 100 }, now);
  assert.equal(zero.discountAmount, 200);
  assert.equal(zero.finalLineAmount, 0);
});

test('maxDiscountAmount caps the line discount and records cappedBy', () => {
  const capped = mk({ type: 'PERCENT', percent: 50, maxDiscountAmount: 60 });
  const snap = evaluateOfferForLine(capped, { lineItemId: 'L1', quantity: 2, unitPrice: 100 }, '2026-01-15T05:00:00Z');

  assert.equal(snap.discountAmount, 60);
  assert.equal(snap.cappedBy, 'MAX_DISCOUNT_AMOUNT');
  assert.equal(snap.finalLineAmount, 140);
});

/* -------------------------------------------------------------------------- */
/* Stacking & competition                                                     */
/* -------------------------------------------------------------------------- */

test('EXCLUSIVE offers compete for the best guest discount with priority/id tie-breaks', () => {
  const now = '2026-01-15T05:00:00Z';
  const line = { lineItemId: 'L1', itemCode: 'FOOD-1', category: 'BREADS', quantity: 1, unitPrice: 1000 };

  const ex10 = mk({ id: 'ex-10', percent: 10, priority: 1 });
  const ex20 = mk({ id: 'ex-20', percent: 20, priority: 0 });
  const exBar = mk({ id: 'ex-bar', percent: 99, domain: 'BAR', priority: 100 });
  const best = evaluateLineOffers(line, [ex10, ex20, exBar], now);
  assert.equal(best.snapshots.length, 1);
  assert.deepEqual(best.offerIds, ['ex-20']);
  assert.equal(best.totalDiscount, 200);
  assert.equal(best.finalLineAmount, 800);
  assert.equal(best.appliedCount, 1);

  const tieHigh = mk({ id: 'offer-tie-a', percent: 10, priority: 5 });
  const tieLow = mk({ id: 'offer-tie-b', percent: 10, priority: 1 });
  assert.deepEqual(evaluateLineOffers(line, [tieLow, tieHigh], now).offerIds, ['offer-tie-a']);

  const sameA = mk({ id: 'offer-a', percent: 10, priority: 0 });
  const sameB = mk({ id: 'offer-b', percent: 10, priority: 0 });
  assert.deepEqual(evaluateLineOffers(line, [sameB, sameA], now).offerIds, ['offer-a']);
});

test('STACKABLE offers apply sequentially on the running net', () => {
  const now = '2026-01-15T05:00:00Z';
  const line = { lineItemId: 'L1', itemCode: 'FOOD-1', category: 'BREADS', quantity: 1, unitPrice: 1000 };

  const stackA = mk({ id: 'stack-10', percent: 10, stacking: 'STACKABLE', priority: 10 });
  const stackB = mk({ id: 'stack-20', percent: 20, stacking: 'STACKABLE', priority: 5 });

  const result = evaluateLineOffers(line, [stackB, stackA], now);
  assert.equal(result.snapshots.length, 2);
  assert.deepEqual(result.offerIds, ['stack-10', 'stack-20']);
  assert.equal(result.snapshots[0].discountAmount, 100);
  assert.equal(result.snapshots[0].lineGross, 1000);
  assert.equal(result.snapshots[1].discountAmount, 180);
  assert.equal(result.snapshots[1].lineGross, 900);
  assert.equal(result.totalDiscount, 280);
  assert.equal(result.finalLineAmount, 720);
  assert.equal(result.appliedCount, 2);
  assert.equal(result.primary.offerId, 'stack-10');
});

test('the winning plan is the larger of the stack chain and best exclusive; ties prefer exclusive', () => {
  const now = '2026-01-15T05:00:00Z';
  const line = { lineItemId: 'L1', itemCode: 'FOOD-1', category: 'BREADS', quantity: 1, unitPrice: 1000 };

  // Stack 145 vs exclusive 200 -> exclusive wins.
  const s10 = mk({ id: 'stack-a', percent: 10, stacking: 'STACKABLE', priority: 10 });
  const s5 = mk({ id: 'stack-b', percent: 5, stacking: 'STACKABLE', priority: 5 });
  const ex20 = mk({ id: 'ex-c', percent: 20, priority: 0 });
  const exclusiveWins = evaluateLineOffers(line, [s10, s5, ex20], now);
  assert.deepEqual(exclusiveWins.offerIds, ['ex-c']);
  assert.equal(exclusiveWins.snapshots.length, 1);
  assert.equal(exclusiveWins.totalDiscount, 200);
  assert.equal(exclusiveWins.finalLineAmount, 800);

  // Stack 360 vs exclusive 300 -> stack wins.
  const s20a = mk({ id: 'stack-20a', percent: 20, stacking: 'STACKABLE', priority: 10 });
  const s20b = mk({ id: 'stack-20b', percent: 20, stacking: 'STACKABLE', priority: 5 });
  const ex30 = mk({ id: 'ex-30', percent: 30, priority: 0 });
  const stackWins = evaluateLineOffers(line, [s20a, s20b, ex30], now);
  assert.deepEqual(stackWins.offerIds, ['stack-20a', 'stack-20b']);
  assert.equal(stackWins.totalDiscount, 360);
  assert.equal(stackWins.finalLineAmount, 640);

  // Stack 100 vs exclusive 100 -> tie prefers the exclusive offer.
  const st10 = mk({ id: 'stack-tie', percent: 10, stacking: 'STACKABLE', priority: 5 });
  const exFlat = mk({ id: 'ex-tie', type: 'FLAT', amount: 100, priority: 0 });
  const tie = evaluateLineOffers(line, [st10, exFlat], now);
  assert.deepEqual(tie.offerIds, ['ex-tie']);
  assert.equal(tie.snapshots.length, 1);
  assert.equal(tie.totalDiscount, 100);

  // No eligible offers -> empty result.
  const none = evaluateLineOffers(line, [mk({ id: 'bar-only', percent: 10, domain: 'BAR' })], now);
  assert.deepEqual(none.snapshots, []);
  assert.equal(none.totalDiscount, 0);
  assert.equal(none.finalLineAmount, 1000);
  assert.equal(none.appliedCount, 0);
});

/* -------------------------------------------------------------------------- */
/* Menu overlay                                                               */
/* -------------------------------------------------------------------------- */

test('menu overlay exposes the best visible offer and BOGO bundle unit price', () => {
  const now = '2026-01-15T05:00:00Z';
  const bogo = mk({ id: 'offer-bogo-menu', code: 'BOGO', name: '1+1 Pizza', type: 'BOGO', buyQty: 1, freeQty: 1, categories: ['PIZZA'] });
  const pct25 = mk({ id: 'offer-25', code: 'PCT25', name: '25% Off', percent: 25 });

  const pizza = { itemCode: 'PIZZA-1', name: 'Margherita', category: 'PIZZA', sellingPrice: 200 };
  const pasta = { itemCode: 'PASTA-1', name: 'Alfredo', category: 'PASTA', sellingPrice: 400 };

  const pizzaOffer = evaluateMenuItemOffer(pizza, [bogo, pct25], now);
  assert.equal(pizzaOffer.type, 'BOGO');
  assert.equal(pizzaOffer.bundleQty, 2);
  assert.equal(pizzaOffer.bundleAmount, 200);
  assert.equal(pizzaOffer.discountPerUnit, 100);
  assert.equal(pizzaOffer.offerUnitPrice, 100);
  assert.equal(pizzaOffer.effectiveDiscountPercent, 50);

  const pastaOffer = evaluateMenuItemOffer(pasta, [bogo, pct25], now);
  assert.equal(pastaOffer.type, 'PERCENT');
  assert.equal(pastaOffer.bundleQty, 1);
  assert.equal(pastaOffer.bundleAmount, 300);
  assert.equal(pastaOffer.discountPerUnit, 100);
  assert.equal(pastaOffer.offerUnitPrice, 300);
  assert.equal(pastaOffer.effectiveDiscountPercent, 25);

  const overlay = computeMenuOverlay([pizza, pasta], [bogo, pct25], now);
  assert.equal(overlay['PIZZA-1'].type, 'BOGO');
  assert.equal(overlay['PASTA-1'].type, 'PERCENT');
  assert.deepEqual(computeMenuOverlay([pizza, pasta], [], now), {});

  // Offers outside their time window are never advertised on the menu.
  const happy = mk({ id: 'offer-happy', percent: 50, daysOfWeek: [4], timeWindows: [{ start: '18:00', end: '23:00' }] });
  assert.equal(evaluateMenuItemOffer(pasta, [happy], '2026-01-15T05:00:00Z'), null); // Thu 10:30 IST
  assert.equal(evaluateMenuItemOffer(pasta, [happy], '2026-01-15T13:00:00Z').type, 'PERCENT'); // Thu 18:30 IST
});

/* -------------------------------------------------------------------------- */
/* Snapshot -> tax engine integration                                         */
/* -------------------------------------------------------------------------- */

test('snapshot-driven offer discount records integrate with computeBillTax on the owning line only', () => {
  const taxModel = new TaxConfigurationModel();
  const config = taxModel.getDefaultConfiguration('tenant-test');
  const now = '2026-01-15T13:00:00Z';

  const offer = mk({
    id: 'offer-naan', code: 'NAAN11', name: 'Naan 1+1',
    type: 'BOGO', buyQty: 1, freeQty: 1, categories: ['BREADS'], version: 3
  });
  const cartLine = {
    lineItemId: 'L1', itemCode: 'FOOD-1', name: 'Garlic Naan',
    category: 'BREADS', quantity: 2, unitPrice: 100
  };
  const snap = evaluateOfferForLine(offer, cartLine, now);
  assert.equal(snap.lineItemId, 'L1');
  assert.equal(snap.discountAmount, 100);

  const billItem = {
    lineItemId: 'L1', itemCode: 'FOOD-1', name: 'Garlic Naan',
    category: 'BREADS', price: 100, quantity: 2, offerSnapshot: snap
  };
  const records = buildOfferDiscountRecords([billItem]);
  assert.equal(records.length, 1);
  const rec = records[0];
  assert.equal(rec.discountType, 'OFFER');
  assert.equal(rec.scope, 'LINE');
  assert.equal(rec.lineItemId, 'L1');
  assert.equal(rec.discountAmount, 100);
  assert.equal(rec.discountId, 'OFFER:offer-naan:L1');
  assert.equal(rec.discountName, 'Naan 1+1');
  assert.equal(rec.offerId, 'offer-naan');
  assert.equal(rec.offerCode, 'NAAN11');
  assert.equal(rec.offerType, 'BOGO');
  assert.equal(rec.offerVersion, 3);
  assert.equal(rec.evaluatedAt, snap.evaluatedAt);
  assert.equal(rec.source, 'OFFER_SNAPSHOT');

  const result = taxModel.computeBillTax({
    config, includeServiceCharge: false, items: [billItem], discountRecords: records
  });
  assert.equal(result.grossSales, 200);
  assert.equal(result.discountsTotal, 100);
  assert.equal(result.taxableAmount, 100);
  const food = result.fiscalSections.find((s) => s.section === 'FOOD');
  assert.equal(food.subtotal, 200);
  assert.equal(food.discounts, 100);
  assert.equal(food.taxableAmount, 100);
  assert.equal(food.cgstAmount, 2.5);
  assert.equal(food.sgstAmount, 2.5);
  assert.equal(result.cgstAmount, 2.5);
  assert.equal(result.sgstAmount, 2.5);
  assert.equal(result.grandTotal, 105);
  assert.equal(result.lineTaxes[0].lineItemId, 'L1');
  assert.equal(result.lineTaxes[0].discount, 100);
  assert.equal(result.lineTaxes[0].taxableAmount, 100);
});

test('line-scoped offer discounts never leak from FOOD into BAR', () => {
  const taxModel = new TaxConfigurationModel();
  const config = taxModel.getDefaultConfiguration('tenant-test');
  const now = '2026-01-15T13:00:00Z';

  const offer = mk({ id: 'offer-naan', code: 'NAAN11', name: 'Naan 1+1', type: 'BOGO', buyQty: 1, freeQty: 1 });
  const snap = evaluateOfferForLine(offer, {
    lineItemId: 'L1', itemCode: 'FOOD-1', name: 'Garlic Naan', category: 'BREADS', quantity: 2, unitPrice: 100
  }, now);
  const foodItem = {
    lineItemId: 'L1', itemCode: 'FOOD-1', name: 'Garlic Naan',
    category: 'BREADS', price: 100, quantity: 2, offerSnapshot: snap
  };
  const barItem = {
    lineItemId: 'L2', itemCode: 'BAR-1', name: 'Single Malt',
    category: 'SINGLE MALT', price: 100, quantity: 1
  };

  const records = buildOfferDiscountRecords([foodItem, barItem]);
  const result = taxModel.computeBillTax({
    config, includeServiceCharge: false, items: [foodItem, barItem], discountRecords: records
  });

  assert.equal(result.grossSales, 300);
  assert.equal(result.discountsTotal, 100);
  assert.equal(result.taxableAmount, 200);
  const food = result.fiscalSections.find((s) => s.section === 'FOOD');
  const bar = result.fiscalSections.find((s) => s.section === 'BAR');
  assert.equal(food.subtotal, 200);
  assert.equal(food.discounts, 100);
  assert.equal(food.taxableAmount, 100);
  assert.equal(food.cgstAmount, 2.5);
  assert.equal(food.sgstAmount, 2.5);
  assert.equal(food.vatAmount, 0);
  assert.equal(bar.subtotal, 100);
  assert.equal(bar.discounts, 0);
  assert.equal(bar.taxableAmount, 100);
  assert.equal(bar.vatAmount, 10);
  assert.equal(result.vatAmount, 10);
  assert.equal(result.grandTotal, 215);
  assert.equal(result.lineTaxes[1].lineItemId, 'L2');
  assert.equal(result.lineTaxes[1].discount, 0);
  assert.equal(result.lineTaxes[1].taxableAmount, 100);
});

test('bills read only pinned snapshots: no snapshots means no offer discount', () => {
  const taxModel = new TaxConfigurationModel();
  const config = taxModel.getDefaultConfiguration('tenant-test');

  // A live offer exists but the item carries no snapshot -> must not be re-evaluated.
  assert.deepEqual(buildOfferDiscountRecords([
    { itemCode: 'FOOD-1', name: 'Garlic Naan', category: 'BREADS', price: 100, quantity: 2 }
  ]), []);

  const result = taxModel.computeBillTax({
    config,
    includeServiceCharge: false,
    items: [{ lineItemId: 'L1', itemCode: 'FOOD-1', name: 'Garlic Naan', category: 'BREADS', price: 100, quantity: 2 }],
    discountRecords: []
  });
  assert.equal(result.discountsTotal, 0);
  assert.equal(result.taxableAmount, 200);
  assert.equal(result.grandTotal, 210);
});

test('stacked snapshots sum on the same line and orphan targets fail validation', () => {
  const taxModel = new TaxConfigurationModel();
  const config = taxModel.getDefaultConfiguration('tenant-test');

  const s1 = { offerId: 'stack-a', offerName: 'A', offerType: 'PERCENT', lineItemId: 'L1', discountAmount: 100 };
  const s2 = { offerId: 'stack-b', offerName: 'B', offerType: 'PERCENT', lineItemId: 'L1', discountAmount: 180 };
  const item = {
    lineItemId: 'L1', itemCode: 'FOOD-1', name: 'Platter', category: 'BREADS',
    price: 1000, quantity: 1, offerSnapshots: [s1, s2]
  };
  const records = buildOfferDiscountRecords([item]);
  assert.equal(records.length, 2);
  assert.equal(records.reduce((sum, r) => sum + r.discountAmount, 0), 280);

  const result = taxModel.computeBillTax({
    config, includeServiceCharge: false, items: [item], discountRecords: records
  });
  assert.equal(result.grossSales, 1000);
  assert.equal(result.discountsTotal, 280);
  assert.equal(result.taxableAmount, 720);
  assert.equal(result.cgstAmount, 18);
  assert.equal(result.sgstAmount, 18);
  assert.equal(result.grandTotal, 756);

  // Snapshots without a line identity cannot be turned into a line-scoped record.
  assert.throws(
    () => buildLineDiscountRecord({}, { offerId: 'o1', discountAmount: 10 }),
    /LINE_DISCOUNT_REQUIRES_LINE_ITEM_ID/
  );
  assert.equal(buildLineDiscountRecord({ lineItemId: 'L1' }, { offerId: 'o1', discountAmount: 0 }), null);

  // A snapshot pointing at a line that is not on the bill is rejected by the tax engine.
  assert.throws(
    () => taxModel.computeBillTax({
      config,
      includeServiceCharge: false,
      items: [{ lineItemId: 'L9', itemCode: 'FOOD-1', category: 'BREADS', price: 1000, quantity: 1 }],
      discountRecords: [buildLineDiscountRecord({ lineItemId: 'L1' }, s2)]
    }),
    /LINE_DISCOUNT_TARGET_NOT_FOUND/
  );
});

/* -------------------------------------------------------------------------- */
/* BOGO cart tap / pending hint                                               */
/* -------------------------------------------------------------------------- */

test('resolveOfferAddQuantity lands the full BOGO bundle on a single tap', () => {
  const now = new Date('2026-01-15T13:00:00Z');
  const bogo = mk({ id: 'offer-bogo', code: 'BOGO-TAP', name: 'BOGO-TAP', type: 'BOGO', buyQty: 1, freeQty: 1, daysOfWeek: [4] });
  const pct = mk({ id: 'offer-pct', code: 'PCT10', name: 'PCT10', percent: 10, daysOfWeek: [4] });
  const item = { itemCode: 'BAR-1', name: 'Craft Beer', price: 180, category: 'BEER', routing: 'BAR' };

  assert.equal(resolveOfferAddQuantity(item, [bogo], now), 2);
  assert.equal(resolveOfferAddQuantity(item, [pct], now), 1);
  assert.equal(resolveOfferAddQuantity(item, [], now), 1);
});

test('evaluateCartOffers hints how many more to add until BOGO threshold is met', () => {
  const now = new Date('2026-01-15T13:00:00Z');
  const bogo = mk({
    id: 'offer-bogo', code: 'BOGO-TAP', name: 'BOGO-TAP', type: 'BOGO', buyQty: 1, freeQty: 1,
    daysOfWeek: [4], domain: 'BAR', itemCodes: ['BAR-1']
  });
  const line = {
    itemCode: 'BAR-1', name: 'Craft Beer', category: 'BEER', routing: 'BAR',
    price: 180, quantity: 1, pricingMode: 'AC'
  };

  const under = evaluateCartOffers([line], [bogo], now, { pricingMode: 'AC' });
  assert.equal(under.discountTotal, 0);
  assert.ok(under.lines[0].pendingOffer, 'expected a pending BOGO hint for qty 1');
  assert.equal(under.lines[0].pendingOffer.missingQty, 1);
  assert.match(under.lines[0].pendingOffer.hint, /Add 1 more/);
  assert.equal(under.lines[0].pendingOffer.bundleQty, 2);
  assert.equal(under.lines[0].pendingOffer.bundleAmount, 180);

  const met = evaluateCartOffers([{ ...line, quantity: 2 }], [bogo], now, { pricingMode: 'AC' });
  assert.equal(met.lines[0].pendingOffer, null);
  assert.equal(met.grossSubtotal, 360);
  assert.equal(met.discountTotal, 180);
  assert.equal(met.netSubtotal, 180);
  assert.equal(met.lines[0].label, 'BOGO-TAP');
});
