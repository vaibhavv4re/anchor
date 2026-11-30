/**
 * BusinessOS Platform - Purchasing, PO, GRN, 3-Way Matching & Accounts Payable (F3.2)
 * Full Purchasing Evidence Chain: PR -> PO -> GRN -> SUPINV -> AP -> PAY.
 * Enforces Architectural Rules:
 *   1. PO never updates inventory (Only GRN creates PURCHASE_RECEIPT).
 *   2. Repeatable partial receiving against PO without mutating historical GRNs.
 *   3. 3-Way Matching (PO vs GRN vs Supplier Invoice) producing MATCHED, QUANTITY_VARIANCE, PRICE_VARIANCE.
 *   4. Supplier Payment separate from Supplier Invoice (Payable = SUM(Invoices) - SUM(Payments)).
 */

import { offlineStore } from '../offline_store/offlineStore.js';
import { platformEventBus } from '../events/platformEvents.js';
import { inventoryMovementModel } from './inventoryMovementModel.js';
import { inventoryItemModel } from './inventoryItemModel.js';
import { resolveCanonicalStockQuantity, isContainerUom } from '../uom/uomConversionEngine.js';
import { receivePackagingStock, convertMeasurement } from './inventoryPackagingService.js';
import { supplierModel } from './supplierModel.js';

class PurchasingModel {
  constructor() {
    this._initSeedData();
  }

  _initSeedData() {
    if (!offlineStore.getCollection('purchase_requests')) {
      offlineStore.setCollection('purchase_requests', []);
    }
    if (!offlineStore.getCollection('purchase_orders')) {
      offlineStore.setCollection('purchase_orders', []);
    }
    if (!offlineStore.getCollection('goods_received_notes')) {
      offlineStore.setCollection('goods_received_notes', []);
    }
    if (!offlineStore.getCollection('goods_receipt_notes')) {
      offlineStore.setCollection('goods_receipt_notes', []);
    }
    if (!offlineStore.getCollection('supplier_invoices')) {
      offlineStore.setCollection('supplier_invoices', []);
    }
    if (!offlineStore.getCollection('supplier_payments')) {
      offlineStore.setCollection('supplier_payments', []);
    }
  }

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
   * Fetch PO with accumulated line receiving state (orderedQty, previouslyReceivedQty, remainingQty)
   */
  getPurchaseOrderById(poId, tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const pos = offlineStore.getCollection('purchase_orders') || [];
    const grns = offlineStore.getCollection('goods_received_notes') || offlineStore.getCollection('goods_receipt_notes') || [];

    const rawPo = pos.find(p => p.id === poId || p.poNumber === poId || p.po_number === poId);
    if (!rawPo) return null;

    // Clone PO
    const po = JSON.parse(JSON.stringify(rawPo));
    const lines = po.lines || po.items || [];
    const poNumber = po.poNumber || po.po_number || po.id;

    // Filter all posted GRNs for this PO
    const relatedGrns = grns.filter(g => (g.poId === po.id || g.poNumber === poNumber || g.po_number === poNumber) && g.status !== 'CANCELLED');

    let totalOrdered = 0;
    let totalReceived = 0;
    let totalAccepted = 0;
    let totalRejected = 0;

    const accumulatedLines = lines.map(line => {
      const itemCode = line.itemCode || line.item_code || line.inventoryItemId;
      const orderedQty = parseFloat(line.quantity !== undefined ? line.quantity : (line.orderedQty || 0));

      let previouslyReceivedQty = 0;
      let previouslyAcceptedQty = 0;
      let previouslyRejectedQty = 0;

      relatedGrns.forEach(grn => {
        const grnLines = grn.lines || grn.receivedItems || [];
        const grnLine = grnLines.find(gl => (gl.itemCode || gl.item_code || gl.inventoryItemId) === itemCode);
        if (grnLine) {
          previouslyReceivedQty += parseFloat(grnLine.receivedQty !== undefined ? grnLine.receivedQty : (grnLine.quantity || 0));
          previouslyAcceptedQty += parseFloat(grnLine.acceptedQty !== undefined ? grnLine.acceptedQty : (grnLine.receivedQty || 0));
          previouslyRejectedQty += parseFloat(grnLine.rejectedQty !== undefined ? grnLine.rejectedQty : 0);
        }
      });

      const remainingQty = Math.max(0, orderedQty - previouslyReceivedQty);

      totalOrdered += orderedQty;
      totalReceived += previouslyReceivedQty;
      totalAccepted += previouslyAcceptedQty;
      totalRejected += previouslyRejectedQty;

      return {
        ...line,
        itemCode,
        orderedQty,
        previouslyReceivedQty,
        previouslyAcceptedQty,
        previouslyRejectedQty,
        remainingQty,
        isFullyReceived: remainingQty <= 0
      };
    });

    // Derive mathematical status
    let calculatedStatus = po.status || 'APPROVED';
    if (po.status !== 'DRAFT' && po.status !== 'CLOSED' && po.status !== 'CANCELLED') {
      if (totalReceived === 0) {
        calculatedStatus = 'APPROVED';
      } else if (accumulatedLines.every(l => l.remainingQty <= 0)) {
        calculatedStatus = 'FULLY_RECEIVED';
      } else {
        calculatedStatus = 'PARTIALLY_RECEIVED';
      }
    }

    return {
      ...po,
      lines: accumulatedLines,
      status: calculatedStatus,
      totalOrdered,
      totalReceived,
      totalAccepted,
      totalRejected,
      receivingProgressStr: `${accumulatedLines.filter(l => l.remainingQty <= 0).length}/${accumulatedLines.length} Lines Complete`
    };
  }

  /**
   * 1. Create Purchase Request
   */
  createPurchaseRequest({ inventoryItemId, requestedQty, reason = 'Low Stock Alert', requestedBy = 'Store Manager', tenantId = null }) {
    const targetTenantId = this._getTenantId(tenantId);
    const store = offlineStore.getCollection('purchase_requests') || [];
    const item = inventoryItemModel.getItemById(inventoryItemId, targetTenantId);

    const prId = `PR-2026-${String(1001 + store.length).padStart(4, '0')}`;
    const record = {
      id: prId,
      prNumber: prId,
      inventoryItemId,
      itemName: item ? item.name : inventoryItemId,
      requestedQty: parseFloat(requestedQty) || 0,
      unit: item ? item.baseUnit : 'KG',
      reason,
      status: 'PENDING_APPROVAL',
      requestedBy,
      tenantId: targetTenantId,
      createdAt: new Date().toISOString()
    };

    store.unshift(record);
    offlineStore.setCollection('purchase_requests', store);
    platformEventBus.publish('purchasing:request:created', record);
    return record;
  }

  /**
   * 2. Create Purchase Order (PO)
   * Multi-line PO builder support.
   */
  createPurchaseOrder({ supplierCode, supplierId, supplierName, destinationLocationCode, orderDate, expectedDeliveryDate, notes, paymentTerms, lines = [], items = [], createdBy = 'Store Manager', approvedBy = 'Owner', status = 'APPROVED', tenantId = null }) {
    const targetTenantId = this._getTenantId(tenantId);
    const pos = offlineStore.getCollection('purchase_orders') || [];

    const supCode = supplierCode || supplierId || 'SUP-001';
    const poId = `PO-2026-${String(1001 + pos.length).padStart(4, '0')}`;
    const poNumber = poId;

    const rawLines = lines.length ? lines : items;
    let grandTotal = 0;

    const formattedLines = rawLines.map(line => {
      const itemCode = line.itemCode || line.item_code || line.inventoryItemId;
      const qty = parseFloat(line.quantity !== undefined ? line.quantity : (line.orderedQty || 0));
      const catPrice = parseFloat(line.catalogueUnitPrice !== undefined ? line.catalogueUnitPrice : (line.agreedUnitPrice || 0));
      const poPrice = parseFloat(line.poUnitPrice !== undefined ? line.poUnitPrice : catPrice);
      const lineTotal = Math.round(qty * poPrice * 100) / 100;
      grandTotal += lineTotal;

      return {
        itemCode,
        itemName: line.itemName || itemCode,
        supplierSku: line.supplierSku || '',
        quantity: qty,
        orderedQty: qty,
        uom: line.uom || line.unit || 'KG',
        catalogueUnitPrice: catPrice,
        poUnitPrice: poPrice,
        priceOverride: Math.abs(poPrice - catPrice) > 0.01,
        lineTotal
      };
    });

    const poRecord = {
      id: poId,
      tenantId: targetTenantId,
      tenant_id: targetTenantId,
      poNumber,
      po_number: poNumber,
      supplierCode: supCode,
      supplier_code: supCode,
      supplierName: supplierName || supCode,
      destinationLocationCode: destinationLocationCode || 'LOC-MAIN',
      destination_location_code: destinationLocationCode || 'LOC-MAIN',
      orderDate: orderDate || new Date().toISOString().split('T')[0],
      order_date: orderDate || new Date().toISOString().split('T')[0],
      expectedDeliveryDate: expectedDeliveryDate || null,
      notes: notes || '',
      paymentTerms: paymentTerms || 'Supplier Default',
      status: status || 'APPROVED',
      lines: formattedLines,
      items: formattedLines,
      grandTotal,
      grand_total: grandTotal,
      total_amount: grandTotal,
      totalItems: formattedLines.length,
      createdBy,
      createdAt: new Date().toISOString()
    };

    pos.unshift(poRecord);
    offlineStore.setCollection('purchase_orders', pos);

    const gw = this._getDataGateway();
    if (gw && typeof gw.create === 'function') {
      gw.create('purchase_orders', poRecord);
    }

    platformEventBus.publish('purchasing:po:created', poRecord);
    return poRecord;
  }

  /**
   * Edit Draft Purchase Order
   */
  updatePurchaseOrder(poId, patch = {}, tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const pos = offlineStore.getCollection('purchase_orders') || [];
    const idx = pos.findIndex(p => p.id === poId || p.poNumber === poId);

    if (idx === -1) throw new Error(`PO ${poId} not found`);
    if (pos[idx].status !== 'DRAFT') throw new Error(`Only DRAFT Purchase Orders can be edited`);

    const updated = { ...pos[idx], ...patch, updatedAt: new Date().toISOString() };
    pos[idx] = updated;
    offlineStore.setCollection('purchase_orders', pos);

    const gw = this._getDataGateway();
    if (gw && typeof gw.update === 'function') {
      gw.update('purchase_orders', poId, updated);
    }

    return updated;
  }

  /**
   * 3. Atomic Goods Received Note (GRN) Posting
   * Enforces all 12 directives:
   *   - Validates PO status (APPROVED or PARTIALLY_RECEIVED)
   *   - Validates remainingQty per line (receivedQty <= remainingQty)
   *   - Validates balance: acceptedQty + rejectedQty == receivedQty
   *   - Requires actualInvoicePrice > 0
   *   - Idempotent via idempotencyKey / grnNumber
   *   - Only acceptedQty creates PURCHASE_RECEIPT stock movement
   *   - Actual invoice price updates WAC & stock valuation
  /**
   * Helper: Generate formatted WhatsApp text message for PO sharing
   */
  generateWhatsAppPoMessage(po) {
    if (!po) return '';
    const poNum = po.poNumber || po.po_number || po.id;
    const supName = po.supplierName || po.supplier_name || 'Vendor';
    const deliveryLoc = po.destinationLocationCode || po.destination_location_code || 'Store';
    const orderDate = po.orderDate || po.order_date || new Date().toISOString().split('T')[0];
    const totalLines = (po.lines || po.items || []).length;
    const poValue = (parseFloat(po.grandTotal || po.grand_total || po.total_amount) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 });

    return `*Purchase Order – Anchor Harbour*\n` +
      `PO No: *${poNum}*\n` +
      `Supplier: ${supName}\n` +
      `Order Date: ${orderDate}\n` +
      `Delivery Location: ${deliveryLoc}\n` +
      `Items Count: ${totalLines}\n` +
      `PO Value: ₹${poValue}\n\n` +
      `Please confirm receipt of *${poNum}* and expected delivery date.\n` +
      `⚠️ *Please mention ${poNum} on your delivery challan and invoice.*`;
  }

  /**
   * 3. Atomic Goods Received Note (GRN) Posting
   * Enforces all directives:
   *   - Validates PO status (APPROVED or PARTIALLY_RECEIVED)
   *   - Validates remainingQty per line (receivedQty <= remainingQty)
   *   - Validates balance: acceptedQty + rejectedQty == receivedQty
   *   - Requires actualInvoicePrice > 0
   *   - Idempotent via idempotencyKey / grnNumber
   *   - Only acceptedQty creates PURCHASE_RECEIPT stock movement
   *   - Actual invoice price updates WAC & stock valuation
   *   - Decoupled document tracking: deliveryChallanNo & invoiceStatus (NOT_RECEIVED vs RECEIVED)
   *   - Updates PO status (PARTIALLY_RECEIVED vs FULLY_RECEIVED)
   */
  createGoodsReceiptNote({
    poId,
    supplierInvoiceNo = '',
    deliveryChallanNo = '',
    hasInvoice = true,
    invoiceStatus = null,
    receiptDate = new Date().toISOString().split('T')[0],
    supplierInvoiceTotal = 0,
    lines = [],
    isDirectGRN = false,
    directReason = '',
    supplierCode = '',
    supplierName = '',
    destinationLocationCode = '',
    receivedBy = 'Store Manager',
    tenantId = null
  }) {
    const targetTenantId = this._getTenantId(tenantId);
    const grns = offlineStore.getCollection('goods_received_notes') || offlineStore.getCollection('goods_receipt_notes') || [];
    const pos = offlineStore.getCollection('purchase_orders') || [];

    const computedInvoiceStatus = invoiceStatus || (hasInvoice && supplierInvoiceNo && supplierInvoiceNo !== 'NOT_RECEIVED' ? 'RECEIVED' : 'NOT_RECEIVED');
    const finalInvoiceNo = (hasInvoice && supplierInvoiceNo && supplierInvoiceNo.trim()) ? supplierInvoiceNo.trim() : 'NOT_RECEIVED';

    let po = null;
    if (!isDirectGRN) {
      if (!poId) throw new Error(`Purchase Order ID is required for PO receiving.`);
      po = this.getPurchaseOrderById(poId, targetTenantId);
      if (!po) throw new Error(`Purchase Order ${poId} not found.`);

      if (po.status === 'DRAFT') throw new Error(`Cannot receive goods against a DRAFT Purchase Order. Please approve the PO first.`);
      if (po.status === 'FULLY_RECEIVED' || po.status === 'CLOSED') throw new Error(`Purchase Order ${po.poNumber} is already fully received or closed.`);
    } else {
      if (!directReason || !directReason.trim()) {
        throw new Error(`Mandatory "Reason for Direct GRN" is required for emergency direct receiving.`);
      }
    }

    const grnId = `GRN-2026-${String(1001 + grns.length).padStart(4, '0')}`;
    const grnNumber = grnId;

    // Idempotency check: prevent duplicate posting
    const existing = grns.find(g => (g.supplierInvoiceNo === finalInvoiceNo && finalInvoiceNo !== 'NOT_RECEIVED' && g.poId === (po ? po.id : null)) || g.grnNumber === grnId);
    if (existing) {
      console.warn(`[PurchasingModel] Duplicate GRN attempt detected for invoice ${finalInvoiceNo}. Returning cached record.`);
      return { grn: existing, poStatus: po ? po.status : 'N/A' };
    }

    let grnTotalReceivedValue = 0;
    const processedGrnLines = [];

    // Line-by-line validations
    lines.forEach(line => {
      const itemCode = line.itemCode || line.item_code;
      const receivedQty = parseFloat(line.receivedQty !== undefined ? line.receivedQty : (line.quantity || 0));
      const acceptedQty = parseFloat(line.acceptedQty !== undefined ? line.acceptedQty : receivedQty);
      const rejectedQty = parseFloat(line.rejectedQty !== undefined ? line.rejectedQty : 0);
      const actualInvoicePrice = parseFloat(line.actualInvoicePrice !== undefined ? line.actualInvoicePrice : (line.unitCost || 0));

      if (receivedQty < 0) throw new Error(`Item ${itemCode}: Received Quantity cannot be negative.`);
      if (acceptedQty < 0 || rejectedQty < 0) throw new Error(`Item ${itemCode}: Accepted & Rejected quantities cannot be negative.`);
      
      // Directive 5: Strict receiving balance
      if (Math.abs((acceptedQty + rejectedQty) - receivedQty) > 0.001) {
        throw new Error(`Item ${itemCode}: Accepted (${acceptedQty}) + Rejected (${rejectedQty}) must equal Received Quantity (${receivedQty}).`);
      }

      // Directive 6: Mandatory Actual Invoice Price
      if (actualInvoicePrice <= 0 && (receivedQty > 0 || acceptedQty > 0)) {
        throw new Error(`Item ${itemCode}: Mandatory Actual Invoice Price must be greater than 0.`);
      }

      let poLine = null;
      let remainingQty = 999999;
      let poUnitPrice = actualInvoicePrice;

      if (!isDirectGRN && po) {
        poLine = po.lines.find(l => l.itemCode === itemCode);
        if (!poLine) throw new Error(`Item ${itemCode} does not exist on Purchase Order ${po.poNumber}.`);
        remainingQty = poLine.remainingQty;
        poUnitPrice = poLine.poUnitPrice || catPrice || actualInvoicePrice;

        // Directive 4: Validate against remainingQty
        if (receivedQty > remainingQty + 0.001) {
          throw new Error(`Over-Receipt Blocked for ${poLine.itemName || itemCode}: Cannot receive ${receivedQty} units. Maximum remaining receivable quantity is ${remainingQty} units.`);
        }
      }

      const lineTotal = Math.round(acceptedQty * actualInvoicePrice * 100) / 100;
      grnTotalReceivedValue += lineTotal;

      const priceVariance = Math.abs(actualInvoicePrice - poUnitPrice) > 0.01;

      // Canonical packaging expansion: a supplier may deliver in PACK / CASE / BAG;
      // the ledger and stock balance must always record the item's canonical stock
      // unit. resolveCanonicalStockQuantity is additive - when the item declares no
      // purchase pack (or the receipt is already in the stock unit) it returns the
      // accepted quantity untouched, so existing flows are unchanged.
      const receivingUom = line.uom || (poLine ? poLine.uom : '') || '';
      const stockItem = inventoryItemModel.getItemById(itemCode, targetTenantId);
      const configuredDefinitions = (stockItem && (stockItem.packagingDefinitions || stockItem.packaging_definitions || stockItem.data?.packagingDefinitions || stockItem.data?.packaging_definitions)) || [];
      const requestedDefinitionId = line.packagingDefinitionId || line.packaging_definition_id ||
        (poLine && (poLine.packagingDefinitionId || poLine.packaging_definition_id)) || null;
      const grnSupplierCode = po ? (po.supplierCode || po.supplier_code || '') : supplierCode;
      // Prefer the immutable definition snapshot saved on the PO line. Later edits
      // to the supplier's packaging master must not rewrite what this PO ordered.
      const packagingDefinition = line.packagingDefinition || line.packaging_definition ||
        (poLine && (poLine.packagingDefinitionSnapshot || poLine.packaging_snapshot)) ||
        (Array.isArray(configuredDefinitions) ? configuredDefinitions.find(d =>
          (requestedDefinitionId && d.id === requestedDefinitionId) &&
          (!d.supplierId || !grnSupplierCode || d.supplierId === grnSupplierCode)
        ) : null) ||
        (Array.isArray(configuredDefinitions) ? configuredDefinitions.find(d =>
          (!d.supplierId || !grnSupplierCode || d.supplierId === grnSupplierCode) &&
          String(d.levels?.[0]?.unitCode || '').toUpperCase() === String(receivingUom || '').toUpperCase()
        ) : null) ||
        (Array.isArray(configuredDefinitions) ? configuredDefinitions.find(d =>
          (!d.supplierId || !grnSupplierCode || d.supplierId === grnSupplierCode) &&
          (d.isDefault === true || d.is_default === true)
        ) : null);
      let packagingReceipt = null;
      let canonical;
      if (packagingDefinition) {
        packagingReceipt = receivePackagingStock(packagingDefinition, acceptedQty, receivingUom, {
          unitCost: actualInvoicePrice,
          receivedAt: new Date().toISOString()
        });
        const canonicalUom = String(stockItem?.baseUnit || stockItem?.baseUom || packagingReceipt.contentUom).toUpperCase();
        canonical = {
          quantity: convertMeasurement(packagingReceipt.contentQuantity, packagingReceipt.contentUom, canonicalUom),
          uom: canonicalUom,
          converted: true,
          reason: 'PACKAGING_HIERARCHY'
        };
      } else {
        canonical = resolveCanonicalStockQuantity(stockItem, acceptedQty, receivingUom);
      }
      const stockQty = canonical.quantity;
      const stockUom = canonical.uom || receivingUom || (stockItem ? stockItem.baseUnit : 'KG') || 'KG';

      // Safety guard: receiving in a physical container (CASE / PACK / BOX / CAN ...)
      // that the item cannot expand would otherwise dump the raw container count into
      // the base-unit balance (e.g. "5 cases" landing as +5 on a can/litre balance).
      // Block with actionable guidance instead of silently mis-posting. Receipts in
      // the stock unit, already-converted packs, and non-container UOMs pass through.
      const recUomNorm = String(receivingUom || '').toUpperCase().trim();
      if (isContainerUom(recUomNorm) && !canonical.converted && canonical.reason !== 'ALREADY_STOCK_UOM') {
        const label = stockItem ? (stockItem.itemName || stockItem.name || itemCode) : itemCode;
        throw new Error(
          `GRN blocked: "${label}" was received as ${acceptedQty} ${recUomNorm}, but this item has no matching purchase-pack conversion, so the quantity cannot be turned into stock. Set Purchase UOM = ${recUomNorm} and a Conversion factor (how many ${stockUom || 'stock units'} per ${recUomNorm}) on the Inventory Master, then re-receive; or receive directly in the stock unit.`
        );
      }

      // Preserve pack-price economics: total value is unchanged, but the unit cost
      // is now expressed per canonical stock unit so downstream WAC stays correct.
      const stockUnitCost = stockQty > 0 ? Math.round((lineTotal / stockQty) * 10000) / 10000 : actualInvoicePrice;

      // Directive 7 & 8: Post immutable PURCHASE_RECEIPT movement ONLY for acceptedQty valued at actualInvoicePrice
      let movementRecord = null;
      if (stockQty > 0) {
        movementRecord = inventoryMovementModel.recordMovement({
          inventoryItemId: itemCode,
          movementType: 'PURCHASE_RECEIPT',
          quantity: stockQty,
          unit: stockUom,
          unitCost: stockUnitCost,
          purchaseQuantity: acceptedQty,
          purchaseUom: receivingUom || null,
          purchaseUnitCost: actualInvoicePrice,
          sourceType: 'GRN',
          sourceId: grnId,
          operationId: `inv-grn-${grnId}-${itemCode}`,
          performedBy: receivedBy,
          notes: `GRN Receipt for Invoice ${supplierInvoiceNo} (PO ${po ? po.poNumber : 'Direct GRN'})`,
          tenantId: targetTenantId
        });

        // Update stock_balances for target location & WAC calculation
        const destLoc = po ? (po.destinationLocationCode || po.destination_location_code) : (destinationLocationCode || 'LOC-886');
        const balances = offlineStore.getCollection('stock_balances') || [];
        const existingBal = balances.find(b => (b.itemCode === itemCode || b.item_code === itemCode) && (b.locationCode === destLoc || b.location_code === destLoc));

        if (existingBal) {
          const oldQty = parseFloat(existingBal.quantity) || 0;
          const oldVal = parseFloat(existingBal.valuation) || (oldQty * (parseFloat(existingBal.unitCost || existingBal.unit_cost) || 0));
          const newQty = oldQty + stockQty;
          const newVal = oldVal + lineTotal;
          const newUnitCost = newQty > 0 ? (newVal / newQty) : stockUnitCost;

          existingBal.quantity = newQty;
          existingBal.uom = stockUom;
          existingBal.unitCost = newUnitCost;
          existingBal.unit_cost = newUnitCost;
          existingBal.valuation = newVal;
          existingBal.lastUpdatedAt = new Date().toISOString();

          const gw = this._getDataGateway();
          if (gw && typeof gw.update === 'function') {
            gw.update('stock_balances', existingBal.id, existingBal);
          } else {
            offlineStore.setCollection('stock_balances', balances);
          }
        } else {
          const newBal = {
            id: `sb-${Date.now()}-${itemCode}`,
            tenantId: targetTenantId,
            tenant_id: targetTenantId,
            itemCode,
            item_code: itemCode,
            locationCode: destLoc,
            location_code: destLoc,
            quantity: stockQty,
            uom: stockUom,
            unitCost: stockUnitCost,
            unit_cost: stockUnitCost,
            valuation: lineTotal,
            lastUpdatedAt: new Date().toISOString()
          };
          const gw = this._getDataGateway();
          if (gw && typeof gw.create === 'function') {
            gw.create('stock_balances', newBal);
          } else {
            balances.unshift(newBal);
            offlineStore.setCollection('stock_balances', balances);
          }
        }
      }

      processedGrnLines.push({
        itemCode,
        itemName: line.itemName || (poLine ? poLine.itemName : itemCode),
        supplierSku: line.supplierSku || (poLine ? poLine.supplierSku : ''),
        orderedQty: poLine ? poLine.orderedQty : receivedQty,
        previouslyReceivedQty: poLine ? poLine.previouslyReceivedQty : 0,
        remainingQtyBefore: poLine ? poLine.remainingQty : 0,
        receivedQty,
        acceptedQty,
        rejectedQty,
        uom: line.uom || (poLine ? poLine.uom : 'KG'),
        poUnitPrice,
        actualInvoicePrice,
        priceVariance,
        priceVarianceStr: priceVariance ? `${actualInvoicePrice > poUnitPrice ? '+' : ''}₹${(actualInvoicePrice - poUnitPrice).toFixed(2)}` : '0',
        lineTotal,
        movementId: movementRecord ? movementRecord.movementId : null,
        packagingDefinitionId: packagingReceipt ? packagingReceipt.packagingDefinitionId : null,
        packagingSnapshot: packagingReceipt ? packagingReceipt.packagingSnapshot : null,
        purchasedQuantity: packagingReceipt ? packagingReceipt.purchasedQuantity : acceptedQty,
        purchaseUnit: packagingReceipt ? packagingReceipt.purchaseUnit : receivingUom,
        stockContentQuantity: packagingReceipt ? packagingReceipt.contentQuantity : stockQty,
        stockContentUom: packagingReceipt ? packagingReceipt.contentUom : stockUom
      });
    });

    const grnRecord = {
      id: grnId,
      grnNumber,
      poId: po ? po.id : null,
      poNumber: po ? po.poNumber : null,
      supplierCode: po ? po.supplierCode : supplierCode,
      supplierName: po ? po.supplierName : supplierName,
      destinationLocationCode: po ? po.destinationLocationCode : destinationLocationCode,
      deliveryChallanNo: deliveryChallanNo.trim() || 'N/A',
      delivery_challan_no: deliveryChallanNo.trim() || 'N/A',
      supplierInvoiceNo: finalInvoiceNo,
      supplier_invoice_no: finalInvoiceNo,
      hasInvoice: !!hasInvoice && finalInvoiceNo !== 'NOT_RECEIVED',
      invoiceStatus: computedInvoiceStatus,
      invoice_status: computedInvoiceStatus,
      grnStatus: 'POSTED',
      receiptDate,
      supplierInvoiceTotal: parseFloat(supplierInvoiceTotal) || grnTotalReceivedValue,
      totalReceivedValue: grnTotalReceivedValue,
      lines: processedGrnLines,
      receivedItems: processedGrnLines,
      isDirectGRN: !!isDirectGRN,
      directReason: directReason || '',
      receivedBy,
      tenantId: targetTenantId,
      createdAt: new Date().toISOString()
    };

    grns.unshift(grnRecord);
    offlineStore.setCollection('goods_received_notes', grns);
    offlineStore.setCollection('goods_receipt_notes', grns);

    // Update PO receiving status mathematically
    let updatedPoStatus = 'N/A';
    if (!isDirectGRN && po) {
      const refreshedPo = this.getPurchaseOrderById(po.id, targetTenantId);
      updatedPoStatus = refreshedPo.status;

      // Update PO record in storage
      const rawPos = offlineStore.getCollection('purchase_orders') || [];
      const poIdx = rawPos.findIndex(p => p.id === po.id || p.poNumber === po.poNumber);
      if (poIdx !== -1) {
        rawPos[poIdx].status = updatedPoStatus;
        offlineStore.setCollection('purchase_orders', rawPos);
        const gw = this._getDataGateway();
        if (gw && typeof gw.update === 'function') {
          gw.update('purchase_orders', po.id, rawPos[poIdx]);
        }
      }
    }

    const gw = this._getDataGateway();
    if (gw && typeof gw.create === 'function') {
      gw.create('goods_receipt_notes', grnRecord);
    }

    platformEventBus.publish('purchasing:grn:created', grnRecord);
    return { grn: grnRecord, poStatus: updatedPoStatus };
  }

  /**
   * Update Invoice Status on a posted GRN (e.g. when Accounting attaches the vendor invoice later)
   */
  updateGrnInvoiceStatus(grnId, { invoiceNo, invoiceStatus = 'RECEIVED', invoiceAmount = null }, tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const grns = offlineStore.getCollection('goods_received_notes') || offlineStore.getCollection('goods_receipt_notes') || [];
    const grn = grns.find(g => g.id === grnId || g.grnNumber === grnId);

    if (!grn) throw new Error(`GRN ${grnId} not found.`);

    grn.supplierInvoiceNo = invoiceNo || grn.supplierInvoiceNo;
    grn.supplier_invoice_no = invoiceNo || grn.supplier_invoice_no;
    grn.hasInvoice = true;
    grn.invoiceStatus = invoiceStatus || 'RECEIVED';
    grn.invoice_status = invoiceStatus || 'RECEIVED';
    if (invoiceAmount !== null) grn.supplierInvoiceTotal = parseFloat(invoiceAmount) || grn.supplierInvoiceTotal;
    grn.updatedAt = new Date().toISOString();

    offlineStore.setCollection('goods_received_notes', grns);
    offlineStore.setCollection('goods_receipt_notes', grns);

    const gw = this._getDataGateway();
    if (gw && typeof gw.update === 'function') {
      gw.update('goods_receipt_notes', grn.id, grn);
    }

    platformEventBus.publish('purchasing:grn:updated', grn);
    return grn;
  }

  /**
   * 5. Record Supplier Payment against Accounts Payable
   */
  recordSupplierPayment({ supplierId, invoiceId = null, amount, paymentMethod = 'BANK_TRANSFER', referenceNo = '', paidBy = 'Owner', tenantId = null }) {
    const targetTenantId = this._getTenantId(tenantId);
    const payments = offlineStore.getCollection('supplier_payments') || [];
    const invoices = offlineStore.getCollection('supplier_invoices') || [];

    const payId = `SUPPAY-2026-${String(1001 + payments.length).padStart(4, '0')}`;
    const record = {
      id: payId,
      paymentId: payId,
      supplierId,
      invoiceId,
      amount: parseFloat(amount) || 0,
      paymentMethod,
      referenceNo,
      paidBy,
      tenantId: targetTenantId,
      createdAt: new Date().toISOString()
    };

    payments.unshift(record);
    offlineStore.setCollection('supplier_payments', payments);

    // Update invoice payment status if invoiceId specified
    if (invoiceId) {
      const inv = invoices.find(i => i.id === invoiceId || i.invoiceNumber === invoiceId);
      if (inv) {
        inv.paymentStatus = 'PAID';
        offlineStore.setCollection('supplier_invoices', invoices);
      }
    }

    platformEventBus.publish('purchasing:payment:recorded', record);
    return record;
  }

  /**
   * Complete 6-Level Purchasing Evidence Chain Drill-Down
   * PR -> PO -> GRN -> SUPINV -> AP -> PAY
   */
  getPurchasingTraceability(poId, tenantId = null) {
    const targetTenantId = this._getTenantId(tenantId);
    const pos = offlineStore.getCollection('purchase_orders') || [];
    const grns = offlineStore.getCollection('goods_receipt_notes') || offlineStore.getCollection('goods_received_notes') || [];
    const invoices = offlineStore.getCollection('supplier_invoices') || [];
    const payments = offlineStore.getCollection('supplier_payments') || [];
    const prs = offlineStore.getCollection('purchase_requests') || [];

    const po = pos.find(p => p.id === poId || p.poNumber === poId) || {};
    const relatedGrns = grns.filter(g => g.poId === po.id || g.poNumber === po.poNumber);
    const relatedInvoices = invoices.filter(i => i.poId === po.id);
    const relatedPayments = payments.filter(p => p.supplierId === po.supplierId);
    const supplier = supplierModel.getSupplierById(po.supplierId, targetTenantId);

    return {
      po,
      grns: relatedGrns,
      invoices: relatedInvoices,
      payments: relatedPayments,
      supplier,
      outstandingPayable: supplierModel.getOutstandingPayable(po.supplierId, targetTenantId)
    };
  }
}

export const purchasingModel = new PurchasingModel();
