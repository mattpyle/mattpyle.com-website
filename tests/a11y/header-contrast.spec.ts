import { test, expect, type Locator, type Page } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import postcss from 'postcss';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

test.use({ deviceScaleFactor: 2 });

interface DecodedPng {
  width: number;
  height: number;
  data: Buffer;
}

interface ContrastStats {
  pixels: number;
  min: number;
  p10: number;
  median: number;
  p90: number;
  mean: number;
}

type Appearance = 'modern' | 'retro';

function decodePng(buf: Buffer): DecodedPng {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buf.subarray(0, 8).equals(sig)) throw new Error('Not a PNG');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const chunk = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
    } else if (type === 'IDAT') {
      idatChunks.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format bitDepth=${bitDepth} colorType=${colorType}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const out = Buffer.alloc(width * height * 4);
  const prevRow = Buffer.alloc(stride);
  const currRow = Buffer.alloc(stride);

  function paeth(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  let inPos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[inPos++];
    for (let x = 0; x < stride; x++) {
      const byte = raw[inPos++];
      const a = x >= bpp ? currRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;
      let val = byte;
      if (filter === 1) val = (byte + a) & 0xff;
      else if (filter === 2) val = (byte + b) & 0xff;
      else if (filter === 3) val = (byte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paeth(a, b, c)) & 0xff;
      currRow[x] = val;
    }
    for (let x = 0; x < width; x++) {
      const src = x * bpp;
      const dst = (y * width + x) * 4;
      out[dst] = currRow[src];
      out[dst + 1] = currRow[src + 1];
      out[dst + 2] = currRow[src + 2];
      out[dst + 3] = bpp === 4 ? currRow[src + 3] : 255;
    }
    currRow.copy(prevRow);
  }
  return { width, height, data: out };
}

function srgbToLinear(byte: number): number {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function wcagContrast(
  rgbA: readonly [number, number, number],
  rgbB: readonly [number, number, number],
): number {
  const la = luminance(rgbA[0], rgbA[1], rgbA[2]);
  const lb = luminance(rgbB[0], rgbB[1], rgbB[2]);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

async function gotoAppearance(
  page: Page,
  path: string,
  appearance: Appearance,
): Promise<void> {
  await page.addInitScript(mode => {
    try {
      if (mode === 'retro') localStorage.setItem('mattpyle:appearance', 'retro');
      else localStorage.removeItem('mattpyle:appearance');
    } catch {
    }
  }, appearance);
  await gotoSettled(page, path);
  if (appearance === 'retro') {
    await expect(page.locator('html')).toHaveAttribute('data-appearance', 'retro');
  } else {
    await expect(page.locator('html')).not.toHaveAttribute('data-appearance', 'retro');
  }
  await page.evaluate(async () => {
    for (const img of document.images) img.loading = 'eager';
    await Promise.all(
      Array.from(document.images, img =>
        img.complete
          ? Promise.resolve()
          : new Promise<void>(resolve => {
              img.addEventListener('load', () => resolve(), { once: true });
              img.addEventListener('error', () => resolve(), { once: true });
            }),
      ),
    );
  });
  const dpr = await page.evaluate(() => window.devicePixelRatio);
  expect(dpr, 'deviceScaleFactor: 2 must be active for glyph-core sampling').toBe(2);
}

async function scrollElementUnder(
  page: Page,
  selector: string,
  targetY: number,
): Promise<void> {
  await page.evaluate(
    ({ sel, y }) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`Missing element ${sel}`);
      window.scrollBy({ top: el.getBoundingClientRect().top - y, behavior: 'instant' });
    },
    { sel: selector, y: targetY },
  );
  await expect
    .poll(
      () =>
        page.evaluate(
          async ({ sel, y }) => {
            const el = document.querySelector(sel)!;
            const before = window.scrollY;
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const max = document.documentElement.scrollHeight - window.innerHeight;
            const top = el.getBoundingClientRect().top;
            const still = window.scrollY === before;
            const placed = Math.abs(top - y) <= 1 || Math.abs(window.scrollY - max) <= 1;
            return still && placed ? 'settled' : `top=${top} scrollY=${window.scrollY} max=${max}`;
          },
          { sel: selector, y: targetY },
        ),
      { message: `${selector} did not settle at ${targetY}px under the header`, timeout: 5000 },
    )
    .toBe('settled');
}

async function measureElementContrast(
  page: Page,
  locator: Locator,
): Promise<ContrastStats> {
  const box = await locator.evaluate(el => {
    const range = document.createRange();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const rects: DOMRect[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (!node.textContent || !node.textContent.trim()) continue;
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) rects.push(r);
    }
    if (rects.length === 0) return null;
    const left = Math.min(...rects.map(r => r.left));
    const top = Math.min(...rects.map(r => r.top));
    const right = Math.max(...rects.map(r => r.right));
    const bottom = Math.max(...rects.map(r => r.bottom));
    return {
      x: Math.max(0, Math.floor(left)),
      y: Math.max(0, Math.floor(top)),
      width: Math.ceil(right) - Math.floor(left),
      height: Math.ceil(bottom) - Math.floor(top),
    };
  });
  if (!box || box.width <= 0 || box.height <= 0) {
    throw new Error('Target element has empty text bounding box');
  }

  const shotA = decodePng(await page.screenshot({ clip: box, animations: 'disabled' }));
  await locator.evaluate(async el => {
    const htmlEl = el as HTMLElement;
    htmlEl.dataset.prevInlineTransition = htmlEl.style.getPropertyValue('transition');
    htmlEl.dataset.prevInlineTransitionPrio = htmlEl.style.getPropertyPriority('transition');
    htmlEl.dataset.prevInlineColor = htmlEl.style.getPropertyValue('color');
    htmlEl.dataset.prevInlineColorPrio = htmlEl.style.getPropertyPriority('color');
    htmlEl.dataset.prevInlineDeco = htmlEl.style.getPropertyValue('text-decoration-color');
    htmlEl.dataset.prevInlineDecoPrio = htmlEl.style.getPropertyPriority('text-decoration-color');
    htmlEl.style.setProperty('transition', 'none', 'important');
    htmlEl.style.setProperty('color', 'transparent', 'important');
    htmlEl.style.setProperty('text-decoration-color', 'transparent', 'important');
    void htmlEl.offsetWidth;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const shotB = decodePng(await page.screenshot({ clip: box, animations: 'disabled' }));
  await locator.evaluate(async el => {
    const htmlEl = el as HTMLElement;
    if (htmlEl.dataset.prevInlineColor) {
      htmlEl.style.setProperty(
        'color',
        htmlEl.dataset.prevInlineColor,
        htmlEl.dataset.prevInlineColorPrio ?? '',
      );
    } else {
      htmlEl.style.removeProperty('color');
    }
    if (htmlEl.dataset.prevInlineDeco) {
      htmlEl.style.setProperty(
        'text-decoration-color',
        htmlEl.dataset.prevInlineDeco,
        htmlEl.dataset.prevInlineDecoPrio ?? '',
      );
    } else {
      htmlEl.style.removeProperty('text-decoration-color');
    }
    void htmlEl.offsetWidth;
    if (htmlEl.dataset.prevInlineTransition) {
      htmlEl.style.setProperty(
        'transition',
        htmlEl.dataset.prevInlineTransition,
        htmlEl.dataset.prevInlineTransitionPrio ?? '',
      );
    } else {
      htmlEl.style.removeProperty('transition');
    }
    delete htmlEl.dataset.prevInlineTransition;
    delete htmlEl.dataset.prevInlineTransitionPrio;
    delete htmlEl.dataset.prevInlineColor;
    delete htmlEl.dataset.prevInlineColorPrio;
    delete htmlEl.dataset.prevInlineDeco;
    delete htmlEl.dataset.prevInlineDecoPrio;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });

  const { width, height, data: a } = shotA;
  const { data: b } = shotB;
  const diffs = new Float64Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const idx = i * 4;
    const dr = a[idx] - b[idx];
    const dg = a[idx + 1] - b[idx + 1];
    const db = a[idx + 2] - b[idx + 2];
    diffs[i] = Math.hypot(dr, dg, db);
  }

  const ratios: number[] = [];
  const R = 4;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = diffs[y * width + x];
      if (d < 15) continue;
      let localMax = 0;
      for (let dy = -R; dy <= R; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -R; dx <= R; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const nd = diffs[ny * width + nx];
          if (nd > localMax) localMax = nd;
        }
      }
      if (d >= localMax * 0.92) {
        const idx = (y * width + x) * 4;
        ratios.push(
          wcagContrast([a[idx], a[idx + 1], a[idx + 2]], [b[idx], b[idx + 1], b[idx + 2]]),
        );
      }
    }
  }
  if (ratios.length === 0) {
    let maxDiff = 0;
    for (let i = 0; i < diffs.length; i++) if (diffs[i] > maxDiff) maxDiff = diffs[i];
    throw new Error(
      `No glyph-core pixels detected (box=${JSON.stringify(box)}, png=${width}x${height}, maxDiff=${maxDiff.toFixed(2)})`,
    );
  }
  ratios.sort((u, v) => u - v);
  const p = (q: number) => ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * q))];
  const mean = ratios.reduce((s, v) => s + v, 0) / ratios.length;
  return {
    pixels: ratios.length,
    min: Number(ratios[0].toFixed(2)),
    p10: Number(p(0.1).toFixed(2)),
    median: Number(p(0.5).toFixed(2)),
    p90: Number(p(0.9).toFixed(2)),
    mean: Number(mean.toFixed(2)),
  };
}

async function openMorePanel(page: Page): Promise<void> {
  await page.locator('details.nav-more > summary').evaluate(el => (el as HTMLElement).click());
  await page.locator('details.nav-more[open] .nav-panel').waitFor({ state: 'visible' });
}

async function measureOpenPanelLinks(page: Page, label: string): Promise<void> {
  const links = page.locator('details.nav-more[open] .nav-panel-link');
  const count = await links.count();
  let visibleCount = 0;
  for (let i = 0; i < count; i++) {
    const link = links.nth(i);
    if (!(await link.isVisible())) continue;
    visibleCount++;
    const text = (await link.textContent())?.trim() ?? `link-${i}`;
    const stats = await measureElementContrast(page, link);
    expect(
      stats.median,
      `${label} panel link "${text}" painted contrast median ${stats.median}:1 < 4.5:1 (min=${stats.min}, p10=${stats.p10}, pixels=${stats.pixels})`,
    ).toBeGreaterThanOrEqual(4.5);
  }
  expect(visibleCount, `${label} must render at least one visible .nav-panel-link`).toBeGreaterThan(0);
}

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

for (const appearance of ['modern', 'retro'] as const) {
  test(
    `${appearance}: more summary clears 4.5:1 over dark post image at 390px`,
    async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await gotoAppearance(page, '/writing/accessibility-and-ai/', appearance);
      await scrollElementUnder(page, 'main img', -40);

      const summary = page.locator('details.nav-more > summary');
      const imgBox = await page.locator('main img').evaluate(el => el.getBoundingClientRect());
      const sumBox = await summary.evaluate(el => el.getBoundingClientRect());
      expect(
        imgBox.top <= sumBox.top &&
          imgBox.bottom >= sumBox.bottom &&
          imgBox.left <= sumBox.left &&
          imgBox.right >= sumBox.left + sumBox.width * 0.75,
        `${appearance}: post image must sit beneath the more summary (img=${JSON.stringify(imgBox)}, sum=${JSON.stringify(sumBox)})`,
      ).toBe(true);

      const stats = await measureElementContrast(page, summary);
      expect(
        stats.median,
        `${appearance} more summary painted contrast median ${stats.median}:1 < 4.5:1 (min=${stats.min}, p10=${stats.p10}, pixels=${stats.pixels})`,
      ).toBeGreaterThanOrEqual(4.5);
    },
  );

  for (const width of [390, 320] as const) {
    const retroKeeps = width === 320;

    if (appearance === 'modern') {
      test(
        `${appearance}: open more panel links clear 4.5:1 over body text on /writing/accessibility-and-ai/ at ${width}px`,
        async ({ page }) => {
          await page.setViewportSize({ width, height: 844 });
          await gotoAppearance(page, '/writing/accessibility-and-ai/', appearance);
          await scrollElementUnder(page, 'main p:nth-of-type(3)', 60);
          await openMorePanel(page);
          await measureOpenPanelLinks(page, `${appearance} /writing/accessibility-and-ai/ ${width}px`);
        },
      );

      test(
        `${appearance}: open more panel links clear 4.5:1 over body text on /about at ${width}px`,
        async ({ page }) => {
          await page.setViewportSize({ width, height: 844 });
          await gotoAppearance(page, '/about', appearance);
          await scrollElementUnder(page, 'main p', 60);
          await openMorePanel(page);
          await measureOpenPanelLinks(page, `${appearance} /about ${width}px`);
        },
      );
    }

    if (appearance === 'modern' || retroKeeps) {
      test(
        `${appearance}: open more panel links clear 4.5:1 over dark post image at ${width}px`,
        async ({ page }) => {
          await page.setViewportSize({ width, height: 844 });
          await gotoAppearance(page, '/writing/accessibility-and-ai/', appearance);
          await scrollElementUnder(page, 'main img', 52);
          await openMorePanel(page);
          await measureOpenPanelLinks(page, `${appearance} dark image ${width}px`);
        },
      );
    }

    if (appearance === 'modern') {
      test(
        `${appearance}: open more panel links clear 4.5:1 over solid --ink fill at ${width}px`,
        async ({ page }) => {
          await page.setViewportSize({ width, height: 844 });
          await gotoAppearance(page, '/about', appearance);
          await page.evaluate(() => {
            document.body.style.setProperty('background', 'var(--ink)', 'important');
            const main = document.querySelector('main');
            if (main) {
              main.style.setProperty('background', 'var(--ink)', 'important');
              main.style.setProperty('min-height', '800px', 'important');
            }
          });
          await openMorePanel(page);
          await measureOpenPanelLinks(page, `${appearance} solid --ink ${width}px`);
        },
      );
    }
  }

  if (appearance === 'modern') {
    test(
      `${appearance}: Chromium reports expected backdrop-filter on header and panel`,
      async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await gotoAppearance(page, '/writing/accessibility-and-ai/', appearance);
        await openMorePanel(page);

        const headerBackdrop = await page
          .locator('[data-module="site-header"]')
          .evaluate(el => getComputedStyle(el).backdropFilter);
        const panelBackdrop = await page
          .locator('.nav-panel')
          .evaluate(el => getComputedStyle(el).backdropFilter);

        expect(headerBackdrop).toBe('blur(8px)');
        expect(panelBackdrop).toBe('blur(14px)');
      },
    );
  } else {
    test(
      `${appearance}: header and open panel paint opaque fills with no backdrop-filter at 390px and 320px`,
      async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await gotoAppearance(page, '/writing/accessibility-and-ai/', appearance);
        for (const width of [390, 320] as const) {
          await page.setViewportSize({ width, height: 844 });
          if (!(await page.locator('details.nav-more[open]').count())) await openMorePanel(page);
          for (const selector of ['[data-module="site-header"]', '.nav-panel']) {
            const paint = await page.locator(selector).evaluate(el => {
              const style = getComputedStyle(el);
              return {
                background: style.backgroundColor,
                backdrop: style.backdropFilter,
                opacity: style.opacity,
              };
            });
            const channels = paint.background.match(/[\d.]+/g)?.map(Number) ?? [];
            const alpha = channels.length === 4 ? channels[3] : channels.length === 3 ? 1 : NaN;
            expect(
              { alpha, backdrop: paint.backdrop, opacity: paint.opacity },
              `${appearance} ${selector} at ${width}px must paint an opaque fill, so the retro rows dropped for it measure nothing new (background ${paint.background})`,
            ).toEqual({ alpha: 1, backdrop: 'none', opacity: '1' });
          }
        }
      },
    );
  }

  test(
    `${appearance}: desktop nav links share one text baseline on /writing/`,
    async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await gotoAppearance(page, '/writing/', appearance);

      const links = await page.locator('.nav-wide .header-link').evaluateAll(els =>
        els.map(el => {
          const range = document.createRange();
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const rects: { top: number; bottom: number }[] = [];
          let n: Node | null;
          while ((n = walker.nextNode())) {
            if (!n.textContent?.trim()) continue;
            range.selectNodeContents(n);
            const r = range.getBoundingClientRect();
            rects.push({ top: r.top, bottom: r.bottom });
          }
          return {
            text: el.textContent?.trim() ?? '',
            current: el.getAttribute('aria-current'),
            top: Math.min(...rects.map(r => r.top)),
            bottom: Math.max(...rects.map(r => r.bottom)),
          };
        }),
      );

      expect(links.length).toBeGreaterThan(1);
      expect(links.filter(l => l.current === 'page').length).toBe(1);
      const firstTop = links[0].top;
      const firstBottom = links[0].bottom;
      for (const link of links) {
        expect(
          Math.abs(link.top - firstTop),
          `${appearance}: ${link.text} top ${link.top} differs from ${firstTop}`,
        ).toBeLessThanOrEqual(0.5);
        expect(
          Math.abs(link.bottom - firstBottom),
          `${appearance}: ${link.text} bottom ${link.bottom} differs from ${firstBottom}`,
        ).toBeLessThanOrEqual(0.5);
      }
    },
  );
}

test(
  'built stylesheets declare unprefixed backdrop-filter for header and panel',
  () => {
    const astroDir = fileURLToPath(new URL('../../dist/client/_astro', import.meta.url));
    const cssFiles = readdirSync(astroDir).filter(name => name.endsWith('.css'));
    expect(cssFiles.length, 'dist/client/_astro must contain built CSS files').toBeGreaterThan(0);

    const unprefixedValues = new Set<string>();
    const webkitOnly: string[] = [];

    for (const file of cssFiles) {
      const css = readFileSync(join(astroDir, file), 'utf8');
      const root = postcss.parse(css);
      root.walkRules(rule => {
        const props = new Map<string, string>();
        rule.each(node => {
          if (node.type === 'decl') props.set(node.prop, node.value);
        });
        const unprefixed = props.get('backdrop-filter');
        if (unprefixed !== undefined) {
          unprefixedValues.add(unprefixed);
        } else if (props.has('-webkit-backdrop-filter')) {
          webkitOnly.push(`${file}: ${rule.selector}`);
        }
      });
    }

    expect(
      webkitOnly,
      `Rules declaring -webkit-backdrop-filter without backdrop-filter:\n${webkitOnly.join('\n')}`,
    ).toEqual([]);
    expect([...unprefixedValues].sort()).toEqual(['blur(14px)', 'blur(8px)', 'none']);
  },
);
