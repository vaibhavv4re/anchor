/**
 * BusinessOS Platform - Menu Master Model
 * Bridges the live restaurant menu (kitchen_menu_items / ACTUAL_ANCHOR_MENU)
 * with the POS Touch Menu Browser, Order Builder, and Waiter workflow.
 */

import { offlineStore } from '../offline_store/offlineStore.js';
import { ACTUAL_ANCHOR_MENU } from '../../../restaurantos/frontend/capabilities/kitchen/data/actualMenuData.js';

/**
 * Category icons keyed by the ACTUAL category strings used in the menu data
 * (e.g. "FROM THE SHORE - CHICKEN"), not the legacy "STARTERS - ..." names.
 */
const CATEGORY_ICONS = {
  'SOUPS': '🥣',
  'SHARING PLATES - FROM THE GARDEN': '🥗',
  'SHARING PLATES - FROM THE PASTURE': '🍗',
  'SHARING PLATES - FROM THE OCEAN': '🍤',
  'SHARING PLATES - FROM THE TANDOOR': '🔥',
  'FROM THE WOOD FIRED GRILL': '🔥',
  'MAINS - OLD CALCUTTA CHINESE': '🥡',
  'MAINS - INDIAN REGIONAL & COASTAL CURRIES': '🍛',
  'LENTILS & RICE': '🍚',
  'BREADS': '🍞',
  'DESSERT ARMÁRIO': '🍨',
  'COCKTAILS': '🍸',
  'MOCKTAILS': '🍹',
  'BREEZERS': '🍾',
  'BEVERAGES': '🥤',
  'SINGLE MALT': '🥃',
  'BLENDED SCOTCH & IRISH WHISKY': '🥃',
  'BOURBON': '🥃',
  'WHISKY': '🥃',
  'RUM': '🏴‍☠️',
  'GIN': '🍸',
  'TEQUILA': '🌵',
  'VODKA': '🍸',
  'LIQUEUR': '🧪',
  'MAHUA SPIRIT': '🥃',
  'FENI': '🥃',
  'LOCAL SPIRITS': '🥃',
  'PREMIUM BEER': '🍺',
  'STRONG BEER': '🍺',
  'CRAFT BEER': '🍻',
  'BEVERAGES & BAR': '🍹',
  'BEVERAGE': '🥤',
  'BAR': '🍺',
  'ALCOHOL': '🍺'
};

/**
 * Unambiguous short chip labels.
 */
const CONCISE_LABELS = {
  'SOUPS': 'Soups',
  'SHARING PLATES - FROM THE GARDEN': 'Garden Plates',
  'SHARING PLATES - FROM THE PASTURE': 'Pasture Plates',
  'SHARING PLATES - FROM THE OCEAN': 'Ocean Plates',
  'SHARING PLATES - FROM THE TANDOOR': 'Tandoor Plates',
  'FROM THE WOOD FIRED GRILL': 'Wood Grill',
  'MAINS - OLD CALCUTTA CHINESE': 'Calcutta Chinese',
  'MAINS - INDIAN REGIONAL & COASTAL CURRIES': 'Regional & Coastal',
  'LENTILS & RICE': 'Lentils & Rice',
  'BREADS': 'Breads',
  'DESSERT ARMÁRIO': 'Desserts',
  'COCKTAILS': 'Cocktails',
  'MOCKTAILS': 'Mocktails',
  'BREEZERS': 'Breezers',
  'BEVERAGES': 'Beverages',
  'SINGLE MALT': 'Single Malt',
  'BLENDED SCOTCH & IRISH WHISKY': 'Scotch & Irish',
  'BOURBON': 'Bourbon',
  'WHISKY': 'Whisky',
  'RUM': 'Rum',
  'GIN': 'Gin',
  'TEQUILA': 'Tequila',
  'VODKA': 'Vodka',
  'LIQUEUR': 'Liqueur',
  'MAHUA SPIRIT': 'Mahua',
  'FENI': 'Feni',
  'LOCAL SPIRITS': 'Local Spirits',
  'PREMIUM BEER': 'Premium Beer',
  'STRONG BEER': 'Strong Beer',
  'CRAFT BEER': 'Craft Beer',
  'BEVERAGES & BAR': 'Beverages',
  'BEVERAGE': 'Beverages',
  'BAR': 'Bar',
  'ALCOHOL': 'Bar'
};

class MenuMasterModel {
  _getTenantId() {
    if (typeof sessionStorage !== 'undefined') {
      try {
        const session = JSON.parse(sessionStorage.getItem('ros_session') || '{}');
        return session.tenantId || null;
      } catch (_) {}
    }
    return null;
  }

  /**
   * Get all live menu items from offlineStore (synced with Supabase),
   * falling back to the 70 authentic Anchor Coastal dishes if offlineStore is empty.
   */
  getAllMenuItems() {
    const tenantId = this._getTenantId();
    let rawList = offlineStore.getCollection('kitchen_menu_items', tenantId) || [];
    if (!rawList.length) {
      rawList = offlineStore.getCollection('kitchen_menu_items') || [];
    }
    if (!rawList.length) {
      rawList = ACTUAL_ANCHOR_MENU;
    }

    return rawList.map(item => {
      const isItemAvailable = (item.availabilityStatus || 'AVAILABLE') === 'AVAILABLE' && (item.lifecycleStatus || 'ACTIVE') !== 'ARCHIVED';
      const rawVariants = Array.isArray(item.variants) ? item.variants : [];
      
      const variants = rawVariants.map(v => ({
        variantId: v.variantId || v.id || `var-${item.id}-${v.variantName}`,
        variantCode: v.variantCode || v.sku || v.variantId,
        variantName: v.variantName || v.name || 'Standard',
        price: parseFloat(v.price ?? v.sellingPrice ?? item.sellingPrice ?? item.price) || 0,
        sellingPriceAC: v.sellingPriceAC ?? v.selling_price_ac ?? null,
        sellingPriceNonAC: v.sellingPriceNonAC ?? v.selling_price_non_ac ?? null,
        sku: v.sku || v.variantCode || '',
        portionSize: v.portionSize || '',
        bomMode: v.bomMode || 'INDEPENDENT',
        scalingFactor: parseFloat(v.scalingFactor) || 1.0,
        bomId: v.bomId || v.recipeId || null,
        is86: v.is86 || v.is_86 || !isItemAvailable,
        isAvailable: isItemAvailable && !(v.is86 || v.is_86),
        packagingBom: Array.isArray(v.packagingBom) ? v.packagingBom : []
      }));

      return {
        id: item.id || item.itemCode || `item-${(item.itemName || item.name || '').toLowerCase().replace(/\s+/g, '-')}`,
        itemId: item.id || item.itemCode,
        itemCode: item.itemCode || item.id,
        name: item.itemName || item.name || 'Untitled Dish',
        itemName: item.itemName || item.name || 'Untitled Dish',
        category: item.category || 'GENERAL',
        categoryId: item.category || 'GENERAL',
        // Carry explicit fiscal metadata through menu normalization. Never
        // derive it from BAR routing: food, mocktails and alcohol can share it.
        fiscalClassification: item.fiscalClassification || item.fiscal_classification
          || (item.data && (item.data.fiscalClassification || item.data.fiscal_classification)) || null,
        taxCategoryCode: item.taxCategoryCode || item.tax_category_code
          || (item.data && (item.data.taxCategoryCode || item.data.tax_category_code)) || null,
        isLiquor: item.isLiquor === true || item.is_liquor === true
          || !!(item.data && (item.data.isLiquor === true || item.data.is_liquor === true)),
        taxProfile: item.taxProfile || item.tax_profile || null,
        price: parseFloat(item.sellingPrice ?? item.price) || 0,
        sellingPrice: parseFloat(item.sellingPrice ?? item.price) || 0,
        sellingPriceAC: item.sellingPriceAC ?? item.selling_price_ac ?? null,
        sellingPriceNonAC: item.sellingPriceNonAC ?? item.selling_price_non_ac ?? null,
        dietary: item.dietaryType || item.dietary || 'VEG',
        dietaryType: item.dietaryType || item.dietary || 'VEG',
        portionSize: item.portionSize || '',
        description: item.description || '',
        region: item.region || '',
        spicinessLevel: item.spicinessLevel || 'MEDIUM',
        routing: item.routing || (item.category === 'BEVERAGES & BAR' || item.category === 'BAR' ? 'BAR_LINE' : 'KITCHEN_LINE'),
        menuDomain: this._classifyDomain(item),
        consumptionMode: item.consumptionMode || (this._classifyDomain(item) === 'BAR' ? 'DIRECT_POUR' : 'RECIPE'),
        linkedInventorySku: item.linkedInventorySku || item.linked_inventory_sku || null,
        recipeId: item.recipeId || item.recipe_id || (item.data ? (item.data.recipeId || item.data.recipe_id) : null) || null,
        recipe_id: item.recipeId || item.recipe_id || (item.data ? (item.data.recipeId || item.data.recipe_id) : null) || null,
        isAvailable: isItemAvailable,
        isMarketPrice: Boolean(item.isMarketPrice),
        hasVariants: variants.length > 0 || !!item.hasVariants,
        variants,
        modifiers: Array.isArray(item.modifiers) ? item.modifiers : (item.spicinessLevel ? [`Spicy: ${item.spicinessLevel}`] : ['Standard'])
      };
    });
  }

  getAllItems() {
    return this.getAllMenuItems();
  }

  /**
   * List the menu categories (with live per-category dish counts) for the POS
   * filter bar. When `domain` is 'FOOD' or 'BAR', only categories that contain
   * items in that domain are returned - so a waiter taking a FOOD order never
   * sees bar categories, and vice-versa. Domain defaults to null (all).
   * @param {string|null} domain 'FOOD' | 'BAR' | null
   */
  getAllCategories(domain = null) {
    const items = this.getAllMenuItems().filter(i => i.isAvailable);
    const scoped = domain ? items.filter(i => (i.menuDomain || 'FOOD') === domain) : items;

    const order = [];
    const tally = {};
    scoped.forEach(item => {
      const cat = item.category || 'GENERAL';
      if (!(cat in tally)) { tally[cat] = 0; order.push(cat); }
      tally[cat] += 1;
    });

    return order.map(cat => {
      const icon = CATEGORY_ICONS[cat] || '🍽️';
      const formattedName = cat.split(' - ').map(s => s.charAt(0) + s.slice(1).toLowerCase()).join(' • ');
      return {
        id: cat,
        name: `${icon} ${formattedName}`,
        shortName: `${icon} ${this._conciseCategoryLabel(cat)}`,
        rawCategory: cat,
        count: tally[cat]
      };
    });
  }

  /**
   * Classify a raw menu item into a POS navigation domain ('FOOD' | 'BAR').
   * Bar items are those routed to the bar line, carrying a bar/beverage/drink
   * category, or using a bar item-code prefix. This is display/navigation
   * grouping only - it never changes the stored category or kitchen routing.
   * @param {Object} raw
   * @returns {'FOOD'|'BAR'}
   */
  _classifyDomain(raw = {}) {
    const cat = String(raw.category || raw.categoryId || '').toUpperCase();
    const code = String(raw.itemCode || raw.id || '').toUpperCase();
    const routing = String(raw.routing || '').toUpperCase();
    if (routing === 'BAR_LINE' || routing === 'BAR') return 'BAR';
    if (/(^|[^A-Z])(BAR|LIQUOR|ALCOHOL|BEVERAGE|BEVERAGES|COCKTAIL|COCKTAILS|MOCKTAIL|MOCKTAILS|SHAKE|SHAKES|JUICE|JUICES|DRINKS|WHISKY|SCOTCH|SINGLE MALT|BOURBON|RUM|GIN|TEQUILA|VODKA|LIQUEUR|MAHUA|FENI|BEER|BREEZER|BREEZERS|SPIRITS)([^A-Z]|$)/.test(cat)) return 'BAR';
    if (/^(RC-BAR|BAR[-_]|BEV[-_]|BEVERAGE)/.test(code)) return 'BAR';
    return 'FOOD';
  }

  /**
   * Short, UNAMBIGUOUS, tablet-friendly chip label. Two real sections share a
   * protein (starters "FROM THE SHORE - CHICKEN" vs curries "MEAT CURRIES -
   * CHICKEN"), so we never collapse to just the protein - that produced
   * duplicate "Chicken" chips with different counts. Unknown categories keep
   * BOTH segments so labels stay distinct.
   * @param {string} cat
   * @returns {string}
   */
  _conciseCategoryLabel(cat) {
    if (CONCISE_LABELS[cat]) return CONCISE_LABELS[cat];
    return String(cat)
      .split(' - ')
      .map(s => s.split(/\s+/).filter(Boolean).map(w => w.charAt(0) + w.slice(1).toLowerCase()).join(' '))
      .join(' · ');
  }

  getItemsByCategory(categoryId, domain = null) {
    let items = this.getAllMenuItems().filter(i => i.isAvailable);
    if (domain) items = items.filter(i => (i.menuDomain || 'FOOD') === domain);
    if (!categoryId || categoryId === 'ALL') {
      return items;
    }
    return items.filter(i => i.category === categoryId || i.categoryId === categoryId);
  }

  getItem(itemId) {
    if (!itemId) return null;
    const items = this.getAllMenuItems();
    const str = String(itemId).trim().toLowerCase();
    return items.find(i => 
      (i.id && String(i.id).toLowerCase() === str) || 
      (i.itemId && String(i.itemId).toLowerCase() === str) || 
      (i.itemCode && String(i.itemCode).toLowerCase() === str) ||
      (i.name && i.name.toLowerCase() === str)
    ) || null;
  }

  getItemById(itemId) {
    return this.getItem(itemId);
  }

  getMenuItemById(itemId) {
    return this.getItem(itemId);
  }

  searchItems(query, domain = null) {
    let items = this.getAllMenuItems().filter(i => i.isAvailable);
    if (domain) items = items.filter(i => (i.menuDomain || 'FOOD') === domain);
    if (!query || !query.trim()) return items;
    const q = query.toLowerCase().trim();
    return items.filter(i =>
      (i.name && i.name.toLowerCase().includes(q)) ||
      (i.itemCode && i.itemCode.toLowerCase().includes(q)) ||
      (i.category && i.category.toLowerCase().includes(q)) ||
      (i.description && i.description.toLowerCase().includes(q)) ||
      (i.region && i.region.toLowerCase().includes(q))
    );
  }
}

export const menuMasterModel = new MenuMasterModel();
