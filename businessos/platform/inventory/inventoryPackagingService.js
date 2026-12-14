/**
 * Inventory Packaging Hierarchy Service
 *
 * SKU/supplier-specific package trees (e.g. CASE -> BOTTLE -> ML).
 * This module is deliberately pure: callers persist the returned stock snapshot
 * through the existing inventory ledger/DataGateway boundary. It never writes
 * to Supabase or mutates live stock by itself.
 */

const number = (value, label) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(label + ' must be a non-negative number.');
  return n;
};
const code = value => String(value || '').trim().toUpperCase();

export function validatePackagingDefinition(definition) {
  if (!definition || !definition.itemCode) throw new Error('An inventory item is required.');
  const levels = Array.isArray(definition.levels) ? definition.levels : [];
  if (levels.length < 2) throw new Error('Add at least a package level and a content/base level.');
  const ids = new Set();
  levels.forEach((level, index) => {
    if (!level.id || ids.has(level.id)) throw new Error('Every packaging level needs a unique ID.');
    ids.add(level.id);
    if (!code(level.unitCode)) throw new Error('Every level needs a unit code.');
    if (index > 0) {
      const parent = levels[index - 1];
      if (level.parentId !== parent.id) throw new Error('Packaging levels must form one continuous parent-to-child hierarchy.');
      const qty = number(level.childQuantity, 'Quantity per ' + parent.unitCode);
      if (qty <= 0) throw new Error('Quantity per package must be greater than zero.');
    }
  });
  if (new Set(levels.map(l => code(l.unitCode))).size !== levels.length) {
    throw new Error('A unit may appear only once in a packaging hierarchy.');
  }
  if (!levels.some(l => l.isPurchaseUnit)) throw new Error('Select at least one purchase unit.');
  return { ...definition, levels: levels.map(l => ({ ...l, unitCode: code(l.unitCode) })) };
}

/** Convert between compatible measurement units only (never weight to volume). */
export function convertMeasurement(quantity, fromUnit, toUnit) {
  const factors = {
    MG: ['WEIGHT', 0.001], G: ['WEIGHT', 1], KG: ['WEIGHT', 1000], TON: ['WEIGHT', 1000000],
    ML: ['VOLUME', 1], L: ['VOLUME', 1000], LTR: ['VOLUME', 1000],
    PCS: ['COUNT', 1], NOS: ['COUNT', 1], BOTTLE: ['COUNT', 1], CAN: ['COUNT', 1], JAR: ['COUNT', 1], ROLL: ['COUNT', 1], DOZEN: ['COUNT', 12]
  };
  const from = code(fromUnit), to = code(toUnit);
  if (from === to) return number(quantity, 'Quantity');
  const a = factors[from], b = factors[to];
  if (!a || !b || a[0] !== b[0]) throw new Error('Cannot convert ' + from + ' to ' + to + ': units are not in the same measurement family.');
  return number(quantity, 'Quantity') * a[1] / b[1];
}

/** Convert quantity at any configured level to the smallest/content level. */
export function toContentQuantity(definition, quantity, unitCode) {
  const valid = validatePackagingDefinition(definition);
  let multiplier = 1;
  const target = code(unitCode);
  const index = valid.levels.findIndex(l => l.unitCode === target);
  if (index < 0) throw new Error('Unit ' + target + ' is not configured for this item.');
  for (let i = index + 1; i < valid.levels.length; i++) {
    multiplier *= number(valid.levels[i].childQuantity, 'Child quantity');
  }
  return number(quantity, 'Quantity') * multiplier;
}

/** Build a human-readable equivalent view without creating multiple stock balances. */
export function summarizePackagingStock(definition, contentQuantity) {
  const valid = validatePackagingDefinition(definition);
  let remaining = number(contentQuantity, 'Stock quantity');
  const result = [];
  for (let i = 0; i < valid.levels.length; i++) {
    const level = valid.levels[i];
    const perUnit = valid.levels.slice(i + 1).reduce((n, child) => n * number(child.childQuantity, 'Child quantity'), 1);
    const qty = perUnit ? remaining / perUnit : remaining;
    result.push({
      unitCode: level.unitCode,
      quantity: Number(qty.toFixed(4)),
      isPurchaseUnit: !!level.isPurchaseUnit,
      isStockUnit: !!level.isStockUnit
    });
  }
  return result;
}

/**
 * Receive purchased stock. Returns one authoritative content quantity and a
 * receipt snapshot. Package hierarchy is copied so later edits cannot rewrite history.
 */
export function receivePackagingStock(definition, purchasedQuantity, purchaseUnit, metadata = {}) {
  const valid = validatePackagingDefinition(definition);
  const unit = code(purchaseUnit);
  const level = valid.levels.find(l => l.unitCode === unit && l.isPurchaseUnit);
  if (!level) throw new Error(unit + ' is not an enabled purchase unit for this supplier/item.');
  const qty = number(purchasedQuantity, 'Purchased quantity');
  if (qty <= 0) throw new Error('Purchased quantity must be greater than zero.');
  const contentQuantity = toContentQuantity(valid, qty, unit);
  return {
    itemCode: valid.itemCode,
    supplierId: valid.supplierId || null,
    purchasedQuantity: qty,
    purchaseUnit: unit,
    contentQuantity,
    contentUom: valid.contentUom || valid.levels[valid.levels.length - 1].unitCode,
    packagingDefinitionId: valid.id || null,
    packagingSnapshot: JSON.parse(JSON.stringify(valid)),
    unitCost: metadata.unitCost == null ? null : number(metadata.unitCost, 'Unit cost'),
    receivedAt: metadata.receivedAt || new Date().toISOString()
  };
}

/**
 * Consume physical stock in the operational unit.
 * state shape: { contentQuantity, openPackages:[{id,remainingContent}], packageSizeContent }
 * UNIT removes one full package; POUR/RECIPE remove content quantity and retain
 * an opened package with its remaining content. FIFO is used for open packages.
 */
export function consumePackagingStock(state, request) {
  const current = {
    contentQuantity: number(state && state.contentQuantity, 'Available stock'),
    packageSizeContent: number(state && state.packageSizeContent, 'Package content'),
    openPackages: Array.isArray(state && state.openPackages) ? state.openPackages.map(p => ({ ...p })) : []
  };
  if (current.packageSizeContent <= 0) throw new Error('Package content must be configured before consumption.');
  const mode = code(request && request.mode);
  const qty = number(request && request.quantity, 'Consumption quantity');
  if (qty <= 0) throw new Error('Consumption quantity must be greater than zero.');
  let consumedContent = 0;

  if (mode === 'UNIT') {
    const unitCount = number(qty, 'Unit quantity');
    consumedContent = unitCount * current.packageSizeContent;
    if (consumedContent > current.contentQuantity) throw new Error('Not enough stock to consume ' + unitCount + ' full units.');
    current.contentQuantity -= consumedContent;
  } else if (mode === 'POUR' || mode === 'RECIPE' || mode === 'WEIGHT' || mode === 'VOLUME') {
    const uomFactor = request.contentUnitFactor == null ? 1 : number(request.contentUnitFactor, 'Content unit factor');
    consumedContent = qty * uomFactor;
    if (consumedContent > current.contentQuantity) throw new Error('Not enough stock for this consumption.');
    current.contentQuantity -= consumedContent;
    let left = consumedContent;
    current.openPackages = current.openPackages.filter(p => number(p.remainingContent, 'Open package balance') > 0);
    for (const pack of current.openPackages) {
      const available = number(pack.remainingContent, 'Open package balance');
      const take = Math.min(available, left);
      pack.remainingContent = Number((available - take).toFixed(6));
      left -= take;
      if (left <= 0) break;
    }
    // If the open bottle(s) are insufficient, open new full packages.
    while (left > 0) {
      const take = Math.min(current.packageSizeContent, left);
      current.openPackages.push({
        id: 'opened-' + (current.openPackages.length + 1),
        remainingContent: Number((current.packageSizeContent - take).toFixed(6))
      });
      left -= take;
    }
    current.openPackages = current.openPackages.filter(p => p.remainingContent > 0);
  } else {
    throw new Error('Unsupported consumption mode: ' + mode);
  }

  return {
    contentQuantity: Number(current.contentQuantity.toFixed(6)),
    packageSizeContent: current.packageSizeContent,
    openPackages: current.openPackages,
    consumedContent: Number(consumedContent.toFixed(6)),
    summary: {
      fullPackagesEquivalent: Number((current.contentQuantity / current.packageSizeContent).toFixed(4)),
      openPackageCount: current.openPackages.length,
      openPackageContent: Number(current.openPackages.reduce((sum, p) => sum + p.remainingContent, 0).toFixed(6))
    }
  };
}

/**
 * Compute labelled pack-equivalent summaries (e.g. "2 CASE · 24 BOTTLE · 15,600 ML")
 * from an inventory item's `packagingDefinitions` without mutating or duplicating stock.
 */
export function buildPackagingSummaries(item, quantity, baseUom) {
  const qty = Number(quantity) || 0;
  const defs = item?.packagingDefinitions || item?.packaging_definitions || item?.data?.packagingDefinitions || item?.data?.packaging_definitions || [];
  if (!Array.isArray(defs) || qty < 0) return [];
  const summaries = [];
  defs.filter(d => d && Array.isArray(d.levels) && d.levels.length >= 2).forEach(definition => {
    try {
      const contentUnit = definition.contentUom || definition.levels[definition.levels.length - 1].unitCode;
      const contentQty = convertMeasurement(qty, baseUom || item?.baseUom || item?.base_uom || contentUnit, contentUnit);
      const levels = summarizePackagingStock(definition, contentQty);
      const supplier = definition.supplierCode || definition.supplierId || 'Generic';
      const packCode = definition.levels[0].unitCode;
      const formatLevel = (level, index) => {
        const value = Number.isInteger(level.quantity)
          ? level.quantity.toLocaleString('en-IN')
          : Number(level.quantity.toFixed(2)).toLocaleString('en-IN');
        return value + ' ' + definition.levels[index].unitCode;
      };
      const summary = levels.map(formatLevel).join('  ·  ');
      const packLevels = levels.slice(0, -1);
      const packOnlySummary = (packLevels.length ? packLevels : levels).map(formatLevel).join(' · ');
      summaries.push({
        id: definition.id || supplier + '-' + packCode,
        supplier,
        packCode,
        summary,
        packOnlySummary,
        levels,
        contentUnit
      });
    } catch (_err) {
      // Skip incompatible unit definitions cleanly
    }
  });
  return summaries;
}

/**
 * Convert an opening stock entry (e.g. 4 cases × 12 × 650ml, or 5 sacks × 25kg)
 * into canonical baseUom quantity and canonical unit cost.
 */
export function resolveOpeningStockConversion({
  enteredQty,
  enteredCost = 0,
  costMode = 'PER_BASE',
  baseUom = 'LTR',
  unitsPerPack = 1,
  unitSize = 1,
  unitSizeUom = baseUom
}) {
  const qty = Number(enteredQty) || 0;
  const cost = Number(enteredCost) || 0;
  const packUnits = Number(unitsPerPack) > 0 ? Number(unitsPerPack) : 1;
  const size = Number(unitSize) > 0 ? Number(unitSize) : 1;
  const targetUom = code(baseUom || 'LTR');
  const sourceUom = code(unitSizeUom || targetUom);

  if (qty <= 0) {
    return { canonicalQty: 0, totalUnits: 0, canonicalUnitCost: cost, totalCost: 0, baseUom: targetUom };
  }

  const perPackBase = convertMeasurement(packUnits * size, sourceUom, targetUom);
  const canonicalQty = Number((qty * perPackBase).toFixed(4));
  const totalUnits = Number((qty * packUnits).toFixed(4));

  let canonicalUnitCost = cost;
  let totalCost = Number((canonicalQty * canonicalUnitCost).toFixed(2));
  if (costMode === 'PER_PACK') {
    totalCost = Number((qty * cost).toFixed(2));
    canonicalUnitCost = canonicalQty > 0 ? Number((totalCost / canonicalQty).toFixed(4)) : 0;
  } else if (costMode === 'PER_UNIT') {
    totalCost = Number((totalUnits * cost).toFixed(2));
    canonicalUnitCost = canonicalQty > 0 ? Number((totalCost / canonicalQty).toFixed(4)) : 0;
  }

  return {
    canonicalQty,
    totalUnits,
    perPackBase: Number(perPackBase.toFixed(4)),
    canonicalUnitCost,
    totalCost,
    baseUom: targetUom
  };
}

/**
 * Build selectable request/transfer unit options for an inventory item
 * (e.g. CASE, BOTTLE, 500ml Can, LTR, ML, KG, G, PCS) with exact factorToBase.
 */
export function getItemRequestUnitOptions(item, extraPackSizesMl = []) {
  const baseUom = code(item?.baseUom || item?.base_uom || 'PCS');
  const options = [];
  const seen = new Set();
  const pushOpt = (id, label, factorToBase, unitLabel) => {
    const key = `${label}|${factorToBase}`;
    if (seen.has(key) || !(factorToBase > 0)) return;
    seen.add(key);
    options.push({ id, label, factorToBase: Number(factorToBase.toFixed(6)), unitLabel });
  };

  const defs = item?.packagingDefinitions || item?.packaging_definitions || item?.data?.packagingDefinitions || item?.data?.packaging_definitions || [];
  if (Array.isArray(defs)) {
    defs.filter(d => d && Array.isArray(d.levels) && d.levels.length >= 2).forEach((def, dIdx) => {
      try {
        const contentUnit = code(def.contentUom || def.levels[def.levels.length - 1].unitCode);
        for (let i = 0; i < def.levels.length - 1; i++) {
          const lvl = def.levels[i];
          const uCode = code(lvl.unitCode);
          const perUnitContent = def.levels.slice(i + 1).reduce((n, ch) => n * (Number(ch.childQuantity) || 1), 1);
          const factor = convertMeasurement(perUnitContent, contentUnit, baseUom);
          const next = def.levels[i + 1];
          const desc = i === def.levels.length - 2
            ? `${uCode} (${Number(next.childQuantity) || 1}${code(next.unitCode).toLowerCase()})`
            : `${uCode} (${Number(next.childQuantity) || 1} × ${Number(def.levels[def.levels.length - 1].childQuantity) || 1}${contentUnit.toLowerCase()})`;
          pushOpt(`pkg-${dIdx}-${i}-${uCode}`, desc, factor, uCode);
        }
      } catch (_err) {
        // Ignore incompatible packaging definitions
      }
    });
  }

  if (baseUom === 'LTR' && Array.isArray(extraPackSizesMl)) {
    extraPackSizesMl
      .map(m => Number(m))
      .filter(m => Number.isFinite(m) && m > 0)
      .sort((a, b) => b - a)
      .forEach(ml => {
        pushOpt(`ml-${ml}`, `Bottle / Can (${ml}ml)`, ml / 1000, `${ml}ml`);
      });
  }

  pushOpt('BASE', baseUom, 1, baseUom);
  if (baseUom === 'LTR') pushOpt('ML', 'ML', 0.001, 'ML');
  if (baseUom === 'KG') pushOpt('G', 'G', 0.001, 'G');
  return options;
}
