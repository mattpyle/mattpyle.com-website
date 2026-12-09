import { test, expect, type Page } from '@playwright/test';
import { installPageLoadCounter, gotoSettled } from './helpers/settle';
import { CHANGELOG_ENTRY } from './helpers/pages';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 412, height: 839 } });

const ROWS = [
  { name: 'reach row', path: '/about/', selector: '.reach-card', holdsHover: true },
  { name: 'rail link', path: '/about/', selector: '.rail-value a', holdsHover: true },
  { name: 'list row', path: '/writing/', selector: '.list-row', holdsHover: true },
  { name: 'entry step', path: `/changelog/${CHANGELOG_ENTRY}/`, selector: '.entry-step', holdsHover: true },
  { name: 'project card', path: '/projects/', selector: 'a.card', holdsHover: false },
];

test.beforeEach(async ({ page }) => {
  await installPageLoadCounter(page);
});

function painted(page: Page, selector: string) {
  return page.evaluate(async sel => {
    const row = document.querySelector<HTMLElement>(sel);
    if (!row) throw new Error(`no ${sel} on ${location.pathname}`);
    const elements = [row, ...row.querySelectorAll<HTMLElement>('*')];
    await Promise.all(elements.flatMap(el => el.getAnimations()).map(animation => animation.finished.catch(() => null)));
    return {
      hover: row.matches(':hover'),
      styles: elements.map(el => {
        const style = getComputedStyle(el);
        return [
          style.color,
          style.backgroundColor,
          style.borderTopColor,
          style.borderRightColor,
          style.borderBottomColor,
          style.borderLeftColor,
          style.boxShadow,
          style.transform,
          style.textDecorationLine,
        ].join(' | ');
      }),
    };
  }, selector);
}

function liveHoverRules(page: Page, selector: string) {
  return page.evaluate(sel => {
    const row = document.querySelector<HTMLElement>(sel);
    if (!row) throw new Error(`no ${sel} on ${location.pathname}`);
    const elements = [row, ...row.querySelectorAll<HTMLElement>('*')];
    const found: string[] = [];
    const walk = (rules: CSSRuleList) => {
      for (const rule of rules) {
        if (rule instanceof CSSMediaRule) {
          if (matchMedia(rule.conditionText).matches) walk(rule.cssRules);
        } else if (rule instanceof CSSStyleRule) {
          if (!rule.selectorText.includes(':hover')) continue;
          const resting = rule.selectorText.replaceAll(':hover', '');
          const applies = elements.some(el => {
            try {
              return el.matches(resting);
            } catch {
              return false;
            }
          });
          if (applies) found.push(rule.selectorText);
        } else if ('cssRules' in rule) {
          walk((rule as CSSGroupingRule).cssRules);
        }
      }
    };
    for (const sheet of document.styleSheets) walk(sheet.cssRules);
    return found;
  }, selector);
}

for (const retro of [false, true]) {
  const appearance = retro ? 'retro' : 'modern';

  for (const row of ROWS) {
    test(`touch hover (${appearance}): a tapped ${row.name} on ${row.path} keeps no hover style`, async ({ page }) => {
      if (retro) {
        await page.addInitScript(() => {
          try {
            localStorage.setItem('mattpyle:appearance', 'retro');
          } catch {
          }
        });
      }
      await gotoSettled(page, row.path);
      if (retro) await expect(page.locator('html')).toHaveAttribute('data-appearance', 'retro');
      expect(
        await page.evaluate(() => matchMedia('(hover: hover)').matches),
        'the emulated device reports that it cannot hover',
      ).toBe(false);

      await page.evaluate(() => {
        document.addEventListener('click', event => event.preventDefault(), true);
      });

      expect(
        await liveHoverRules(page, row.selector),
        `a hover rule for ${row.selector} is in effect on a device that cannot hover. ` +
          'Put it inside @media (hover: hover); tests/hover-guard.test.mjs names the source line.',
      ).toEqual([]);
      if (!row.holdsHover) return;

      const target = page.locator(row.selector).first();
      await target.scrollIntoViewIfNeeded();
      const before = await painted(page, row.selector);
      expect(before.hover, 'nothing is hovered before the tap').toBe(false);

      await target.tap();
      await expect
        .poll(async () => (await painted(page, row.selector)).hover, {
          message: 'the emulation matches :hover on the tapped element, as a phone does. If this fails the check proves nothing.',
        })
        .toBe(true);

      const after = await painted(page, row.selector);
      expect(
        after.styles,
        `${row.selector} or something inside it is painted differently after a tap. ` +
          'A hover rule is outside @media (hover: hover); tests/hover-guard.test.mjs names it.',
      ).toEqual(before.styles);
    });
  }
}
