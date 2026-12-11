import { test, expect, type Page } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';
import { RETRO_ROUTES } from '../../scripts/lib/retro-routes.mjs';

const APPEARANCES = ['modern', 'retro'] as const;
const WIDTHS = [1280, 390];
const SHORT_WINDOW = 400;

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

function measureFooterGap(page: Page) {
  return page.evaluate(() => {
    const rendered = (element: Element) => {
      if (['SCRIPT', 'STYLE', 'TEMPLATE'].includes(element.tagName)) return false;
      const style = getComputedStyle(element);
      return style.display !== 'none' && style.position !== 'absolute' && style.position !== 'fixed';
    };
    const name = (element: Element) =>
      `${element.tagName.toLowerCase()}${[...element.classList].filter(c => !c.startsWith('astro-')).map(c => `.${c}`).join('')}`;

    const main = document.querySelector('main')!;
    const footer = document.querySelector('[data-module="site-footer"]')!;
    const framed = (element: Element) => {
      const style = getComputedStyle(element);
      return style.borderBottomStyle !== 'none' && parseFloat(style.borderBottomWidth) > 0;
    };
    const spacedBelow = (element: Element) => {
      const style = getComputedStyle(element);
      return (!framed(element) && style.paddingBottom !== '0px') || style.marginBottom !== '0px';
    };
    const chain: Element[] = [main];
    for (let element: Element = main; !element.classList.contains('rd-section') && !framed(element) && !spacedBelow(element); ) {
      const last = [...element.children].filter(rendered).at(-1);
      if (!last) break;
      chain.push(last);
      element = last;
    }
    const band = chain.at(-1)!;

    const spaced = chain
      .filter(spacedBelow)
      .map(element => {
        const style = getComputedStyle(element);
        return `${name(element)} padding-bottom ${style.paddingBottom}, margin-bottom ${style.marginBottom}`;
      });

    const footerTop = footer.getBoundingClientRect().top;
    return {
      band: chain.slice(1).map(name).join(' > ') || 'main',
      spaced,
      gap: Math.round(footerTop - band.getBoundingClientRect().bottom),
      footerMargin: Math.round(parseFloat(getComputedStyle(footer).marginTop)),
    };
  });
}

for (const path of RETRO_ROUTES) {
  for (const appearance of APPEARANCES) {
    for (const width of WIDTHS) {
      test(`${path} (${appearance}, ${width}px): the last band adds no space, so the footer's top margin is the whole gap`, async ({ page }) => {
        await page.setViewportSize({ width, height: SHORT_WINDOW });
        await open(page, path, appearance);
        const measured = await measureFooterGap(page);
        expect(measured.spaced, `space under the last band, ${measured.band}`).toEqual([]);
        expect(measured.gap, `the gap from ${measured.band} to the footer`).toBe(measured.footerMargin);
      });
    }
  }
}
