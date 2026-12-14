/**
 * Cashier's non-financial order verification checklist.
 * Reads active session orders and prints them without invoking invoice,
 * settlement, inventory, ticket, or session lifecycle mutations.
 */
import { orderModel } from '../../../../../businessos/platform/ordering/orderModel.js';
import { sessionProjectionService } from '../../../../../businessos/platform/session/sessionProjectionService.js';
import { tableMasterModel, getTableDisplayLabel } from '../../../../../businessos/platform/layout/tableMasterModel.js';
import { printHtmlDocument, escapePrintText } from '../../../shared/printing/standardPrint.js';

const REMOVED = new Set(['CANCELLED', 'VOIDED']);

function getItemStatus(item, order) {
  return String(item.itemStatus || item.status || order.orderStatus || order.status || 'CONFIRMED').toUpperCase();
}

function describeModifiers(item) {
  const values = [
    ...(Array.isArray(item.selectedModifiers) ? item.selectedModifiers : []),
    ...(Array.isArray(item.modifiers) ? item.modifiers : []),
    ...(Array.isArray(item.addons) ? item.addons : Array.isArray(item.addOns) ? item.addOns : [])
  ];
  return values.map(value => {
    if (typeof value === 'string') return value;
    if (!value || typeof value !== 'object') return '';
    return value.name || value.label || value.optionName || value.itemName || '';
  }).filter(Boolean);
}

export function buildCashierOrderChecklistHtml({ tableLabel = '—', sessionId = '', waiterName = 'Staff', items = [], printedAt = new Date() } = {}) {
  const rows = (Array.isArray(items) ? items : []).map((entry, index) => {
    const quantity = Number(entry.quantity ?? entry.qty ?? 1);
    const safeQuantity = Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
    const name = escapePrintText(entry.name || entry.itemName || 'Unnamed item');
    const notes = entry.notes || entry.note || '';
    const modifiers = Array.isArray(entry.modifiers) ? entry.modifiers : describeModifiers(entry);
    const status = entry.status || entry.itemStatus || 'CONFIRMED';
    return `
      <li class="checklist-line">
        <div class="checklist-main">
          <span class="checklist-qty">${Number.isInteger(safeQuantity) ? safeQuantity : safeQuantity.toFixed(2)} ×</span>
          <span class="checklist-name">${name}</span>
          <span class="checklist-box">□</span>
        </div>
        ${modifiers.length ? `<div class="checklist-detail">Options: ${escapePrintText(modifiers.join(', '))}</div>` : ''}
        ${notes ? `<div class="checklist-detail">Note: ${escapePrintText(notes)}</div>` : ''}
        <div class="checklist-status">${escapePrintText(String(status).replace(/_/g, ' '))}</div>
      </li>`;
  }).join('');

  const date = printedAt instanceof Date ? printedAt : new Date(printedAt);
  const dateLabel = Number.isNaN(date.getTime()) ? '' : date.toLocaleString('en-IN');
  return `
    <article class="anchor-order-checklist">
      <header class="checklist-header">
        <div class="checklist-brand">ANCHOR</div>
        <h1>ORDER VERIFICATION CHECKLIST</h1>
        <div class="checklist-warning">INTERNAL COPY · NOT A BILL</div>
      </header>
      <section class="checklist-meta">
        <div><strong>TABLE:</strong> ${escapePrintText(tableLabel)}</div>
        <div><strong>WAITER:</strong> ${escapePrintText(waiterName)}</div>
        <div><strong>SESSION:</strong> ${escapePrintText(sessionId)}</div>
        <div><strong>PRINTED:</strong> ${escapePrintText(dateLabel)}</div>
      </section>
      <div class="checklist-section-title">ACTIVE ORDERED ITEMS (${(Array.isArray(items) ? items : []).length})</div>
      <ul class="checklist-items">${rows || '<li class="checklist-empty">No active ordered items found.</li>'}</ul>
      <section class="checklist-verification">
        <strong>WAITER VERIFICATION</strong>
        <div>□ All items verified &nbsp;&nbsp; □ Discrepancy found</div>
        <div class="checklist-writein">Missing / incorrect items: __________________________</div>
        <div class="checklist-writein">Waiter signature: _________________________________</div>
      </section>
      <footer>INTERNAL ORDER VERIFICATION COPY — NOT VALID FOR PAYMENT</footer>
    </article>`;
}

/**
 * Collect every active ordered line. Preparation/service state is deliberately
 * not a filter: QUEUED, PREPARING, READY and SERVED items all remain on the list.
 */
export function collectActiveChecklistItems(orders = []) {
  const items = [];
  (Array.isArray(orders) ? orders : []).forEach(order => {
    if (!order || REMOVED.has(String(order.status || order.orderStatus || '').toUpperCase())) return;
    (Array.isArray(order.items) ? order.items : []).forEach(item => {
      const status = getItemStatus(item, order);
      if (REMOVED.has(status)) return;
      items.push({
        name: item.name || item.itemName || 'Unnamed item',
        quantity: item.quantity ?? item.qty ?? 1,
        notes: item.notes || item.note || '',
        modifiers: describeModifiers(item),
        status
      });
    });
  });
  return items;
}

/**
 * Print every active ordered line for the session. Served/preparing/queued
 * states are all included; only cancelled and voided lines are excluded.
 */
export async function printCashierOrderChecklist(sessionId) {
  if (!sessionId) throw new Error('A session is required to print the order checklist.');
  const projection = sessionProjectionService.getSessionProjection(sessionId);
  if (!projection) throw new Error('Session details could not be found for this checklist.');

  const orders = orderModel.getOrdersForSession(sessionId) || [];
  let items = collectActiveChecklistItems(orders);

  // Use the projection's already-filtered live order list when old sessions
  // have no raw order rows (e.g. ticket-only recovery or legacy records).
  if (!items.length && Array.isArray(projection.itemizedList) && projection.itemizedList.length) {
    items = projection.itemizedList
      .filter(item => !REMOVED.has(String(item.status || item.itemStatus || '').toUpperCase()))
      .map(item => ({
        name: item.name || item.itemName,
        quantity: item.quantity ?? item.qty ?? 1,
        notes: item.notes || item.note || '',
        modifiers: describeModifiers(item),
        status: item.status || item.itemStatus || 'CONFIRMED'
      }));
  }

  const tableLookup = projection.tableId || projection.tableCode || projection.tableNumber;
  const tableMaster = tableLookup != null ? tableMasterModel.getTableMaster(tableLookup) : null;
  const tableLabel = (tableMaster ? getTableDisplayLabel(tableMaster) : '') || projection.tableCode || getTableDisplayLabel(projection) || '—';
  const waiterName = projection.waiter && projection.waiter.name
    ? projection.waiter.name
    : projection.waiterName || 'Staff';

  const bodyHtml = buildCashierOrderChecklistHtml({
    tableLabel,
    sessionId,
    waiterName,
    items
  });
  return printHtmlDocument({ title: `Order Checklist — ${tableLabel}`, bodyHtml });
}
