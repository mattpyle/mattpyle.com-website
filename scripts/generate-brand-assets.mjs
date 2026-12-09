import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import { COLORS, MARK_TEXT, loadBrandFonts, renderMark } from './lib/brand.mjs';
import { CANVAS_WIDTH, rasterise, renderFallbackCard } from './generate-og-images.mjs';

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const publicDir = join(root, 'public');

const ICON_BOX = 128;

function renderIcon(mono, { text = MARK_TEXT, fontRatio, radiusRatio } = {}) {
  const mark = renderMark(mono, {
    x: 0,
    y: 0,
    height: ICON_BOX,
    text,
    fontSize: ICON_BOX * fontRatio,
    radiusRatio,
    padding: 0,
    minWidth: ICON_BOX,
    plateFill: COLORS.ink,
    textFill: COLORS.bg,
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_BOX}" height="${ICON_BOX}" viewBox="0 0 ${ICON_BOX} ${ICON_BOX}">
  ${mark.svg}
</svg>`;
}

const FULL_MARK = { fontRatio: 0.4, radiusRatio: 0.1 };

const SMALL_MARK = { text: 'mp', fontRatio: 0.72, radiusRatio: 0.08 };

function renderIconPng(svg, size) {
  return new Resvg(svg, {
    font: { loadSystemFonts: false },
    fitTo: { mode: 'width', value: size },
  }).render().asPng();
}

function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const directory = Buffer.alloc(16 * entries.length);
  let offset = header.length + directory.length;

  entries.forEach(({ size, png }, index) => {
    const at = index * 16;
    directory.writeUInt8(size >= 256 ? 0 : size, at);
    directory.writeUInt8(size >= 256 ? 0 : size, at + 1);
    directory.writeUInt8(0, at + 2);
    directory.writeUInt8(0, at + 3);
    directory.writeUInt16LE(1, at + 4);
    directory.writeUInt16LE(32, at + 6);
    directory.writeUInt32LE(png.length, at + 8);
    directory.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });

  return Buffer.concat([header, directory, ...entries.map(({ png }) => png)]);
}

async function main() {
  const { display, mono } = await loadBrandFonts();

  const iconSvg = renderIcon(mono, FULL_MARK);
  writeFileSync(join(publicDir, 'favicon.svg'), `${iconSvg}
`);
  console.log('generate-brand-assets: wrote favicon.svg');

  const smallIconSvg = renderIcon(mono, SMALL_MARK);

  const pngSizes = [
    { size: 16, file: 'favicon-16x16.png', svg: smallIconSvg },
    { size: 32, file: 'favicon-32x32.png', svg: iconSvg },
    { size: 48, file: 'favicon-48x48.png', svg: iconSvg },
    { size: 512, file: 'favicon-512x512.png', svg: iconSvg },
    { size: 180, file: 'apple-touch-icon.png', svg: iconSvg },
  ];

  const rendered = new Map();
  for (const { size, file, svg } of pngSizes) {
    const png = renderIconPng(svg, size);
    rendered.set(size, png);
    writeFileSync(join(publicDir, file), png);
    console.log(`generate-brand-assets: wrote ${file}`);
  }

  writeFileSync(join(publicDir, 'favicon.ico'), buildIco(
    [16, 32, 48].map((size) => ({ size, png: rendered.get(size) })),
  ));
  console.log('generate-brand-assets: wrote favicon.ico');

  const fallbacks = [
    { height: 630, file: 'og-fallback.png' },
    { height: Math.round((CANVAS_WIDTH / 16) * 9), file: 'og-fallback-twitter.png' },
  ];

  for (const { height, file } of fallbacks) {
    writeFileSync(join(publicDir, file), rasterise(renderFallbackCard({ height, display, mono })));
    console.log(`generate-brand-assets: wrote ${file}`);
  }
}

export { FULL_MARK, SMALL_MARK, buildIco, renderIcon };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('generate-brand-assets: failed');
    console.error(error);
    process.exit(1);
  });
}
