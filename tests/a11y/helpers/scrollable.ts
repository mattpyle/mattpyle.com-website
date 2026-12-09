import { expect, type Page } from '@playwright/test';

interface Offender {
  where: string;
  scrollWidth: number;
  clientWidth: number;
}

function findUnreachable(page: Page): Promise<Offender[]> {
  return page.evaluate(() => {
    const FOCUSABLE = 'a[href],button,input,select,textarea,summary,[tabindex],[contenteditable]';
    const offenders: { where: string; scrollWidth: number; clientWidth: number }[] = [];

    for (const el of Array.from(document.body.querySelectorAll<HTMLElement>('*'))) {
      const overflowX = getComputedStyle(el).overflowX;
      if (overflowX !== 'auto' && overflowX !== 'scroll') continue;
      if (el.scrollWidth <= el.clientWidth + 1) continue;

      if (el.tabIndex >= 0) continue;
      const focusableChild = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)).some(
        child => child.tabIndex >= 0,
      );
      if (focusableChild && el.tagName !== 'PRE') continue;

      const classes =
        typeof el.className === 'string' && el.className.trim()
          ? `.${el.className.trim().split(/\s+/).join('.')}`
          : '';
      offenders.push({
        where: `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${classes}`,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      });
    }
    return offenders;
  });
}

export async function expectScrollableRegionsReachable(page: Page, label: string): Promise<void> {
  const offenders = await findUnreachable(page);
  expect.soft(
    offenders.map(o => o.where),
    `${label}: ${offenders.length} horizontally scrollable region(s) cannot be reached by ` +
      `keyboard. Give each one tabindex="0" (the shared :focus-visible rule already draws ` +
      `the ring), or make its content wrap.\n` +
      offenders
        .map(o => `  ${o.where} (scrollWidth ${o.scrollWidth} > clientWidth ${o.clientWidth})`)
        .join('\n'),
  ).toEqual([]);
}
