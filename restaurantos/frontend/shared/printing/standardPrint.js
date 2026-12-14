/**
 * Standard/manual printing shared by browser and Electron renderers.
 *
 * This module is deliberately separate from the silent printer APIs.
 * It never creates orders/tickets, changes ticket status, or issues invoices.
 */

const PRINT_ROOT_ID = 'anchor-standard-print-root';
const PRINT_STYLE_ID = 'anchor-standard-print-style';

export function escapePrintText(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatPrintDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

export function buildProductionTicketHtml(ticket, ticketType) {
  if (!ticket || typeof ticket !== 'object') throw new Error('A production ticket is required');
  const type = String(ticketType || '').toUpperCase();
  if (!['KOT', 'BOT'].includes(type)) throw new Error('Ticket type must be KOT or BOT');

  const ticketId = ticket.ticketId || ticket.id || '—';
  const orderId = ticket.orderNumber || ticket.orderId || '—';
  const table = ticket.tableCode || ticket.tableNumber || '—';
  const items = Array.isArray(ticket.items) ? ticket.items : [];
  const rows = items.map((item) => {
    const quantity = item.quantity || item.qty || 1;
    const name = item.name || item.itemName || 'Unnamed item';
    const notes = item.notes || item.note || '';
    const status = item.itemStatus || item.status || '';
    return `
      <li class="ticket-line">
        <div class="ticket-item"><strong>${escapePrintText(quantity)} ×</strong> ${escapePrintText(name)}</div>
        ${notes ? `<div class="ticket-note">Note: ${escapePrintText(notes)}</div>` : ''}
        ${status ? `<div class="ticket-status">${escapePrintText(status)}</div>` : ''}
      </li>`;
  }).join('');

  return `
    <article class="anchor-production-ticket">
      <header class="ticket-header">
        <div class="ticket-type">${type}</div>
        <h1>${type === 'KOT' ? 'Kitchen Order Ticket' : 'Bar Order Ticket'}</h1>
        <div class="ticket-meta">Ticket #${escapePrintText(ticketId)}</div>
        <div class="ticket-meta">Order #${escapePrintText(orderId)}</div>
        <div class="ticket-table">Table ${escapePrintText(table)}</div>
      </header>
      <div class="ticket-meta">Created: ${escapePrintText(formatPrintDate(ticket.createdAt))}</div>
      ${ticket.status ? `<div class="ticket-meta">Status: ${escapePrintText(ticket.status)}</div>` : ''}
      <ul class="ticket-items">${rows || '<li>No items on this ticket</li>'}</ul>
      ${ticket.notes ? `<footer class="ticket-footer">Order notes: ${escapePrintText(ticket.notes)}</footer>` : ''}
    </article>`;
}

/**
 * Print only the supplied document using the browser dialog, or the separate
 * Electron standard-dialog bridge when running inside the desktop shell.
 */
export async function printHtmlDocument({ title = 'Anchor document', bodyHtml = '' } = {}) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('Standard printing is only available in a browser window');
  }

  document.getElementById(PRINT_ROOT_ID)?.remove();
  document.getElementById(PRINT_STYLE_ID)?.remove();

  const style = document.createElement('style');
  style.id = PRINT_STYLE_ID;
  style.textContent = `
    #${PRINT_ROOT_ID} { display:none; }
    @media print {
      @page { margin: 4mm; }
      html, body { margin:0 !important; padding:0 !important; background:#fff !important; }
      body > *:not(#${PRINT_ROOT_ID}):not(style) { display:none !important; }
      #${PRINT_ROOT_ID} { display:block !important; position:static !important; width:100% !important; color:#000 !important; background:#fff !important; }
      #${PRINT_ROOT_ID} * { visibility:visible !important; box-sizing:border-box; }
      #${PRINT_ROOT_ID} .anchor-production-ticket { width:72mm; max-width:100%; margin:0 auto; font:12px/1.35 Arial,sans-serif; color:#000; }
      #${PRINT_ROOT_ID} .ticket-header { text-align:center; border-bottom:1px dashed #000; padding-bottom:8px; margin-bottom:8px; }
      #${PRINT_ROOT_ID} .ticket-type { font-size:22px; font-weight:900; letter-spacing:2px; }
      #${PRINT_ROOT_ID} h1 { font-size:15px; margin:2px 0 5px; }
      #${PRINT_ROOT_ID} .ticket-meta { font-size:10px; margin:2px 0; }
      #${PRINT_ROOT_ID} .ticket-table { font-size:18px; font-weight:900; margin-top:5px; }
      #${PRINT_ROOT_ID} .ticket-items { list-style:none; padding:0; margin:8px 0; }
      #${PRINT_ROOT_ID} .ticket-line { padding:6px 0; border-bottom:1px dashed #777; break-inside:avoid; }
      #${PRINT_ROOT_ID} .ticket-item { font-size:14px; font-weight:700; overflow-wrap:anywhere; }
      #${PRINT_ROOT_ID} .ticket-note { font-size:11px; margin:3px 0 0 18px; }
      #${PRINT_ROOT_ID} .ticket-status { font-size:9px; margin:2px 0 0 18px; text-transform:uppercase; }
      #${PRINT_ROOT_ID} .ticket-footer { border-top:1px dashed #000; padding-top:6px; font-size:11px; }
      #${PRINT_ROOT_ID} .invoice-print-doc { width:72mm; max-width:100%; padding:2mm 1mm !important; margin:0 auto !important; border:0 !important; font:10px/1.18 'Courier New',monospace !important; color:#000 !important; break-inside:auto !important; page-break-inside:auto !important; }
      #${PRINT_ROOT_ID} .invoice-print-doc table { width:100%; table-layout:fixed; }
      #${PRINT_ROOT_ID} .invoice-print-doc th, #${PRINT_ROOT_ID} .invoice-print-doc td { overflow-wrap:anywhere; }
      #${PRINT_ROOT_ID} .invoice-print-doc strong, #${PRINT_ROOT_ID} .invoice-print-doc b { font-weight:400 !important; }
      #${PRINT_ROOT_ID} .anchor-order-checklist { width:72mm; max-width:100%; margin:0 auto; padding:2mm 1mm; color:#000; background:#fff; font:11px/1.3 Arial,sans-serif; }
      #${PRINT_ROOT_ID} .checklist-header { text-align:center; border-bottom:1px dashed #000; padding-bottom:7px; margin-bottom:7px; }
      #${PRINT_ROOT_ID} .checklist-brand { font-size:20px; font-weight:900; letter-spacing:2px; }
      #${PRINT_ROOT_ID} .checklist-header h1 { font-size:13px; margin:3px 0; }
      #${PRINT_ROOT_ID} .checklist-warning { font-size:10px; font-weight:800; letter-spacing:.5px; }
      #${PRINT_ROOT_ID} .checklist-meta { display:grid; grid-template-columns:1fr 1fr; gap:4px; padding:5px 0; border-bottom:1px dashed #777; font-size:9px; overflow-wrap:anywhere; }
      #${PRINT_ROOT_ID} .checklist-section-title { font-size:10px; font-weight:800; margin:8px 0 3px; }
      #${PRINT_ROOT_ID} .checklist-items { list-style:none; padding:0; margin:0; }
      #${PRINT_ROOT_ID} .checklist-line { padding:6px 0; border-bottom:1px dashed #999; break-inside:avoid; }
      #${PRINT_ROOT_ID} .checklist-main { display:flex; align-items:flex-start; gap:5px; }
      #${PRINT_ROOT_ID} .checklist-qty { min-width:27px; font-weight:800; }
      #${PRINT_ROOT_ID} .checklist-name { flex:1; overflow-wrap:anywhere; font-weight:700; }
      #${PRINT_ROOT_ID} .checklist-box { font-size:16px; line-height:1; }
      #${PRINT_ROOT_ID} .checklist-detail, #${PRINT_ROOT_ID} .checklist-status { margin:3px 20px 0 32px; font-size:9px; overflow-wrap:anywhere; }
      #${PRINT_ROOT_ID} .checklist-status { text-transform:uppercase; color:#333; }
      #${PRINT_ROOT_ID} .checklist-empty { padding:10px 0; }
      #${PRINT_ROOT_ID} .checklist-verification { border-top:1px dashed #000; margin-top:10px; padding-top:7px; font-size:10px; }
      #${PRINT_ROOT_ID} .checklist-writein { margin-top:10px; }
      #${PRINT_ROOT_ID} .anchor-order-checklist footer { text-align:center; border-top:1px dashed #000; margin-top:10px; padding-top:6px; font-size:8px; font-weight:700; }
      #${PRINT_ROOT_ID} .invoice-print-doc [style*="font-weight:900"], #${PRINT_ROOT_ID} .invoice-print-doc [style*="font-weight:800"], #${PRINT_ROOT_ID} .invoice-print-doc [style*="font-weight:700"] { font-weight:400 !important; }
      #${PRINT_ROOT_ID} [data-print-doc] { break-inside:avoid; }
    }
  `;

  const root = document.createElement('main');
  root.id = PRINT_ROOT_ID;
  root.setAttribute('aria-label', title);
  root.innerHTML = bodyHtml;
  document.head.appendChild(style);
  document.body.appendChild(root);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    root.remove();
    style.remove();
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup, { once: true });

  try {
    const desktop = window.anchorDesktop;
    if (desktop && typeof desktop.printStandardDialog === 'function') {
      const result = await desktop.printStandardDialog({ title });
      cleanup();
      if (result && result.accepted === false && !result.cancelled) throw new Error(result.error || 'Print was not accepted');
      return result || { accepted: true, mode: 'electron-dialog' };
    }

    window.print();
    return { accepted: true, mode: 'browser-dialog' };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export async function printProductionTicket(ticket, ticketType) {
  const type = String(ticketType || '').toUpperCase();
  return printHtmlDocument({
    title: `${type} #${ticket && (ticket.ticketId || ticket.id) || ''}`,
    bodyHtml: buildProductionTicketHtml(ticket, type)
  });
}
