import { test, expect, type Page } from '@playwright/test';
import { expectNoOverflowPastLayoutWidth } from './helpers/overflow';
import { expectScrollableRegionsReachable } from './helpers/scrollable';
import { PAGES, publishedWritingPaths } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const MODERN_WIDTHS = [320, 375] as const;
const RETRO_WIDTHS = [320, 375] as const;
const SCORECARD_BAND_WIDTHS = [442, 456] as const;
const SCROLLABLE_ONLY_PATHS = [
  '/design-system',
  '/fix-log/the-webmcp-post-sent-readers-to-its-tools-through-a-redirect/',
  '/audit?url=file:///etc/hosts',
];

test.use({ viewport: { width: 320, height: 720 } });

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

const ROUTES: Array<{ name: string; path: string }> = (() => {
  const routes = PAGES.map(spec => ({ name: spec.name, path: spec.path }));
  const seen = new Set(routes.map(route => route.path));
  for (const path of publishedWritingPaths()) {
    if (seen.has(path)) continue;
    seen.add(path);
    routes.push({ name: `writing/${path.slice('/writing/'.length)}`, path });
  }
  return routes;
})();

async function openRetro(page: Page, path: string, width: number): Promise<void> {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('mattpyle:appearance', 'retro');
    } catch {
    }
  });
  await page.setViewportSize({ width, height: 720 });
  await gotoSettled(page, path);
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'retro');
}

async function expectReflows(page: Page, path: string, width: number, retro: boolean): Promise<void> {
  if (width === 320) await expectScrollableRegionsReachable(page, retro ? `${path} (retro)` : path);
  await expectNoOverflowPastLayoutWidth(page, `${path}${retro ? ' (retro)' : ''} at ${width}px`);
}

const ROUTE_ROWS = [
  ...ROUTES.map(spec => ({ ...spec, modern: MODERN_WIDTHS, retro: RETRO_WIDTHS })),
  ...SCROLLABLE_ONLY_PATHS.map(path => ({ name: path, path, modern: [320] as const, retro: [320] as const })),
];

for (const spec of ROUTE_ROWS) {
  for (const width of spec.modern) {
    test(`${spec.name} (${spec.path}): no horizontal scroll at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 720 });
      await gotoSettled(page, spec.path);
      await expectReflows(page, spec.path, width, false);
    });
  }

  for (const width of spec.retro) {
    test(`${spec.name} (${spec.path}): retro, no horizontal scroll at ${width}px`, async ({ page }) => {
      await openRetro(page, spec.path, width);
      await expectReflows(page, spec.path, width, true);
    });
  }
}

for (const width of SCORECARD_BAND_WIDTHS) {
  test(`scorecard (/scorecard): retro, no horizontal scroll at ${width}px`, async ({ page }) => {
    await openRetro(page, '/scorecard', width);
    await expectReflows(page, '/scorecard', width, true);
  });

  test(`retro header at ${width}px: no horizontal scroll`, async ({ page }) => {
    await openRetro(page, '/about', width);
    await expectReflows(page, '/about', width, true);
  });
}
