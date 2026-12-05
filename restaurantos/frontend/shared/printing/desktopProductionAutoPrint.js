/**
 * Electron-only device-local auto-printing for production display workspaces.
 * The browser build is inert because the desktop bridge is not exposed there.
 */

export function isEligibleDesktopProductionTicket(ticket, stationId, openedAt) {
  if (!ticket || typeof ticket !== 'object') return false;
  const expectedType = stationId === 'kitchen' ? 'KOT' : stationId === 'bar' ? 'BOT' : '';
  if (!expectedType || String(ticket.ticketType || '').toUpperCase() !== expectedType) return false;
  if (['CANCELLED', 'VOIDED'].includes(String(ticket.status || '').toUpperCase())) return false;
  const createdAt = typeof ticket.createdAt === 'number'
    ? ticket.createdAt
    : Date.parse(ticket.createdAt || '');
  if (!Number.isFinite(createdAt)) return false;
  // Ignore old queue contents when a Chef/Bartender opens the workspace. A small
  // clock-skew allowance covers terminals whose Windows clocks differ slightly.
  if (createdAt < openedAt - 5000) return false;
  return Boolean(ticket.ticketId || ticket.id) && Boolean(ticket.orderNumber || ticket.orderId);
}

export function createDesktopProductionAutoPrinter(stationId) {
  const openedAt = Date.now();
  const submitted = new Set();
  return {
    scan(tickets) {
      if (typeof window === 'undefined' || !window.anchorDesktop ||
          typeof window.anchorDesktop.printNetworkTicket !== 'function') return;
      for (const ticket of Array.isArray(tickets) ? tickets : []) {
        if (!isEligibleDesktopProductionTicket(ticket, stationId, openedAt)) continue;
        const ticketKey = String(ticket.ticketId || ticket.id);
        if (submitted.has(ticketKey)) continue;
        submitted.add(ticketKey);
        window.anchorDesktop.printNetworkTicket(stationId, ticket).then((result) => {
          if (result && result.duplicate) {
            console.info('[Anchor auto-print] Duplicate production ticket suppressed:', ticketKey);
          } else {
            console.info('[Anchor auto-print] Production ticket submitted:', stationId, ticketKey, result);
          }
        }).catch((error) => {
          // Do not retry on every render/poll; the existing manual print action remains
          // available and a future explicit retry can be added without duplicate risk.
          console.error('[Anchor auto-print] Production ticket failed:', stationId, ticketKey, error);
        });
      }
    }
  };
}
