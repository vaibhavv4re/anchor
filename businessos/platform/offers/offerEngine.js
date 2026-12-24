/**
 * BusinessOS Platform - Offers & Promotions Pure Engine (Slice 1)
 *
 * Pure domain logic for time-windowed pricing offers (BOGO, percentage, flat,
 * fixed price). This module has NO browser / DOM / store / event dependencies:
 * every function takes an explicit `now` instant so it is deterministic and
 * unit-testable, and every device evaluates the exact same rules.
 *
 * Semantics:
 *  - Offer state is DERIVED from schedule + status + clock. Nothing stores an
 *    `isRunning` flag.
 *  - Timelines use an IANA timezone (default Asia/Kolkata). Date boundaries and
 *    `daysOfWeek` (0=Sunday .. 6=Saturday) are evaluated in that zone.
 *  - Time windows are `[start, end)`: start inclusive, end exclusive.
 *    `start === end` means all day; `start > end` crosses midnight and is
 *    anchored to its START day (daysOfWeek / date range are checked on the
 *    anchor day). Empty windows means all day.
 *  - Order-time snapshots are the single source of truth for bills: once a
 *    line is confirmed its `offerSnapshot` is pinned and `buildOfferDiscountRecords`
 *    only reads snapshots (never re-evaluates live offers), so a recalled bill
 *    reproduces exactly what the guest was quoted.
 */

export const OFFER_TYPES = Object.freeze({
  BOGO: 'BOGO',
  PERCENT: 'PERCENT',
  FLAT: 'FLAT',
  FIXED_PRICE: 'FIXED_PRICE'
});

export const OFFER_STACKING = Object.freeze({
  EXCLUSIVE: 'EXCLUSIVE',
  STACKABLE: 'STACKABLE'
});

export const OFFER_STATUSES = Object.freeze({
  ACTIVE: 'ACTIVE',
  PAUSED: 'PAUSED',
  ARCHIVED: 'ARCHIVED'
});

export const OFFER_DOMAINS = Object.freeze({
  ALL: 'ALL',
  FOOD: 'FOOD',
  BAR: 'BAR'
});

export const DEFAULT_TIMEZONE = 'Asia/Kolkata';
export const MAX_BOUNDARY_SEARCH_DAYS = 60;

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;
const round4 = (value) => Math.round((Number(value) || 0) * 10000) / 10000;

function toMs(now) {
  const ms = now instanceof Date ? now.getTime() : (typeof now === 'number' ? now : new Date(now).getTime());
  if (!Number.isFinite(ms)) throw new Error('OFFER_NOW_INVALID');
  return ms;
}

function upper(value) {
  return String(value == null ? '' : value).trim().toUpperCase();
}

function normalizeStringList(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map((v) => String(v == null ? '' : v).trim()).filter(Boolean))];
  }
  if (typeof value === 'string') {
    return [...new Set(value.split(',').map((v) => v.trim()).filter(Boolean))];
  }
  return [];
}

function toNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

function isValidDateKey(value) {
  const m = DATE_KEY_RE.exec(String(value || ''));
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function parseTimeToMinutes(value) {
  const m = TIME_RE.exec(String(value || ''));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function isValidTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return true;
  } catch (_) {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Normalization                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Validate and normalize a raw offer definition into the canonical record.
 * Throws a coded Error (e.g. OFFER_NAME_REQUIRED) on invalid input.
 */
export function normalizeOffer(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};

  const name = String(r.name || '').trim();
  if (!name) throw new Error('OFFER_NAME_REQUIRED');

  const type = upper(r.type || r.offerType || r.offer_type || OFFER_TYPES.PERCENT);
  if (!Object.values(OFFER_TYPES).includes(type)) throw new Error('OFFER_TYPE_INVALID');

  const status = upper(r.status || OFFER_STATUSES.ACTIVE);
  if (!Object.values(OFFER_STATUSES).includes(status)) throw new Error('OFFER_STATUS_INVALID');

  const stacking = upper(r.stacking || OFFER_STACKING.EXCLUSIVE);
  if (!Object.values(OFFER_STACKING).includes(stacking)) throw new Error('OFFER_STACKING_INVALID');

  const benefitRaw = r.benefit && typeof r.benefit === 'object' ? r.benefit : {};
  const buyQtyRaw = toNumberOrNull(benefitRaw.buyQty ?? r.buyQty ?? r.buy_qty ?? 1);
  const freeQtyRaw = toNumberOrNull(benefitRaw.freeQty ?? r.freeQty ?? r.free_qty ?? 1);
  const percentRaw = toNumberOrNull(benefitRaw.percent ?? r.percent);
  const amountRaw = toNumberOrNull(benefitRaw.amount ?? r.amount);
  const fixedPriceRaw = toNumberOrNull(benefitRaw.fixedPrice ?? r.fixedPrice ?? r.fixed_price);

  if (type === OFFER_TYPES.BOGO) {
    if (!Number.isInteger(buyQtyRaw) || buyQtyRaw < 1 || !Number.isInteger(freeQtyRaw) || freeQtyRaw < 1) {
      throw new Error('OFFER_BOGO_QTY_INVALID');
    }
  }
  if (type === OFFER_TYPES.PERCENT) {
    if (!Number.isFinite(percentRaw) || percentRaw <= 0 || percentRaw > 100) {
      throw new Error('OFFER_PERCENT_INVALID');
    }
  }
  if (type === OFFER_TYPES.FLAT) {
    if (!Number.isFinite(amountRaw) || amountRaw <= 0) throw new Error('OFFER_AMOUNT_INVALID');
  }
  if (type === OFFER_TYPES.FIXED_PRICE) {
    if (!Number.isFinite(fixedPriceRaw) || fixedPriceRaw < 0) throw new Error('OFFER_FIXED_PRICE_INVALID');
  }

  const scheduleRaw = r.schedule && typeof r.schedule === 'object' ? r.schedule : {};
  const startDateRaw = scheduleRaw.startDate ?? r.startDate ?? r.start_date ?? null;
  const endDateRaw = scheduleRaw.endDate ?? r.endDate ?? r.end_date ?? null;
  const startDate = startDateRaw === null || startDateRaw === '' ? null : String(startDateRaw).trim();
  const endDate = endDateRaw === null || endDateRaw === '' ? null : String(endDateRaw).trim();
  if (startDate !== null && !isValidDateKey(startDate)) throw new Error('OFFER_DATE_INVALID');
  if (endDate !== null && !isValidDateKey(endDate)) throw new Error('OFFER_DATE_INVALID');
  if (startDate && endDate && endDate < startDate) throw new Error('OFFER_DATE_RANGE_INVALID');

  const daysRaw = scheduleRaw.daysOfWeek ?? r.daysOfWeek ?? r.days_of_week ?? [];
  const daysInput = typeof daysRaw === 'string'
    ? daysRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : (Array.isArray(daysRaw) ? daysRaw : []);
  const daysOfWeek = [];
  for (const d of daysInput) {
    const n = Number(d);
    if (!Number.isInteger(n) || n < 0 || n > 6) throw new Error('OFFER_DAY_INVALID');
    if (!daysOfWeek.includes(n)) daysOfWeek.push(n);
  }
  daysOfWeek.sort((a, b) => a - b);

  const windowsRaw = scheduleRaw.timeWindows ?? r.timeWindows ?? r.time_windows ?? [];
  if (!Array.isArray(windowsRaw)) throw new Error('OFFER_TIME_WINDOW_INVALID');
  const timeWindows = windowsRaw.map((w) => {
    const start = String((w && w.start) || '').trim();
    const end = String((w && w.end) || '').trim();
    if (parseTimeToMinutes(start) === null || parseTimeToMinutes(end) === null) {
      throw new Error('OFFER_TIME_WINDOW_INVALID');
    }
    return { start, end };
  });

  const timezoneRaw = scheduleRaw.timezone ?? r.timezone ?? DEFAULT_TIMEZONE;
  const timezone = String(timezoneRaw || DEFAULT_TIMEZONE).trim();
  if (!timezone || !isValidTimeZone(timezone)) throw new Error('OFFER_TIMEZONE_INVALID');

  const scopeRaw = r.scope && typeof r.scope === 'object' ? r.scope : {};
  const domain = upper(scopeRaw.domain ?? r.domain ?? OFFER_DOMAINS.ALL);
  if (!Object.values(OFFER_DOMAINS).includes(domain)) throw new Error('OFFER_SCOPE_INVALID');
  const categories = normalizeStringList(scopeRaw.categories ?? r.categories);
  const itemCodes = normalizeStringList(scopeRaw.itemCodes ?? r.itemCodes ?? r.item_codes);
  const excludeItemCodes = normalizeStringList(scopeRaw.excludeItemCodes ?? r.excludeItemCodes ?? r.exclude_item_codes);
  const pricingModes = normalizeStringList(scopeRaw.pricingModes ?? r.pricingModes ?? r.pricing_modes).map(upper);
  const minLineQtyRaw = toNumberOrNull(scopeRaw.minLineQty ?? r.minLineQty ?? r.min_line_qty ?? 1);
  if (!Number.isInteger(minLineQtyRaw) || minLineQtyRaw < 1) throw new Error('OFFER_SCOPE_INVALID');
  const minLineQty = minLineQtyRaw;

  const capsRaw = r.caps && typeof r.caps === 'object' ? r.caps : {};
  const maxDiscountAmount = toNumberOrNull(capsRaw.maxDiscountAmount ?? r.maxDiscountAmount ?? r.max_discount_amount);
  const maxPerSession = toNumberOrNull(capsRaw.maxPerSession ?? r.maxPerSession ?? r.max_per_session);
  if (maxDiscountAmount !== null && (!Number.isFinite(maxDiscountAmount) || maxDiscountAmount <= 0)) {
    throw new Error('OFFER_CAP_INVALID');
  }
  if (maxPerSession !== null && (!Number.isFinite(maxPerSession) || maxPerSession <= 0)) {
    throw new Error('OFFER_CAP_INVALID');
  }

  const allowRaw = r.allowWithCashierDiscount !== undefined
    ? r.allowWithCashierDiscount
    : (r.allow_with_cashier_discount !== undefined ? r.allow_with_cashier_discount : true);

  return {
    id: r.id || null,
    code: upper(r.code),
    name,
    description: String(r.description || '').trim(),
    type,
    offerType: type,
    status,
    priority: parseInt(r.priority, 10) || 0,
    stacking,
    allowWithCashierDiscount: Boolean(allowRaw),
    benefit: {
      buyQty: type === OFFER_TYPES.BOGO ? buyQtyRaw : null,
      freeQty: type === OFFER_TYPES.BOGO ? freeQtyRaw : null,
      percent: type === OFFER_TYPES.PERCENT ? percentRaw : null,
      amount: type === OFFER_TYPES.FLAT ? amountRaw : null,
      fixedPrice: type === OFFER_TYPES.FIXED_PRICE ? fixedPriceRaw : null
    },
    schedule: { startDate, endDate, daysOfWeek, timeWindows, timezone },
    scope: { domain, categories, itemCodes, excludeItemCodes, pricingModes, minLineQty },
    caps: { maxDiscountAmount, maxPerSession },
    version: parseInt(r.version, 10) || 1,
    createdBy: r.createdBy || r.created_by || null,
    createdAt: r.createdAt || r.created_at || null,
    updatedAt: r.updatedAt || r.updated_at || null
  };
}

/* -------------------------------------------------------------------------- */
/* Timezone helpers (Intl-based, no external libraries)                       */
/* -------------------------------------------------------------------------- */

/**
 * Break an instant into local calendar parts in the given IANA timezone.
 */
export function getZonedParts(now, timeZone = DEFAULT_TIMEZONE) {
  const date = now instanceof Date ? now : new Date(now);
  let tz = timeZone || DEFAULT_TIMEZONE;
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23'
    });
  } catch (_) {
    tz = DEFAULT_TIMEZONE;
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23'
    });
  }
  const parts = {};
  for (const part of fmt.formatToParts(date)) parts[part.type] = part.value;
  let hour = parseInt(parts.hour, 10);
  if (hour === 24) hour = 0;
  const year = parseInt(parts.year, 10);
  const month = parseInt(parts.month, 10);
  const day = parseInt(parts.day, 10);
  const minute = parseInt(parts.minute, 10);
  const second = parseInt(parts.second, 10);
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday: weekdayMap[parts.weekday],
    dateKey: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    minutesOfDay: hour * 60 + minute
  };
}

/** Add (or subtract) days to a YYYY-MM-DD calendar key. */
export function shiftDateKey(dateKey, days) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/** Weekday (0=Sun..6=Sat) of a calendar date key. */
export function weekdayOfDateKey(dateKey) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Convert a local wall-clock time (dateKey + minutes since local midnight) in
 * an IANA timezone into a UTC epoch millisecond timestamp. Iterates once to
 * self-correct for timezone offsets / DST transitions.
 */
export function zonedWallTimeToUtcMs(dateKey, minutesOfDay, timeZone = DEFAULT_TIMEZONE) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  const total = ((Number(minutesOfDay) || 0) % 1440 + 1440) % 1440;
  const hh = Math.floor(total / 60);
  const mm = total % 60;
  const wallAsUtc = Date.UTC(y, m - 1, d, hh, mm, 0, 0);
  let ts = wallAsUtc;
  for (let i = 0; i < 2; i += 1) {
    const p = getZonedParts(new Date(ts), timeZone);
    const observedAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const offset = observedAsUtc - ts;
    ts = wallAsUtc - offset;
  }
  return ts;
}

/* -------------------------------------------------------------------------- */
/* Schedule resolution                                                        */
/* -------------------------------------------------------------------------- */

function scheduleOf(offer) {
  const s = (offer && offer.schedule && typeof offer.schedule === 'object') ? offer.schedule : {};
  const windows = Array.isArray(s.timeWindows)
    ? s.timeWindows
    : (Array.isArray(offer.timeWindows) ? offer.timeWindows : (Array.isArray(offer.time_windows) ? offer.time_windows : []));
  const days = Array.isArray(s.daysOfWeek)
    ? s.daysOfWeek
    : (Array.isArray(offer.daysOfWeek) ? offer.daysOfWeek : (Array.isArray(offer.days_of_week) ? offer.days_of_week : []));
  return {
    startDate: s.startDate || offer.startDate || offer.start_date || null,
    endDate: s.endDate || offer.endDate || offer.end_date || null,
    daysOfWeek: days.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6),
    timeWindows: windows,
    timezone: s.timezone || offer.timezone || DEFAULT_TIMEZONE
  };
}

function benefitOf(offer) {
  const b = (offer && offer.benefit && typeof offer.benefit === 'object') ? offer.benefit : {};
  const pickNum = (...vals) => {
    for (const v of vals) {
      if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))) return Number(v);
    }
    return 0;
  };
  const fixedRaw = b.fixedPrice ?? offer.fixedPrice ?? offer.fixed_price;
  return {
    buyQty: pickNum(b.buyQty, offer.buyQty, offer.buy_qty, 1) || 1,
    freeQty: pickNum(b.freeQty, offer.freeQty, offer.free_qty, 1) || 1,
    percent: pickNum(b.percent, offer.percent, 0),
    amount: pickNum(b.amount, offer.amount, 0),
    fixedPrice: (fixedRaw === null || fixedRaw === undefined || fixedRaw === '') ? NaN : Number(fixedRaw)
  };
}

function capsOf(offer) {
  const c = (offer && offer.caps && typeof offer.caps === 'object') ? offer.caps : {};
  const maxDiscount = toNumberOrNull(c.maxDiscountAmount ?? offer.maxDiscountAmount ?? offer.max_discount_amount);
  const maxSession = toNumberOrNull(c.maxPerSession ?? offer.maxPerSession ?? offer.max_per_session);
  return {
    maxDiscountAmount: (maxDiscount !== null && Number.isFinite(maxDiscount) && maxDiscount > 0) ? maxDiscount : null,
    maxPerSession: (maxSession !== null && Number.isFinite(maxSession) && maxSession > 0) ? maxSession : null
  };
}

function scopeOf(offer) {
  const s = (offer && offer.scope && typeof offer.scope === 'object') ? offer.scope : {};
  return {
    domain: upper(s.domain ?? offer.domain ?? OFFER_DOMAINS.ALL) || OFFER_DOMAINS.ALL,
    categories: normalizeStringList(s.categories ?? offer.categories),
    itemCodes: normalizeStringList(s.itemCodes ?? offer.itemCodes ?? offer.item_codes),
    excludeItemCodes: normalizeStringList(s.excludeItemCodes ?? offer.excludeItemCodes ?? offer.exclude_item_codes),
    pricingModes: normalizeStringList(s.pricingModes ?? offer.pricingModes ?? offer.pricing_modes).map(upper),
    minLineQty: Math.max(1, parseInt(s.minLineQty ?? offer.minLineQty ?? offer.min_line_qty ?? 1, 10) || 1)
  };
}

function typeOf(offer) {
  return upper((offer && (offer.type || offer.offerType || offer.offer_type)) || OFFER_TYPES.PERCENT);
}

function withinDateRange(anchorDateKey, schedule) {
  if (schedule.startDate && anchorDateKey < schedule.startDate) return false;
  if (schedule.endDate && anchorDateKey > schedule.endDate) return false;
  return true;
}

function dayAllowed(anchorDateKey, schedule) {
  if (!schedule.daysOfWeek || schedule.daysOfWeek.length === 0) return true;
  return schedule.daysOfWeek.includes(weekdayOfDateKey(anchorDateKey));
}

/**
 * Build the merged active intervals (UTC epoch ms) of an offer across anchor
 * calendar days [fromDateKey .. toDateKey] in the offer's timezone.
 */
function intervalsForOffer(offer, fromDateKey, toDateKey) {
  const schedule = scheduleOf(offer);
  const tz = schedule.timezone || DEFAULT_TIMEZONE;
  const hasWindows = schedule.timeWindows.length > 0;
  const hasDays = schedule.daysOfWeek.length > 0;

  // Continuous all-day offers without weekday restriction collapse into one
  // interval covering their date range (no artificial midnight boundaries).
  if (!hasWindows && !hasDays) {
    const startMs = schedule.startDate ? zonedWallTimeToUtcMs(schedule.startDate, 0, tz) : Number.NEGATIVE_INFINITY;
    const endMs = schedule.endDate ? zonedWallTimeToUtcMs(shiftDateKey(schedule.endDate, 1), 0, tz) : Number.POSITIVE_INFINITY;
    return endMs > startMs ? [{ startMs, endMs }] : [];
  }

  const raw = [];
  let cursor = fromDateKey;
  let guard = 0;
  while (cursor <= toDateKey && guard < 400) {
    guard += 1;
    if (withinDateRange(cursor, schedule) && dayAllowed(cursor, schedule)) {
      if (!hasWindows) {
        raw.push({
          startMs: zonedWallTimeToUtcMs(cursor, 0, tz),
          endMs: zonedWallTimeToUtcMs(shiftDateKey(cursor, 1), 0, tz)
        });
      } else {
        for (const w of schedule.timeWindows) {
          const s = parseTimeToMinutes(w && w.start);
          const e = parseTimeToMinutes(w && w.end);
          if (s === null || e === null) continue;
          if (s === e) {
            // start === end -> all-day window anchored to this date.
            raw.push({
              startMs: zonedWallTimeToUtcMs(cursor, 0, tz),
              endMs: zonedWallTimeToUtcMs(shiftDateKey(cursor, 1), 0, tz)
            });
          } else if (s < e) {
            raw.push({
              startMs: zonedWallTimeToUtcMs(cursor, s, tz),
              endMs: zonedWallTimeToUtcMs(cursor, e, tz)
            });
          } else {
            // Cross-midnight window: starts on anchor day, ends next day.
            raw.push({
              startMs: zonedWallTimeToUtcMs(cursor, s, tz),
              endMs: zonedWallTimeToUtcMs(shiftDateKey(cursor, 1), e, tz)
            });
          }
        }
      }
    }
    cursor = shiftDateKey(cursor, 1);
  }

  raw.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged = [];
  for (const iv of raw) {
    const last = merged[merged.length - 1];
    if (last && iv.startMs <= last.endMs) {
      if (iv.endMs > last.endMs) last.endMs = iv.endMs;
    } else {
      merged.push({ ...iv });
    }
  }
  return merged;
}

/* -------------------------------------------------------------------------- */
/* State derivation & boundaries                                              */
/* -------------------------------------------------------------------------- */

/** True when the offer is ACTIVE and `now` falls inside one of its windows. */
export function isOfferActiveAt(offer, now = new Date(), tzOverride = null) {
  if (!offer) return false;
  if (upper(offer.status || OFFER_STATUSES.ACTIVE) !== OFFER_STATUSES.ACTIVE) return false;
  const nowMs = toMs(now);
  const schedule = scheduleOf(offer);
  const tz = tzOverride || schedule.timezone || DEFAULT_TIMEZONE;
  const local = getZonedParts(new Date(nowMs), tz);
  const from = shiftDateKey(local.dateKey, -1);
  const to = shiftDateKey(local.dateKey, 1);
  const intervals = intervalsForOffer({ ...offer, schedule: { ...schedule, timezone: tz } }, from, to);
  return intervals.some((iv) => nowMs >= iv.startMs && nowMs < iv.endMs);
}

/**
 * Derive the live state of an offer at `now`.
 * phase: RUNNING | SCHEDULED | OUTSIDE_WINDOW | PAUSED | ARCHIVED | EXPIRED
 */
export function deriveOfferState(offer, now = new Date(), options = {}) {
  const nowMs = toMs(now);
  const nowDate = new Date(nowMs);
  const schedule = scheduleOf(offer || {});
  const tz = options.timezone || schedule.timezone || DEFAULT_TIMEZONE;
  const local = getZonedParts(nowDate, tz);
  const status = upper((offer && offer.status) || OFFER_STATUSES.ACTIVE);

  const base = {
    offerId: (offer && offer.id) || null,
    offerName: (offer && offer.name) || '',
    status,
    timezone: tz,
    nowLocal: { ...local, iso: nowDate.toISOString() },
    currentWindow: null,
    nextStartAt: null,
    nextEndAt: null
  };

  if (status === OFFER_STATUSES.ARCHIVED) {
    return { ...base, phase: 'ARCHIVED', active: false, reason: 'OFFER_ARCHIVED' };
  }
  if (status === OFFER_STATUSES.PAUSED) {
    return { ...base, phase: 'PAUSED', active: false, reason: 'OFFER_PAUSED' };
  }

  const horizonDays = Math.max(1, Number(options.horizonDays) || MAX_BOUNDARY_SEARCH_DAYS);
  const fromKey = shiftDateKey(local.dateKey, -1);
  const toKey = shiftDateKey(local.dateKey, horizonDays);
  const intervals = intervalsForOffer({ ...offer, schedule: { ...schedule, timezone: tz } }, fromKey, toKey);

  const running = intervals.find((iv) => nowMs >= iv.startMs && nowMs < iv.endMs);
  if (running) {
    const endIso = Number.isFinite(running.endMs) ? new Date(running.endMs).toISOString() : null;
    return {
      ...base,
      phase: 'RUNNING',
      active: true,
      reason: null,
      currentWindow: {
        startAt: Number.isFinite(running.startMs) ? new Date(running.startMs).toISOString() : null,
        endAt: endIso
      },
      nextEndAt: endIso,
      nextStartAt: null
    };
  }

  const upcoming = intervals.find((iv) => iv.startMs > nowMs);
  const nextStartAt = upcoming && Number.isFinite(upcoming.startMs) ? new Date(upcoming.startMs).toISOString() : null;

  // EXPIRED: an end date exists and no future occurrence remains.
  if (schedule.endDate && !upcoming) {
    return { ...base, phase: 'EXPIRED', active: false, reason: 'OFFER_EXPIRED', nextStartAt: null };
  }

  // SCHEDULED: the offer has not started yet (evaluated in the offer timezone).
  if (schedule.startDate && local.dateKey < schedule.startDate) {
    return { ...base, phase: 'SCHEDULED', active: false, reason: 'OFFER_NOT_STARTED', nextStartAt };
  }

  return { ...base, phase: 'OUTSIDE_WINDOW', active: false, reason: 'OUTSIDE_TIME_WINDOW', nextStartAt };
}

/**
 * Earliest upcoming boundary (a RUNNING offer's end, or a pending offer's next
 * start) across all offers. Used to schedule the `offer:window_changed` tick.
 */
export function getNextOfferBoundary(offers = [], now = new Date()) {
  const nowMs = toMs(now);
  let best = null;
  for (const offer of Array.isArray(offers) ? offers : []) {
    if (!offer) continue;
    const state = deriveOfferState(offer, new Date(nowMs));
    let candidate = null;
    if (state.phase === 'RUNNING' && state.nextEndAt) {
      const timestamp = new Date(state.nextEndAt).getTime();
      candidate = { kind: 'END', at: state.nextEndAt, timestamp };
    } else if (state.nextStartAt) {
      const timestamp = new Date(state.nextStartAt).getTime();
      candidate = { kind: 'START', at: state.nextStartAt, timestamp };
    }
    if (!candidate || !Number.isFinite(candidate.timestamp) || candidate.timestamp <= nowMs) continue;
    if (!best || candidate.timestamp < best.timestamp) {
      best = { ...candidate, offerId: state.offerId, offerName: state.offerName, offerType: typeOf(offer) };
    }
  }
  return best;
}

/** Offers currently running at `now`, ordered by priority desc then id asc. */
export function getActiveOffers(offers = [], now = new Date()) {
  return (Array.isArray(offers) ? offers : [])
    .filter((offer) => offer && isOfferActiveAt(offer, now))
    .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0)
      || String(a.id || '').localeCompare(String(b.id || '')));
}

/* -------------------------------------------------------------------------- */
/* Scope matching                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Resolve whether an item belongs to the FOOD or BAR fiscal domain. Uses an
 * explicit domain override when present, otherwise the item's fiscal
 * classification / production routing.
 */
export function resolveItemDomain(item = {}, ctx = {}) {
  const explicit = upper(ctx.domain || item.domain || item.fiscalSection || '');
  if (explicit === 'BAR' || explicit === 'FOOD') return explicit;
  const fiscal = upper(item.fiscalClassification || item.fiscal_classification || item.taxClassification || item.tax_classification || '');
  if (fiscal === 'BAR' || fiscal.startsWith('ALCOHOL') || fiscal.startsWith('LIQUOR')) return 'BAR';
  const area = upper(item.productionArea || item.production_area || item.routing || item.station || '');
  if (area.includes('BAR')) return 'BAR';
  return 'FOOD';
}

/** True when the offer targets the given menu / cart item. */
export function offerAppliesToItem(offer, item = {}, ctx = {}) {
  const scope = scopeOf(offer);
  const code = upper(item.itemCode || item.item_code || item.sku || '');
  const category = upper(item.category || item.categoryCode || item.category_code || '');

  if (code && scope.excludeItemCodes.some((c) => upper(c) === code)) return false;

  if (scope.domain !== OFFER_DOMAINS.ALL) {
    if (resolveItemDomain(item, ctx) !== scope.domain) return false;
  }

  if (scope.pricingModes.length > 0) {
    // An offer scoped to BOTH AC and NON_AC covers every area, including carts
    // where the area pricing mode is not known (e.g. quick billing).
    const unrestricted = scope.pricingModes.includes('AC') && scope.pricingModes.includes('NON_AC');
    if (!unrestricted) {
      const mode = upper(item.pricingMode || item.pricing_mode || ctx.pricingMode || '');
      if (!mode || !scope.pricingModes.includes(mode)) return false;
    }
  }

  const hasCategories = scope.categories.length > 0;
  const hasItems = scope.itemCodes.length > 0;
  if (hasCategories || hasItems) {
    const categoryMatch = hasCategories && scope.categories.some((c) => upper(c) === category);
    const itemMatch = hasItems && scope.itemCodes.some((c) => upper(c) === code);
    if (!categoryMatch && !itemMatch) return false;
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/* Line evaluation & snapshots                                                */
/* -------------------------------------------------------------------------- */

/**
 * Evaluate a single offer against one cart line at `now`.
 * Returns a pinned snapshot object (for bills / audit) or null when the offer
 * does not apply.
 */
export function evaluateOfferForLine(offer, line = {}, now = new Date(), ctx = {}) {
  if (!offer || !line) return null;
  if (upper(offer.status || OFFER_STATUSES.ACTIVE) !== OFFER_STATUSES.ACTIVE) return null;
  if (!isOfferActiveAt(offer, now)) return null;
  if (!offerAppliesToItem(offer, line, ctx)) return null;

  const scope = scopeOf(offer);
  const quantity = Number(line.quantity ?? line.qty ?? 0);
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  if (quantity < scope.minLineQty) return null;

  const baseUnitRaw = line.unitPrice !== undefined
    ? Number(line.unitPrice)
    : (line.price !== undefined ? Number(line.price) : Number(line.sellingPrice ?? line.selling_price ?? 0));
  const unitPrice = Number.isFinite(baseUnitRaw) ? baseUnitRaw : 0;
  if (unitPrice < 0) return null;

  const lineGross = round2(
    line.lineGrossBase !== undefined && Number.isFinite(Number(line.lineGrossBase))
      ? Number(line.lineGrossBase)
      : unitPrice * quantity
  );
  if (lineGross <= 0) return null;

  const type = typeOf(offer);
  const benefit = benefitOf(offer);
  let discountAmount = 0;
  let discountPerUnit = 0;
  let freeUnits = 0;

  if (type === OFFER_TYPES.BOGO) {
    const group = benefit.buyQty + benefit.freeQty;
    if (!Number.isFinite(group) || group <= 0) return null;
    freeUnits = Math.floor(quantity / group) * benefit.freeQty;
    if (freeUnits <= 0) return null;
    discountPerUnit = unitPrice;
    discountAmount = round2(unitPrice * freeUnits);
  } else if (type === OFFER_TYPES.PERCENT) {
    discountAmount = round2((unitPrice * quantity * benefit.percent) / 100);
    discountPerUnit = quantity > 0 ? round2(discountAmount / quantity) : 0;
  } else if (type === OFFER_TYPES.FLAT) {
    const perUnit = Math.min(benefit.amount, unitPrice);
    discountPerUnit = round2(perUnit);
    discountAmount = round2(perUnit * quantity);
  } else if (type === OFFER_TYPES.FIXED_PRICE) {
    const target = benefit.fixedPrice;
    if (!Number.isFinite(target) || target >= unitPrice) return null;
    const effectiveUnit = Math.max(0, target);
    discountPerUnit = round2(unitPrice - effectiveUnit);
    discountAmount = round2((unitPrice - effectiveUnit) * quantity);
  } else {
    return null;
  }

  if (discountAmount <= 0) return null;
  if (discountAmount > lineGross) discountAmount = lineGross;

  let cappedBy = null;
  const caps = capsOf(offer);
  if (caps.maxDiscountAmount !== null && discountAmount > caps.maxDiscountAmount) {
    discountAmount = round2(caps.maxDiscountAmount);
    cappedBy = 'MAX_DISCOUNT_AMOUNT';
  }
  if (discountAmount <= 0) return null;

  const finalLineAmount = round2(Math.max(0, lineGross - discountAmount));
  const finalUnitPrice = quantity > 0 ? round2(finalLineAmount / quantity) : round2(unitPrice);
  const schedule = scheduleOf(offer);
  const evaluatedAt = new Date(toMs(now)).toISOString();

  return {
    offerId: offer.id || null,
    offerCode: offer.code || null,
    offerName: offer.name || '',
    offerType: type,
    offerVersion: parseInt(offer.version, 10) || 1,
    evaluatedAt,
    timezone: schedule.timezone || DEFAULT_TIMEZONE,
    scope: 'LINE',
    lineItemId: line.lineItemId || line.lineId || line.id || null,
    itemCode: line.itemCode || line.item_code || null,
    itemName: line.itemName || line.item_name || line.name || null,
    quantity,
    unitPrice: round4(unitPrice),
    lineGross,
    buyQty: type === OFFER_TYPES.BOGO ? benefit.buyQty : null,
    freeQty: type === OFFER_TYPES.BOGO ? benefit.freeQty : null,
    freeUnits: type === OFFER_TYPES.BOGO ? freeUnits : 0,
    discountPerUnit: round2(discountPerUnit),
    discountAmount,
    finalUnitPrice,
    finalLineAmount,
    label: offer.name || offer.code || type,
    cappedBy
  };
}

/**
 * Evaluate all candidate offers against one cart line.
 *
 * Stacking rules:
 *  - STACKABLE offers are applied sequentially (priority desc, id asc) to the
 *    post-previous-offer net.
 *  - EXCLUSIVE offers compete for the single best-for-guest discount (max
 *    discount; tie -> higher priority; tie -> lower id).
 *  - The winning plan is whichever of {best stack chain, best exclusive} gives
 *    the guest a larger discount; a tie prefers the exclusive offer.
 */
export function evaluateLineOffers(line = {}, offers = [], now = new Date(), ctx = {}) {
  const quantity = Number(line.quantity ?? line.qty ?? 0);
  const baseUnitRaw = line.unitPrice !== undefined
    ? Number(line.unitPrice)
    : (line.price !== undefined ? Number(line.price) : Number(line.sellingPrice ?? line.selling_price ?? 0));
  const baseUnitPrice = Number.isFinite(baseUnitRaw) ? baseUnitRaw : 0;
  const lineGross = round2(baseUnitPrice * (Number.isFinite(quantity) ? quantity : 0));

  const empty = {
    snapshots: [],
    primary: null,
    totalDiscount: 0,
    finalLineAmount: lineGross,
    offerIds: [],
    appliedCount: 0
  };
  if (!Array.isArray(offers) || offers.length === 0 || lineGross <= 0) return empty;

  const sorted = offers.filter(Boolean).slice().sort((a, b) =>
    (Number(b.priority) || 0) - (Number(a.priority) || 0)
    || String(a.id || '').localeCompare(String(b.id || ''))
  );

  // Stackable chain on the running net.
  const stackSnaps = [];
  let remaining = lineGross;
  for (const offer of sorted) {
    if (upper(offer.stacking || OFFER_STACKING.EXCLUSIVE) !== OFFER_STACKING.STACKABLE) continue;
    if (remaining <= 0) break;
    const effectiveUnit = quantity > 0 ? remaining / quantity : baseUnitPrice;
    const snap = evaluateOfferForLine(
      offer,
      { ...line, unitPrice: effectiveUnit, lineGrossBase: remaining },
      now,
      ctx
    );
    if (snap && snap.discountAmount > 0) {
      stackSnaps.push(snap);
      remaining = round2(remaining - snap.discountAmount);
    }
  }
  const stackTotal = round2(lineGross - remaining);

  // Best exclusive offer.
  let bestExclusive = null;
  let bestExclusivePriority = -Infinity;
  for (const offer of sorted) {
    if (upper(offer.stacking || OFFER_STACKING.EXCLUSIVE) !== OFFER_STACKING.EXCLUSIVE) continue;
    const snap = evaluateOfferForLine(offer, line, now, ctx);
    if (!snap) continue;
    const priority = Number(offer.priority) || 0;
    if (!bestExclusive
      || snap.discountAmount > bestExclusive.discountAmount
      || (snap.discountAmount === bestExclusive.discountAmount && priority > bestExclusivePriority)) {
      bestExclusive = snap;
      bestExclusivePriority = priority;
    }
  }
  const exclusiveTotal = bestExclusive ? bestExclusive.discountAmount : 0;

  let snapshots;
  if (bestExclusive && exclusiveTotal >= stackTotal) {
    snapshots = [bestExclusive];
  } else if (stackSnaps.length > 0) {
    snapshots = stackSnaps;
  } else if (bestExclusive) {
    snapshots = [bestExclusive];
  } else {
    return empty;
  }

  let totalDiscount = round2(snapshots.reduce((sum, snap) => sum + snap.discountAmount, 0));
  if (totalDiscount > lineGross) totalDiscount = lineGross;

  return {
    snapshots,
    primary: snapshots[0],
    totalDiscount,
    finalLineAmount: round2(Math.max(0, lineGross - totalDiscount)),
    offerIds: snapshots.map((snap) => snap.offerId),
    appliedCount: snapshots.length
  };
}

/* -------------------------------------------------------------------------- */
/* Menu overlay                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Evaluate the single best visible offer for a menu item (used by the menu
 * price overlay / badges in Slice 2). For BOGO the effective unit price is
 * computed over one full buy+free bundle.
 */
export function evaluateMenuItemOffer(item = {}, offers = [], now = new Date(), ctx = {}) {
  const priceRaw = item.sellingPrice ?? item.selling_price ?? item.price ?? item.unitPrice ?? 0;
  const basePrice = round2(Number(priceRaw) || 0);
  if (basePrice <= 0 || !Array.isArray(offers)) return null;

  const sorted = offers.filter(Boolean).slice().sort((a, b) =>
    (Number(b.priority) || 0) - (Number(a.priority) || 0)
    || String(a.id || '').localeCompare(String(b.id || ''))
  );

  let best = null;
  let bestPriority = -Infinity;
  for (const offer of sorted) {
    if (upper(offer.status || OFFER_STATUSES.ACTIVE) !== OFFER_STATUSES.ACTIVE) continue;
    if (!isOfferActiveAt(offer, now)) continue;
    if (!offerAppliesToItem(offer, item, ctx)) continue;
    const scope = scopeOf(offer);
    const type = typeOf(offer);
    const benefit = benefitOf(offer);
    const qty = type === OFFER_TYPES.BOGO
      ? (benefit.buyQty + benefit.freeQty)
      : Math.max(1, scope.minLineQty);
    const line = {
      ...item,
      quantity: qty,
      unitPrice: basePrice,
      lineItemId: item.itemCode || item.item_code || item.id || 'menu-item'
    };
    const snap = evaluateOfferForLine(offer, line, now, ctx);
    if (!snap) continue;

    const discountPerUnit = round2(snap.discountAmount / qty);
    const offerUnitPrice = round2(basePrice - discountPerUnit);
    const effectiveDiscountPercent = basePrice > 0 ? round2((discountPerUnit / basePrice) * 100) : 0;
    const priority = Number(offer.priority) || 0;
    const candidate = {
      offerId: offer.id || null,
      offerCode: offer.code || null,
      offerName: offer.name || '',
      label: offer.name || offer.code || type,
      type,
      originalPrice: basePrice,
      offerUnitPrice,
      bundleQty: qty,
      bundleAmount: snap.finalLineAmount,
      discountPerUnit,
      effectiveDiscountPercent,
      buyQty: type === OFFER_TYPES.BOGO ? benefit.buyQty : null,
      freeQty: type === OFFER_TYPES.BOGO ? benefit.freeQty : null
    };
    if (!best
      || candidate.discountPerUnit > best.discountPerUnit
      || (candidate.discountPerUnit === best.discountPerUnit && priority > bestPriority)) {
      best = candidate;
      bestPriority = priority;
    }
  }
  return best;
}

/**
 * Quantity to add when a server taps a menu item: BOGO offers add one full
 * buy+free bundle so the discount is realized on the order line immediately;
 * every other item/offer adds a single unit.
 */
export function resolveOfferAddQuantity(item = {}, offers = [], now = new Date(), ctx = {}) {
  try {
    const offer = evaluateMenuItemOffer(item, offers, now, ctx);
    if (offer && offer.type === OFFER_TYPES.BOGO) {
      const bundle = Number(offer.bundleQty);
      if (Number.isFinite(bundle) && bundle > 1) return bundle;
    }
  } catch (_) {
    // Never block adding items because of malformed offer data.
  }
  return 1;
}

/** Build a menu overlay map keyed by itemCode. */
export function computeMenuOverlay(items = [], offers = [], now = new Date(), ctx = {}) {
  const overlay = {};
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue;
    const key = item.itemCode || item.item_code || item.id;
    if (!key) continue;
    const offer = evaluateMenuItemOffer(item, offers, now, ctx);
    if (offer) overlay[key] = offer;
  }
  return overlay;
}

/* -------------------------------------------------------------------------- */
/* Snapshot -> tax engine discount records                                    */
/* -------------------------------------------------------------------------- */

/**
 * Convert a pinned offer snapshot into the line-scoped discount record consumed
 * by taxConfigurationModel.computeBillTax (Slice 0).
 */
export function buildLineDiscountRecord(line = {}, snapshot = {}) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const amount = round2(snapshot.discountAmount);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  // The billable line owns the identity (so snapshots pinned against a draft
  // line still land on the persisted order/bill line).
  const lineItemId = line.lineItemId || line.lineId || snapshot.lineItemId || line.id || null;
  if (!lineItemId) throw new Error('LINE_DISCOUNT_REQUIRES_LINE_ITEM_ID');
  return {
    discountId: `OFFER:${snapshot.offerId || 'unknown'}:${lineItemId}`,
    discountType: 'OFFER',
    discountName: snapshot.label || snapshot.offerName || 'Offer',
    scope: 'LINE',
    lineItemId: String(lineItemId),
    discountAmount: amount,
    offerId: snapshot.offerId || null,
    offerCode: snapshot.offerCode || null,
    offerName: snapshot.offerName || null,
    offerType: snapshot.offerType || null,
    offerVersion: snapshot.offerVersion || 1,
    evaluatedAt: snapshot.evaluatedAt || null,
    source: 'OFFER_SNAPSHOT'
  };
}

/**
 * Resolve the line-scoped discount amount for a pinned snapshot against the
 * current billable line. When the line is unchanged this returns the pinned
 * amount verbatim. When a recalled bill changes the quantity/price the pinned
 * offer is deterministically rescaled (BOGO recomputes free units, others keep
 * their pinned per-unit benefit) and clamped to the line gross.
 */
export function resolveSnapshotDiscount(line = {}, snapshot = {}) {
  const baseAmount = round2(snapshot && snapshot.discountAmount);
  if (!Number.isFinite(baseAmount) || baseAmount <= 0) return 0;

  const qtyRaw = Number(line.quantity ?? line.qty);
  const quantity = Number.isFinite(qtyRaw) && qtyRaw > 0 ? qtyRaw : null;
  const unitRaw = line.unitPrice !== undefined
    ? Number(line.unitPrice)
    : (line.price !== undefined ? Number(line.price) : Number(line.sellingPrice ?? line.selling_price ?? NaN));
  const unitPrice = Number.isFinite(unitRaw) && unitRaw >= 0 ? unitRaw : null;
  const lineGross = (quantity !== null && unitPrice !== null)
    ? round2(quantity * unitPrice)
    : (Number.isFinite(Number(line.lineGross)) ? round2(line.lineGross) : null);
  if (lineGross !== null && lineGross <= 0) return 0;

  const pinnedQtyRaw = Number(snapshot.quantity);
  const pinnedQty = Number.isFinite(pinnedQtyRaw) && pinnedQtyRaw > 0 ? pinnedQtyRaw : null;
  const pinnedUnitRaw = Number(snapshot.unitPrice);
  const pinnedUnit = Number.isFinite(pinnedUnitRaw) && pinnedUnitRaw > 0 ? pinnedUnitRaw : null;
  const capped = Boolean(snapshot.cappedBy);

  const unchangedQty = pinnedQty === null || quantity === null || Math.abs(quantity - pinnedQty) < 0.0001;
  const unchangedUnit = pinnedUnit === null || unitPrice === null || Math.abs(unitPrice - pinnedUnit) < 0.0001;
  if (unchangedQty && unchangedUnit) {
    return lineGross !== null ? Math.min(baseAmount, lineGross) : baseAmount;
  }

  const type = upper(snapshot.offerType);
  if (type === OFFER_TYPES.BOGO) {
    const buyQty = Number(snapshot.buyQty);
    const freeQty = Number(snapshot.freeQty);
    const group = buyQty + freeQty;
    if (quantity !== null && Number.isFinite(group) && group > 0 && Number.isFinite(freeQty)) {
      const freeUnits = Math.floor(quantity / group) * freeQty;
      if (freeUnits <= 0) return 0;
      const perFreeUnit = pinnedUnit
        || (Number(snapshot.discountPerUnit) > 0 ? Number(snapshot.discountPerUnit) : (unitPrice || 0));
      let amount = round2(perFreeUnit * freeUnits);
      if (capped) amount = Math.min(amount, baseAmount);
      if (lineGross !== null && amount > lineGross) amount = lineGross;
      return amount;
    }
    return lineGross !== null ? Math.min(baseAmount, lineGross) : baseAmount;
  }

  // Non-BOGO: pinned per-unit benefit keeps applying to the edited quantity.
  let amount;
  if (type === OFFER_TYPES.FLAT) {
    const perUnit = pinnedUnit !== null && unitPrice !== null
      ? Math.min(Number(snapshot.discountPerUnit) || baseAmount / Math.max(1, pinnedQty || 1), unitPrice)
      : (Number(snapshot.discountPerUnit) || (pinnedQty ? baseAmount / pinnedQty : baseAmount));
    const qty = quantity !== null ? quantity : (pinnedQty || 1);
    amount = round2(perUnit * qty);
  } else if (type === OFFER_TYPES.FIXED_PRICE) {
    const perUnit = Number(snapshot.discountPerUnit);
    if (Number.isFinite(perUnit) && perUnit > 0) {
      const effectivePerUnit = unitPrice !== null ? Math.min(perUnit, unitPrice) : perUnit;
      amount = round2(effectivePerUnit * (quantity !== null ? quantity : (pinnedQty || 1)));
    } else {
      const factor = (pinnedQty && quantity ? quantity / pinnedQty : 1) * (pinnedUnit && unitPrice ? unitPrice / pinnedUnit : 1);
      amount = round2(baseAmount * factor);
    }
  } else {
    // PERCENT (and any custom proportional type): scale with line gross.
    const qtyFactor = (pinnedQty && quantity) ? quantity / pinnedQty : 1;
    const unitFactor = (pinnedUnit && unitPrice) ? unitPrice / pinnedUnit : 1;
    amount = round2(baseAmount * qtyFactor * unitFactor);
  }
  if (capped) amount = Math.min(amount, baseAmount);
  if (lineGross !== null && amount > lineGross) amount = lineGross;
  return amount;
}

/**
 * Read ONLY order-time snapshots (`offerSnapshot` / `offerSnapshots`) from
 * billable items and emit line-scoped discount records. This is deterministic
 * and idempotent: bills never re-evaluate live offers, so recalled bills
 * reproduce the exact guest-facing discount.
 */
export function buildOfferDiscountRecords(items = []) {
  const records = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue;
    const rawSnaps = item.offerSnapshots
      || item.offer_snapshots
      || (item.offerSnapshot ? [item.offerSnapshot] : null)
      || (item.offer_snapshot ? [item.offer_snapshot] : null)
      || [];
    const snapshots = Array.isArray(rawSnaps) ? rawSnaps : [rawSnaps];
    for (const snapshot of snapshots) {
      if (!snapshot || typeof snapshot !== 'object') continue;
      const amount = resolveSnapshotDiscount(item, snapshot);
      if (amount <= 0) continue;
      const record = buildLineDiscountRecord(item, { ...snapshot, discountAmount: amount });
      if (record) records.push(record);
    }
  }
  return records;
}

function lineGrossOf(item) {
  if (!item) return 0;
  const shared = Number(item.lineTotal || item.total);
  if (Number.isFinite(shared) && shared > 0) return round2(shared);
  const price = Number(item.price ?? item.unitPrice ?? item.sellingPrice ?? 0) || 0;
  const qty = Number(item.quantity ?? item.qty ?? 1) || 1;
  return round2(price * qty);
}

/**
 * Merge snapshot-derived offer discounts with explicit discount records into a
 * valid, sanitized list for `computeBillTax`:
 *  - snapshots remain the source of truth for offers (a matching explicit OFFER
 *    record is ignored so the same offer is never applied twice),
 *  - legacy/manual records without snapshots are preserved,
 *  - records targeting a missing or ambiguous line are dropped,
 *  - per-line totals are clamped to the line gross.
 */
export function resolveBillDiscountRecords(items = [], explicitRecords = []) {
  const lines = Array.isArray(items) ? items : [];
  const lineKeyCounts = new Map();
  const lineGrossByKey = new Map();
  for (const it of lines) {
    if (!it) continue;
    const key = (it.lineItemId || it.lineId) ? String(it.lineItemId || it.lineId) : null;
    if (!key) continue;
    lineKeyCounts.set(key, (lineKeyCounts.get(key) || 0) + 1);
    if (!lineGrossByKey.has(key)) lineGrossByKey.set(key, lineGrossOf(it));
  }

  const derived = buildOfferDiscountRecords(lines);
  const pinnedOfferKeys = new Set();
  for (const rec of derived) {
    pinnedOfferKeys.add(`${rec.offerId || ''}:${rec.lineItemId || ''}`);
  }

  const result = [];
  const seenIds = new Set();
  const lineTotals = new Map();

  const add = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    let rec = raw;
    const scoped = upper(rec.scope) === 'LINE';
    if (scoped) {
      const key = rec.lineItemId || rec.lineId || null;
      if (!key) return;
      if ((lineKeyCounts.get(String(key)) || 0) !== 1) return;
      const lineKey = String(key);
      const lineGross = lineGrossByKey.get(lineKey) || 0;
      const already = lineTotals.get(lineKey) || 0;
      const remaining = round2(lineGross - already);
      if (remaining <= 0) return;
      const amount = round2(Math.min(round2(rec.discountAmount), remaining));
      if (!Number.isFinite(amount) || amount <= 0) return;
      rec = { ...rec, lineItemId: lineKey, discountAmount: amount };
      if (rec.discountId) {
        if (seenIds.has(rec.discountId)) return;
        seenIds.add(rec.discountId);
      }
      lineTotals.set(lineKey, round2(already + amount));
      result.push(rec);
      return;
    }
    const amount = round2(rec.discountAmount);
    if (!Number.isFinite(amount) || amount <= 0) return;
    if (rec.discountId) {
      if (seenIds.has(rec.discountId)) return;
      seenIds.add(rec.discountId);
    }
    result.push({ ...rec, discountAmount: amount });
  };

  for (const rec of derived) add(rec);

  for (const raw of Array.isArray(explicitRecords) ? explicitRecords : []) {
    if (!raw || typeof raw !== 'object') continue;
    if (upper(raw.scope) === 'LINE' && upper(raw.discountType) === 'OFFER') {
      const key = `${raw.offerId || ''}:${raw.lineItemId || raw.lineId || ''}`;
      if (pinnedOfferKeys.has(key)) continue;
    }
    if (raw.discountId && seenIds.has(raw.discountId)) continue;
    add(raw);
  }
  return result;
}

/* -------------------------------------------------------------------------- */
/* Cart / order helpers (UI preview + order-time pinning)                     */
/* -------------------------------------------------------------------------- */

/** Evaluate offers for a cart/order line shape and return the line evaluation. */
export function evaluateOrderLineOffers(line = {}, offers = [], now = new Date(), ctx = {}) {
  const pricingMode = line.pricingMode || line.pricing_mode || ctx.pricingMode || null;
  return evaluateLineOffers({
    ...line,
    quantity: Number(line.quantity ?? line.qty ?? 0),
    unitPrice: Number(line.unitPrice ?? line.price ?? line.sellingPrice ?? line.selling_price ?? 0),
    lineItemId: line.lineItemId || line.lineId || line.id || null,
    pricingMode
  }, offers, now, { ...ctx, pricingMode });
}

/**
 * Pin fresh order-time offer snapshots onto cart/order items. Every returned
 * item carries `offerSnapshots` / `offerSnapshot` / `offerLabel` when an offer
 * applied, and none of those fields when it did not (stale pins are cleared).
 */
export function pinOffersOnOrderItems(items = [], offers = [], now = new Date(), ctx = {}) {
  return (Array.isArray(items) ? items : []).map((item, index) => {
    if (!item) return item;
    const lineItemId = item.lineItemId || item.lineId || item.id || `line_${index + 1}`;
    const pricingMode = item.pricingMode || item.pricing_mode || ctx.pricingMode || null;
    const evaluation = evaluateOrderLineOffers({ ...item, lineItemId, pricingMode }, offers, now, { ...ctx, pricingMode });
    const next = { ...item, lineItemId, pricingMode };
    if (evaluation.snapshots.length > 0) {
      const snapshots = evaluation.snapshots.map((snap) => ({ ...snap, lineItemId }));
      next.offerSnapshots = snapshots;
      next.offerSnapshot = snapshots[0];
      next.offerLabel = snapshots.map((s) => s.label || s.offerName).filter(Boolean).join(' + ') || null;
      next.offerDiscount = evaluation.totalDiscount;
      next.offerFinalLineAmount = evaluation.finalLineAmount;
    } else {
      delete next.offerSnapshots;
      delete next.offerSnapshot;
      delete next.offerLabel;
      delete next.offerDiscount;
      delete next.offerFinalLineAmount;
    }
    return next;
  });
}

/**
 * Preview offers for the whole cart (waiter cart drawer / review modal):
 * returns per-line evaluations plus gross, discount and net totals.
 */
export function evaluateCartOffers(items = [], offers = [], now = new Date(), ctx = {}) {
  const lines = [];
  let grossSubtotal = 0;
  let discountTotal = 0;
  (Array.isArray(items) ? items : []).forEach((item, index) => {
    if (!item) return;
    const lineItemId = item.lineItemId || item.lineId || item.id || `cart_${index + 1}`;
    const pricingMode = item.pricingMode || item.pricing_mode || ctx.pricingMode || null;
    const quantity = Number(item.quantity ?? item.qty ?? 1);
    const unitPrice = Number(item.unitPrice ?? item.price ?? item.sellingPrice ?? item.selling_price ?? 0) || 0;
    const lineGross = round2(unitPrice * (Number.isFinite(quantity) ? quantity : 0));
    const evaluation = evaluateOrderLineOffers(
      { ...item, lineItemId, pricingMode, quantity, unitPrice },
      offers,
      now,
      { ...ctx, pricingMode }
    );
    const labels = evaluation.snapshots.map((s) => s.label || s.offerName).filter(Boolean);
    // Pending hint: line has an advertised offer (e.g. BOGO) but not enough qty
    // for the benefit yet. Lets the cart tell the waiter how many more to add.
    let pendingOffer = null;
    if (evaluation.snapshots.length === 0) {
      try {
        const menuOffer = evaluateMenuItemOffer(
          {
            ...item,
            itemCode: item.itemCode || item.item_code,
            sellingPrice: unitPrice,
            selling_price: unitPrice,
            price: unitPrice,
            pricingMode
          },
          offers,
          now,
          { ...ctx, pricingMode }
        );
        if (menuOffer && menuOffer.type === OFFER_TYPES.BOGO && quantity > 0 && quantity < Number(menuOffer.bundleQty)) {
          const missingQty = Number(menuOffer.bundleQty) - quantity;
          pendingOffer = {
            ...menuOffer,
            missingQty,
            hint: `Add ${missingQty} more for ${menuOffer.label || 'offer'}`
          };
        }
      } catch (_) {
        pendingOffer = null;
      }
    }
    grossSubtotal = round2(grossSubtotal + lineGross);
    discountTotal = round2(discountTotal + evaluation.totalDiscount);
    lines.push({
      item,
      index,
      lineItemId,
      quantity,
      unitPrice,
      lineGross,
      snapshots: evaluation.snapshots,
      totalDiscount: evaluation.totalDiscount,
      finalLineAmount: evaluation.finalLineAmount,
      label: labels.length ? labels.join(' + ') : null,
      pendingOffer
    });
  });
  return {
    lines,
    grossSubtotal,
    discountTotal,
    netSubtotal: round2(Math.max(0, grossSubtotal - discountTotal))
  };
}
