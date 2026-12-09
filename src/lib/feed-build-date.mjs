/**
 * @param {Date} date
 * @returns {Date}
 */
export function dateOnlyToFeedInstant(date) {
  return new Date(date.getTime() + 12 * 60 * 60 * 1000);
}

/**
 * @param {Iterable<Date | undefined>} dates
 */
export function lastBuildDateElement(dates) {
  const times = [...dates]
    .filter((date) => date instanceof Date && !Number.isNaN(date.getTime()))
    .map((date) => date.getTime());
  if (times.length === 0) return '';
  return `<lastBuildDate>${new Date(Math.max(...times)).toUTCString()}</lastBuildDate>`;
}
