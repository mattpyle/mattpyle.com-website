/**
 * @param {Date} date
 * @returns {string}
 */
export function formatSiteDate(date) {
  const day = date.getUTCDate().toString().padStart(2, '0');
  const month = date.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
  return `${day} ${month} ${date.getUTCFullYear()}`;
}

/**
 * @param {string} iso
 * @returns {string}
 */
export function formatIsoDate(iso) {
  const [year, month, day] = iso.split('-');
  const name = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)))
    .toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
  return `${day} ${name} ${year}`;
}
