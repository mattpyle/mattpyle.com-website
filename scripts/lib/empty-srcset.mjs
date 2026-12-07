const EMPTY_SRCSET = /\s+srcset=(""|'')/g;

/**
 * @param {string} html
 * @returns {{ html: string, removed: number }}
 */
export function stripEmptySrcset(html) {
  let removed = 0;
  const cleaned = html.replace(EMPTY_SRCSET, () => {
    removed++;
    return '';
  });
  return { html: cleaned, removed };
}
