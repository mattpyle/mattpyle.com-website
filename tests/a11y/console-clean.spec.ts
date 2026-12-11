import { test, expect } from '@playwright/test';
import { PAGES } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const LOCAL_ONLY_SCRIPTS = new Set(['/_vercel/insights/script.js', '/_vercel/speed-insights/script.js']);

function isLocalOnlyScript404(type: string, text: string, url: string): boolean {
  if (type !== 'error' || !text.startsWith('Failed to load resource: the server responded with a status of 404')) return false;
  const { pathname, search } = new URL(url);
  return LOCAL_ONLY_SCRIPTS.has(pathname) && search === '';
}

for (const appearance of ['modern', 'retro']) {
  for (const { name, path } of PAGES) {
    test(`console: ${name} loads with no error or warning (${appearance})`, async ({ page }) => {
      const logged: string[] = [];
      page.on('console', message => {
        const type = message.type();
        if (type !== 'error' && type !== 'warning') return;
        const url = message.location().url;
        if (isLocalOnlyScript404(type, message.text(), url)) return;
        logged.push(`${type}: ${message.text()} (${url})`);
      });
      page.on('pageerror', error => logged.push(`uncaught: ${error.message}`));
      await installPageLoadCounter(page);
      await page.addInitScript(mode => localStorage.setItem('mattpyle:appearance', mode), appearance);

      await gotoSettled(page, path);
      await page.waitForLoadState('networkidle');
      await expect(page.locator('html[data-appearance="retro"]')).toHaveCount(appearance === 'retro' ? 1 : 0);

      expect(logged).toEqual([]);
    });
  }
}
