const SHORT_WORD_CHARS = 3;
export const FILL_MAX_CHARS = 12;

/**
 * @param {string} title
 * @returns {{ head: string, fill: string | null }}
 */
export function splitTitleFill(title) {
  const words = title.trim().split(/\s+/);
  if (words.length < 2) return { head: title, fill: null };

  let take = 1;
  if (words[words.length - 1].length <= SHORT_WORD_CHARS && words.length > 2) take = 2;

  const fill = words.slice(words.length - take).join(' ');
  if (fill.length > FILL_MAX_CHARS) return { head: title, fill: null };

  return { head: words.slice(0, words.length - take).join(' '), fill };
}
