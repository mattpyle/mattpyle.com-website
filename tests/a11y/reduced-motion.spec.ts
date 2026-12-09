import { test, expect, type Page } from '@playwright/test';
import { PAGES } from './helpers/pages';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';

const THRESHOLD_SECONDS = 0.05;

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

async function assertEmulationApplied(page: import('@playwright/test').Page): Promise<void> {
  const matches = await page.evaluate(
    () => matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  expect(matches, 'prefers-reduced-motion emulation did not reach the page').toBe(true);
}

const COLLECT = (threshold: number) => {
  const offenders: string[] = [];
  const describe = (el: Element, pseudo: string) =>
    `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}` +
    `${typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).join('.')}` : ''}${pseudo}`;

  const longest = (value: string) =>
    Math.max(...value.split(',').map(part => parseFloat(part) || 0));

  for (const el of Array.from(document.querySelectorAll('*'))) {
    for (const pseudo of ['', '::before', '::after']) {
      const cs = getComputedStyle(el, pseudo || undefined);
      if (cs.animationName !== 'none' && longest(cs.animationDuration) > threshold) {
        offenders.push(`${describe(el, pseudo)} animation ${cs.animationName} ${cs.animationDuration}`);
      }
      if (longest(cs.transitionDuration) > threshold) {
        offenders.push(
          `${describe(el, pseudo)} transition ${cs.transitionProperty} ${cs.transitionDuration}`,
        );
      }
      if (offenders.length >= 10) return offenders;
    }
  }
  return offenders;
};

for (const spec of PAGES) {
  test(`${spec.name} (${spec.path}): reduced motion is honoured`, async ({ page }) => {
    await gotoSettled(page, spec.path);
    await assertEmulationApplied(page);
    const offenders = await page.evaluate(COLLECT, THRESHOLD_SECONDS);
    expect(
      offenders,
      `${spec.path} still animates under prefers-reduced-motion:\n${offenders.map(o => `  ${o}`).join('\n')}`,
    ).toEqual([]);
  });
}

test('retro mode homepage honours reduced motion', async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('mattpyle:appearance', 'retro');
    } catch {
    }
  });
  await gotoSettled(page, '/');
  await assertEmulationApplied(page);
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'retro');

  const offenders = await page.evaluate(COLLECT, THRESHOLD_SECONDS);
  expect(
    offenders,
    `Retro homepage still animates under prefers-reduced-motion:\n${offenders.map(o => `  ${o}`).join('\n')}`,
  ).toEqual([]);
});

async function progressFillAnimations(page: Page): Promise<string[]> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const fills: number[] = [];
  const walk = (node: typeof root) => {
    const attributes = node.attributes ?? [];
    const pseudo = attributes.indexOf('pseudo');
    if (pseudo >= 0 && attributes[pseudo + 1] === '-webkit-progress-value') fills.push(node.nodeId);
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) walk(child);
  };
  walk(root);
  return Promise.all(
    fills.map(async nodeId => {
      const { computedStyle } = await cdp.send('CSS.getComputedStyleForNode', { nodeId });
      return computedStyle.find(property => property.name === 'animation-name')!.value;
    }),
  );
}

for (const appearance of ['modern', 'retro']) {
  test(`/ (${appearance}): the gate bar fills hold still under reduced motion, which the blanket * rule cannot reach`, async ({ page }) => {
    await page.addInitScript(mode => {
      try {
        localStorage.setItem('mattpyle:appearance', mode);
      } catch {
      }
    }, appearance);
    await gotoSettled(page, '/');
    await assertEmulationApplied(page);

    const bars = await page.locator('progress.gate-bar').count();
    expect(bars, 'no progress.gate-bar on /').toBeGreaterThan(0);
    expect(
      await progressFillAnimations(page),
      'progress.gate-bar::-webkit-progress-value still animates',
    ).toEqual(Array(bars).fill('none'));
  });
}
