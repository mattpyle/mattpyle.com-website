import { test, expect, type Page } from '@playwright/test';
import { WEB_RING } from '../../src/lib/web-ring.mjs';
import { installPageLoadCounter, gotoSettled, readPageLoads, waitForSoftNav } from './helpers/settle';

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

async function gotoRetroHome(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('mattpyle:appearance', 'retro');
    } catch {
    }
  });
  await gotoSettled(page, '/');
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'retro');
}

test('the furniture is displayed in retro and hidden in modern', async ({ page }) => {
  const panels = ['[data-module="guestbook"]', '[data-module="webmaster-note"]', '[data-module="web-ring"]'];

  await gotoRetroHome(page);
  for (const selector of panels) {
    await expect(page.locator(selector), `${selector} should be visible in retro`).toBeVisible();
  }

  await page.addInitScript(() => {
    try {
      localStorage.setItem('mattpyle:appearance', 'modern');
    } catch {
    }
  });
  await gotoSettled(page, '/');
  await expect(page.locator('html')).not.toHaveAttribute('data-appearance', 'retro');
  for (const selector of panels) {
    await expect(page.locator(selector), `${selector} should exist in modern`).toHaveCount(1);
    await expect(page.locator(selector), `${selector} should be hidden in modern`).toBeHidden();
  }
});

test('the guest book reads with JavaScript off, and its controls ship disabled', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto('/');
  await page.evaluate(() => document.documentElement.setAttribute('data-appearance', 'retro'));

  await expect(page.locator('[data-module="guestbook"] .gb-entry')).toHaveCount(5);
  await expect(page.locator('[data-module="guestbook"] .gb-badge')).toHaveCount(2);
  await expect(page.locator('[data-gb-submit]')).toBeDisabled();
  await expect(page.locator('[data-wm-submit]')).toBeDisabled();
  await expect(page.locator('[data-ring-next]')).toBeDisabled();
  await expect(page.locator('[data-gb-nojs]')).toBeVisible();

  await context.close();
});

test('the script enables every control it disabled', async ({ page }) => {
  await gotoRetroHome(page);

  for (const selector of ['[data-gb-name]', '[data-gb-message]', '[data-gb-submit]', '[data-wm-input]', '[data-wm-submit]', '[data-ring-prev]', '[data-ring-random]', '[data-ring-next]']) {
    await expect(page.locator(selector), `${selector} should be enabled after hydration`).toBeEnabled();
  }
});

test('a rejected signature names the problem, marks the field, and takes focus there', async ({ page }) => {
  await gotoRetroHome(page);

  await page.locator('[data-gb-message]').fill('A message with no signature.');
  await page.locator('[data-gb-submit]').click();

  const name = page.locator('[data-gb-name]');
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(name).toBeFocused();

  const error = page.locator('[data-gb-name-error]');
  await expect(error).toBeVisible();
  await expect(error).toContainText('ERROR');
  await expect(name).toHaveAttribute('aria-describedby', /gb-name-error/);

  await expect(page.locator('[data-module="guestbook"] .gb-entry')).toHaveCount(5);
});

test('a signature prepends the entry, badges it as just added, and states where it went', async ({ page }) => {
  await gotoRetroHome(page);

  await page.locator('[data-gb-name]').fill('A keyboard');
  await page.locator('[data-gb-message]').fill('Signed from the a11y suite.');
  await page.locator('[data-gb-submit]').click();

  const entries = page.locator('[data-module="guestbook"] .gb-entry');
  await expect(entries).toHaveCount(6);
  await expect(entries.first()).toContainText('A keyboard');
  await expect(entries.first()).toContainText('#006');
  await expect(entries.first().locator('.gb-badge--new')).toHaveText('[JUST ADDED]');

  await expect(entries.first().locator('.gb-badge').filter({ hasText: 'SIGNED BY AGENT' })).toHaveCount(0);

  const confirm = page.locator('[data-gb-confirm]');
  await expect(confirm).toContainText('#006');
  await expect(confirm).toContainText('this browser only');
  await expect(confirm).toHaveAttribute('aria-live', 'polite');
});

test('at 390px a signature lands below the form, so the form does not move under the pointer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoRetroHome(page);

  const form = page.locator('[data-gb-form]');
  const offsetOf = () => form.evaluate(el => el.getBoundingClientRect().top + window.scrollY);
  const before = await offsetOf();

  await page.locator('[data-gb-name]').fill('A keyboard');
  await page.locator('[data-gb-message]').fill('Signed from the a11y suite, with a message long enough to wrap onto more than one line.');
  await page.locator('[data-gb-submit]').click();
  await expect(page.locator('[data-module="guestbook"] .gb-entry')).toHaveCount(6);

  expect(await offsetOf(), 'the new entry was prepended above the form and pushed it down').toBe(before);
});

for (const width of [390, 1280]) {
  test(`at ${width}px an idle confirmation takes no space, and a signature shows it`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await gotoRetroHome(page);

    const confirm = page.locator('[data-gb-confirm]');
    const gapBelowActions = () =>
      page.locator('[data-gb-form]').evaluate(form => {
        const actions = form.querySelector('.gb-actions')!;
        return form.getBoundingClientRect().bottom - actions.getBoundingClientRect().bottom;
      });

    expect(await confirm.boundingBox(), 'the idle confirmation has a box').toBeNull();
    expect(await gapBelowActions(), 'the idle form runs past its actions').toBe(0);

    await page.locator('[data-gb-name]').fill('A keyboard');
    await page.locator('[data-gb-message]').fill('Signed from the a11y suite.');
    await page.locator('[data-gb-submit]').click();

    await expect(confirm).toBeVisible();
    expect(await gapBelowActions()).toBeGreaterThan(0);
  });
}

test('a message set past maxlength by a script is refused, not cut to fit', async ({ page }) => {
  await gotoRetroHome(page);

  const message = page.locator('[data-gb-message]');
  await page.locator('[data-gb-name]').fill('An agent filling the form');
  await message.evaluate((el: HTMLTextAreaElement) => {
    el.value = 'x'.repeat(Number(el.maxLength) + 20);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.locator('[data-gb-submit]').click();

  await expect(page.locator('[data-gb-message-error]')).toContainText('20 characters over');
  await expect(message).toHaveAttribute('aria-invalid', 'true');
  await expect(message).toBeFocused();
  await expect(
    page.locator('[data-module="guestbook"] .gb-entry'),
    'the over-length message was cut and signed instead of refused',
  ).toHaveCount(5);
});

test('a stored agent entry renders with the provenance badge and the tool name', async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('mattpyle:appearance', 'retro');
      localStorage.setItem(
        'mattpyle:guestbook',
        JSON.stringify([
          {
            number: 6,
            name: 'a test agent',
            message: 'Written through the tool.',
            date: '02 AUG 2026',
            iso: '2026-08-02',
            source: 'agent',
          },
        ]),
      );
    } catch {
    }
  });
  await gotoSettled(page, '/');
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'retro');

  const first = page.locator('[data-module="guestbook"] .gb-entry').first();
  await expect(first).toContainText('a test agent');
  await expect(first.locator('.gb-badge').first()).toHaveText('[SIGNED BY AGENT]');
  await expect(first.locator('.gb-via')).toContainText('sign_guestbook');

  await expect(first.locator('.gb-badge--new')).toHaveCount(0);

  const stored = first.locator('.gb-entry-meta');
  const seed = page.locator('[data-module="guestbook"] .gb-entry').nth(1).locator('.gb-entry-meta');
  for (const property of ['display', 'columnGap', 'justifyContent']) {
    const built = await stored.evaluate((el, p) => getComputedStyle(el)[p as any], property);
    const rendered = await seed.evaluate((el, p) => getComputedStyle(el)[p as any], property);
    expect(built, `${property} on a script-built entry`).toBe(rendered);
    expect(built).not.toBe('');
  }
  await expect(stored).toHaveCSS('display', 'flex');
});

test('filing a webmaster note replaces the form with the confirmation and the real link', async ({ page }) => {
  await gotoRetroHome(page);

  await page.locator('[data-wm-input]').fill('Your site is loud. I mean that kindly.');
  await page.locator('[data-wm-submit]').click();

  const filed = page.locator('[data-wm-filed]');
  await expect(filed).toBeVisible();
  await expect(filed).toContainText('never left your browser');
  await expect(page.locator('[data-wm-form]')).toBeHidden();

  await expect(filed.locator('a')).toHaveAttribute('href', /linkedin\.com/);

  await expect(page.locator('[data-wm-filed-copy]')).toBeFocused();
  expect(await page.locator('[data-wm-announce]').textContent()).toBe('');
  await expect(
    page.locator('[data-module="webmaster-note"]').getByText('drawer 1 of', { exact: false }),
  ).toHaveCount(1);
  await page.keyboard.press('Tab');
  await expect(filed.locator('a')).toBeFocused();
});

test('an empty webmaster note keeps focus on the textarea and announces nothing', async ({ page }) => {
  await gotoRetroHome(page);

  await page.locator('[data-wm-submit]').click();

  await expect(page.locator('[data-wm-input]')).toBeFocused();
  await expect(page.locator('[data-wm-error]')).toBeVisible();
  await expect(page.locator('[data-wm-announce]')).toHaveText('');
});

type PlacedBox = { name: string; x: number; y: number; w: number; h: number };

async function webmasterLayout(page: Page): Promise<{ boxes: PlacedBox[]; spare: number }> {
  return page.evaluate(() => {
    const place = (name: string, selector: string) => {
      const { x, y, width: w, height: h } = document.querySelector(selector)!.getBoundingClientRect();
      return { name, x: x + scrollX, y: y + scrollY, w, h };
    };
    const filed = document.querySelector('[data-wm-filed]')!;
    const card = filed.getBoundingClientRect();
    const lastLine = filed.querySelector('.wm-linkedin')!.getBoundingClientRect();
    const style = getComputedStyle(filed);
    const needed = lastLine.bottom + parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth) - card.top;
    return {
      boxes: [
        place('panel', '[data-module="webmaster-note"]'),
        place('.wm-body', '[data-module="webmaster-note"] .wm-body'),
        place('web ring', '[data-module="web-ring"]'),
      ],
      spare: card.height - needed,
    };
  });
}

function boxesThatMoved(idle: PlacedBox[], filed: PlacedBox[]): string[] {
  return idle.flatMap((before, index) => (['x', 'y', 'w', 'h'] as const)
    .filter(key => Math.abs(filed[index][key] - before[key]) > 0.5)
    .map(key => `${before.name} ${key} ${before[key].toFixed(1)} to ${filed[index][key].toFixed(1)}`));
}

async function filedTextCutOff(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const card = document.querySelector('[data-wm-filed]')!.getBoundingClientRect();
    return ['[data-wm-filed-copy]', '.wm-linkedin'].flatMap(selector => {
      const element = document.querySelector<HTMLElement>(`[data-wm-filed] ${selector}`)!;
      const range = document.createRange();
      range.selectNodeContents(element);
      const text = range.getBoundingClientRect();
      const found: string[] = [];
      if (element.scrollHeight > element.clientHeight + 0.5 || element.scrollWidth > element.clientWidth + 0.5) found.push(`${selector} hides part of its text`);
      if (getComputedStyle(element).textOverflow === 'ellipsis') found.push(`${selector} ends in an ellipsis`);
      if (text.top < card.top - 0.5 || text.bottom > card.bottom + 0.5 || text.left < card.left - 0.5 || text.right > card.right + 0.5) found.push(`${selector} runs outside the filed card`);
      return found;
    });
  });
}

async function fileWebmasterNote(page: Page): Promise<void> {
  await page.locator('[data-wm-input]').fill('Your site is loud. I mean that kindly.');
  await page.locator('[data-wm-submit]').click();
  await expect(page.locator('[data-wm-filed]')).toBeVisible();
  await expect(page.locator('[data-wm-form]')).toBeHidden();
}

for (const width of [320, 390, 1280]) {
  test(`at ${width}px filing note 10000 keeps the webmaster panel and the web ring where they were, with the text in full`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript(() => {
      const notes = Array.from({ length: 9999 }, () => ({ message: 'x', iso: '2026-12-10' }));
      localStorage.setItem('mattpyle:webmaster-notes', JSON.stringify(notes));
    });
    await gotoRetroHome(page);

    const idle = await webmasterLayout(page);
    expect(idle.spare, 'the hidden filed card needs more room than the idle form, so the idle panel grew to hold it').toBeGreaterThan(1);

    await fileWebmasterNote(page);
    await expect(page.locator('[data-wm-filed-copy]')).toHaveText('Filed in drawer 10000 of 10000. It never left your browser.');

    const filed = await webmasterLayout(page);
    expect(boxesThatMoved(idle.boxes, filed.boxes), 'filing the note moved the panel or the web ring').toEqual([]);
    expect(await filedTextCutOff(page), 'the filed text is cut off').toEqual([]);
  });

  test(`at ${width}px a text box dragged taller keeps the webmaster panel and the web ring where they were when the note is filed`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await gotoRetroHome(page);

    const input = page.locator('[data-wm-input]');
    await input.scrollIntoViewIfNeeded();
    const before = (await input.boundingBox())!;
    await page.mouse.move(before.x + before.width - 3, before.y + before.height - 3);
    await page.mouse.down();
    await page.mouse.move(before.x + before.width - 3, before.y + before.height + 150, { steps: 5 });
    await page.mouse.up();
    expect((await input.boundingBox())!.height, 'the drag did not resize the text box').toBeGreaterThan(before.height + 100);

    const idle = await webmasterLayout(page);
    await fileWebmasterNote(page);
    const filed = await webmasterLayout(page);
    expect(boxesThatMoved(idle.boxes, filed.boxes), 'filing the note moved the panel or the web ring').toEqual([]);
  });
}

test('the ring cycles its members without moving the controls', async ({ page }) => {
  await gotoRetroHome(page);

  const member = page.locator('[data-ring-member]');
  const nameLine = page.locator('[data-ring-name]');
  const before = await member.boundingBox();
  const firstName = await nameLine.textContent();

  await page.locator('[data-ring-next]').click();
  await expect(nameLine).not.toHaveText(firstName!);
  await expect(page.locator('[data-ring-position]')).toContainText('Site 2 of');

  expect((await member.boundingBox())?.height).toBe(before?.height);

  await expect(page.locator('[data-ring-visit]')).toContainText('No link yet');
});

for (const width of [390, 1280]) {
  test(`at ${width}px every ring member fits the box the first one sets, so cycling never moves the page`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await gotoRetroHome(page);

    const member = page.locator('[data-ring-member]');
    const position = page.locator('[data-ring-position]');
    const first = (await member.boundingBox())!.height;

    for (let site = 2; site <= WEB_RING.length; site += 1) {
      await page.locator('[data-ring-next]').click();
      await expect(position).toContainText(`Site ${site} of`);
      expect((await member.boundingBox())!.height, `member ${site} of ${WEB_RING.length}`).toBe(first);
    }
  });
}

test('the visit counter reads a real count and says it in words for a screen reader', async ({ page }) => {
  await gotoRetroHome(page);

  await expect(page.locator('[data-visit-digits]')).toHaveText('000001');
  await expect(page.locator('[data-visit-plain]')).toHaveText('1 visit from this browser.');
  await expect(page.locator('[data-visit-digits]')).toHaveAttribute('aria-hidden', 'true');
});

async function seedVisits(page: Page, visits: number): Promise<void> {
  await page.addInitScript((count) => {
    try {
      localStorage.setItem('mattpyle:appearance', 'retro');
      localStorage.setItem('mattpyle:visits', String(count));
    } catch {
    }
  }, visits);
}

const readStoredVisits = (page: Page) => page.evaluate(() => localStorage.getItem('mattpyle:visits'));

test('a soft navigation away and back counts no new visit and still shows the count', async ({ page }) => {
  await seedVisits(page, 4);
  await gotoSettled(page, '/');
  await expect(page.locator('[data-visit-digits]')).toHaveText('000005');

  let loads = await readPageLoads(page);
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .locator('a[href="/writing/"]:visible')
    .click();
  await waitForSoftNav(page, loads);
  loads = await readPageLoads(page);
  await page.goBack();
  await waitForSoftNav(page, loads);

  expect(await readPageLoads(page), 'a full reload would count a new visit').toBe(3);
  expect(await readStoredVisits(page), 'the return to / counted a second visit').toBe('5');
  await expect(page.locator('[data-visit-digits]'), 'the swapped-in counter kept its placeholder').toHaveText('000005');
  await expect(page.locator('[data-visit-plain]')).toHaveText('5 visits from this browser.');
});

test('a page without the counter counts no visit', async ({ page }) => {
  await seedVisits(page, 4);
  await gotoSettled(page, '/writing/');

  expect(await readStoredVisits(page), '/writing/ ran the counter script').toBe('4');
});
