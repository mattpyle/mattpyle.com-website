import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { create as createFont } from 'fontkit';
import wawoff2 from 'wawoff2';
import { oklchToHex } from './oklch.mjs';
import { ACCENTS, COLORS } from './brand-tokens.mjs';

const root = dirname(fileURLToPath(new URL('../../package.json', import.meta.url)));

export { ACCENTS, COLORS, oklchToHex };

export const MARK_TEXT = 'mp/';

function loadWoff2(publicPath) {
  const woff2 = readFileSync(join(root, 'public', publicPath));
  return wawoff2.decompress(woff2).then((ttf) => Buffer.from(ttf));
}

export { loadWoff2 as loadVariableFont };

export async function loadBrandFonts() {
  const displayTtf = await loadWoff2('fonts/bricolage-grotesque-opsz96-latin.woff2');
  const monoTtf = await loadWoff2('fonts/ibm-plex-mono-400-latin.woff2');

  return {
    display: createFont(displayTtf).getVariation({ wght: 700 }),
    mono: createFont(monoTtf),
  };
}

/**
 * @param {import('fontkit').Font} instance
 * @param {number} fontSize
 */
export function metrics(instance, fontSize) {
  const scale = fontSize / instance.unitsPerEm;
  return {
    ascent: instance.ascent * scale,
    descent: Math.abs(instance.descent) * scale,
    widthOf: (text, letterSpacing = 0) => {
      const run = instance.layout(text);
      return run.advanceWidth * scale + Math.max(0, run.glyphs.length - 1) * letterSpacing;
    },
  };
}

export function centeredBaseline(rowTop, rowHeight, instance, fontSize) {
  const { ascent, descent } = metrics(instance, fontSize);
  return rowTop + (rowHeight - (ascent + descent)) / 2 + ascent;
}

export function escapeXml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderTextPath(instance, text, { x, baseline, fontSize, fill, letterSpacing = 0, role }) {
  const run = instance.layout(text);
  const scale = fontSize / instance.unitsPerEm;
  const letterSpacingUnits = letterSpacing / scale;
  let penX = 0;

  const paths = run.glyphs.map((glyph, index) => {
    const position = run.positions[index];
    const glyphX = penX + position.xOffset;
    const glyphY = position.yOffset;
    penX += position.xAdvance + (index < run.glyphs.length - 1 ? letterSpacingUnits : 0);
    return `<path d="${glyph.path.toSVG()}" transform="translate(${glyphX.toFixed(3)} ${glyphY.toFixed(3)})" />`;
  }).join('\n      ');

  const roleAttribute = role ? ` data-role="${role}"` : '';
  return `<g${roleAttribute} data-text="${escapeXml(text)}" transform="translate(${x.toFixed(3)} ${baseline.toFixed(3)}) scale(${scale.toFixed(6)} ${(-scale).toFixed(6)})" fill="${fill}">
      ${paths}
    </g>`;
}

export function wrapText(instance, text, fontSize, maxWidth, letterSpacing = 0) {
  const { widthOf } = metrics(instance, fontSize);
  const words = text.split(/\s+/);
  const lines = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && widthOf(candidate, letterSpacing) > maxWidth) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function markInkBox(mono, text, fontSize) {
  const scale = fontSize / mono.unitsPerEm;
  const run = mono.layout(text);
  let penX = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  run.glyphs.forEach((glyph, index) => {
    const position = run.positions[index];
    const { bbox } = glyph;
    minX = Math.min(minX, penX + position.xOffset + bbox.minX);
    maxX = Math.max(maxX, penX + position.xOffset + bbox.maxX);
    minY = Math.min(minY, position.yOffset + bbox.minY);
    maxY = Math.max(maxY, position.yOffset + bbox.maxY);
    penX += position.xAdvance;
  });

  return {
    left: minX * scale,
    top: maxY * scale,
    width: (maxX - minX) * scale,
    height: (maxY - minY) * scale,
  };
}

export function renderMark(mono, {
  x,
  y,
  height,
  text = MARK_TEXT,
  fontSize = height * 0.55,
  radiusRatio = 0.22,
  padding = height * 0.28,
  plateFill = COLORS.ink,
  textFill = COLORS.bg,
  minWidth = 0,
}) {
  const advanceWidth = metrics(mono, fontSize).widthOf(text);
  const width = Math.max(minWidth, advanceWidth + padding * 2);
  const radius = height * radiusRatio;

  // hazard: centre the mark on its ink; centred on font metrics, it sits visibly low.
  const ink = markInkBox(mono, text, fontSize);
  const textX = x + (width - ink.width) / 2 - ink.left;
  const baseline = y + (height - ink.height) / 2 + ink.top;

  return {
    width,
    svg: `<rect x="${x.toFixed(3)}" y="${y.toFixed(3)}" width="${width.toFixed(3)}" height="${height.toFixed(3)}" rx="${radius.toFixed(3)}" ry="${radius.toFixed(3)}" fill="${plateFill}" />
  ${renderTextPath(mono, text, { x: textX, baseline, fontSize, fill: textFill, role: 'mark' })}`,
  };
}
