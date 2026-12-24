/**
 * BusinessOS Platform - Offer Scope Option Derivation
 *
 * Pure helpers that turn the live menu catalog into selectable scope options
 * for the offer authoring UI. The offer engine stores scope as plain arrays of
 * category names and item codes; these helpers let admins/managers pick those
 * values from the real menu instead of typing comma-separated identifiers.
 */
import { resolveItemDomain, OFFER_DOMAINS } from './offerEngine.js';

const upper = (v) => String(v == null ? '' : v).trim().toUpperCase();

function domainOf(raw = {}) {
  const explicit = upper(raw.menuDomain || raw.domain || raw.fiscalSection);
  if (explicit === OFFER_DOMAINS.FOOD || explicit === OFFER_DOMAINS.BAR) return explicit;
  return resolveItemDomain(raw);
}

function itemOptionFromRaw(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = String(raw.itemCode || raw.item_code || raw.code || raw.sku || raw.id || '').trim();
  if (!code) return null;
  const name = String(raw.name || raw.itemName || raw.item_name || code).trim();
  const category = String(raw.category || raw.categoryId || raw.category_code || 'GENERAL').trim() || 'GENERAL';
  return {
    code,
    name,
    category,
    domain: domainOf(raw),
    available: raw.isAvailable !== false
  };
}

/**
 * Build picker option catalogs from normalized menu items (menuMasterModel
 * output) or raw kitchen_menu_items rows. Items are deduped by item code and
 * categories carry a live item count.
 */
export function buildOfferScopeOptions(menuItems = []) {
  const byCode = new Map();
  for (const raw of Array.isArray(menuItems) ? menuItems : []) {
    const option = itemOptionFromRaw(raw);
    if (!option) continue;
    const key = option.code.toUpperCase();
    if (!byCode.has(key)) byCode.set(key, option);
  }

  const items = [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name));
  const categoryMap = new Map();
  for (const item of items) {
    const key = item.category.toUpperCase();
    if (!categoryMap.has(key)) {
      categoryMap.set(key, { value: item.category, label: item.category, count: 0 });
    }
    categoryMap.get(key).count += 1;
  }
  const categories = [...categoryMap.values()].sort((a, b) => a.label.localeCompare(b.label));
  return { items, categories };
}

/**
 * Narrow the full option catalog to the selected domain. OFFER_DOMAINS.ALL
 * returns the catalog unchanged.
 */
export function filterScopeOptionsByDomain(options, domain) {
  const catalog = options && Array.isArray(options.items)
    ? { items: options.items, categories: Array.isArray(options.categories) ? options.categories : [] }
    : { items: [], categories: [] };
  const wanted = upper(domain || OFFER_DOMAINS.ALL);
  if (wanted !== OFFER_DOMAINS.FOOD && wanted !== OFFER_DOMAINS.BAR) return catalog;

  const items = catalog.items.filter((item) => item.domain === wanted);
  const tally = new Map();
  for (const item of items) {
    const key = item.category.toUpperCase();
    if (!tally.has(key)) tally.set(key, { value: item.category, label: item.category, count: 0 });
    tally.get(key).count += 1;
  }
  const categories = [...tally.values()].sort((a, b) => a.label.localeCompare(b.label));
  return { items, categories };
}

/**
 * Items that can currently be affected by an offer (used for the exclusion
 * picker). Mirrors the engine's scope matching: domain filter plus optional
 * category / item-code allow-list. When neither categories nor item codes are
 * selected, every item in the domain is eligible.
 */
export function getAvailableExcludeItems(options, scope = {}) {
  const scoped = filterScopeOptionsByDomain(options, scope.domain);
  const categories = new Set((Array.isArray(scope.categories) ? scope.categories : []).map(upper).filter(Boolean));
  const itemCodes = new Set((Array.isArray(scope.itemCodes) ? scope.itemCodes : []).map(upper).filter(Boolean));
  if (!categories.size && !itemCodes.size) return scoped.items;
  return scoped.items.filter((item) => (
    categories.has(upper(item.category)) || itemCodes.has(upper(item.code))
  ));
}
