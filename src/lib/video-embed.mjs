const REQUIRED = ['src', 'poster', 'width', 'height'];

const TAG = /^<Video((?:\s+[A-Za-z][A-Za-z0-9]*=(?:"[^"\n]*"|\{[^{}"\n]*\}))+)\s*\/>$/;
const ATTR = /([A-Za-z][A-Za-z0-9]*)=(?:"([^"\n]*)"|\{([^{}"\n]*)\})/g;

/** @param {string} value */
function escapeAttribute(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * @param {string} line
 * @returns {Record<string, string> | null}
 */
function parseVideoTag(line) {
  if (line.includes('\n')) return null;

  const match = TAG.exec(line);
  if (!match) return null;

  /** @type {Record<string, string>} */
  const attributes = {};
  for (const attr of match[1].matchAll(ATTR)) {
    const [, name, quoted, braced] = attr;
    if (name in attributes) return null;
    attributes[name] = quoted ?? braced ?? '';
  }

  const names = Object.keys(attributes);
  if (names.length !== REQUIRED.length) return null;
  if (!REQUIRED.every((name) => name in attributes)) return null;

  for (const name of ['width', 'height']) {
    if (!/^[1-9][0-9]*$/.test(attributes[name].trim())) return null;
    attributes[name] = attributes[name].trim();
  }
  if (attributes.src.trim() === '' || attributes.poster.trim() === '') return null;

  return attributes;
}

/**
 * @param {string} line
 * @returns {string | null}
 */
export function videoEmbedHtml(line) {
  const attributes = parseVideoTag(line);
  if (!attributes) return null;

  const src = escapeAttribute(attributes.src);
  const poster = escapeAttribute(attributes.poster);
  const width = escapeAttribute(attributes.width);
  const height = escapeAttribute(attributes.height);

  return (
    `<video controls muted playsinline preload="metadata"` +
    ` width="${width}" height="${height}" poster="${poster}">` +
    `<source src="${src}" type="video/mp4"></video>`
  );
}

/**
 * @param {string} body
 * @returns {string}
 */
export function rewriteVideoTags(body) {
  if (!body.includes('<Video')) return body;
  return body
    .split('\n')
    .map((line) => videoEmbedHtml(line.trim()) ?? line)
    .join('\n');
}

/**
 * @type {Exclude<import('@astrojs/markdown-satteri').SatteriResolvedOptions['mdastPlugins'][number], Function>}
 */
export const videoEmbedMdastPlugin = {
  name: 'video-embed',
  html(node, ctx) {
    const html = videoEmbedHtml(node.value.trim());
    if (html) ctx.replaceNode(node, { type: 'html', value: html });
  },
};
