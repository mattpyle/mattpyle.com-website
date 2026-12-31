import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { create as createFont } from 'fontkit';

const root = fileURLToPath(new URL('..', import.meta.url));
const fontsDir = join(root, 'public', 'fonts');
const fontFiles = readdirSync(fontsDir).filter((name) => name.endsWith('.woff2'));
const globalCss = readFileSync(join(root, 'src', 'styles', 'global.css'), 'utf8');
const retroCss = readFileSync(join(root, 'src', 'styles', 'retro.css'), 'utf8');

const SYSTEM_FONTS = {
  Arial: {
    unitsPerEm: 2048,
    xWidthAvg: 913,
    source: 'astro/dist/assets/fonts/infra/system-fallbacks-provider.js (Astro 7.5.0), equal to arial.ttf 7.07 on Windows 11',
  },
  'Courier New': {
    unitsPerEm: 2048,
    xWidthAvg: 1229,
    source: 'astro/dist/assets/fonts/infra/system-fallbacks-provider.js (Astro 7.5.0), equal to cour.ttf 6.95 on Windows 11',
  },
  Georgia: {
    unitsPerEm: 2048,
    xWidthAvg: 913,
    source: 'georgia.ttf 5.59 on Windows 11, measured with LATIN_WEIGHTS below',
  },
};

const OPTICAL_SIZES = {
  'Source Serif 4': {
    opticalSize: 17.5,
    stack: 'var(--font-serif)',
    rules: ["html[data-appearance='retro'] .prose", "html[data-appearance='retro'] .entry-page .hero"],
    source: 'the font-size of the rules in src/styles/retro.css that draw every Source Serif 4 glyph a browser showed in retro on 2026-12-10',
  },
};

const LATIN_WEIGHTS = {
  0: 0.0053, 1: 0.0023, 2: 0.0026, 3: 0.001, 4: 0.0008, 5: 0.0015, 6: 0.0007, 7: 0.0005, 8: 0.0007, 9: 0.0006,
  ',': 0.0083, ' ': 0.154, t: 0.0672, h: 0.0351, e: 0.0922, o: 0.0571, f: 0.017, P: 0.0023, p: 0.0163, l: 0.0304,
  "'": 0.0014, s: 0.0469, R: 0.0015, u: 0.0207, b: 0.0114, i: 0.0588, c: 0.0232, C: 0.0031, n: 0.0578, a: 0.0668,
  d: 0.0298, y: 0.0123, w: 0.011, B: 0.002, r: 0.0526, z: 0.0011, G: 0.0011, j: 0.0009, T: 0.0041, '.': 0.0079,
  L: 0.0012, k: 0.0046, m: 0.0181, ']': 0.0007, J: 0.0009, F: 0.0015, v: 0.0076, g: 0.0155, A: 0.004, N: 0.0014,
  '-': 0.0018, H: 0.0013, D: 0.0013, M: 0.0025, I: 0.0022, E: 0.0011, '"': 0.0012, S: 0.0041, '(': 0.001, ')': 0.001,
  x: 0.0025, W: 0.0012, Q: 0.0001, Y: 0.0003, q: 0.0008, V: 0.0005, á: 0.0001, K: 0.0007, U: 0.0016, '=': 0.0007,
  '[': 0.0021, O: 0.0009, é: 0.0001, $: 0.0002, ':': 0.0008, '|': 0.0038, '/': 0.0001, '%': 0.0001, Z: 0.0002, ';': 0.0001,
  X: 0.0001,
};

const FONT_REFERENCE_ROOTS = ['src', 'scripts/lib', 'agents/steward/src/console'];
const FONT_REFERENCE_EXTENSIONS = /\.(astro|css|mjs|ts)$/;

/**
 * @param {string} name
 */
function hashedName(name) {
  const bytes = readFileSync(join(fontsDir, name));
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 8);
  const stem = name.replace(/\.woff2$/, '').replace(/-[0-9a-f]{8}$/, '');
  return `${stem}-${hash}.woff2`;
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function codeFiles(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return codeFiles(path);
    return FONT_REFERENCE_EXTENSIONS.test(entry) ? [path] : [];
  });
}

function fontReferences() {
  return FONT_REFERENCE_ROOTS.flatMap((dir) => codeFiles(join(root, dir))).flatMap((path) => {
    const text = readFileSync(path, 'utf8');
    return [...text.matchAll(/[a-z0-9-]+\.woff2/g)].map((match) => ({ file: relative(root, path), name: match[0] }));
  });
}

function fontFaces() {
  return [...globalCss.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((match) => {
    const body = match[1];
    /**
     * @param {string} property
     */
    const read = (property) => new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+);`).exec(body)?.[1].trim();
    return {
      family: read('font-family')?.replace(/['"]/g, ''),
      src: read('src'),
      unicodeRange: read('unicode-range'),
      sizeAdjust: read('size-adjust'),
      ascentOverride: read('ascent-override'),
      descentOverride: read('descent-override'),
      lineGapOverride: read('line-gap-override'),
    };
  });
}

/**
 * @param {import('fontkit').Font} font
 */
function weightedAverageWidth(font) {
  const sample = Object.keys(LATIN_WEIGHTS).join('');
  const total = font.glyphsForString(sample).reduce((sum, glyph, index) => {
    if (glyph.isMark) return sum;
    return sum + glyph.advanceWidth * LATIN_WEIGHTS[/** @type {keyof typeof LATIN_WEIGHTS} */ (sample.charAt(index))];
  }, 0);
  return Math.round(total);
}

/**
 * @param {number} ratio
 */
function percent(ratio) {
  return `${Number((ratio * 100).toFixed(4))}%`;
}

test('every font file is named for its content hash, so a changed font gets a new URL', () => {
  assert.ok(fontFiles.length >= 10, `expected the site's font files in public/fonts, found ${fontFiles.length}`);
  for (const name of fontFiles) {
    const expected = hashedName(name);
    assert.equal(name, expected, `rename public/fonts/${name} to ${expected} and update every reference to it`);
  }
});

test('every font file the site names exists in public/fonts', () => {
  const references = fontReferences();
  const preloads = references.filter((reference) => reference.file === join('src', 'layouts', 'Layout.astro'));
  assert.ok(preloads.length >= 3, `expected the font preloads in src/layouts/Layout.astro, found ${preloads.length}`);
  assert.ok(references.some((reference) => reference.file.startsWith(join('agents', 'steward'))), 'expected the Steward console to name its fonts');
  for (const { file, name } of references) {
    assert.ok(fontFiles.includes(name), `${file} names /fonts/${name}, which is not in public/fonts`);
  }
});

test('every font file in public/fonts is served by an @font-face rule in global.css', () => {
  const served = fontFaces().flatMap((face) => [...(face.src ?? '').matchAll(/url\('\/fonts\/([^']+)'\)/g)].map((match) => match[1]));
  for (const name of fontFiles) {
    assert.ok(served.includes(name), `public/fonts/${name} is served by no @font-face rule; delete it or serve it`);
  }
});

test('each fallback face matches the metrics of its web font file', () => {
  const faces = fontFaces();
  const fallbacks = faces.filter((face) => face.family?.endsWith(' Fallback'));
  assert.ok(fallbacks.length >= 5, `expected five fallback faces in global.css, found ${fallbacks.length}`);
  for (const fallback of fallbacks) {
    const family = /** @type {string} */ (fallback.family).replace(/ Fallback$/, '');
    const latin = faces.find((face) => face.family === family && face.unicodeRange?.startsWith('U+0000-00FF'));
    assert.ok(latin, `${fallback.family} has no latin @font-face for ${family}`);
    const file = /url\('\/fonts\/([^']+)'\)/.exec(latin.src ?? '')?.[1];
    assert.ok(file, `${family} names no font file`);
    const local = /local\('([^']+)'\)/.exec(fallback.src ?? '')?.[1];
    const system = SYSTEM_FONTS[/** @type {keyof typeof SYSTEM_FONTS} */ (local ?? '')];
    assert.ok(system, `${fallback.family} falls back to ${local}, which has no entry in SYSTEM_FONTS`);

    const font = createFont(readFileSync(join(fontsDir, file)));
    const optical = OPTICAL_SIZES[/** @type {keyof typeof OPTICAL_SIZES} */ (family)];
    if ('opsz' in font.variationAxes) {
      assert.ok(optical, `${family} has an opsz axis, so the browser draws it at its font-size; add that size to OPTICAL_SIZES`);
    }
    const drawn = optical ? font.getVariation({ opsz: optical.opticalSize }) : font;
    const sizeAdjust = (weightedAverageWidth(drawn) / font.unitsPerEm) / (system.xWidthAvg / system.unitsPerEm);
    const scale = font.unitsPerEm * sizeAdjust;
    const expected = {
      sizeAdjust: percent(sizeAdjust),
      ascentOverride: percent(font.ascent / scale),
      descentOverride: percent(Math.abs(font.descent) / scale),
      lineGapOverride: percent(font.lineGap / scale),
    };
    const actual = {
      sizeAdjust: fallback.sizeAdjust,
      ascentOverride: fallback.ascentOverride,
      descentOverride: fallback.descentOverride,
      lineGapOverride: fallback.lineGapOverride,
    };
    assert.deepEqual(actual, expected, `${fallback.family} in global.css does not match ${file}; set it to the expected values`);
  }
});

test('each optical size matches the font-size of the rules that draw its font', () => {
  const rules = [...retroCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({ selector: match[1].trim(), body: match[2] }));
  for (const [family, { opticalSize, stack, rules: selectors }] of Object.entries(OPTICAL_SIZES)) {
    for (const selector of selectors) {
      const rule = rules.find((candidate) => candidate.selector === selector);
      assert.ok(rule, `retro.css has no rule ${selector}; update the rules for ${family} in OPTICAL_SIZES`);
      const fontFamily = /font-family:\s*([^;]+);/.exec(rule.body)?.[1].trim();
      assert.equal(fontFamily, stack, `${selector} sets font-family: ${fontFamily}, not ${stack}`);
      const fontSize = /font-size:\s*([^;]+);/.exec(rule.body)?.[1].trim();
      assert.equal(fontSize, `${opticalSize}px`, `${selector} draws ${family} at ${fontSize}; set its opticalSize in OPTICAL_SIZES and the fallback metrics to match`);
    }
  }
});
