const DAY_MS = 24 * 60 * 60 * 1000;

function dayAfter(date) {
  const next = new Date(new Date(`${date}T00:00:00Z`).getTime() + DAY_MS);
  return next.getUTCFullYear() > 9999 ? null : next.toISOString().slice(0, 10);
}

/**
 * Exporter arguments for the days the customer picked, both YYYY-MM-DD and both
 * included in full. The exporter stops at the start of its end date, so it is
 * given the day after.
 */
export function dateRangeArgs(startDate, endDate) {
  const args = [];
  if (startDate) args.push("-s", startDate);
  const end = endDate ? dayAfter(endDate) : null;
  if (end) args.push("-e", end);
  return args;
}
