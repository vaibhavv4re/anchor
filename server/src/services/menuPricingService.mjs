/**
 * Anchor LAN — Menu Variant & AC/Non-AC Pricing Resolution Service
 * Mirrors production MenuBrowserView.js & menuMasterModel.js pricing rules.
 */

export function resolveMenuVariant(menuItem, variantIdOrName = null) {
  const variants = Array.isArray(menuItem?.variants) ? menuItem.variants : [];
  if (!variants.length || !variantIdOrName) return null;
  const key = String(variantIdOrName).trim().toLowerCase();
  return variants.find(v =>
    String(v.id || v.variantId || "").toLowerCase() === key ||
    String(v.name || v.variantName || "").toLowerCase() === key
  ) || null;
}

export function resolveEffectiveUnitPrice(menuItem, variant = null, pricingMode = null, overridePrice = null) {
  const isMarket = Boolean(menuItem?.is_market_price || menuItem?.isMarketPrice);
  if (isMarket) {
    const custom = Number(overridePrice);
    if (!Number.isFinite(custom) || custom <= 0) {
      const err = new Error("MARKET_PRICE_REQUIRED");
      err.status = 400;
      throw err;
    }
    return Math.round(custom * 100) / 100;
  }

  const baseFallback = Number(variant?.sellingPrice ?? menuItem?.selling_price ?? 0);
  const mode = pricingMode ? String(pricingMode).toUpperCase() : null;
  if (mode === "AC") {
    const ac = variant?.sellingPriceAC ?? variant?.selling_price_ac ?? menuItem?.selling_price_ac;
    if (ac !== null && ac !== undefined && Number.isFinite(Number(ac))) {
      return Math.round(Number(ac) * 100) / 100;
    }
  } else if (mode === "NON_AC") {
    const nonAc = variant?.sellingPriceNonAC ?? variant?.selling_price_non_ac ?? menuItem?.selling_price_non_ac;
    if (nonAc !== null && nonAc !== undefined && Number.isFinite(Number(nonAc))) {
      return Math.round(Number(nonAc) * 100) / 100;
    }
  }
  return Math.round(baseFallback * 100) / 100;
}
