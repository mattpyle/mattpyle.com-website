import assert from 'node:assert/strict';
import test from 'node:test';
import { Resvg } from '@resvg/resvg-js';
import { loadBrandFonts, renderMark } from '../scripts/lib/brand.mjs';
import { FULL_MARK, SMALL_MARK, renderIcon } from '../scripts/generate-brand-assets.mjs';

const PLATE = 128;
const TOLERANCE = 1;

function inkCentre(svg, width, height) {
  const { pixels } = new Resvg(svg, { font: { loadSystemFonts: false } }).render();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const isInk = pixels[offset] > 128 && pixels[offset + 1] > 128 && pixels[offset + 3] > 0;
      if (!isInk) continue;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  assert.ok(maxX >= minX, 'the mark drew no ink');
  return { x: (minX + maxX + 1) / 2, y: (minY + maxY + 1) / 2 };
}

const { mono } = await loadBrandFonts();

for (const [name, config] of [['the full favicon mark', FULL_MARK], ['the small favicon mark', SMALL_MARK]]) {
  test(`${name} sits with its ink centred on the plate`, () => {
    const ink = inkCentre(renderIcon(mono, config), PLATE, PLATE);
    assert.ok(Math.abs(ink.x - PLATE / 2) <= TOLERANCE, `ink centre x ${ink.x} on a ${PLATE}px plate`);
    assert.ok(Math.abs(ink.y - PLATE / 2) <= TOLERANCE, `ink centre y ${ink.y} on a ${PLATE}px plate`);
  });
}

test('the OG card mark sits with its ink centred on the plate', () => {
  const mark = renderMark(mono, { x: 0, y: 0, height: PLATE });
  const width = Math.ceil(mark.width);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${PLATE}" viewBox="0 0 ${width} ${PLATE}">${mark.svg}</svg>`;
  const ink = inkCentre(svg, width, PLATE);
  assert.ok(Math.abs(ink.x - mark.width / 2) <= TOLERANCE, `ink centre x ${ink.x} on a ${mark.width}px plate`);
  assert.ok(Math.abs(ink.y - PLATE / 2) <= TOLERANCE, `ink centre y ${ink.y} on a ${PLATE}px plate`);
});
