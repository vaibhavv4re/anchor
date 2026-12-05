/**
 * Electron-only device-local auto-printing for production display workspaces.
 * The browser build is inert because the desktop bridge is not exposed there.
 */

export function getDesktopProductionTicketEligibilityError(ticket, stationId, openedAt) {
  if (!ticket || typeof ticket !== 'object') return 'Ticket payload is missing';
  const expectedType = stationId === 'kitchen' ? 'KOT' : stationId === 'bar' ? 'BOT' : '';
  if (!expectedType) return 'Unknown production printer station';
  if (String(ticket.ticketType || '').toUpperCase() !== expectedType) return 'Ticket type does not match station';
  if (['CANCELLED', 'VOIDED'].includes(String(ticket.status || '').toUpperCase())) return 'Ticket is cancelled or voided';
  const createdAt = typeof ticket.createdAt === 'number'
    ? ticket.createdAt
    : Date.parse(ticket.createdAt || '');
  if (!Number.isFinite(createdAt)) return 'Ticket has no valid creation timestamp';
  if (createdAt < openedAt - 5000) return 'Ticket predates this station workspace';
  if (!(ticket.ticketId || ticket.id)) return 'Ticket identifier is missing';
  if (!(ticket.orderNumber || ticket.orderId)) return 'Order identifier is missing';
  return '';
}

export function isEligibleDesktopProductionTicket(ticket, stationId, openedAt) {
  return !getDesktopProductionTicketEligibilityError(ticket, stationId, openedAt);
}

export function createDesktopProductionAutoPrinter(stationId, options = {}) {
  const openedAt = Date.now();
  const jobs = new Map();
  const retryDelaysMs = Array.isArray(options.retryDelaysMs)
    ? options.retryDelaysMs
    : [5000, 15000, 45000];
  const schedule = options.setTimeout || setTimeout;
  const cancel = options.clearTimeout || clearTimeout;
  let disposed = false;

  const emitStatus = (ticketKey, status, detail = {}) => {
    console.info('[Anchor auto-print]', status, { stationId, ticketKey, ...detail });
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' &&
        typeof window.CustomEvent === 'function') {
      window.dispatchEvent(new window.CustomEvent('anchor:production-print-status', {
        detail: { stationId, ticketKey, status, ...detail }
      }));
    }
  };

  const submit = (ticket, ticketKey, job) => {
    if (disposed || job.inFlight || job.status === 'printed') return;
    if (typeof window === 'undefined' || !window.anchorDesktop ||
        typeof window.anchorDesktop.printNetworkTicket !== 'function') {
      const retryDelay = retryDelaysMs[job.attempts] ?? retryDelaysMs[retryDelaysMs.length - 1];
      emitStatus(ticketKey, 'bridge-unavailable', { retryInMs: retryDelay });
      if (retryDelay !== undefined && !disposed) {
        job.retryTimer = schedule(() => {
          job.retryTimer = null;
          submit(ticket, ticketKey, job);
        }, retryDelay);
      }
      return;
    }

    job.inFlight = true;
    job.attempts += 1;
    emitStatus(ticketKey, 'submitting', {
      attempt: job.attempts,
      ticketType: ticket && ticket.ticketType,
      destination: ticket && ticket.destination,
      createdAt: ticket && ticket.createdAt,
      hasTicketId: Boolean(ticket && (ticket.ticketId || ticket.id)),
      hasOrderId: Boolean(ticket && (ticket.orderNumber || ticket.orderId)),
      itemCount: Array.isArray(ticket && ticket.items) ? ticket.items.length : 0
    });
    Promise.resolve()
      .then(() => window.anchorDesktop.printNetworkTicket(stationId, ticket))
      .then((result) => {
        job.inFlight = false;
        // Electron's ledger treats an already-printed job as a successful duplicate.
        if (result && result.accepted === false) {
          throw new Error(result.error || 'Desktop printer did not accept the ticket');
        }
        job.status = 'printed';
        if (job.retryTimer) cancel(job.retryTimer);
        job.retryTimer = null;
        emitStatus(ticketKey, result && result.duplicate ? 'duplicate-suppressed' : 'printed', { result });
      })
      .catch((error) => {
        job.inFlight = false;
        const retryDelay = retryDelaysMs[job.attempts - 1];
        emitStatus(ticketKey, retryDelay === undefined ? 'failed' : 'retry-scheduled', {
          attempt: job.attempts,
          retryInMs: retryDelay,
          error: error && error.message ? error.message : String(error)
        });
        if (retryDelay !== undefined && !disposed) {
          job.retryTimer = schedule(() => {
            job.retryTimer = null;
            submit(ticket, ticketKey, job);
          }, retryDelay);
        }
      });
  };

  return {
    scan(tickets) {
      if (disposed) return;
      for (const ticket of Array.isArray(tickets) ? tickets : []) {
        const eligibilityError = getDesktopProductionTicketEligibilityError(ticket, stationId, openedAt);
        if (eligibilityError) {
          // Keep skips diagnosable without flooding the console on every KDS refresh.
          const ticketKey = ticket && (ticket.ticketId || ticket.id) ? String(ticket.ticketId || ticket.id) : 'unknown';
          const skipKey = 'skip:' + ticketKey;
          if (!jobs.has(skipKey)) {
            jobs.set(skipKey, { status: 'skipped' });
            emitStatus(ticketKey, 'skipped', { reason: eligibilityError });
          }
          continue;
        }
        const ticketKey = String(ticket.ticketId || ticket.id);
        let job = jobs.get(ticketKey);
        if (!job) {
          job = { attempts: 0, inFlight: false, status: 'pending', retryTimer: null };
          jobs.set(ticketKey, job);
        }
        submit(ticket, ticketKey, job);
      }
    },
    getStatus(ticketId) {
      const job = jobs.get(String(ticketId));
      return job ? { status: job.status, attempts: job.attempts || 0 } : null;
    },
    dispose() {
      disposed = true;
      for (const job of jobs.values()) {
        if (job && job.retryTimer) cancel(job.retryTimer);
      }
      jobs.clear();
    }
  };
}
