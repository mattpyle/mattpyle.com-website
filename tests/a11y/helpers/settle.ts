import type { Page, Response } from '@playwright/test';

declare global {
  interface Window {
    __a11yPageLoads?: number;
  }
}

export async function installPageLoadCounter(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__a11yPageLoads = 0;
    document.addEventListener('astro:page-load', () => {
      window.__a11yPageLoads = (window.__a11yPageLoads ?? 0) + 1;
    });
  });
}

export async function gotoSettled(page: Page, path: string): Promise<Response | null> {
  const response = await page.goto(path, { waitUntil: 'load' });
  await page.waitForFunction(() => (window.__a11yPageLoads ?? 0) > 0);
  await page.evaluate(() => document.fonts.ready);
  return response;
}

export async function waitForSoftNav(page: Page, previous: number): Promise<void> {
  await page.waitForFunction(
    prev => (window.__a11yPageLoads ?? 0) > prev,
    previous,
  );
}

export function readPageLoads(page: Page): Promise<number> {
  return page.evaluate(() => window.__a11yPageLoads ?? 0);
}
