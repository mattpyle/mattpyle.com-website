import { test, expect } from '@playwright/test';
import { installPageLoadCounter, gotoSettled, readPageLoads, waitForSoftNav } from './helpers/settle';

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

const HOPS: { from: string; label: string; href: string; to: RegExp }[] = [
  { from: '/', label: 'Writing', href: '/writing/', to: /\/writing\/?$/ },
  { from: '/writing', label: 'Changelog', href: '/changelog/', to: /\/changelog\/?$/ },
  { from: '/changelog', label: 'Scorecard', href: '/scorecard/', to: /\/scorecard\/?$/ },
];

for (const hop of HOPS) {
  test(`ClientRouter: ${hop.from} -> ${hop.label} leaves focus somewhere sensible`, async ({
    page,
  }) => {
    await gotoSettled(page, hop.from);

    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    const before = await readPageLoads(page);
    await nav.locator(`a[href="${hop.href}"]:visible`).click();
    await waitForSoftNav(page, before);
    await expect(page).toHaveURL(hop.to);

    const active = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return {
        tag: el?.tagName.toLowerCase() ?? 'none',
        inMain: !!el?.closest('main'),
        detached: !!el && !document.contains(el),
      };
    });

    expect(active.detached, 'Focus is stranded on a node from the previous document').toBe(false);

    expect(['body', 'html', 'main'].includes(active.tag) || active.inMain).toBe(true);

    await page.keyboard.press('Tab');
    const firstStop = await page.evaluate(() => ({
      className: (document.activeElement as HTMLElement | null)?.className ?? '',
    }));
    expect(
      firstStop.className,
      'After a soft navigation the first Tab does not land on the skip link',
    ).toContain('skip-link');
  });
}

test('ClientRouter announces the new page to assistive tech', async ({ page }) => {
  await gotoSettled(page, '/');
  const nav = page.getByRole('navigation', { name: 'Main navigation' });
  const before = await readPageLoads(page);
  await nav.locator('a[href="/projects/"]:visible').click();
  await waitForSoftNav(page, before);

  const announcer = page.locator('.astro-route-announcer');
  await expect(announcer).toHaveAttribute('aria-live', 'assertive');
  await expect(announcer).toContainText('Projects');
});
