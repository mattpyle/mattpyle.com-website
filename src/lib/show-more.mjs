/**
 * @param {number} total
 * @param {number} limit
 * @param {boolean} expanded
 */
export function showMoreLabel(total, limit, expanded) {
  return expanded ? `Show top ${limit}` : `Show ${Math.max(0, total - limit)} more`;
}
