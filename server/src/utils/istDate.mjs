const IST_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

/**
 * Returns calendar year, 1-indexed month (1-12), and day in Asia/Kolkata (IST).
 */
export function getIstDateParts(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const parts = IST_FORMATTER.formatToParts(d);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day)
  };
}

/**
 * Returns YYYY-MM-DD in Asia/Kolkata (IST).
 */
export function getIstBusinessDate(date = new Date()) {
  const { year, month, day } = getIstDateParts(date);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Returns Indian Financial Year (April 1 - March 31) in Asia/Kolkata, e.g. "26-27".
 */
export function getIstFinancialYear(date = new Date()) {
  const { year, month } = getIstDateParts(date);
  const startYear = month >= 4 ? year : year - 1;
  return `${String(startYear).slice(-2)}-${String(startYear + 1).slice(-2)}`;
}
