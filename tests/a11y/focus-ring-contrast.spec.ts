import { test, expect, type Page } from '@playwright/test';
import { PAGES } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';
import { markTabbables } from './helpers/keyboard';

const WIDTHS = [1280, 390] as const;
const ROUTES = [...PAGES, { name: 'design-system', path: '/design-system' }];

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

async function open(page: Page, path: string, appearance: 'modern' | 'retro', width: number): Promise<void> {
  await page.setViewportSize({ width, height: 844 });
  await page.addInitScript(mode => localStorage.setItem('mattpyle:appearance', mode), appearance);
  await gotoSettled(page, path);
  const html = page.locator('html');
  if (appearance === 'retro') await expect(html).toHaveAttribute('data-appearance', 'retro');
  else await expect(html).not.toHaveAttribute('data-appearance', 'retro');
}

function focusRing(page: Page): Promise<{ name: string; ratio: number }> {
  return page.evaluate(() => {
    const focused = document.activeElement as HTMLElement;
    const name = `${focused.tagName.toLowerCase()} "${(focused.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)}"`;
    let framed: HTMLElement | null = focused;
    for (let depth = 0; framed && depth < 4 && getComputedStyle(framed).outlineStyle === 'none'; depth++) {
      framed = framed.parentElement;
    }
    if (!framed || getComputedStyle(framed).outlineStyle === 'none') return { name, ratio: 0 };

    const canvas = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
    const paint = (colour: string) => {
      canvas.fillStyle = colour;
      canvas.fillRect(0, 0, 1, 1);
    };
    const luminance = () => {
      const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data, byte => {
        const c = byte / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };

    const ring = getComputedStyle(framed);
    const grounds: string[] = [];
    const innermost = parseFloat(ring.outlineOffset) < 0 ? framed : framed.parentElement;
    for (let node = innermost; node; node = node.parentElement) grounds.unshift(getComputedStyle(node).backgroundColor);
    paint('white');
    grounds.forEach(paint);
    const behind = luminance();
    paint(ring.outlineColor);
    const over = luminance();
    return { name, ratio: (Math.max(behind, over) + 0.05) / (Math.min(behind, over) + 0.05) };
  });
}

async function faintRingsOverTabPresses(page: Page, presses: number): Promise<string[]> {
  const faint: string[] = [];
  for (let press = 0; press < presses; press++) {
    await page.keyboard.press('Tab');
    const { name, ratio } = await focusRing(page);
    if (ratio < 3) faint.push(`${name} at ${ratio.toFixed(2)}:1`);
  }
  return faint;
}

for (const appearance of ['modern', 'retro'] as const) {
  for (const width of WIDTHS) {
    for (const spec of ROUTES) {
      test(`${spec.name} (${appearance}, ${width}px): every focus ring clears 3:1`, async ({ page }) => {
        await open(page, spec.path, appearance, width);
        await page.evaluate(() => {
          for (const closed of document.querySelectorAll<HTMLDetailsElement>('details:not(.nav-more)')) closed.open = true;
        });
        const stops = await markTabbables(page);
        expect(stops.length, 'the page has no tab stops').toBeGreaterThan(0);
        expect(await faintRingsOverTabPresses(page, stops.length)).toEqual([]);
      });
    }
  }

  test(`open more menu (${appearance}, 390px): every focus ring clears 3:1`, async ({ page }) => {
    await open(page, '/about', appearance, 390);
    await page.locator('details.nav-more > summary').focus();
    await page.keyboard.press('Enter');
    const links = page.locator('.nav-panel-link:visible');
    await expect(links.first()).toBeVisible();
    expect(await faintRingsOverTabPresses(page, await links.count())).toEqual([]);
  });
}
