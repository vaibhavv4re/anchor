/**
 * Reporting helpers for bills that can have separate Food and Bar invoice dates.
 * A bill is in an invoice-issue reporting period when at least one official
 * invoice belonging to it was issued in that period.
 */
export function hasInvoiceIssuedInPeriod(invoiceDocuments, isInvoiceInPeriod) {
  if (!Array.isArray(invoiceDocuments) || typeof isInvoiceInPeriod !== 'function') return false;
  return invoiceDocuments.some(document => Boolean(document) && isInvoiceInPeriod(document));
}


/**
 * Add bills with collection activity in the selected period to the report.
 * Invoice populations are selected by issue date, while collection populations
 * are selected by received date. A payment against a prior-period invoice must
 * still have a bill row in the current collection report.
 */
export function includePaymentActivitySessions(groups, periodPayments, invoicesBySession, sessionsById) {
  if (!(groups instanceof Map)) return groups;
  (Array.isArray(periodPayments) ? periodPayments : []).forEach(payment => {
    const sessionId = payment && (payment.sessionId || payment.session_id);
    if (!sessionId || groups.has(sessionId)) return;
    const invoices = invoicesBySession instanceof Map ? (invoicesBySession.get(sessionId) || []) : [];
    if (!invoices.length) return;
    groups.set(sessionId, {
      sid: sessionId,
      invoices,
      session: sessionsById instanceof Map ? (sessionsById.get(sessionId) || {}) : {}
    });
  });
  return groups;
}
