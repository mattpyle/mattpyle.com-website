import { test, expect, type Locator, type Page } from '@playwright/test';
import { FORM, PAGE_TITLE } from '../../src/data/audit-copy.mjs';
import { AGED_ORIGIN } from '../../src/lib/audit-fixture.mjs';
import { FILL_MAX_CHARS } from '../../src/lib/title-fill.mjs';
import { expectNoOverflowPastLayoutWidth } from './helpers/overflow';
import { WRITING_ENTRY } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const APPEARANCES = ['modern', 'retro'] as const;
const LONG_TOKEN = 'x'.repeat(60);
const RERUN_PATH = `/audit/?url=${encodeURIComponent(AGED_ORIGIN)}`;

test.use({ viewport: { width: 320, height: 720 } });

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

async function open(page: Page, path: string, appearance: (typeof APPEARANCES)[number]): Promise<void> {
  await page.addInitScript(mode => {
    try {
      localStorage.setItem('mattpyle:appearance', mode);
    } catch {
    }
  }, appearance);
  await gotoSettled(page, path);
  const html = page.locator('html');
  if (appearance === 'retro') await expect(html).toHaveAttribute('data-appearance', 'retro');
  else await expect(html).not.toHaveAttribute('data-appearance', 'retro');
}

async function openWithSubmitHeld(page: Page, path: string, appearance: (typeof APPEARANCES)[number]): Promise<Locator> {
  await page.route('**/audit/**', route => (route.request().method() === 'POST' ? route.abort() : route.continue()));
  await open(page, path, appearance);
  await page.evaluate(() => window.addEventListener('submit', event => event.preventDefault()));
  const form = page.locator('form[data-audit-form]');
  await expect(form).toHaveCount(1);
  return form;
}

function layoutBoxesWithoutOwnTransform(form: Locator) {
  return form.evaluate(element => {
    const parts: [string, Element | null][] = [
      ['form', element],
      ['button', element.querySelector('[data-audit-submit]')],
      ['field', element.querySelector('input[name="url"]:not([type="hidden"])')],
    ];
    return parts.filter(([, part]) => part).map(([name, part]) => {
      const { x, y, width: w, height: h } = part!.getBoundingClientRect();
      const { e: tx, f: ty } = new DOMMatrix(getComputedStyle(part!).transform);
      return { name, x: x - tx, y: y - ty, w, h, tx, ty };
    });
  });
}

async function shortenAllText(page: Page): Promise<void> {
  await page.locator('main').evaluate(main => {
    const texts = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      if (node.textContent!.trim()) node.textContent = 'a';
    }
  });
}

async function write(target: Locator, text: string): Promise<void> {
  await target.first().evaluate((element, value) => {
    element.textContent = value;
  }, text);
}

async function lengthenTheCurrentNavLinkUntilTheRowWraps(page: Page): Promise<void> {
  const current = page.locator('.nav-narrow .nav-row-link[aria-current]');
  const more = page.locator('.nav-more > summary');
  const rowHasWrapped = async () => (await more.boundingBox())!.y > (await current.boundingBox())!.y;
  for (let length = 1; length <= 30; length += 1) {
    await write(current.locator('.nav-mark'), `/${'n'.repeat(length)}`);
    if (await rowHasWrapped()) return;
  }
  expect(await rowHasWrapped(), 'the header row did not wrap with 30 letters in its current link').toBe(true);
}

const LONG_TEXT_COLUMNS = [
  { path: '/', selector: '.hero-aside-link', name: 'a hero aside link' },
  { path: '/writing', selector: '.list-row-title', name: 'a list title' },
  { path: `/writing/${WRITING_ENTRY}`, selector: '.entry-step-title', name: 'a newer or older title' },
  { path: '/steward', selector: '.section-heading h2', name: 'a section heading' },
  { path: '/steward', selector: 'table.facts td', name: 'a facts cell' },
];

function brokenWords(headings: Locator): Promise<string[]> {
  return headings.evaluateAll(all =>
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
}

function textPastItsCell(page: Page, tables = 'table.data-table:not(.hour-table)'): Promise<string[]> {
  return page.locator(tables).evaluateAll(tables =>
    tables.flatMap(table => {
      const name = `table.${[...table.classList].filter(c => !c.startsWith('astro-')).join('.')}`;
      const found: string[] = [];
      const room = table.parentElement!.clientWidth;
      const width = table.getBoundingClientRect().width;
      if (width > room + 1) found.push(`${name} is ${Math.round(width)}px wide in ${room}px`);
      for (const cell of table.querySelectorAll('th, td')) {
        const box = cell.getBoundingClientRect();
        if (box.width <= 1 && box.height <= 1) continue;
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

function wordsBrokenInCells(cells: Locator): Promise<string[]> {
  return cells.evaluateAll(all =>
    all.flatMap(cell => {
      const texts = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      const found: string[] = [];
      for (let node = texts.nextNode(); node; node = texts.nextNode()) {
        for (const word of node.textContent!.matchAll(/\S+/g)) {
          const range = document.createRange();
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          const lines = new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size;
          if (lines > 1) found.push(`${cell.tagName.toLowerCase()} breaks "${word[0]}" over ${lines} lines`);
        }
      }
      return found;
    }),
  );
}

for (const appearance of APPEARANCES) {
  test(`/webmcp (${appearance}): at 320px no word in a tool's schema table breaks over two lines`, async ({ page }) => {
    await open(page, '/webmcp', appearance);
    const cells = page.locator('table.schema-table :is(th, td)');
    expect(await cells.count(), 'no schema-table cells on /webmcp').toBeGreaterThan(0);
    expect(await wordsBrokenInCells(cells), 'schema-table words break on /webmcp').toEqual([]);
  });

  test(`/webmcp (${appearance}): at 1001px, where the fixed columns are narrowest, every schema-table word stays inside its cell`, async ({ page }) => {
    await page.setViewportSize({ width: 1001, height: 720 });
    await open(page, '/webmcp', appearance);
    expect(await page.locator('table.schema-table').count(), 'no schema tables on /webmcp').toBeGreaterThan(0);
    expect(await textPastItsCell(page, 'table.schema-table'), 'schema-table text leaves its cell on /webmcp').toEqual([]);
  });

  for (const { path, selector, name } of LONG_TEXT_COLUMNS) {
    test(`${path} (${appearance}): at 320px a long token in ${name} does not scroll the page`, async ({ page }) => {
      await open(page, path, appearance);
      await shortenAllText(page);
      await write(page.locator(selector), LONG_TOKEN);
      await expectNoOverflowPastLayoutWidth(page, `a long token in ${selector} on ${path}`);
    });
  }

  test(`/changelog (${appearance}): at 320px each nav label fits the header as its current link`, async ({ page }) => {
    await open(page, '/changelog', appearance);
    const labels = await page.locator('.nav-wide .nav-mark').allTextContents();
    expect(labels.length, 'no nav labels to try').toBeGreaterThan(0);
    for (const label of labels) {
      await write(page.locator('.nav-narrow .nav-row-link[aria-current] .nav-mark'), label);
      await expectNoOverflowPastLayoutWidth(page, `the header with ${label} as its current link`);
    }
  });

  test(`/changelog (${appearance}): at 320px a section name longer than any today does not scroll the header`, async ({ page }) => {
    await open(page, '/changelog', appearance);
    await write(page.locator('.nav-narrow .nav-row-link[aria-current] .nav-mark'), '/instrumentation');
    await expectNoOverflowPastLayoutWidth(page, 'the header with /instrumentation as its current link');
  });

  for (const width of [320, 375, 390, 519, 520]) {
    test(`/scorecard (${appearance}): at ${width}px the header links stay on one row`, async ({ page }) => {
      await page.setViewportSize({ width, height: 720 });
      await open(page, '/scorecard', appearance);
      const tops = await page.locator('.nav-narrow > :visible').evaluateAll(links => links.map(link => Math.round(link.getBoundingClientRect().top)));
      expect(tops.length).toBeGreaterThan(1);
      expect(new Set(tops).size, 'the header wraps to a second row').toBe(1);
    });
  }

  for (const width of [320, 390, 1280]) {
    test(`/activity (${appearance}): at ${width}px the chart dates draw at their CSS size`, async ({ page }) => {
      await page.setViewportSize({ width, height: 720 });
      await open(page, '/activity', appearance);
      const scales = await page.locator('.act-chart-tick:visible').evaluateAll(ticks => ticks.map(tick => (tick as SVGTextElement).getScreenCTM()!.a));
      expect(scales.length).toBeGreaterThan(1);
      for (const scale of scales) expect(scale).toBeCloseTo(1, 2);
    });
  }

  test(`/audit (${appearance}): at 320px the page title in its h1 does not scroll the page`, async ({ page }) => {
    await open(page, '/audit', appearance);
    await shortenAllText(page);
    await write(page.locator('.audit-hero h1 .rd-fill'), PAGE_TITLE);
    await expectNoOverflowPastLayoutWidth(page, `"${PAGE_TITLE}" in the /audit h1`);
  });

  for (const width of [320, 390, 1280]) {
    for (const path of ['/audit/', RERUN_PATH]) {
      test(`${path} (${appearance}): at ${width}px the audit form, its button and its field keep their boxes when the running status appears`, async ({ page }) => {
        await page.setViewportSize({ width, height: 720 });
        const form = await openWithSubmitHeld(page, path, appearance);
        const field = form.locator('input[name="url"]:not([type="hidden"])');
        if (await field.count()) await field.fill('example.com');
        const idle = await layoutBoxesWithoutOwnTransform(form);
        await form.locator('[data-audit-submit]').click();
        await expect(form.locator('[data-audit-status]')).toHaveText(FORM.runningStatus);
        const running = await layoutBoxesWithoutOwnTransform(form);
        expect(running.map(box => box.name)).toEqual(idle.map(box => box.name));
        const moved = idle.flatMap((before, index) => (['x', 'y', 'w', 'h'] as const)
          .filter(key => Math.abs(running[index][key] - before[key]) > 0.5)
          .map(key => `${before.name} ${key} ${before[key].toFixed(1)} to ${running[index][key].toFixed(1)}`));
        expect(moved, 'the running status moves the form the visitor just clicked').toEqual([]);
        const pressed = running.find(box => box.name === 'button')!;
        if (appearance === 'retro') expect([pressed.tx, pressed.ty], 'the retro running button lost its pressed look, so the subtraction hides nothing').toEqual([1, 1]);
        else expect([pressed.tx, pressed.ty]).toEqual([0, 0]);
      });
    }
  }

  for (const width of [320, 390]) {
    test(`${RERUN_PATH} (${appearance}): at ${width}px the running status runs past the rerun form only into empty room`, async ({ page }) => {
      await page.setViewportSize({ width, height: 720 });
      const form = await openWithSubmitHeld(page, RERUN_PATH, appearance);
      await form.locator('[data-audit-submit]').click();
      await expect(form.locator('[data-audit-status]')).toHaveText(FORM.runningStatus);
      const clashes = await form.evaluate(element => {
        const line = element.closest('.run-line')!;
        const range = document.createRange();
        range.selectNodeContents(element.querySelector('[data-audit-status]')!);
        const text = range.getBoundingClientRect();
        const found: string[] = [];
        if (text.right > line.getBoundingClientRect().right + 0.5) found.push(`the status ends ${(text.right - line.getBoundingClientRect().right).toFixed(1)}px past .run-line`);
        for (const sibling of [...line.children].filter(child => child !== element)) {
          const box = sibling.getBoundingClientRect();
          const meets = text.left < box.right && text.right > box.left && text.top < box.bottom && text.bottom > box.top;
          if (meets) found.push(`the status meets .${[...sibling.classList].filter(name => !name.startsWith('astro-')).join('.')}`);
        }
        return found;
      });
      expect(clashes, 'the one-line status overflows its form into something').toEqual([]);
      await expectNoOverflowPastLayoutWidth(page, 'the running status on the rerun form');
    });
  }

  test(`/writing (${appearance}): at 320px a long token in a list title wraps inside the title box`, async ({ page }) => {
    await open(page, '/writing', appearance);
    await shortenAllText(page);
    const title = page.locator('.list-row-title').first();
    await write(title, LONG_TOKEN);
    const edges = await title.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return { text: range.getBoundingClientRect().right, box: element.getBoundingClientRect().right };
    });
    expect(edges.text, '.list-row-title text ends past its box').toBeLessThanOrEqual(edges.box + 1);
  });

  for (const width of [320, 390]) {
    test(`/activity (${appearance}): at ${width}px the redesigned layout keeps surface cells inside their boxes with no overflow`, async ({ page }) => {
      await page.setViewportSize({ width, height: 720 });
      await open(page, '/activity', appearance);
      await expectNoOverflowPastLayoutWidth(page, '/activity layout');
      expect(await page.locator('.act-surface-table tbody tr').count(), 'no surface rows to measure').toBeGreaterThan(0);
      expect(await textPastItsCell(page, '.act-surface-table'), 'surface-table text leaves its box on /activity').toEqual([]);
      expect(await textPastItsCell(page, '.act-clients-table'), 'clients-table text leaves its box on /activity').toEqual([]);
      const chartBox = await page.locator('#act-chart-svg').boundingBox();
      expect(chartBox && chartBox.width > 0 && chartBox.height > 0, 'the SVG chart has no box').toBe(true);
      await expect(page.locator('#act-bar-readout')).toBeVisible();
    });
  }

  test(`/activity (${appearance}): at 390px every table row has one cell per column header`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 720 });
    await open(page, '/activity', appearance);
    const tables = await page.locator('main').getByRole('table').all();
    expect(tables.length, 'no tables to measure').toBeGreaterThan(0);
    const uneven: string[] = [];
    for (const table of tables) {
      const headers = await table.getByRole('columnheader').count();
      const name = await table.evaluate(element => `table.${[...element.classList].filter(c => !c.startsWith('astro-')).join('.')}`);
      for (const row of await table.getByRole('row').all()) {
        const cells = (await row.getByRole('columnheader').count()) + (await row.getByRole('cell').count());
        if (cells !== headers) uneven.push(`${name}: a row of ${cells} cells under ${headers} column headers`);
      }
    }
    expect(uneven, 'a responsive rule restructured cells, so a screen reader pairs cells with the wrong header').toEqual([]);
  });

  test(`/activity (${appearance}): at 390px the chart exposes its buckets as an accessible table inside its disclosure`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 720 });
    await open(page, '/activity', appearance);
    await expect(page.locator('#act-chart-svg')).toHaveAttribute('role', 'group');
    const rowCount = await page.locator('.act-chart-table tbody tr').count();
    expect(rowCount).toBeGreaterThanOrEqual(7);
    expect(rowCount).toBeLessThanOrEqual(8);
  });

  test(`/activity (${appearance}): at 390px ISO dates stay on one line, failed Count fits, and flow SVG keeps 1:1 width`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 720 });
    await open(page, '/activity', appearance);
    const wrappedDates = await page.locator('.act-iso-date').evaluateAll((cells) =>
      cells.flatMap((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
        return lines > 1 ? [`"${cell.textContent?.trim()}" wrapped onto ${lines} lines`] : [];
      })
    );
    expect(wrappedDates, 'ISO dates must not wrap mid-date').toEqual([]);
    for (const sel of ['#act-top-clients-table', '#act-failed-table']) {
      const fits = await page.locator(sel).evaluate((table) => {
        const box = table.parentElement!.getBoundingClientRect();
        const lastHead = table.querySelector('th:last-child')!.getBoundingClientRect();
        return { right: Math.round(lastHead.right), containerRight: Math.round(box.right) };
      });
      expect(fits.right, `${sel} Count column must fit without clipping`).toBeLessThanOrEqual(fits.containerRight + 2);
    }
    const flowWidth = await page.locator('#act-flow-svg').evaluate((el) => el.getBoundingClientRect().width);
    expect(flowWidth, 'flow SVG must stay >= 910px so 15px text is not scaled down').toBeGreaterThanOrEqual(909);
  });

  test(`/activity (${appearance}): the client and failed-header tables show every number between tablet and desktop width`, async ({ page }) => {
    await open(page, '/activity', appearance);
    await page.locator('#act-top-clients-table tbody tr:first-child td:first-child strong').evaluate((host) => {
      host.textContent = 'exauser.crawler.exa.ai';
    });
    const clipped: string[] = [];
    for (const width of [768, 901, 1000, 1024, 1100, 1101, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      for (const id of ['act-top-clients-table', 'act-failed-table']) {
        const hidden = await page.locator(`#${id}`).evaluate((table) => {
          const box = table.closest('.panel-card')!;
          const inner = box.getBoundingClientRect().right - parseFloat(getComputedStyle(box).paddingRight);
          return Math.round(table.getBoundingClientRect().right - inner);
        });
        if (hidden > 1) clipped.push(`#${id} at ${width}px runs ${hidden}px past its panel`);
      }
    }
    expect(clipped, 'a cut-off Count reads as a smaller number').toEqual([]);
  });

  test(`/activity (${appearance}): initial SSR render matches client re-render of 7d`, async ({ page }) => {
    await open(page, '/activity', appearance);
    const snapshot = () =>
      page.evaluate(() => ({
        requests: document.getElementById('act-kpi-requests-value')?.textContent?.trim(),
        requestsSub: document.getElementById('act-kpi-requests-sub')?.textContent?.trim(),
        signed: document.getElementById('act-kpi-signed-value')?.textContent?.trim(),
        markdown: document.getElementById('act-kpi-markdown-value')?.textContent?.trim(),
        rpc: document.getElementById('act-kpi-rpc-value')?.textContent?.trim(),
        stewardBtn: document.getElementById('act-btn-steward')?.textContent?.trim(),
        readout: document.getElementById('act-bar-readout')?.textContent?.trim(),
        peak: document.getElementById('act-bar-peak')?.textContent?.trim(),
        chartRows: document.querySelectorAll('#act-chart-tbody tr').length,
        surfaceRows: document.querySelectorAll('#act-surface-tbody tr').length,
        clientRows: [...document.querySelectorAll('#act-top-clients-tbody tr')].map((r) => r.textContent?.trim()),
        unnamedClients: document.getElementById('act-clients-unnamed')?.textContent?.trim(),
        failedRows: [...document.querySelectorAll('#act-failed-tbody tr')].map((r) => r.textContent?.trim()),
        flowNodes: [...document.querySelectorAll('#act-flow-svg .act-flow-node')].map((g) => g.textContent?.trim()),
        mcpMethods: document.getElementById('act-mcp-methods')?.textContent?.trim(),
        mcpClients: document.getElementById('act-mcp-clients')?.textContent?.trim(),
        a2aMethods: document.getElementById('act-a2a-methods')?.textContent?.trim(),
        a2aSkills: document.getElementById('act-a2a-skills')?.textContent?.trim(),
        hoursSummary: document.querySelector('#act-disc-hours .disclosure-summary')?.textContent?.trim(),
      }));
    const ssr = await snapshot();
    await page.locator('[data-win="24h"]').click();
    await page.locator('[data-win="7d"]').click();
    const client = await snapshot();
    expect(client).toEqual(ssr);
  });

  test(`/activity (${appearance}): interactive clicks keep SVG fills, sparklines, and surface button styles`, async ({ page }) => {
    await open(page, '/activity', appearance);
    const defaultReadout = await page.locator('#act-bar-readout').textContent();
    await page.locator('.act-bar-hit').first().hover();
    const hoveredReadout = await page.locator('#act-bar-readout').textContent();
    expect(hoveredReadout).not.toBe(defaultReadout);
    expect(await page.locator('.act-bar-guide.is-hovered').count(), 'hovering a bar hit must highlight its guide').toBe(1);
    expect(await page.locator('.act-bar.is-hover-dimmed').count(), 'column hover must not dim sibling bars').toBe(0);
    await expect(page.locator('#act-chart-tip')).not.toHaveClass(/is-open/);
    await page.locator('#act-bar-readout').hover();
    expect(await page.locator('#act-bar-readout').textContent(), 'mouseleave must restore bar readout').toBe(defaultReadout);
    expect(await page.locator('.act-bar-guide.is-hovered').count(), 'mouseleave must clear hovered bar guide').toBe(0);

    const lastHit = page.locator('.act-bar-hit').last();
    await lastHit.focus();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Enter');
    const selectedPressed = await page.locator('.act-bar-hit[aria-pressed="true"]').count();
    expect(selectedPressed, 'Enter on chart bar hit must toggle aria-pressed').toBe(1);
    const firstSurfRow = page.locator('.act-surface-table tbody tr[data-surf-row]').first();
    const surfId = await firstSurfRow.getAttribute('data-surf-row');
    await firstSurfRow.locator('td').nth(1).click();
    const surfFocusKept = await page.evaluate((id) => document.activeElement?.getAttribute('data-surf') === id, surfId);
    expect(surfFocusKept, 'clicking anywhere on a surface row must expand it and preserve keyboard focus').toBe(true);
    const defaultFlowMsg = await page.locator('#act-flow-msg').textContent();
    const firstFlowNode = page.locator('.act-flow-node-bg').first();
    await firstFlowNode.hover();
    expect(await page.locator('.act-flow-link.is-preview-active').count(), 'hovering a flow node must preview connected paths').toBeGreaterThan(0);
    await page.locator('#act-flow-msg').hover();
    expect(await page.locator('.act-flow-link.is-preview-active').count(), 'leaving the flow SVG must clear preview paths').toBe(0);
    expect(await page.locator('#act-flow-msg').textContent(), 'leaving the flow SVG must restore flow message').toBe(defaultFlowMsg);
    await firstFlowNode.focus();
    await page.keyboard.press('Enter');
    await expect(firstFlowNode).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Enter');
    await expect(firstFlowNode).toHaveAttribute('aria-pressed', 'false');
    await firstFlowNode.click();

    const styles = await page.evaluate(() => {
      const bar = document.querySelector('.act-bar--disc');
      const link = document.querySelector('.act-flow-link');
      const spark = document.querySelector('.act-spark-line');
      const surf = document.querySelector('.act-surf-btn');
      const detailTd = document.querySelector('.act-detail-row > td');
      const detailCopy = document.querySelector('.act-detail-row .detail-copy');
      return {
        barFill: bar ? getComputedStyle(bar).fill : null,
        linkFill: link ? getComputedStyle(link).fill : null,
        sparkFill: spark ? getComputedStyle(spark).fill : null,
        surfBg: surf ? getComputedStyle(surf).backgroundColor : null,
        surfBorder: surf ? getComputedStyle(surf).borderTopWidth : null,
        detailTdBg: detailTd ? getComputedStyle(detailTd).backgroundColor : null,
        detailBorderLeft: detailCopy ? getComputedStyle(detailCopy).borderLeftWidth : null,
        detailPaddingLeft: detailCopy ? getComputedStyle(detailCopy).paddingLeft : null,
        detailPathCount: document.querySelectorAll('.act-detail-paths li').length,
        detailText: detailCopy ? detailCopy.textContent ?? '' : '',
      };
    });
    expect(styles.barFill).not.toBe('rgb(0, 0, 0)');
    expect(styles.linkFill).toBe('none');
    expect(styles.sparkFill).toBe('none');
    expect(styles.surfBg).toBe('rgba(0, 0, 0, 0)');
    expect(styles.surfBorder).toBe('0px');
    expect(styles.detailTdBg).toBe('rgba(0, 0, 0, 0)');
    expect(styles.detailBorderLeft).toBe('3px');
    expect(styles.detailPaddingLeft).toBe('14px');
    expect(styles.detailPathCount).toBeGreaterThan(0);
    expect(styles.detailText).not.toContain('No prior');
    expect(styles.detailText).not.toContain('Share change:');

    expect(await page.locator('#act-steward-note').count(), 'stale #act-steward-note should be removed').toBe(0);
    await page.locator('#act-flow-reset').click();
    const focusAfterReset = await page.evaluate(() => Boolean(document.getElementById('act-flow-svg')?.contains(document.activeElement)));
    expect(focusAfterReset, 'clicking #act-flow-reset must move focus into the flow diagram').toBe(true);

    await page.locator('#act-btn-steward').click();
    const repeatedHourClients = await page.locator('#act-hour-list .act-bucket-sub').evaluateAll((els) =>
      els.flatMap((el) => {
        const names = (el.textContent ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        return new Set(names).size < names.length ? [names.join(', ')] : [];
      })
    );
    expect(repeatedHourClients, 'Recent hours must list each client name once per hour').toEqual([]);
    await page.locator('#act-btn-steward').click();

    const mcpClientsText = await page.locator('#act-mcp-clients').textContent();
    expect(mcpClientsText ?? '').not.toContain('(202');

    const failWhy = page.locator('#act-failed-panel .act-fail-why');
    await expect(failWhy).toBeVisible();
    await expect(page.locator('#act-failed-table thead th').first()).toHaveText('Host and header form');
    await failWhy.locator('summary').click();
    await expect(failWhy.locator('.act-fail-explain')).toBeVisible();
    await expect(failWhy.locator('.act-fail-explain')).toContainText('bare URL string');
    await expect(failWhy.locator('.act-fail-explain')).toContainText('dictionary URL');

    await page.locator('[data-win="30d"]').click();
    const collapsedCount = await page.locator('#act-top-clients-tbody tr:visible').count();
    expect(collapsedCount).toBe(5);
    const firstColBefore = await page.locator('#act-top-clients-table th:first-child').boundingBox();
    const moreBtn = page.locator('#act-clients-more-btn');
    await expect(moreBtn).toBeVisible();
    await expect(moreBtn).toHaveAttribute('aria-expanded', 'false');
    await moreBtn.click();
    await expect(moreBtn).toHaveAttribute('aria-expanded', 'true');
    const firstColAfter = await page.locator('#act-top-clients-table th:first-child').boundingBox();
    expect(firstColBefore && firstColAfter).toBeTruthy();
    expect(Math.abs(firstColAfter!.width - firstColBefore!.width), 'Top clients column 1 width must not shift on expand').toBeLessThanOrEqual(0.5);
    const expandedCount = await page.locator('#act-top-clients-tbody tr:visible').count();
    expect(expandedCount).toBeGreaterThan(5);
    const clientNames = await page.locator('#act-top-clients-tbody td:first-child').allTextContents();
    expect(new Set(clientNames).size, 'expanding Top clients must not duplicate rows').toBe(clientNames.length);
    for (const unnamed of ['other-bot', 'other', 'none']) {
      expect(clientNames, `Top clients must exclude unnamed catch-all ${unnamed}`).not.toContain(unnamed);
    }
    await expect(page.locator('#act-clients-unnamed')).toContainText('unnamed requests');
    await moreBtn.click();
    await expect(moreBtn).toHaveAttribute('aria-expanded', 'false');
    expect(await page.locator('#act-top-clients-tbody tr:visible').count()).toBe(5);
    const btnBoxAfterCollapse = await moreBtn.boundingBox();
    const vh = await page.evaluate(() => window.innerHeight);
    expect(btnBoxAfterCollapse && btnBoxAfterCollapse.y >= 0 && btnBoxAfterCollapse.y < vh, 'collapse button must remain visible in viewport').toBe(true);
  });

  test(`/activity (${appearance}): desktop chart tooltip, series key, and chip cross-highlight work cleanly`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page, '/activity', appearance);
    await expect(page.locator('.act-series-desk [data-series]')).toHaveCount(4);
    await expect(page.locator('.act-series-key dt')).toHaveCount(4);

    const lastHit = page.locator('.act-bar-hit').last();
    await lastHit.hover();
    const tip = page.locator('#act-chart-tip');
    await expect(tip).toHaveClass(/is-open/);
    expect((await tip.textContent()) ?? '').toContain('req');
    expect(await page.locator('.act-bar.is-hover-dimmed').count()).toBe(0);
    await page.locator('#act-bar-readout').hover();
    await expect(tip).not.toHaveClass(/is-open/);

    await page.locator('.act-series-desk [data-series="disc"]').hover();
    const dimmedOtherSeries = await page.locator('.act-bar.is-series-dimmed').count();
    expect(dimmedOtherSeries, 'hovering a series chip must dim other series bars').toBeGreaterThan(0);
    await page.locator('#act-bar-readout').hover();
    expect(await page.locator('.act-bar.is-series-dimmed').count(), 'leaving a series chip must clear dimming').toBe(0);
  });

  for (const path of ['/', '/scorecard', '/activity', '/steward']) {
    test(`${path} (${appearance}): a section heading wraps its row at 320px rather than breaking a word`, async ({ page }) => {
      await open(page, path, appearance);
      const headings = page.locator('.section-heading h2');
      expect(await headings.count(), `no .section-heading h2 on ${path}`).toBeGreaterThan(0);
      const broken = await brokenWords(headings);
      expect(broken, `section headings break words on ${path}`).toEqual([]);
    });
  }

  test(`/ (${appearance}): at 320px a long section heading moves its link to a new line, not half its word`, async ({ page }) => {
    await open(page, '/', appearance);
    await shortenAllText(page);
    const heading = page.locator('.section-heading:has(.section-heading-link)').first();
    await write(heading.locator('h2'), 'Instrumentation');
    await write(heading.locator('.section-heading-link'), 'all agent traffic →');
    expect(await brokenWords(heading.locator('h2')), 'the supplied heading word is split').toEqual([]);
  });

  test(`/writing/${WRITING_ENTRY} (${appearance}): at 320px a title fill of FILL_MAX_CHARS letters stays inside the title`, async ({ page }) => {
    await open(page, `/writing/${WRITING_ENTRY}`, appearance);
    const title = page.locator('.entry-header-title');
    await write(title.locator('.rd-fill'), 'o'.repeat(FILL_MAX_CHARS));
    const edges = await title.evaluate(heading => ({
      fill: heading.querySelector('.rd-fill')!.getBoundingClientRect().right,
      title: heading.getBoundingClientRect().right,
    }));
    expect(edges.fill, `a ${FILL_MAX_CHARS}-letter fill ends past the title at its 320px font size`).toBeLessThanOrEqual(edges.title + 1);
  });

  test(`/writing/${WRITING_ENTRY} (${appearance}): at 320px a title fill of FILL_MAX_CHARS letters stays inside the title in the generic sans-serif face, which a visitor without the named font gets`, async ({ page }) => {
    await open(page, `/writing/${WRITING_ENTRY}`, appearance);
    await page.evaluate(() => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync('.entry-header-title { font-family: sans-serif !important; }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    });
    const title = page.locator('.entry-header-title');
    await expect(title).toHaveCSS('font-family', 'sans-serif');
    await write(title.locator('.rd-fill'), 'o'.repeat(FILL_MAX_CHARS));
    const edges = await title.evaluate(heading => ({
      fill: heading.querySelector('.rd-fill')!.getBoundingClientRect().right,
      title: heading.getBoundingClientRect().right,
    }));
    expect(edges.fill, `a ${FILL_MAX_CHARS}-letter fill in the fallback face ends past the title at its 320px font size`).toBeLessThanOrEqual(edges.title + 1);
  });

  test(`/writing/${WRITING_ENTRY} (${appearance}): at 320px a long token in prose code does not scroll the page`, async ({ page }) => {
    await open(page, `/writing/${WRITING_ENTRY}`, appearance);
    await shortenAllText(page);
    await page.locator('.prose p').first().evaluate((paragraph, token) => {
      const code = document.createElement('code');
      code.textContent = token;
      paragraph.append(code);
    }, LONG_TOKEN);
    await expectNoOverflowPastLayoutWidth(page, 'a long token in .prose code');
  });

  test(`/ (${appearance}): at 320px a long gate name wraps inside the scorecard panel`, async ({ page }) => {
    await open(page, '/', appearance);
    await shortenAllText(page);
    await write(page.locator('.gate-name'), 'accessibility and agent readiness conformance');
    await expectNoOverflowPastLayoutWidth(page, 'a long .gate-name');
  });

  test(`/steward (${appearance}): at 320px the facts table fits its column with nothing to scroll`, async ({ page }) => {
    await open(page, '/steward', appearance);
    await shortenAllText(page);
    await write(page.locator('table.facts code'), LONG_TOKEN);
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
  await shortenAllText(page);
  await write(page.locator('.changelog-hero h1 .rd-fill'), 'Changelog');
  const edges = await page.locator('.changelog-hero h1').evaluate(h1 => ({
    word: Math.round(h1.querySelector('.rd-fill')!.getBoundingClientRect().right),
    heading: Math.round(h1.getBoundingClientRect().right),
  }));
  expect(edges.word, '.changelog-hero h1 .rd-fill ends past its h1').toBeLessThanOrEqual(edges.heading + 1);
});

test('/changelog (retro): at 320px a current link too long for one row wraps the header and does not scroll the page', async ({ page }) => {
  await open(page, '/changelog', 'retro');
  await lengthenTheCurrentNavLinkUntilTheRowWraps(page);
  await expectNoOverflowPastLayoutWidth(page, 'the wrapped header');
});

test(`/writing/${WRITING_ENTRY} (retro): at 320px an anchor jump lands below a header that has wrapped`, async ({ page }) => {
  await open(page, `/writing/${WRITING_ENTRY}`, 'retro');
  await lengthenTheCurrentNavLinkUntilTheRowWraps(page);
  const target = page.locator('.prose h2[id]').first();
  await target.evaluate(heading => {
    location.hash = heading.id;
  });
  await expect.poll(() => page.evaluate(() => window.scrollY), { message: 'the page did not jump' }).toBeGreaterThan(0);
  const header = (await page.locator('header[data-module="site-header"]').boundingBox())!;
  const heading = (await target.boundingBox())!;
  expect(heading.y, 'the anchor target sits under the header').toBeGreaterThanOrEqual(header.y + header.height);
});
