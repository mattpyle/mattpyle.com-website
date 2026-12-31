import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { PAGES, publishedWritingPaths } from './helpers/pages';
import { gotoSettled, installPageLoadCounter } from './helpers/settle';

const catalogue = JSON.parse(readFileSync('src/data/design-tokens.generated.json', 'utf8')) as {
  fontSizes: Array<{ cssVar: string }>;
};
const STEPS = catalogue.fontSizes.map(size => size.cssVar);

const PATHS = [...new Set([
  ...PAGES.map(spec => spec.path),
  ...publishedWritingPaths(),
  '/fix-log/the-webmcp-post-sent-readers-to-its-tools-through-a-redirect/',
])];

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

for (const width of [390, 1280]) {
  for (const path of PATHS) {
    test(`${path} (modern): at ${width}px every text size is a step of the type scale`, async ({ page }) => {
      await page.setViewportSize({ width, height: 720 });
      await gotoSettled(page, path);
      const { read, strays } = await page.evaluate(steps => {
        const probe = document.body.appendChild(document.createElement('span'));
        const scale = new Set(steps.map(step => {
          probe.style.fontSize = `var(${step})`;
          return getComputedStyle(probe).fontSize;
        }));
        probe.remove();
        const texts = [...document.body.querySelectorAll('*')].filter(element =>
          !element.matches('script, style, noscript, template')
          && !element.closest('.sr-only')
          && element.getClientRects().length > 0
          && [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent!.trim()));
        return {
          read: texts.length,
          strays: texts.flatMap(element => {
            const size = getComputedStyle(element).fontSize;
            return scale.has(size) ? [] : [`${size} ${element.tagName.toLowerCase()}.${element.classList} "${element.textContent!.trim().slice(0, 30)}"`];
          }),
        };
      }, STEPS);
      expect(read).toBeGreaterThan(5);
      expect(strays).toEqual([]);
    });
  }
}
