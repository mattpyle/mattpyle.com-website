import { test, expect, type Page } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const APPEARANCES = ['modern', 'retro'] as const;

test.use({ viewport: { width: 320, height: 720 } });

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

async function open(page: Page, path: string, appearance: (typeof APPEARANCES)[number]): Promise<void> {
  await page.addInitScript(mode => {
    try {
      localStorage.setItem('mattpyle:appearance', mode);
    } catch {
      /* ignore */
    }
  }, appearance);
  await gotoSettled(page, path);
  const html = page.locator('html');
  if (appearance === 'retro') await expect(html).toHaveAttribute('data-appearance', 'retro');
  else await expect(html).not.toHaveAttribute('data-appearance', 'retro');
}

function textPastItsCell(page: Page): Promise<string[]> {
  return page.locator('table.data-table:not(.hour-table)').evaluateAll(tables =>
    tables.flatMap(table => {
      const name = `table.${[...table.classList].filter(c => !c.startsWith('astro-')).join('.')}`;
      const found: string[] = [];
      const room = table.parentElement!.clientWidth;
      const width = table.getBoundingClientRect().width;
      if (width > room + 1) found.push(`${name} is ${Math.round(width)}px wide in ${room}px`);
      for (const cell of table.querySelectorAll('th, td')) {
        const box = cell.getBoundingClientRect();
        if (box.width === 0) continue;
        const texts = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        for (let node = texts.nextNode(); node; node = texts.nextNode()) {
          if (node.parentElement!.closest('.sr-only')) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const right = Math.max(0, ...[...range.getClientRects()].map(rect => rect.right));
          if (right > box.right + 1) {
            found.push(`${name} ${cell.tagName.toLowerCase()} "${node.textContent!.trim()}" ends ${Math.round(right - box.right)}px past its cell`);
          }
        }
      }
      return found;
    }),
  );
}

for (const appearance of APPEARANCES) {
  test(`/scorecard (${appearance}): no cell of a previous run spills at 320px`, async ({ page }) => {
    await open(page, '/scorecard', appearance);
    const cells = page.locator('.run > *');
    expect(await cells.count(), 'no .run cells to measure').toBeGreaterThan(0);
    const spilling = await cells.evaluateAll(all =>
      all.flatMap(cell => {
        const box = cell.getBoundingClientRect();
        const row = cell.parentElement!.getBoundingClientRect();
        const spills = cell.scrollWidth > cell.clientWidth + 1;
        const leaves = box.left < row.left - 1 || box.right > row.right + 1;
        return spills || leaves
          ? [`.${cell.classList[0]} "${cell.textContent!.trim()}" (scrollWidth ${cell.scrollWidth}, clientWidth ${cell.clientWidth})`]
          : [];
      }),
    );
    expect(spilling, 'cells of li.run spill').toEqual([]);
  });

  test(`/activity (${appearance}): at 320px the count tables drop their last column, so no cell text runs into the next`, async ({ page }) => {
    await open(page, '/activity', appearance);
    expect(await page.locator('table.data-table:not(.hour-table)').count(), 'no tables to measure').toBeGreaterThan(0);
    expect(await textPastItsCell(page), 'count-table text leaves its box on /activity').toEqual([]);
  });

  for (const path of ['/', '/scorecard', '/activity', '/steward']) {
    test(`${path} (${appearance}): a section heading wraps its row at 320px rather than breaking a word`, async ({ page }) => {
      await open(page, path, appearance);
      const headings = page.locator('.section-heading h2');
      expect(await headings.count(), `no .section-heading h2 on ${path}`).toBeGreaterThan(0);
      const broken = await headings.evaluateAll(all =>
        all.flatMap(heading => {
          const room = heading.parentElement!.clientWidth;
          const texts = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT);
          const found: string[] = [];
          for (let node = texts.nextNode(); node; node = texts.nextNode()) {
            for (const word of node.textContent!.matchAll(/[^\s-]+-?/g)) {
              const range = document.createRange();
              range.setStart(node, word.index);
              range.setEnd(node, word.index + word[0].length);
              const rects = [...range.getClientRects()];
              const lines = new Set(rects.map(rect => Math.round(rect.top))).size;
              const natural = rects.reduce((sum, rect) => sum + rect.width, 0);
              if (lines > 1 && natural <= room) found.push(`h2#${heading.id} breaks "${word[0]}" over ${lines} lines`);
            }
          }
          return found;
        }),
      );
      expect(broken, `section headings break words on ${path}`).toEqual([]);
    });
  }

  test(`/steward (${appearance}): at 320px the facts table fits its column with nothing to scroll`, async ({ page }) => {
    await open(page, '/steward', appearance);
    const size = await page.locator('table.facts').evaluate(table => ({
      scrollWidth: table.scrollWidth,
      clientWidth: table.clientWidth,
      width: Math.round(table.getBoundingClientRect().width),
      column: table.parentElement!.clientWidth,
    }));
    expect(size.scrollWidth, `table.facts scrolls sideways (clientWidth ${size.clientWidth})`).toBeLessThanOrEqual(size.clientWidth + 1);
    expect(size.width, `table.facts is wider than .logs-main (${size.column}px)`).toBeLessThanOrEqual(size.column + 1);
  });
}

test('/changelog: the heading word stays inside its h1 at 320px, where the desktop size would not fit', async ({ page }) => {
  await open(page, '/changelog', 'modern');
  const edges = await page.locator('.changelog-hero h1').evaluate(h1 => ({
    word: Math.round(h1.querySelector('.rd-fill')!.getBoundingClientRect().right),
    heading: Math.round(h1.getBoundingClientRect().right),
  }));
  expect(edges.word, '.changelog-hero h1 .rd-fill ends past its h1').toBeLessThanOrEqual(edges.heading + 1);
});
