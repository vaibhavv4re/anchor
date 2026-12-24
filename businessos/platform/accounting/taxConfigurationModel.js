/**
 * BusinessOS Platform - Centralized Tax Configuration Authority Engine
 * Single source of truth for restaurant tax rules (GST, State Liquor VAT, Service Charge, Cess, Tax Categories).
 * Consumed by POS, Billing, Inventory, Supplier AP, Expenses, and Tax Reports.
 */

import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';

export class TaxConfigurationModel {
  _getDataGateway() {
    if (typeof window !== 'undefined' && window.__APP__ && window.__APP__.platform) {
      return window.__APP__.platform.dataGateway || null;
    }
    return null;
  }

  _getTenantId(providedTenantId = null) {
    if (providedTenantId) return providedTenantId;
    if (typeof sessionStorage !== 'undefined') {
      try {
        const session = JSON.parse(sessionStorage.getItem('ros_session') || '{}');
        return session.tenantId || 'tenant_h0qc7wf';
      } catch (_) {}
    }
    return 'tenant_h0qc7wf';
  }

  /**
   * Get default tax configuration schema
   */
  getDefaultConfiguration(tenantId = 'tenant_h0qc7wf') {
    return {
      tenantId,
      gstRegistration: {
        gstin: '27ACPFA0565P1ZS',
        legalName: 'ANCHOR HARBOUR BAR & KITCHEN LLP',
        tradeName: 'ANCHOR HARBOUR BAR & KITCHEN LLP',
        address: '2138, Anchor Farm House, Family Restaurant and Bar, Zai Umbergaon Road, Zai, Palghar, Maharashtra - 401701',
        fssaiLicense: '11526023000139',
        stateCode: '27',
        stateName: 'Maharashtra',
        registrationType: 'Regular',
        effectiveFrom: '2026-04-01',
        isGstRegistered: true
      },
      taxCategories: [
        { code: 'RESTAURANT_FOOD', name: 'Restaurant Food & Non-Alcoholic Beverages', defaultTaxRuleCode: 'GST-FOOD-5' },
        { code: 'RESTAURANT_BEVERAGE', name: 'Packaged Beverages & Waters', defaultTaxRuleCode: 'GST-BEV-5' },
        { code: 'ALCOHOL_BEER', name: 'Beer & Fermented Beverages', defaultTaxRuleCode: 'LIQUOR-VAT-10' },
        { code: 'ALCOHOL_SPIRITS', name: 'Spirits & Hard Liquor', defaultTaxRuleCode: 'LIQUOR-VAT-10' },
        { code: 'ALCOHOL_WINE', name: 'Wines & Sparkling Liquors', defaultTaxRuleCode: 'LIQUOR-VAT-10' },
        { code: 'EXEMPT', name: 'Exempt / Non-Taxable Goods', defaultTaxRuleCode: 'TAX-EXEMPT' }
      ],
      taxRules: [
        {
          code: 'GST-FOOD-5',
          name: 'Restaurant Food 5% GST',
          taxType: 'GST',
          rate: 5.0,
          cgstRate: 2.5,
          sgstRate: 2.5,
          igstRate: 5.0,
          cgstAccountCode: '1410',
          sgstAccountCode: '1420',
          igstAccountCode: '1430',
          appliesTo: ['RESTAURANT_FOOD'],
          priceIncludesTax: false,
          effectiveFrom: '2026-04-01',
          effectiveTo: null,
          status: 'ACTIVE'
        },
        {
          code: 'GST-BEV-5',
          name: 'Packaged Beverage 5% GST',
          taxType: 'GST',
          rate: 5.0,
          cgstRate: 2.5,
          sgstRate: 2.5,
          igstRate: 5.0,
          cgstAccountCode: '1410',
          sgstAccountCode: '1420',
          igstAccountCode: '1430',
          appliesTo: ['RESTAURANT_BEVERAGE'],
          priceIncludesTax: false,
          effectiveFrom: '2026-04-01',
          effectiveTo: null,
          status: 'ACTIVE'
        },
        {
          code: 'LIQUOR-VAT-10',
          name: 'State Liquor VAT 10%',
          taxType: 'LIQUOR_VAT',
          rate: 10.0,
          cgstRate: 0,
          sgstRate: 0,
          igstRate: 0,
          vatAccountCode: '1440',
          appliesTo: ['ALCOHOL_BEER', 'ALCOHOL_SPIRITS', 'ALCOHOL_WINE'],
          priceIncludesTax: false,
          effectiveFrom: '2026-04-01',
          effectiveTo: null,
          status: 'ACTIVE'
        },
        {
          code: 'TAX-EXEMPT',
          name: 'Exempt Items (0%)',
          taxType: 'NONE',
          rate: 0.0,
          cgstRate: 0,
          sgstRate: 0,
          igstRate: 0,
          appliesTo: ['EXEMPT'],
          priceIncludesTax: false,
          effectiveFrom: '2026-04-01',
          effectiveTo: null,
          status: 'ACTIVE'
        }
      ],
      serviceCharge: {
        enabled: true,
        rate: 5.0,
        calculationBasis: 'ENTIRE_BILL',
        isGstApplicableOnServiceCharge: false, // Legacy compatibility only; GST is never applied to service charge.

        accountCode: '2150'
      },
      // Bar / excise bill identity. By default the bar is billed under the SAME
      // entity/GSTIN/letterhead as the restaurant, but this is configurable: some
      // states license liquor under a separate excise licence (sometimes a distinct
      // GSTIN). When separateExciseLicence is true, the BAR invoice/bill is printed
      // with this identity instead of the restaurant GST registration. splitByDefault
      // pre-selects the cashier's "split food & bar bills" print option.
      barBilling: {
        separateExciseLicence: false,
        licenceName: '',
        licenceNumber: '',
        vatTin: '27353237222V',
        gstin: '',
        address: '',
        splitByDefault: false
      },
      // Maps menu categories / individual items to tax categories. This is the
      // bridge that lets the CA Tax Setup screen drive per-line billing tax.
      // Resolution order: item override > explicit line/menu fiscal metadata >
      // normalized category default > __default. Known Anchor liquor categories
      // are explicitly mapped here; BAR routing alone is never a tax signal.
      itemTaxMappings: {
        categoryDefaults: {
          'BEVERAGES & BAR': 'RESTAURANT_BEVERAGE',
          'BEVERAGES': 'RESTAURANT_BEVERAGE',
          'BEVERAGE': 'RESTAURANT_BEVERAGE',
          'MOCKTAILS': 'RESTAURANT_BEVERAGE',
          'BAR': 'RESTAURANT_BEVERAGE',
          // Anchor's live menu categories. These are fiscal mappings, not
          // POS routing/domain guesses; mocktails and packaged soft drinks
          // remain non-alcoholic beverages.
          'BLENDED SCOTCH & IRISH WHISKY': 'ALCOHOL_SPIRITS',
          'BOURBON': 'ALCOHOL_SPIRITS',
          'BREEZERS': 'ALCOHOL_SPIRITS',
          'COCKTAILS': 'ALCOHOL_SPIRITS',
          'GIN': 'ALCOHOL_SPIRITS',
          'LIQUEUR': 'ALCOHOL_SPIRITS',
          'MAHUA SPIRIT': 'ALCOHOL_SPIRITS',
          'FENI': 'ALCOHOL_SPIRITS',
          'LOCAL SPIRITS': 'ALCOHOL_SPIRITS',
          'PREMIUM WHISKY': 'ALCOHOL_SPIRITS',
          'SINGLE MALT': 'ALCOHOL_SPIRITS',
          'TEQUILA': 'ALCOHOL_SPIRITS',
          'VODKA': 'ALCOHOL_SPIRITS',
          'WHISKY': 'ALCOHOL_SPIRITS',
          'RUM': 'ALCOHOL_SPIRITS',
          'MILD BEER': 'ALCOHOL_BEER',
          'PREMIUM BEER': 'ALCOHOL_BEER',
          'STRONG BEER': 'ALCOHOL_BEER',
          'CRAFT BEER': 'ALCOHOL_BEER',
          'HOUSE WINES': 'ALCOHOL_WINE'
        },
        itemOverrides: {},
        __default: 'RESTAURANT_FOOD'
      },
      updatedAt: new Date().toISOString()
    };
  }

  /**
   * Get active tax configuration for a tenant
   */
  getTaxConfiguration(tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const dg = this._getDataGateway();
    let configs = [];
    if (dg && typeof dg.getCachedCollection === 'function') {
      configs = dg.getCachedCollection('tax_configurations', targetTenantId);
    }
    if (!Array.isArray(configs) || configs.length === 0) {
      configs = offlineStore.getCollection('tax_configurations', targetTenantId) || offlineStore.getCollection('tax_configurations') || [];
    }

    const found = configs.find(c => c.tenantId === targetTenantId || c.tenant_id === targetTenantId);
    if (!found) return this.getDefaultConfiguration(targetTenantId);

    // Merge a stored (possibly older / partial) config over the defaults so
    // newly added fields like itemTaxMappings always exist without a migration.
    const d = this.getDefaultConfiguration(targetTenantId);
    const storedMappings = (found.itemTaxMappings && typeof found.itemTaxMappings === 'object') ? found.itemTaxMappings : {};
    return {
      ...d,
      ...found,
      gstRegistration: { ...d.gstRegistration, ...(found.gstRegistration || {}) },
      serviceCharge: { ...d.serviceCharge, ...(found.serviceCharge || {}) },
      barBilling: { ...d.barBilling, ...(found.barBilling || {}) },
      taxCategories: (Array.isArray(found.taxCategories) && found.taxCategories.length) ? found.taxCategories : d.taxCategories,
      taxRules: (Array.isArray(found.taxRules) && found.taxRules.length) ? found.taxRules : d.taxRules,
      itemTaxMappings: {
        // Preserve newly introduced built-in mappings when an older/partial
        // tenant config is loaded, while allowing explicit tenant values to win.
        categoryDefaults: { ...d.itemTaxMappings.categoryDefaults, ...(storedMappings.categoryDefaults || {}) },
        itemOverrides: { ...(storedMappings.itemOverrides || {}) },
        __default: storedMappings.__default || d.itemTaxMappings.__default
      }
    };
  }

  /**
   * Bar / excise bill identity resolved from the active tax configuration.
   * Returns the restaurant GST registration when a separate licence is NOT
   * configured, so the bar bill defaults to the same entity. When configured,
   * the returned object carries the bar's own trade name / licence no / GSTIN /
   * address used to render the BAR invoice header.
   * @returns {{ separateExciseLicence:boolean, licenceName:string, licenceNumber:string, gstin:string, address:string, splitByDefault:boolean }}
   */
  getBarBillingConfig(tenantId = null) {
    const cfg = this.getTaxConfiguration(tenantId);
    return cfg.barBilling || this.getDefaultConfiguration(this._getTenantId(tenantId)).barBilling;
  }

  /** Refresh the tenant tax configuration and audit trail from Supabase. */
  async refreshTaxConfiguration(tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const dg = this._getDataGateway();
    if (!dg || !dg.isOnline || !dg.cloudAdapter || typeof dg.cloudAdapter.getCollection !== 'function') return this.getTaxConfiguration(targetTenantId);
    const [configs, audits] = await Promise.all([
      dg.cloudAdapter.getCollection('tax_configurations', targetTenantId),
      dg.cloudAdapter.getCollection('tax_audit_log', targetTenantId)
    ]);
    if (!configs || !configs.success || !Array.isArray(configs.data)) throw new Error(configs?.error || 'TAX_CONFIGURATION_CLOUD_READ_FAILED');
    const localConfigs = offlineStore.getCollection('tax_configurations') || [];
    const remoteConfig = configs.data.find(row => row.tenantId === targetTenantId || row.tenant_id === targetTenantId);
    if (remoteConfig) {
      const idx = localConfigs.findIndex(row => row.tenantId === targetTenantId || row.tenant_id === targetTenantId);
      if (idx >= 0) localConfigs[idx] = remoteConfig; else localConfigs.push(remoteConfig);
      offlineStore.setCollection('tax_configurations', localConfigs);
    }
    if (audits && audits.success && Array.isArray(audits.data)) {
      const localAudits = offlineStore.getCollection('tax_audit_log') || [];
      const others = localAudits.filter(row => (row.tenantId || row.tenant_id) !== targetTenantId);
      offlineStore.setCollection('tax_audit_log', others.concat(audits.data));
    }
    return this.getTaxConfiguration(targetTenantId);
  }

  /** Save configuration to Supabase first; cache is updated only after a verified write. */
  async saveTaxConfiguration(config, tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const previous = this.getTaxConfiguration(targetTenantId);
    const recordId = 'taxcfg-' + targetTenantId;
    const updatedRecord = { ...config, id: recordId, tenantId: targetTenantId, tenant_id: targetTenantId, updatedAt: new Date().toISOString() };
    const dg = this._getDataGateway();
    if (!dg || !dg.isOnline || !dg.cloudAdapter || typeof dg.cloudAdapter.update !== 'function') {
      throw new Error('Supabase is unavailable. Reconnect before saving tax configuration; changes have not been reported as saved.');
    }
    await dg.cloudAdapter.update('tax_configurations', recordId, { id: recordId, tenantId: targetTenantId, tenant_id: targetTenantId, data: updatedRecord, updatedAt: updatedRecord.updatedAt });
    const persisted = await dg.cloudAdapter.getById('tax_configurations', recordId, targetTenantId);
    if (!persisted || (persisted.tenantId || persisted.tenant_id) !== targetTenantId) throw new Error('Tax configuration write could not be verified in Supabase. Please retry.');
    const existing = offlineStore.getCollection('tax_configurations') || [];
    const idx = existing.findIndex(row => row.tenantId === targetTenantId || row.tenant_id === targetTenantId);
    if (idx >= 0) existing[idx] = persisted; else existing.push(persisted);
    offlineStore.setCollection('tax_configurations', existing);
    const auditEntry = this._recordTaxAudit(targetTenantId, previous, updatedRecord);
    if (auditEntry) {
      await dg.cloudAdapter.create('tax_audit_log', auditEntry);
      const auditRows = await dg.cloudAdapter.getCollection('tax_audit_log', targetTenantId);
      if (!auditRows || !auditRows.success || !auditRows.data.some(row => row.id === auditEntry.id)) throw new Error('Configuration saved, but its audit entry could not be verified in Supabase.');
    }
    platformEventBus.publish('tax_config:updated', persisted);
    return persisted;
  }
  /**
   * Append an immutable audit entry describing what changed in a tax config
   * save (rule rate old->new, added/removed rules, mapping/liquor changes).
   * Stored in the local `tax_audit_log` collection, newest entries appended.
   */
  _recordTaxAudit(targetTenantId, previous = null, next = null) {
    try {
      let actor = 'System';
      if (typeof sessionStorage !== 'undefined') {
        try {
          const s = JSON.parse(sessionStorage.getItem('ros_session') || '{}');
          actor = s.employeeName || s.employeeId || actor;
        } catch (_) {}
      }

      const changes = [];
      const prevRules = (previous && previous.taxRules) || [];
      const nextRules = (next && next.taxRules) || [];
      for (const nr of nextRules) {
        const pr = prevRules.find(r => r.code === nr.code);
        if (!pr) {
          changes.push(`rule ${nr.code} added @ ${nr.rate}%`);
        } else if (parseFloat(pr.rate) !== parseFloat(nr.rate)) {
          changes.push(`rule ${nr.code}: ${pr.rate}% -> ${nr.rate}%`);
        }
      }
      for (const pr of prevRules) {
        if (!nextRules.find(r => r.code === pr.code)) changes.push(`rule ${pr.code} removed`);
      }

      const prevMap = (previous && previous.itemTaxMappings) || { categoryDefaults: {}, itemOverrides: {} };
      const nextMap = (next && next.itemTaxMappings) || { categoryDefaults: {}, itemOverrides: {} };
      const catKeys = new Set([...Object.keys(prevMap.categoryDefaults || {}), ...Object.keys(nextMap.categoryDefaults || {})]);
      for (const k of catKeys) {
        if ((prevMap.categoryDefaults || {})[k] !== (nextMap.categoryDefaults || {})[k]) {
          changes.push(`category '${k}': ${(prevMap.categoryDefaults || {})[k] || '-'} -> ${(nextMap.categoryDefaults || {})[k] || '-'}`);
        }
      }
      const itemKeys = new Set([...Object.keys(prevMap.itemOverrides || {}), ...Object.keys(nextMap.itemOverrides || {})]);
      for (const k of itemKeys) {
        const pv = (prevMap.itemOverrides || {})[k] || {};
        const nv = (nextMap.itemOverrides || {})[k] || {};
        if (pv.taxCategoryCode !== nv.taxCategoryCode || !!pv.isLiquor !== !!nv.isLiquor) {
          changes.push(`item ${k}: ${nv.taxCategoryCode || '-'}${nv.isLiquor ? ' (LIQUOR)' : ''}`);
        }
      }

      if ((previous && previous.serviceCharge ? previous.serviceCharge.rate : null) !== (next && next.serviceCharge ? next.serviceCharge.rate : null)) {
        changes.push(`service charge: ${previous && previous.serviceCharge ? previous.serviceCharge.rate : '-'}% -> ${next && next.serviceCharge ? next.serviceCharge.rate : '-'}%`);
      }

      const entry = {
        id: `taxaudit-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        tenantId: targetTenantId,
        tenant_id: targetTenantId,
        actor,
        action: 'TAX_CONFIGURATION_UPDATED',
        timestamp: new Date().toISOString(),
        changeSummary: changes.length ? changes.join('; ') : 'configuration saved (no rate/mapping deltas detected)',
        changes,
        snapshotVersion: (next && next.updatedAt) || new Date().toISOString()
      };

      const log = offlineStore.getCollection('tax_audit_log') || [];
      log.push(entry);
      offlineStore.setCollection('tax_audit_log', log);
      return entry;
    } catch (_) {
      return null;
    }
  }

  /** Read the tax change log, newest-first, for the CA Tax Setup panel. */
  getTaxAuditLog(tenantId = null, limit = 50) {
    const targetTenantId = this._getTenantId(tenantId);
    const log = offlineStore.getCollection('tax_audit_log') || [];
    return log
      .filter(e => !e.tenantId || e.tenantId === targetTenantId || e.tenant_id === targetTenantId)
      .slice()
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .slice(0, limit);
  }

  /**
   * Core rule math shared by every caller. Given a resolved tax rule, a taxable
   * amount and the intra/inter-state flag, returns the correct split. Single
   * source of truth so the category helper and the per-line bill engine agree.
   */
  _computeRuleTax(rule, amount = 0, isIntraState = true) {
    const amt = Math.round((parseFloat(amount) || 0) * 100) / 100;
    if (rule && rule.taxType === 'GST') {
      const totalTax = Math.round((amt * (rule.rate / 100)) * 100) / 100;
      if (isIntraState) {
        const cgstAmount = Math.round((totalTax / 2) * 100) / 100;
        const sgstAmount = Math.round((totalTax - cgstAmount) * 100) / 100;
        return { taxType: 'GST', taxRuleCode: rule.code, taxRate: rule.rate, taxableAmount: amt, cgstAmount, sgstAmount, igstAmount: 0, vatAmount: 0, totalTax, totalAmount: Math.round((amt + totalTax) * 100) / 100 };
      }
      return { taxType: 'GST', taxRuleCode: rule.code, taxRate: rule.rate, taxableAmount: amt, cgstAmount: 0, sgstAmount: 0, igstAmount: totalTax, vatAmount: 0, totalTax, totalAmount: Math.round((amt + totalTax) * 100) / 100 };
    }
    if (rule && rule.taxType === 'LIQUOR_VAT') {
      const vatAmount = Math.round((amt * (rule.rate / 100)) * 100) / 100;
      return { taxType: 'LIQUOR_VAT', taxRuleCode: rule.code, taxRate: rule.rate, taxableAmount: amt, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, vatAmount, totalTax: vatAmount, totalAmount: Math.round((amt + vatAmount) * 100) / 100 };
    }
    return { taxType: 'NONE', taxRuleCode: 'TAX-EXEMPT', taxRate: 0, taxableAmount: amt, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, vatAmount: 0, totalTax: 0, totalAmount: amt };
  }

  /**
   * Calculate Tax Breakdown for a given category & taxable amount
   */
  calculateTaxForCategory({ categoryCode = 'RESTAURANT_FOOD', taxableAmount = 0, supplierStateCode = '27', tenantId = null } = {}) {
    const config = this.getTaxConfiguration(tenantId);
    const category = config.taxCategories.find(c => c.code === categoryCode) || config.taxCategories[0];
    const rule = config.taxRules.find(r => r.code === category.defaultTaxRuleCode && r.status === 'ACTIVE') || config.taxRules[0];
    const isIntraState = String(supplierStateCode).trim() === String(config.gstRegistration.stateCode).trim();
    return this._computeRuleTax(rule, taxableAmount, isIntraState);
  }

  /**
   * Resolve the tax category code for a menu line from the config mapping:
   * per-item override > explicit liquor mark > per-category default > __default.
   */
  resolveCategoryCodeForItem({ itemCode = null, category = null, taxCategoryCode = null, isLiquor = false, fiscalClassification = null } = {}, config = null) {
    const cfg = config || this.getTaxConfiguration();
    const mappings = cfg.itemTaxMappings || { categoryDefaults: {}, itemOverrides: {}, __default: 'RESTAURANT_FOOD' };
    const override = (itemCode && mappings.itemOverrides && mappings.itemOverrides[itemCode]) || null;

    // Explicit item configuration always wins over classification/category rules.
    if (override && override.taxCategoryCode) return override.taxCategoryCode;
    if (taxCategoryCode && cfg.taxCategories.some(c => c.code === taxCategoryCode)) return taxCategoryCode;

    const classification = String(fiscalClassification || '').trim().toUpperCase().replace(/[\\s-]+/g, '_');
    const classificationCategories = {
      ALCOHOL: 'ALCOHOL_SPIRITS',
      LIQUOR: 'ALCOHOL_SPIRITS',
      SPIRITS: 'ALCOHOL_SPIRITS',
      BEER: 'ALCOHOL_BEER',
      ALCOHOL_BEER: 'ALCOHOL_BEER',
      WINE: 'ALCOHOL_WINE',
      ALCOHOL_WINE: 'ALCOHOL_WINE',
      ALCOHOL_SPIRITS: 'ALCOHOL_SPIRITS',
      NON_ALCOHOLIC_BEVERAGE: 'RESTAURANT_BEVERAGE',
      BEVERAGE: 'RESTAURANT_BEVERAGE',
      FOOD: 'RESTAURANT_FOOD',
      EXEMPT: 'EXEMPT'
    };
    const classifiedCode = classificationCategories[classification];
    if (classifiedCode && cfg.taxCategories.some(c => c.code === classifiedCode)) return classifiedCode;
    if (isLiquor || (override && override.isLiquor)) {
      const alcohol = cfg.taxCategories.find(c => c.code === 'ALCOHOL_SPIRITS')
        || cfg.taxCategories.find(c => String(c.code).indexOf('ALCOHOL') === 0);
      if (alcohol) return alcohol.code;
    }

    const normalizedCategory = String(category || '').trim().toUpperCase();
    const mappedCategory = Object.keys(mappings.categoryDefaults || {}).find(
      key => String(key).trim().toUpperCase() === normalizedCategory
    );
    if (mappedCategory) return mappings.categoryDefaults[mappedCategory];
    return mappings.__default || 'RESTAURANT_FOOD';
  }

  /** Resolve the {categoryCode, rule} for a single bill/order line. */
  _resolveForLine(line = {}, config) {
    const code = this.resolveCategoryCodeForItem(
      {
        itemCode: line.itemCode || line.itemId,
        category: line.category || line.rawCategory,
        taxCategoryCode: line.taxCategoryCode,
        isLiquor: line.isLiquor,
        fiscalClassification: line.fiscalClassification
      },
      config
    );
    const category = config.taxCategories.find(c => c.code === code) || config.taxCategories[0];
    const rule = config.taxRules.find(r => r.code === category.defaultTaxRuleCode && r.status === 'ACTIVE') || config.taxRules[0];
    return { categoryCode: code, rule };
  }

  /**
   * Map a resolved line to a fiscal billing section. This is the SINGLE place
   * the food-vs-bar split is decided - the UI must never re-check the category
   * code. A line is BAR when its rule is a liquor VAT (or its category is an
   * ALCOHOL_* one); everything else (including 0% exempt food) is the FOOD/GST
   * section. Drives the cashier's separated-but-single-checkout view.
   */
  _sectionForLine(categoryCode = null, rule = null) {
    const isBar = (rule && rule.taxType === 'LIQUOR_VAT') || String(categoryCode).indexOf('ALCOHOL') === 0;
    return isBar ? 'BAR' : 'FOOD';
  }

  /**
   * Tax for a single line (used by the mapping preview and the bill engine).
   */
  calculateLineTax({ line = {}, isIntraState = true, tenantId = null } = {}) {
    const config = this.getTaxConfiguration(tenantId);
    const amount = parseFloat(line.lineTotal || line.total || ((parseFloat(line.price || 0)) * (parseInt(line.quantity || 1, 10)))) || 0;
    const { categoryCode, rule } = this._resolveForLine(line, config);
    const tax = this._computeRuleTax(rule, amount, isIntraState);
    return {
      itemCode: line.itemCode || line.itemId,
      name: line.name,
      taxCategoryCode: categoryCode,
      taxRuleCode: rule ? rule.code : 'TAX-EXEMPT',
      isLiquor: (rule && rule.taxType === 'LIQUOR_VAT') || String(categoryCode).indexOf('ALCOHOL') === 0,
      ...tax
    };
  }

  /**
   * The single authoritative bill tax engine. Computes tax PER LINE (so food
   * and liquor can carry different rules), aggregates CGST/SGST/IGST/VAT, then
   * applies the service charge to the discounted value of all bill items. Returns a
   * shape that fills the existing revision/invoice fields (taxLines, charges,
   * cgstAmount, sgstAmount, grandTotal, ...) so every downstream consumer keeps
   * working unchanged. `isIntraState` defaults true (in-state restaurant dining).
   *
   * Discount records support two scopes:
   *  - `scope: 'LINE'` + `lineItemId`: targeted at exactly one line (offers).
   *    Applied to that line before tax, so it never leaks across FOOD/BAR.
   *  - bill-scoped (default / no scope): spread as a ratio over the post-line
   *    base, keeping legacy whole-bill waiter/cashier discounts unchanged.
   */
  computeBillTax({ items = [], discountRecords = [], config = null, isIntraState = true, tenantId = null, includeServiceCharge = true } = {}) {
    const cfg = config || this.getTaxConfiguration(tenantId);
    const lines = Array.isArray(items) ? items : [];
    const allDiscounts = Array.isArray(discountRecords) ? discountRecords : [];

    const lineBase = (it) => parseFloat(it.lineTotal || it.total || ((parseFloat(it.price || 0)) * (parseInt(it.quantity || 1, 10)))) || 0;
    const lineKey = (it) => (it && (it.lineItemId || it.lineId)) ? String(it.lineItemId || it.lineId) : null;
    const isLineScoped = (rec) => String((rec && rec.scope) || '').toUpperCase() === 'LINE';
    const grossSales = Math.round(lines.reduce((s, it) => s + lineBase(it), 0) * 100) / 100;
    const discountsTotal = Math.round(allDiscounts.reduce((s, d) => s + (parseFloat(d && d.discountAmount) || 0), 0) * 100) / 100;
    if (discountsTotal < 0) throw new Error('DISCOUNT_TOTAL_CANNOT_BE_NEGATIVE');
    if (discountsTotal > grossSales + 0.009) {
      throw new Error('TOTAL_DISCOUNTS_CANNOT_EXCEED_GROSS_SALES');
    }

    // Partition discounts: line-scoped records stay on their own line; the
    // bill-scoped remainder is spread proportionally over the post-line base.
    // With no line-scoped records the ratio equals the legacy
    // discountsTotal / grossSales, so existing bills compute identically.
    const lineDiscountByKey = new Map();
    const billScopedRecords = [];
    for (const rec of allDiscounts) {
      const amount = parseFloat(rec && rec.discountAmount) || 0;
      if (isLineScoped(rec)) {
        const key = rec && rec.lineItemId ? String(rec.lineItemId) : '';
        if (!key) throw new Error('LINE_DISCOUNT_REQUIRES_LINE_ITEM_ID');
        if (amount < 0) throw new Error('DISCOUNT_TOTAL_CANNOT_BE_NEGATIVE');
        lineDiscountByKey.set(key, Math.round(((lineDiscountByKey.get(key) || 0) + amount) * 100) / 100);
      } else {
        billScopedRecords.push(rec);
      }
    }
    const lineKeyCounts = new Map();
    for (const it of lines) {
      const key = lineKey(it);
      if (key) lineKeyCounts.set(key, (lineKeyCounts.get(key) || 0) + 1);
    }
    for (const key of lineDiscountByKey.keys()) {
      const count = lineKeyCounts.get(key) || 0;
      if (count === 0) throw new Error('LINE_DISCOUNT_TARGET_NOT_FOUND');
      if (count > 1) throw new Error('LINE_DISCOUNT_TARGET_AMBIGUOUS');
    }
    const billScopedTotal = Math.round(billScopedRecords.reduce((s, d) => s + (parseFloat(d && d.discountAmount) || 0), 0) * 100) / 100;
    if (billScopedTotal < 0) throw new Error('DISCOUNT_TOTAL_CANNOT_BE_NEGATIVE');
    const lineMeta = lines.map((it) => {
      const raw = lineBase(it);
      const key = lineKey(it);
      const requested = key ? (lineDiscountByKey.get(key) || 0) : 0;
      if (requested > raw + 0.009) throw new Error('LINE_DISCOUNT_EXCEEDS_LINE_TOTAL');
      const lineDiscount = Math.min(requested, raw);
      return { raw, lineDiscount, afterLine: Math.round((raw - lineDiscount) * 100) / 100 };
    });
    const postLineBaseTotal = Math.round(lineMeta.reduce((s, m) => s + m.afterLine, 0) * 100) / 100;
    const discountRatio = postLineBaseTotal > 0 ? billScopedTotal / postLineBaseTotal : 0;

    const lineTaxes = [];
    const taxBreakdownByCategory = {};
    const sections = {
      FOOD: { section: 'FOOD', label: 'Food & Non-Alcoholic Beverages', items: [], subtotal: 0, discounts: 0, taxableAmount: 0, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, vatAmount: 0, serviceChargeAmount: 0, totalTax: 0 },
      BAR: { section: 'BAR', label: 'Bar & Liquor (Excise VAT)', items: [], subtotal: 0, discounts: 0, taxableAmount: 0, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, vatAmount: 0, serviceChargeAmount: 0, totalTax: 0 }
    };
    let taxableAmount = 0, cgstAmount = 0, sgstAmount = 0, igstAmount = 0, vatAmount = 0;
    let serviceChargeEligibleBase = 0;
    // Track the actual configured rates from tax rules (not effective/blended %)
    const configuredRates = { cgst: 0, sgst: 0, igst: 0, vat: 0 };
    const sectionRates = {
      FOOD: { cgst: 0, sgst: 0, igst: 0, vat: 0 },
      BAR:  { cgst: 0, sgst: 0, igst: 0, vat: 0 }
    };

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const it = lines[lineIndex];
      const meta = lineMeta[lineIndex];
      const raw = meta.raw;
      const lineTaxable = Math.round(meta.afterLine * (1 - discountRatio) * 100) / 100;
      const { categoryCode, rule } = this._resolveForLine(it, cfg);
      const tax = this._computeRuleTax(rule, lineTaxable, isIntraState);
      
      // Capture configured rate per tax type (max wins if multiple rules)
      if (rule && rule.taxType === 'GST') {
        const halfRate = Math.round((rule.rate / 2) * 100) / 100;
        if (isIntraState) {
          if (halfRate > configuredRates.cgst) configuredRates.cgst = halfRate;
          if (halfRate > configuredRates.sgst) configuredRates.sgst = halfRate;
        } else {
          if (rule.rate > configuredRates.igst) configuredRates.igst = rule.rate;
        }
        const secKey0 = this._sectionForLine(categoryCode, rule);
        if (isIntraState) {
          if (halfRate > sectionRates[secKey0].cgst) sectionRates[secKey0].cgst = halfRate;
          if (halfRate > sectionRates[secKey0].sgst) sectionRates[secKey0].sgst = halfRate;
        } else {
          if (rule.rate > sectionRates[secKey0].igst) sectionRates[secKey0].igst = rule.rate;
        }
      } else if (rule && rule.taxType === 'LIQUOR_VAT') {
        if (rule.rate > configuredRates.vat) configuredRates.vat = rule.rate;
        const secKey0 = this._sectionForLine(categoryCode, rule);
        if (rule.rate > sectionRates[secKey0].vat) sectionRates[secKey0].vat = rule.rate;
      }
      
      taxableAmount = Math.round((taxableAmount + lineTaxable) * 100) / 100;
      cgstAmount = Math.round((cgstAmount + tax.cgstAmount) * 100) / 100;
      sgstAmount = Math.round((sgstAmount + tax.sgstAmount) * 100) / 100;
      igstAmount = Math.round((igstAmount + tax.igstAmount) * 100) / 100;
      vatAmount = Math.round((vatAmount + tax.vatAmount) * 100) / 100;

      // Service charge is a bill-level charge: include every discounted line,
      // including liquor, regardless of its FOOD/BAR tax classification.
      serviceChargeEligibleBase = Math.round((serviceChargeEligibleBase + lineTaxable) * 100) / 100;

      const secKey = this._sectionForLine(categoryCode, rule);
      const sec = sections[secKey];
      sec.items.push({
        itemCode: it.itemCode || it.itemId || null,
        lineItemId: lineKey(it),
        name: it.name || it.itemName || 'Menu Item',
        quantity: parseInt(it.quantity || it.qty || 1, 10),
        price: Math.round((parseFloat(it.price || it.unitPrice || it.sellingPrice || 0)) * 100) / 100,
        lineTotal: Math.round(raw * 100) / 100,
        lineDiscount: Math.round(meta.lineDiscount * 100) / 100,
        billDiscount: Math.round((meta.afterLine - lineTaxable) * 100) / 100,
        discount: Math.round((raw - lineTaxable) * 100) / 100,
        taxableAmount: lineTaxable,
        taxCategoryCode: categoryCode,
        taxRuleCode: rule ? rule.code : 'TAX-EXEMPT',
        taxType: tax.taxType,
        totalTax: tax.totalTax
      });
      sec.subtotal = Math.round((sec.subtotal + raw) * 100) / 100;
      sec.discounts = Math.round((sec.discounts + (raw - lineTaxable)) * 100) / 100;
      sec.taxableAmount = Math.round((sec.taxableAmount + lineTaxable) * 100) / 100;
      sec.cgstAmount = Math.round((sec.cgstAmount + tax.cgstAmount) * 100) / 100;
      sec.sgstAmount = Math.round((sec.sgstAmount + tax.sgstAmount) * 100) / 100;
      sec.igstAmount = Math.round((sec.igstAmount + tax.igstAmount) * 100) / 100;
      sec.vatAmount = Math.round((sec.vatAmount + tax.vatAmount) * 100) / 100;
      sec.totalTax = Math.round((sec.totalTax + tax.totalTax) * 100) / 100;

      const bucket = taxBreakdownByCategory[categoryCode] || (taxBreakdownByCategory[categoryCode] = { taxCategoryCode: categoryCode, taxableAmount: 0, cgstAmount: 0, sgstAmount: 0, igstAmount: 0, vatAmount: 0, totalTax: 0 });
      bucket.taxableAmount = Math.round((bucket.taxableAmount + lineTaxable) * 100) / 100;
      bucket.cgstAmount = Math.round((bucket.cgstAmount + tax.cgstAmount) * 100) / 100;
      bucket.sgstAmount = Math.round((bucket.sgstAmount + tax.sgstAmount) * 100) / 100;
      bucket.igstAmount = Math.round((bucket.igstAmount + tax.igstAmount) * 100) / 100;
      bucket.vatAmount = Math.round((bucket.vatAmount + tax.vatAmount) * 100) / 100;
      bucket.totalTax = Math.round((bucket.totalTax + tax.totalTax) * 100) / 100;

      lineTaxes.push({ itemCode: it.itemCode || it.itemId, lineItemId: lineKey(it), name: it.name, taxCategoryCode: categoryCode, taxRuleCode: rule ? rule.code : 'TAX-EXEMPT', taxableAmount: lineTaxable, discount: Math.round((raw - lineTaxable) * 100) / 100, ...tax });
    }

    // Service charge on the entire discounted bill value (FOOD + BAR).
    const sc = cfg.serviceCharge || { enabled: false, rate: 0 };
    const scEnabled = sc.enabled !== false;
    const scRate = parseFloat(sc.rate) || 0;
    const serviceChargeAmount = (includeServiceCharge && scEnabled && serviceChargeEligibleBase > 0)
      ? Math.round(serviceChargeEligibleBase * (scRate / 100) * 100) / 100
      : 0;

    // Service charge is separate from the taxable base; no GST is calculated on it.
    // Service charge is a single bill-level charge, not a FOOD or BAR section item.
    // It is returned once in `charges` and included once in `grandTotal`.

    // Use the actual configured rates from tax rules, not effective/blended %
    const taxLines = [];
    if (isIntraState) {
      if (cgstAmount > 0) taxLines.push({ type: 'CGST', rate: configuredRates.cgst, amount: cgstAmount });
      if (sgstAmount > 0) taxLines.push({ type: 'SGST', rate: configuredRates.sgst, amount: sgstAmount });
    } else if (igstAmount > 0) {
      taxLines.push({ type: 'IGST', rate: configuredRates.igst, amount: igstAmount });
    }
    if (vatAmount > 0) taxLines.push({ type: 'LIQUOR_VAT', rate: configuredRates.vat, amount: vatAmount });

    const charges = serviceChargeAmount > 0 ? [{ type: 'SERVICE_CHARGE', rate: scRate, amount: serviceChargeAmount }] : [];

    const totalTax = Math.round((cgstAmount + sgstAmount + igstAmount + vatAmount) * 100) / 100;
    const grandTotal = Math.round((taxableAmount + totalTax + serviceChargeAmount) * 100) / 100;

    // Finalize fiscal sections. Their item/tax totals plus the single bill-level
    // service charge reconcile to the grand total, so the cashier renders two
    // separated blocks under one grand total
    // (and one payment) without doing any tax classification of its own.
    for (const key of ['FOOD', 'BAR']) {
      const sec = sections[key];
      const secRates = sectionRates[key];
      const secLines = [];
      if (isIntraState) {
        if (sec.cgstAmount > 0) secLines.push({ type: 'CGST', rate: secRates.cgst, amount: sec.cgstAmount });
        if (sec.sgstAmount > 0) secLines.push({ type: 'SGST', rate: secRates.sgst, amount: sec.sgstAmount });
      } else if (sec.igstAmount > 0) {
        secLines.push({ type: 'IGST', rate: secRates.igst, amount: sec.igstAmount });
      }
      if (sec.vatAmount > 0) secLines.push({ type: 'LIQUOR_VAT', rate: secRates.vat, amount: sec.vatAmount });
      sec.taxLines = secLines;
      sec.charges = sec.serviceChargeAmount > 0 ? [{ type: 'SERVICE_CHARGE', rate: scRate, amount: sec.serviceChargeAmount }] : [];
      sec.sectionTotal = Math.round((sec.taxableAmount + sec.totalTax + sec.serviceChargeAmount) * 100) / 100;
    }
    const fiscalSections = [sections.FOOD, sections.BAR];

    return {
      grossSales,
      discountsTotal,
      taxableAmount,
      lineTaxes,
      taxBreakdownByCategory,
      fiscalSections,
      cgstAmount, sgstAmount, igstAmount, vatAmount,
      cgstPercent: configuredRates.cgst,
      sgstPercent: configuredRates.sgst,
      totalTax,
      serviceChargePercent: scRate,
      serviceChargeAmount,
      taxLines,
      charges,
      grandTotal
    };
  }
}

export const taxConfigurationModel = new TaxConfigurationModel();
