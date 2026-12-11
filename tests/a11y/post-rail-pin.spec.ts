import { test, expect, type Page } from '@playwright/test';
import { WRITING_ENTRY } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const APPEARANCES = ['modern', 'retro'] as const;
const PATH = `/writing/${WRITING_ENTRY}/`;
const WIDE = 1280;
const PIN_ROOM = 96 + 16;

const CLOSED_DETAILS_HIDE_THEIR_LIST = `
  .disclosure[data-open-desktop]:not([open])::details-content { display: none; content-visibility: hidden; }
  .disclosure[data-open-desktop]:not([open]) > .disclosure-summary { display: list-item; }
`;

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

async function open(
  page: Page,
  appearance: (typeof APPEARANCES)[number],
  size: { width: number; height: number },
  extraStyle = '',
): Promise<void> {
  await page.setViewportSize(size);
  await page.addInitScript(
    ({ mode, css }) => {
      try {
        localStorage.setItem('mattpyle:appearance', mode);
      } catch {
      }
      if (css) {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      }
    },
    { mode: appearance, css: extraStyle },
  );
  await gotoSettled(page, PATH);
  const html = page.locator('html');
  if (appearance === 'retro') await expect(html).toHaveAttribute('data-appearance', 'retro');
  else await expect(html).not.toHaveAttribute('data-appearance', 'retro');
}

function measure(page: Page) {
  return page.evaluate(async () => {
    const rail = document.querySelector<HTMLElement>('.post-rail');
    if (!rail) throw new Error('no .post-rail on the post');
    window.scrollTo(0, rail.getBoundingClientRect().top + window.scrollY);
    await new Promise(resolve => requestAnimationFrame(() => resolve(null)));
    const rect = rail.getBoundingClientRect();
    return {
      pinned: rail.classList.contains('is-pinned'),
      position: getComputedStyle(rail).position,
      top: Math.round(rect.top),
      bottom: Math.round(rect.bottom),
      height: rail.offsetHeight,
      windowHeight: window.innerHeight,
    };
  });
}

function unpinnedRailHeight(page: Page): Promise<number> {
  return page.locator('.post-rail').evaluate(element => {
    const rail = element as HTMLElement;
    const pinned = rail.classList.contains('is-pinned');
    rail.classList.remove('is-pinned');
    const height = rail.offsetHeight;
    rail.classList.toggle('is-pinned', pinned);
    return height;
  });
}

for (const appearance of APPEARANCES) {
  test.describe(`post rail on ${PATH} (${appearance})`, () => {
    test('pinning does not change the rail height, which the pin decision reads', async ({ page }) => {
      await open(page, appearance, { width: WIDE, height: 900 });
      const heights = await page.locator('.post-rail').evaluate(element => {
        const rail = element as HTMLElement;
        const pinned = rail.classList.contains('is-pinned');
        const pinnedHeight = rail.offsetHeight;
        rail.classList.remove('is-pinned');
        const unpinnedHeight = rail.offsetHeight;
        rail.classList.toggle('is-pinned', pinned);
        return { pinned, pinnedHeight, unpinnedHeight };
      });
      expect(heights.pinned, 'the rail pins in a 900px window').toBe(true);
      expect(heights.pinnedHeight, 'the pinned rail height').toBe(heights.unpinnedHeight);
    });

    test('the rail pins when it fits under its 96px offset with 16px to spare, with its bottom edge in the window', async ({ page }) => {
      await open(page, appearance, { width: WIDE, height: 900 });
      const height = await unpinnedRailHeight(page);
      await page.close();
      const fitting = await page.context().newPage();
      await installPageLoadCounter(fitting);
      await open(fitting, appearance, { width: WIDE, height: height + PIN_ROOM });
      const rail = await measure(fitting);
      expect(rail.pinned, `a ${rail.height}px rail in a ${rail.windowHeight}px window`).toBe(true);
      expect(rail.position).toBe('sticky');
      expect(rail.top, 'the pinned rail sits at its 96px offset').toBe(96);
      expect(rail.bottom, `the pinned rail ends at ${rail.bottom}px in a ${rail.windowHeight}px window`).toBeLessThanOrEqual(rail.windowHeight);
    });

    test('one pixel shorter, the rail is not pinned', async ({ page }) => {
      await open(page, appearance, { width: WIDE, height: 900 });
      const height = await unpinnedRailHeight(page);
      await page.setViewportSize({ width: WIDE, height: height + PIN_ROOM - 1 });
      await expect(page.locator('.post-rail')).not.toHaveClass(/(^|\s)is-pinned(\s|$)/);
    });

    test('the rail measures its height with the contents list open, where closed details hide their list', async ({ page }) => {
      await open(page, appearance, { width: WIDE, height: 900 });
      const openHeight = await unpinnedRailHeight(page);
      await page.close();
      const short = await page.context().newPage();
      await installPageLoadCounter(short);
      await open(short, appearance, { width: WIDE, height: openHeight + PIN_ROOM - 1 }, CLOSED_DETAILS_HIDE_THEIR_LIST);
      const rail = await measure(short);
      expect(rail.height, 'the contents list is open').toBe(openHeight);
      expect(rail.pinned, `a ${rail.height}px rail pinned in a ${rail.windowHeight}px window`).toBe(false);
    });

    test('the contents list is open on a wide screen and closed on a narrow one', async ({ page }) => {
      await open(page, appearance, { width: WIDE, height: 900 });
      await expect(page.locator('[data-rail-details]')).toHaveJSProperty('open', true);
      const narrow = await page.context().newPage();
      await installPageLoadCounter(narrow);
      await open(narrow, appearance, { width: 900, height: 900 });
      await expect(narrow.locator('[data-rail-details]')).toHaveJSProperty('open', false);
    });
  });
}
