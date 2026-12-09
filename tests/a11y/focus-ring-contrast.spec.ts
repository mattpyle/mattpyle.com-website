import { test, expect, type Page } from '@playwright/test';
import { PAGES } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';
import { markTabbables } from './helpers/keyboard';

const WIDTHS = [1280, 390] as const;
const ROUTES = [
  ...PAGES,
  { name: 'design-system', path: '/design-system' },
  { name: 'writing-code-blocks', path: '/writing/how-to-implement-webmcp-on-a-website/' },
];
const KNOWN_FAULTS: { card: string; page: string; width: number; fault: string }[] = [];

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
  await page.waitForFunction(() =>
    [...document.querySelectorAll('video')].every(video => video.readyState >= HTMLMediaElement.HAVE_METADATA));
}

function isInsideNativeMediaControls(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const focused = document.activeElement;
    return focused instanceof HTMLVideoElement && focused.controls && !focused.matches(':focus-visible');
  });
}

function focusRing(page: Page): Promise<{ name: string; ratio: number; cutOff: string[] }> {
  return page.evaluate(async () => {
    const transitions = document.getAnimations().filter(animation => animation instanceof CSSTransition);
    await Promise.all(transitions.map(transition => transition.finished.catch(() => null)));

    const focused = document.activeElement as HTMLElement;
    const name = `${focused.tagName.toLowerCase()} "${(focused.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)}"`;
    let framed: HTMLElement | null = focused;
    for (let depth = 0; framed && depth < 4 && getComputedStyle(framed).outlineStyle === 'none'; depth++) {
      framed = framed.parentElement;
    }
    if (!framed || getComputedStyle(framed).outlineStyle === 'none') return { name, ratio: 0, cutOff: [] };

    const ring = getComputedStyle(framed);
    const offset = parseFloat(ring.outlineOffset);
    const box = framed.getBoundingClientRect();

    const cutOff = new Set<string>();
    for (let node = framed.parentElement; node && node !== document.body; node = node.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(node);
      const frame = node.getBoundingClientRect();
      const left = frame.left + node.clientLeft;
      const top = frame.top + node.clientTop;
      if (overflowX !== 'visible') {
        if (box.left - offset <= left + 0.5) cutOff.add('left');
        if (box.right + offset >= left + node.clientWidth - 0.5) cutOff.add('right');
      }
      if (overflowY !== 'visible') {
        if (box.top - offset <= top + 0.5) cutOff.add('top');
        if (box.bottom + offset >= top + node.clientHeight - 0.5) cutOff.add('bottom');
      }
    }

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

    const reach = offset + parseFloat(ring.outlineWidth) / 2;
    const line = framed.getClientRects()[0];
    const middleX = (Math.max(line.left, 0) + Math.min(line.right, innerWidth)) / 2;
    const middleY = (Math.max(line.top, 0) + Math.min(line.bottom, innerHeight)) / 2;
    const ratios = [
      [middleX, line.top - reach],
      [middleX, line.bottom + reach],
      [line.left - reach, middleY],
      [line.right + reach, middleY],
    ]
      .filter(([x, y]) => x >= 0 && x < innerWidth && y >= 0 && y < innerHeight)
      .map(([x, y]) => {
        const painted = document.elementsFromPoint(x, y).filter(element => reach < 0 || !framed.contains(element));
        paint('white');
        for (const element of painted.reverse()) paint(getComputedStyle(element).backgroundColor);
        const behind = luminance();
        paint(ring.outlineColor);
        const over = luminance();
        return (Math.max(behind, over) + 0.05) / (Math.min(behind, over) + 0.05);
      })
      .sort((a, b) => a - b);

    return { name, ratio: ratios[Math.floor((ratios.length - 1) / 2)] ?? 0, cutOff: [...cutOff] };
  });
}

async function faintRingsOverTabPresses(page: Page, stops: number): Promise<{ faint: string[]; mediaControlStops: number }> {
  const faint: string[] = [];
  let mediaControlStops = 0;
  for (let press = 0; press < stops + mediaControlStops; press++) {
    await page.keyboard.press('Tab');
    if (await isInsideNativeMediaControls(page)) {
      mediaControlStops++;
      continue;
    }
    const { name, ratio, cutOff } = await focusRing(page);
    if (cutOff.length) faint.push(`${name} is cut off on the ${cutOff.join(', ')}`);
    else if (ratio < 3) faint.push(`${name} at ${ratio.toFixed(2)}:1`);
  }
  return { faint, mediaControlStops };
}

for (const appearance of ['modern', 'retro'] as const) {
  for (const width of WIDTHS) {
    for (const spec of ROUTES) {
      test(`${spec.name} (${appearance}, ${width}px): every focus ring is whole and clears 3:1`, async ({ page }) => {
        await open(page, spec.path, appearance, width);
        await page.evaluate(() => {
          for (const closed of document.querySelectorAll<HTMLDetailsElement>('details:not(.nav-more)')) closed.open = true;
        });
        const stops = await markTabbables(page);
        expect(stops.length, 'the page has no tab stops').toBeGreaterThan(0);
        const known = KNOWN_FAULTS.filter(entry => entry.page === spec.name && entry.width === width);
        const { faint, mediaControlStops } = await faintRingsOverTabPresses(page, stops.length);
        expect(faint).toEqual(known.map(entry => entry.fault));
        const videos = await page.locator('video[controls]').count();
        expect(mediaControlStops > 0, 'Tab enters the controls of a loaded video, and only of a video').toBe(videos > 0);
      });
    }
  }

  test(`open more menu (${appearance}, 390px): every focus ring is whole and clears 3:1`, async ({ page }) => {
    await open(page, '/about', appearance, 390);
    await page.locator('details.nav-more > summary').focus();
    await page.keyboard.press('Enter');
    const links = page.locator('.nav-panel-link:visible');
    await expect(links.first()).toBeVisible();
    expect((await faintRingsOverTabPresses(page, await links.count())).faint).toEqual([]);
  });
}
