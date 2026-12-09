/**
 * @typedef {{ text: string, kind: 'key' | 'string' | 'number' | 'keyword' | 'bracket' | 'punctuation' | 'plain', depth?: number }} JsonToken
 */

export const BRACKET_DEPTH_COLOURS = 3;

const TOKEN_PATTERN = /"(?:\\.|[^"\\])*"(\s*:)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\b(?:true|false|null)\b|[{}[\],:]/g;

/**
 * @param {string} source
 * @returns {JsonToken[]}
 */
export function tokenizeJson(source) {
  /** @type {JsonToken[]} */
  const tokens = [];
  const push = (text, kind, depth) => {
    if (text) tokens.push(depth === undefined ? { text, kind } : { text, kind, depth });
  };

  let lastIndex = 0;
  let match;
  let nesting = 0;
  TOKEN_PATTERN.lastIndex = 0;

  while ((match = TOKEN_PATTERN.exec(source)) !== null) {
    push(source.slice(lastIndex, match.index), 'plain');
    lastIndex = TOKEN_PATTERN.lastIndex;

    const raw = match[0];
    const colon = match[1];

    if (raw.startsWith('"')) {
      if (colon === undefined) {
        push(raw, 'string');
      } else {
        push(raw.slice(0, raw.length - colon.length), 'key');
        push(colon, 'punctuation');
      }
    } else if (raw === '{' || raw === '[') {
      push(raw, 'bracket', nesting % BRACKET_DEPTH_COLOURS);
      nesting += 1;
    } else if (raw === '}' || raw === ']') {
      nesting = Math.max(0, nesting - 1);
      push(raw, 'bracket', nesting % BRACKET_DEPTH_COLOURS);
    } else if (raw === ',' || raw === ':') {
      push(raw, 'punctuation');
    } else if (raw === 'true' || raw === 'false' || raw === 'null') {
      push(raw, 'keyword');
    } else {
      push(raw, 'number');
    }
  }

  push(source.slice(lastIndex), 'plain');
  return tokens;
}

/**
 * @param {unknown} value
 * @returns {JsonToken[]}
 */
export function formatJson(value) {
  return tokenizeJson(JSON.stringify(value, null, 2) ?? 'undefined');
}
