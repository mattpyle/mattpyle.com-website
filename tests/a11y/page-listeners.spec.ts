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
  test(`${path}: soft navigations do not pile up ${event} listeners on document`, async ({ page }) => {
    await installPageLoadCounter(page);
    await trackDocumentListeners(page);
    await gotoSettled(page, path);

    for (let trip = 0; trip < ROUND_TRIPS; trip += 1) await leaveAndReturn(page);

    expect(await readPageLoads(page), 'a full reload would empty the listener count').toBe(
      1 + ROUND_TRIPS * 2,
    );
    const live = await page.evaluate(name => window.__liveListeners![name].size, event);
    expect(live, `expected ${expected}: ${why}`).toBe(expected);
  });
}

declare global {
  interface Window {
    __liveTargets?: Map<EventTarget, Map<string, Set<unknown>>>;
  }
}

async function trackAllListeners(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const live = new Map<EventTarget, Map<string, Set<unknown>>>();
    window.__liveTargets = live;
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function (type: string, listener: any, options?: any) {
      if (listener && !(typeof options === 'object' && options?.once)) {
        if (!live.has(this)) live.set(this, new Map());
        const byType = live.get(this)!;
        if (!byType.has(type)) byType.set(type, new Set());
        byType.get(type)!.add(listener);
      }
      return add.call(this, type, listener, options);
    };
    EventTarget.prototype.removeEventListener = function (type: string, listener: any, options?: any) {
      live.get(this)?.get(type)?.delete(listener);
      return remove.call(this, type, listener, options);
    };
  });
}

const WIRED_ROOTS: Record<string, string> = {
  SiteHeader: 'details.nav-more',
  Guestbook: '[data-module="guestbook"]',
  WebRing: '[data-module="web-ring"]',
  WebmasterNote: '[data-module="webmaster-note"]',
  AuditBody: '[data-audit-form]',
  'webmcp tool consoles': '.tool-console',
  PostRail: '[data-rail-copy]',
};

async function componentListenerCount(page: Page): Promise<Record<string, number>> {
  return page.evaluate(roots => {
    const counts: Record<string, number> = {};
    for (const [target, byType] of window.__liveTargets!) {
      if (!(target instanceof Element) || !target.isConnected) continue;
      const component = Object.keys(roots).find(name => target.closest(roots[name]));
      if (!component) continue;
      for (const [type, listeners] of byType) {
        if (listeners.size === 0) continue;
        const key = `${component} ${type}`;
        counts[key] = (counts[key] ?? 0) + listeners.size;
      }
    }
    return counts;
  }, WIRED_ROOTS);
}

async function wiredComponents(page: Page): Promise<string[]> {
  const counts = await componentListenerCount(page);
  return [...new Set(Object.keys(counts).map(key => key.slice(0, key.lastIndexOf(' '))))].sort();
}

const PAGES_THAT_WIRE = [
  { path: '/', components: ['Guestbook', 'SiteHeader', 'WebRing', 'WebmasterNote'] },
  { path: '/webmcp', components: ['SiteHeader', 'webmcp tool consoles'] },
  { path: '/audit', components: ['AuditBody', 'SiteHeader'] },
  { path: '/writing/hello-world', components: ['PostRail', 'SiteHeader'] },
];

for (const { path, components } of PAGES_THAT_WIRE) {
  test(`${path}: after soft navigations away and back, each wired component holds the listeners of a fresh load (${components.join(', ')})`, async ({ page }) => {
    await installPageLoadCounter(page);
    await trackAllListeners(page);
    await gotoSettled(page, path);
    await expect.poll(() => wiredComponents(page), `the components ${path} renders, wired`).toEqual(components);
    const fresh = await componentListenerCount(page);

    for (let trip = 0; trip < ROUND_TRIPS; trip += 1) await leaveAndReturn(page);

    expect(await readPageLoads(page), 'a full reload would empty the listener count').toBe(1 + ROUND_TRIPS * 2);
    await expect
      .poll(() => componentListenerCount(page), 'a component bound a listener again on an element it had already wired')
      .toEqual(fresh);
  });
}
