/**
 * Reporting helpers for bills that can have separate Food and Bar invoice dates.
 * A bill is in an invoice-issue reporting period when at least one official
 * invoice belonging to it was issued in that period.
 */
export function hasInvoiceIssuedInPeriod(invoiceDocuments, isInvoiceInPeriod) {
  if (!Array.isArray(invoiceDocuments) || typeof isInvoiceInPeriod !== 'function') return false;
  return invoiceDocuments.some(document => Boolean(document) && isInvoiceInPeriod(document));
}
