/**
 * @param {Date} updated
 * @param {Date} published
 * @returns {Date}
 */
export function modifiedInstant(updated, published) {
  return updated.getTime() < published.getTime() ? published : updated;
}

/**
 * @param {Date} date
 * @returns {string}
 */
function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * @param {{ date: Date, updated?: Date, draft?: boolean }} entry
 * @param {{ addIssue: (issue: { code: 'custom', path: string[], message: string }) => void }} ctx
 */
export function refuseUpdatedBeforeDate(entry, ctx) {
  if (entry.draft === true || !entry.updated) return;
  if (utcDay(entry.updated) < utcDay(entry.date)) {
    ctx.addIssue({
      code: 'custom',
      path: ['updated'],
      message: `updated (${utcDay(entry.updated)}) is before date (${utcDay(entry.date)}) on a published entry`,
    });
  }
}
