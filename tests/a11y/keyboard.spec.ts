import { test, expect } from '@playwright/test';
import { PAGES } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

for (const spec of PAGES) {
  test.describe(`${spec.name} (${spec.path})`, () => {
    test.describe.configure({ mode: 'parallel' });

    test('the skip link is the first stop and moves focus into main', async ({ page }) => {
      await gotoSettled(page, spec.path);
      await page.keyboard.press('Tab');

      const first = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return {
          className: el?.className ?? '',
          href: el?.getAttribute('href') ?? '',
          text: (el?.textContent ?? '').trim(),
        };
      });
      expect(first.className, `First Tab stop on ${spec.path} is not the skip link`).toContain(
        'skip-link',
      );
      expect(first.href).toBe('#main');

      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const el = document.activeElement as HTMLElement;
              return el.getBoundingClientRect().top;
            }),
          { message: 'Focused skip link never came back into the viewport' },
        )
        .toBeGreaterThanOrEqual(0);

      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(new RegExp('#main$'));

      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const main = document.querySelector('#main');
              return !!main && main.contains(document.activeElement);
            }),
          { message: `Activating the skip link on ${spec.path} left focus outside <main>` },
        )
        .toBe(true);
    });
  });
}

test('retro: "Back to modern" moves focus to <main>, because its banner hides with the focused button', async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('mattpyle:appearance', 'retro');
    } catch {
    }
  });
  await gotoSettled(page, '/about');
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'retro');

  await page.getByRole('button', { name: 'Back to modern' }).focus();
  await page.keyboard.press('Enter');

  await expect(page.locator('html')).not.toHaveAttribute('data-appearance', 'retro');
  await expect(page.locator('main#main'), 'focus did not move to main#main').toBeFocused();
});

test('/steward at 320px: Tab reaches table.facts, so a keyboard can scroll it when a cell outgrows the phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await gotoSettled(page, '/steward');
  const facts = page.locator('table.facts');

  await facts.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');

  await expect(facts, 'table.facts is not a Tab stop').toBeFocused();
});
