import { test, expect, type Page } from '@playwright/test';

import { APPEARANCE_CHANGE_EVENT } from '../../src/lib/appearance.mjs';
import { GUESTBOOK_CHANGE_EVENT } from '../../src/lib/guestbook.mjs';
import { installPageLoadCounter, gotoSettled, readPageLoads, waitForSoftNav } from './helpers/settle';

declare global {
  interface Window {
    __liveListeners?: Record<string, Set<unknown>>;
  }
}

const ROUND_TRIPS = 3;

async function trackDocumentListeners(page: Page): Promise<void> {
  await page.addInitScript((names: string[]) => {
    const live: Record<string, Set<unknown>> = Object.fromEntries(names.map(name => [name, new Set()]));
    window.__liveListeners = live;

    const add = document.addEventListener.bind(document);
    const remove = document.removeEventListener.bind(document);
    document.addEventListener = (type: string, listener: any, options?: any) => {
      live[type]?.add(listener);
      add(type, listener, options);
    };
    document.removeEventListener = (type: string, listener: any, options?: any) => {
      live[type]?.delete(listener);
      remove(type, listener, options);
    };
  }, [APPEARANCE_CHANGE_EVENT, GUESTBOOK_CHANGE_EVENT]);
}

async function leaveAndReturn(page: Page): Promise<void> {
  let loads = await readPageLoads(page);
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .locator('a[href="/writing/"]:visible')
    .click();
  await waitForSoftNav(page, loads);

  loads = await readPageLoads(page);
  await page.goBack();
  await waitForSoftNav(page, loads);
}

const CASES = [
  {
    path: '/webmcp',
    event: APPEARANCE_CHANGE_EVENT,
    expected: 2,
    why: 'one from AppearanceUI, bound once per document, and one from the mode pills on this page',
  },
  {
    path: '/',
    event: GUESTBOOK_CHANGE_EVENT,
    expected: 1,
    why: 'one from the guest book panel on this page',
  },
];

for (const { path, event, expected, why } of CASES) {
  test(
    `${path}: soft navigations do not pile up ${event} listeners on document`,
    { tag: '@axe' },
    async ({ page }) => {
      await installPageLoadCounter(page);
      await trackDocumentListeners(page);
      await gotoSettled(page, path);

      for (let trip = 0; trip < ROUND_TRIPS; trip += 1) await leaveAndReturn(page);

      expect(await readPageLoads(page), 'a full reload would empty the listener count').toBe(
        1 + ROUND_TRIPS * 2,
      );
      const live = await page.evaluate(name => window.__liveListeners![name].size, event);
      expect(live, `expected ${expected}: ${why}`).toBe(expected);
    },
  );
}
