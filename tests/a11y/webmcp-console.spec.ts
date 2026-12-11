import { test, expect, type Page } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const APPEARANCES = ['modern', 'retro'] as const;
const CONTROLS = 'button, input, select, textarea';

async function openWithJavaScriptOff(page: Page): Promise<void> {
  await page.goto('/webmcp');
  await expect(page.locator('html')).not.toHaveAttribute('data-appearance', 'retro');
}

async function open(page: Page, appearance: (typeof APPEARANCES)[number]): Promise<void> {
  await installPageLoadCounter(page);
  await page.addInitScript(mode => {
    try {
      localStorage.setItem('mattpyle:appearance', mode);
    } catch {
    }
  }, appearance);
  await gotoSettled(page, '/webmcp');
  const html = page.locator('html');
  if (appearance === 'retro') await expect(html).toHaveAttribute('data-appearance', 'retro');
  else await expect(html).not.toHaveAttribute('data-appearance', 'retro');
}

test.describe('with JavaScript off', () => {
  test.use({ javaScriptEnabled: false });

  test('/webmcp ships every tool console control disabled, with the note that says why', async ({ page }) => {
    await openWithJavaScriptOff(page);
    const consoles = page.locator('.tool-console');
    expect(await consoles.count(), 'no tool consoles on /webmcp').toBeGreaterThan(0);

    for (const console of await consoles.all()) {
      const tool = await console.getAttribute('data-tool');
      const controls = console.locator(CONTROLS);
      expect(await controls.count(), `${tool} has no controls`).toBeGreaterThan(0);
      for (const control of await controls.all()) {
        await expect(control, `a ${tool} control looks live with JavaScript off`).toBeDisabled();
      }
      await expect(console.getByText('needs JavaScript'), `${tool} does not say why it is disabled`).toBeVisible();
    }
  });

});

test('/webmcp: the script enables every tool console control it shipped disabled', async ({ page }) => {
  await open(page, 'modern');
  const consoles = page.locator('.tool-console');
  expect(await consoles.count(), 'no tool consoles on /webmcp').toBeGreaterThan(0);

  for (const console of await consoles.all()) {
    const tool = await console.getAttribute('data-tool');
    for (const control of await console.locator(CONTROLS).all()) {
      await expect(control, `a ${tool} control stays disabled after the script runs`).toBeEnabled();
    }
    await expect(console.getByText('not run yet'), `${tool} does not show its idle status`).toBeVisible();
  }
});
