import { test, expect, type Page } from '@playwright/test';
import { PAGES } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';
import { markTabbables, tabbablesInsideAriaHidden, formatStops } from './helpers/keyboard';
import { faintRings, walkBack, walkRings } from './helpers/focus-walk';

declare global {
  interface Window {
    __loadTransitions?: string[];
  }
}

const WIDTHS = [1280, 390] as const;
const QUIET_MS = 400;
const ROUTES = [
  ...PAGES,
  { name: 'design-system', path: '/design-system' },
  { name: 'writing-code-blocks', path: '/writing/how-to-implement-webmcp-on-a-website/' },
];
const KNOWN_FAULTS: { card: string; page: string; width: number; fault: string }[] = [];

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
  await page.addInitScript(() => {
    window.__loadTransitions = [];
    document.addEventListener(
      'transitionstart',
      event => {
        const target = event.target;
        const description =
          target instanceof Element
            ? `${target.tagName.toLowerCase()}${target.id ? `#${target.id}` : ''}` +
              (typeof target.className === 'string' && target.className
                ? `.${target.className.trim().split(/\s+/).join('.')}`
                : '')
            : String(target);
        window.__loadTransitions?.push(`${description} { ${event.propertyName} }`);
      },
      true,
    );
  });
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

for (const appearance of ['modern', 'retro'] as const) {
  for (const width of WIDTHS) {
    for (const spec of ROUTES) {
      test(`${spec.name} (${appearance}, ${width}px): focus order, rings and contrast`, async ({ page }) => {
        await open(page, spec.path, appearance, width);

        if (appearance === 'modern' && width === 1280) {
          await page.waitForTimeout(QUIET_MS);
          const fired = [...new Set(await page.evaluate(() => window.__loadTransitions ?? []))];
          expect.soft(
            fired,
            `${spec.path}: transition at load, nothing may transition itself with no user input:\n${fired.map(f => `  ${f}`).join('\n')}`,
          ).toEqual([]);
        }

        await page.evaluate(() => {
          for (const closed of document.querySelectorAll<HTMLDetailsElement>('details:not(.nav-more)')) closed.open = true;
        });
        const expected = await markTabbables(page);
        expect(expected.length, 'the page has no tab stops').toBeGreaterThan(0);

        expect.soft(
          await tabbablesInsideAriaHidden(page),
          `Tabbable elements inside aria-hidden="true" on ${spec.path}: a keyboard user can reach them and a screen-reader user cannot (WCAG 4.1.2).`,
        ).toEqual([]);

        const { stops, mediaControlStops } = await walkRings(page, expected.length);
        expect.soft(
          stops.filter(stop => !stop.video).map(stop => stop.idx),
          `Tab order on ${spec.path} diverged from DOM order.\nGot:\n${formatStops(stops)}\nExpected DOM order:\n${expected.map(e => `  ${e.idx}: ${e.label}`).join('\n')}`,
        ).toEqual(expected.map(e => e.idx));

        const unringed = stops.filter(stop => !stop.ring).map(stop => `  idx=${stop.idx} ${stop.label}`);
        expect.soft(unringed, `Tab stops on ${spec.path} with no visible focus indicator:\n${unringed.join('\n')}`).toEqual([]);

        const known = KNOWN_FAULTS.filter(entry => entry.page === spec.name && entry.width === width);
        expect.soft(faintRings(stops)).toEqual(known.map(entry => entry.fault));
        const videos = await page.locator('video[controls]').count();
        expect.soft(mediaControlStops > 0, 'Tab enters the controls of a loaded video, and only of a video').toBe(videos > 0);

        const back = await walkBack(page, expected.length - 1);
        expect.soft(
          back.map(stop => stop.idx),
          `Shift+Tab order on ${spec.path} is not the reverse of Tab order.\nGot:\n${formatStops(back)}`,
        ).toEqual(expected.slice(0, -1).map(e => e.idx).reverse());
      });
    }
  }

  test(`open more menu (${appearance}, 390px): every focus ring is whole and clears 3:1`, async ({ page }) => {
    await open(page, '/about', appearance, 390);
    await page.locator('details.nav-more > summary').focus();
    await page.keyboard.press('Enter');
    const links = page.locator('.nav-panel-link:visible');
    await expect(links.first()).toBeVisible();
    expect(faintRings((await walkRings(page, await links.count())).stops)).toEqual([]);
  });
}
