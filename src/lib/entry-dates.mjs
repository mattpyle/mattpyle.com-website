/**
 * @param {Date} updated
 * @param {Date} published
 * @returns {Date}
 */
export function modifiedInstant(updated, published) {
  return updated.getTime() < published.getTime() ? published : updated;
}
