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
 * Authoritative integer-paise ceiling round-off to the next whole rupee.
 * Shared by server billingService and Cashier UI / print preview.
 */
export function calculateCeilingRoundOff(amountBeforeRounding) {
  const beforePaise = Math.max(0, Math.round((Number(amountBeforeRounding) || 0) * 100));
  const payablePaise = Math.ceil(beforePaise / 100) * 100;
  const roundOffPaise = payablePaise - beforePaise;
  return {
    billTotalBeforeRounding: beforePaise / 100,
    roundOffAmount: roundOffPaise / 100,
    grandTotalPayable: payablePaise / 100
  };
}
