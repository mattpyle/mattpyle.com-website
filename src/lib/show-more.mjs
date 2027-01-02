/**
 * @param {number} total
 * @param {number} limit
 * @param {boolean} expanded
 */
export function showMoreLabel(total, limit, expanded) {
  return expanded ? `Show top ${limit}` : `Show ${Math.max(0, total - limit)} more`;
}

/**
 * @param {number} index
 * @param {number} limit
 */
export function extraRow(index, limit) {
  const extra = index >= limit;
  return { 'data-extra': extra ? '' : undefined, hidden: extra };
}

/** @param {HTMLElement} button */
export function syncShowMore(button) {
  const list = document.getElementById(button.getAttribute('aria-controls') ?? '');
  const limit = Number(button.dataset.limit);
  const expanded = button.getAttribute('aria-expanded') === 'true';
  const rows = /** @type {HTMLElement[]} */ ([
    ...((list instanceof HTMLTableElement ? list.tBodies[0]?.rows : list?.children) ?? []),
  ]);
  rows.forEach((row, index) => {
    row.toggleAttribute('data-extra', index >= limit);
    row.hidden = index >= limit && !expanded;
  });
  button.textContent = showMoreLabel(rows.length, limit, expanded);
  if (button.parentElement) button.parentElement.hidden = rows.length <= limit;
  return { expanded, total: rows.length, limit };
}
