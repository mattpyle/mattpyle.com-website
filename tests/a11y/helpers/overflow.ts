import { expect, type Page } from '@playwright/test';

export async function expectNoOverflowPastLayoutWidth(page: Page, label: string): Promise<void> {
  const { scrollWidth, layoutWidth, offenders } = await page.evaluate(() => {
    const root = document.documentElement;
    const scrollWidth = root.scrollWidth;
    const layoutWidth = root.getBoundingClientRect().width;

    const sitsInItsOwnScrollOrClipBox = (element: Element): boolean => {
      for (let box = element.parentElement; box && box !== document.body; box = box.parentElement) {
        if (getComputedStyle(box).overflowX !== 'visible') return true;
      }
      return false;
    };

    const offenders: string[] = [];
    if (scrollWidth > layoutWidth) {
      for (const el of Array.from(document.body.querySelectorAll<HTMLElement>('*'))) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.right <= layoutWidth || sitsInItsOwnScrollOrClipBox(el)) continue;
        offenders.push(
          `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}` +
            `${el.className && typeof el.className === 'string' ? `.${el.className.trim().split(/\s+/).join('.')}` : ''}` +
            ` right=${Math.round(rect.right)}`,
        );
        if (offenders.length >= 8) break;
      }
    }
    return { scrollWidth, layoutWidth, offenders };
  });

  expect(
    scrollWidth,
    `${label} scrolls horizontally (scrollWidth ${scrollWidth} > layout width ${layoutWidth}).\n` +
      `Widest offenders:\n${offenders.map(o => `  ${o}`).join('\n')}`,
  ).toBeLessThanOrEqual(layoutWidth);
}
