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

function ticketOfferTag(item = {}) {
  const rawSnaps = item.offerSnapshots || item.offer_snapshots
    || (item.offerSnapshot ? [item.offerSnapshot] : null)
    || (item.offer_snapshot ? [item.offer_snapshot] : null)
    || [];
  const snaps = (Array.isArray(rawSnaps) ? rawSnaps : [rawSnaps]).filter((s) => s && typeof s === 'object');
  const label = String(
    item.offerLabel || item.offer_label
    || snaps.map((s) => s.label || s.offerName).filter(Boolean).join(' + ')
    || ''
  ).trim();
  if (!label) return '';
  const bogo = snaps.find((s) => String(s.offerType || s.type || '').toUpperCase() === 'BOGO');
  return bogo
    ? `🏷️ OFFER: ${label} · Buy ${bogo.buyQty || 1} Get ${bogo.freeQty || 1} FREE`
    : `🏷️ OFFER: ${label}`;
}

export function buildProductionTicketHtml(ticket, ticketType) {
  if (!ticket || typeof ticket !== 'object') throw new Error('A production ticket is required');
  const type = String(ticketType || '').toUpperCase();
  if (!['KOT', 'BOT'].includes(type)) throw new Error('Ticket type must be KOT or BOT');

  const ticketId = ticket.ticketId || ticket.id || '—';
  const orderId = ticket.orderNumber || ticket.orderId || '—';
  const table = ticket.tableCode || ticket.table_code || ticket.tableNumber || ticket.table_number || '—';
  const items = Array.isArray(ticket.items) ? ticket.items : [];
  const rows = items.map((item) => {
    const quantity = item.quantity || item.qty || 1;
    const name = item.name || item.itemName || 'Unnamed item';
    const notes = item.notes || item.note || '';
    const status = item.itemStatus || item.status || '';
    const offer = ticketOfferTag(item);
    return `
      <li class="ticket-line">
        <div class="ticket-item"><strong>${escapePrintText(quantity)} ×</strong> ${escapePrintText(name)}</div>
        ${offer ? `<div class="ticket-offer">${escapePrintText(offer)}</div>` : ''}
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

/** Rasterize the invoice DOM so thermal printing retains its original HTML layout. */
export async function renderHtmlToThermalBitmap(element, paperWidthMm = 80) {
  if (!element || typeof document === 'undefined') throw new Error('A rendered print document is required');
  const widthMm = Number(paperWidthMm) === 58 ? 58 : 80;
  const targetWidth = widthMm === 58 ? 384 : 576;
  // Keep a physical safety margin on both sides of common thermal heads.
  const cssWidth = widthMm === 58 ? 170 : 256;
  const scale = targetWidth / cssWidth;
  const clone = element.cloneNode(true);
  Object.assign(clone.style, { width: cssWidth+'px', maxWidth:'none', margin:'0', boxSizing:'border-box', background:'#fff', color:'#000' });
  const wrapper = document.createElement('div');
  wrapper.style.cssText = `width:${cssWidth}px;background:#fff;color:#000;overflow:visible;font-family:'Courier New',monospace;`;
  wrapper.appendChild(clone);
  document.body.appendChild(wrapper);
  try {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const height = Math.max(1, Math.ceil(wrapper.scrollHeight));
    if (height > 12000) throw new Error('Invoice is too long for a single thermal print job');
    const markup = new XMLSerializer().serializeToString(wrapper);
    const inner = markup.replace(/^<div[^>]*>|<\/div>$/g, '');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${targetWidth}" height="${Math.ceil(height*scale)}" viewBox="0 0 ${cssWidth} ${height}"><foreignObject width="${cssWidth}" height="${height}"><div xmlns="http://www.w3.org/1999/xhtml" style="width:${cssWidth}px;background:#fff;">${inner}</div></foreignObject></svg>`;
    // The LAN server CSP intentionally allows data: images but not blob:
    // URLs. A blob-backed SVG is therefore blocked by Chromium before the
    // canvas can draw it, producing the generic "Could not rasterize" error.
    // Use an encoded data URL, which is already permitted by the existing CSP.
    const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    const img = new Image();
    img.src=url;
    await new Promise((resolve,reject)=>{
      img.onload=resolve;
      img.onerror=()=>reject(new Error('Could not load SVG thermal raster source (check image CSP/data URL support)'));
    });
    const canvas=document.createElement('canvas'); canvas.width=targetWidth; canvas.height=Math.ceil(height*scale);
    const ctx=canvas.getContext('2d',{willReadFrequently:true}); if(!ctx)throw new Error('Canvas unavailable');
    ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(img,0,0,canvas.width,canvas.height);
    const px=ctx.getImageData(0,0,canvas.width,canvas.height).data, rowBytes=targetWidth/8, bits=new Uint8Array(rowBytes*canvas.height);
    for(let y=0;y<canvas.height;y++)for(let x=0;x<targetWidth;x++){const p=(y*canvas.width+x)*4;const gray=(px[p]*299+px[p+1]*587+px[p+2]*114)/1000;if(gray<180)bits[y*rowBytes+(x>>3)]|=0x80>>(x&7);}
    let binary='';for(let i=0;i<bits.length;i+=0x8000)binary+=String.fromCharCode(...bits.subarray(i,i+0x8000));
    return {width:targetWidth,height:canvas.height,paperWidthMm:widthMm,bitmapBase64:btoa(binary)};
  } finally { wrapper.remove(); }
}

export async function printHtmlDocument({ title = 'Anchor document', bodyHtml = '', paperWidthMm = 80 } = {}) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    throw new Error('Standard printing is only available in a browser window');
  }

  document.getElementById(PRINT_ROOT_ID)?.remove();
  document.getElementById(PRINT_STYLE_ID)?.remove();

  const printWidthMm = Number(paperWidthMm) === 58 ? 58 : 80;
  const contentWidthMm = printWidthMm === 58 ? 45 : 68;
  const style = document.createElement('style');
  style.id = PRINT_STYLE_ID;
  style.textContent = `
    #${PRINT_ROOT_ID} { display:none; }
    @media print {
      @page { size: ${printWidthMm}mm auto; margin: 0; }
      html, body { margin:0 !important; padding:0 !important; background:#fff !important; }
      body > *:not(#${PRINT_ROOT_ID}):not(style) { display:none !important; }
      #${PRINT_ROOT_ID} { display:block !important; position:static !important; width:100% !important; color:#000 !important; background:#fff !important; }
      #${PRINT_ROOT_ID} * { visibility:visible !important; box-sizing:border-box; }
      #${PRINT_ROOT_ID} .anchor-production-ticket { width:${contentWidthMm}mm; max-width:${contentWidthMm}mm; margin:0 auto; overflow-wrap:anywhere; font:12px/1.35 Arial,sans-serif; color:#000; }
      #${PRINT_ROOT_ID} .ticket-header { text-align:center; border-bottom:1px dashed #000; padding-bottom:8px; margin-bottom:8px; }
      #${PRINT_ROOT_ID} .ticket-type { font-size:22px; font-weight:900; letter-spacing:2px; }
      #${PRINT_ROOT_ID} h1 { font-size:15px; margin:2px 0 5px; }
      #${PRINT_ROOT_ID} .ticket-meta { font-size:10px; margin:2px 0; }
      #${PRINT_ROOT_ID} .ticket-table { font-size:18px; font-weight:900; margin-top:5px; }
      #${PRINT_ROOT_ID} .ticket-items { list-style:none; padding:0; margin:8px 0; }
      #${PRINT_ROOT_ID} .ticket-line { padding:6px 0; border-bottom:1px dashed #777; break-inside:avoid; }
      #${PRINT_ROOT_ID} .ticket-item { font-size:14px; font-weight:700; overflow-wrap:anywhere; }
      #${PRINT_ROOT_ID} .ticket-note { font-size:11px; margin:3px 0 0 18px; }
      #${PRINT_ROOT_ID} .ticket-offer { font-size:11px; font-weight:700; margin:3px 0 0 18px; }
      #${PRINT_ROOT_ID} .ticket-status { font-size:9px; margin:2px 0 0 18px; text-transform:uppercase; }
      #${PRINT_ROOT_ID} .ticket-footer { border-top:1px dashed #000; padding-top:6px; font-size:11px; }
      #${PRINT_ROOT_ID} .invoice-print-doc { width:${contentWidthMm}mm !important; max-width:${contentWidthMm}mm !important; min-width:0 !important; padding:0 !important; margin:0 auto !important; overflow:visible !important; border:0 !important; font:9px/1.18 'Courier New',monospace !important; color:#000 !important; break-inside:auto !important; page-break-inside:auto !important; }
      #${PRINT_ROOT_ID} .invoice-print-doc table { width:100% !important; max-width:100% !important; table-layout:fixed !important; margin:0 !important; border-collapse:collapse; }
      #${PRINT_ROOT_ID} .invoice-print-doc th, #${PRINT_ROOT_ID} .invoice-print-doc td { min-width:0 !important; overflow-wrap:anywhere !important; word-break:normal; white-space:normal !important; padding-left:0 !important; padding-right:0 !important; }
      #${PRINT_ROOT_ID} .invoice-print-doc strong, #${PRINT_ROOT_ID} .invoice-print-doc b { font-weight:400 !important; }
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
