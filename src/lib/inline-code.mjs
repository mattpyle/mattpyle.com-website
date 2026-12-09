/**
 * @typedef {{ text: string, code: boolean }} InlineSegment
 */

const CODE_SPAN_PATTERN = /`([^`]+)`/g;

/**
 * @param {string} text
 * @returns {InlineSegment[]}
 */
export function splitInlineCode(text) {
  /** @type {InlineSegment[]} */
  const segments = [];
  let cursor = 0;

  for (const match of text.matchAll(CODE_SPAN_PATTERN)) {
    if (match.index > cursor) segments.push({ text: text.slice(cursor, match.index), code: false });
    segments.push({ text: match[1], code: true });
    cursor = match.index + match[0].length;
  }

  if (cursor < text.length) segments.push({ text: text.slice(cursor), code: false });
  return segments;
}
