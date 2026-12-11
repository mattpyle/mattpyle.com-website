import { test, expect, type Page } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const ENTRIES = [
  { path: '/changelog/webmcp-resource-page/', section: 'changelog' },
  { path: '/fix-log/matts-employer-in-the-page-data-had-no-web-address/', section: 'changelog' },
  { path: '/writing/accessibility-and-ai/', section: 'writing' },
] as const;

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

function resolved(page: Page, property: 'color' | 'borderLeftColor', value: string): Promise<string> {
  return page.evaluate(
    ([name, token]) => {
      const probe = document.createElement('span');
      probe.style.setProperty(name === 'color' ? 'color' : 'border-left-color', token);
      document.body.append(probe);
      const computed = getComputedStyle(probe)[name];
      probe.remove();
      return computed;
    },
    [property, value] as const,
  );
}

for (const { path, section } of ENTRIES) {
  test(`${path} (modern): body links and the blockquote bar draw in the ${section} colour`, async ({ page }) => {
    await gotoSettled(page, path);
    await expect(page.locator('html')).not.toHaveAttribute('data-appearance', 'retro');

    const link = page.locator('.prose p a[href]').first();
    await expect(link).toBeVisible();
    const rest = await link.evaluate(node => getComputedStyle(node).color);
    expect(rest, `a body link on ${path}`).toBe(await resolved(page, 'color', `var(--${section})`));

    await link.hover();
    const hoverColour = await resolved(page, 'color', `var(--${section}-hover)`);
    await expect.poll(() => link.evaluate(node => getComputedStyle(node).color), { message: `a hovered body link on ${path}` }).toBe(hoverColour);

    const bar = await page.locator('.prose').first().evaluate(prose => {
      const quote = document.createElement('blockquote');
      quote.append(document.createElement('p'));
      prose.append(quote);
      const colour = getComputedStyle(quote).borderLeftColor;
      quote.remove();
      return colour;
    });
    expect(bar, `a blockquote bar on ${path}`).toBe(await resolved(page, 'borderLeftColor', `var(--${section})`));
  });
}
