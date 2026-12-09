import { test, expect, type Page } from '@playwright/test';
import { expectNoOverflowPastLayoutWidth } from './helpers/overflow';
import { expectScrollableRegionsReachable } from './helpers/scrollable';
import { PAGES, publishedWritingPaths } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

/**
 * WCAG 1.4.10 (reflow): no two-dimensional scrolling at 320 CSS px of width,
 * which is what 1280px at 400% zoom reduces to.
 *
 * The assertion is on the document, not on individual elements: a container that
 * scrolls horizontally on its own is explicitly allowed by 1.4.10 (and this site
 * relies on it — the /webmcp schema tables scroll in their own wrapper). What fails
 * the criterion is the page itself scrolling sideways.
 *
 * Every page runs modern at 320 and 375, then retro at 320 and 375. Retro 442 and 456 run on
 * /scorecard, whose `.run` grid changes at 380px, and as two header tests on /about.
 * Retro is a real appearance a visitor can select and persist, it restyles the
 * one header and one footer in much wider faces (bold Verdana links, a Comic Sans
 * wordmark), and it has had its own overflows that modern-only rows could not see.
 * Reflow is content-dependent per page, so retro gets the whole matrix rather than
 * one representative page.
 *
 * The 320 rows also run the scrollable-region check (axe's `scrollable-region-focusable`):
 * a region that scrolls sideways must be reachable by keyboard.
 *
 * 320 is the only width 1.4.10 asks about. The other widths bracket the header's
 * link-count breakpoints, because each exists to satisfy a measured font metric —
 * and a metric is exactly the kind of premise that goes stale without anything
 * failing:
 *
 *   375  The three-to-two boundary in SiteHeader.astro: 375 and up puts three
 *        links beside `more`, below it two. Run in BOTH appearances, because the
 *        breakpoint was measured against 13px IBM Plex Mono and retro paints the
 *        same row in bold Verdana. The modern row was added on 2026-08-20 (renaming
 *        Builds to Projects widened the then-current row and quietly broke 360–362);
 *        the retro row on 2026-08-28, when retro stopped having a header of its own
 *        and started sharing this one.
 *   442  Retro, inside what used to be its own header wrap rule. That rule is gone:
 *        it existed because the legacy retro nav put five bold Verdana links on one
 *        row, and the priority-plus header is narrower than that in any face. The
 *        row is kept as coverage of the retro three-link band, not as a bracket.
 *   456  Retro, the far side of the same band. Anything that widens the retro row —
 *        a longer label, different platform metrics — fails here while 320 stays
 *        green, and the answer is a breakpoint change rather than a relaxed row.
 *
 * EVERY PUBLISHED POST, not one representative one. The rest of the suite guards
 * a template and one post is the whole template, but reflow is content-dependent:
 * a post is only as wide as what its author wrote into it, and a wide markdown
 * table in one post is a 1.4.10 failure no other post can see. The fixture post
 * has no table, so the WebMCP how-to shipped a horizontally scrolling document in
 * retro with this suite green. The post list is read from the content tree
 * (helpers/pages.ts), so a post joins the matrix the day it publishes.
 */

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

/**
 * Every route this spec measures: the page matrix, plus every published post the
 * matrix does not already name. Deduplicated by path, so the fixture post keeps
 * its `writing-entry` name and does not run twice.
 */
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
      /* ignore */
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
