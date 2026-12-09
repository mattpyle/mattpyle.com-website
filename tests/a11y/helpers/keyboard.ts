import type { Page } from '@playwright/test';

export interface Tabbable {
  idx: number;
  label: string;
}

export interface Stop {
  idx: number | null;
  label: string;
  ring: boolean;
  ringSource: string;
}

export async function markTabbables(page: Page): Promise<Tabbable[]> {
  return page.evaluate(() => {
    const CANDIDATES =
      'a[href], button, input, select, textarea, summary, iframe, [tabindex], [contenteditable="true"]';

    function visible(el: Element): boolean {
      if ((el as HTMLElement).hidden) return false;
      if (el.closest('[hidden]')) return false;
      const details = el.closest('details:not([open])');
      if (details && el.closest('summary')?.parentElement !== details) return false;
      if (el.getClientRects().length === 0) return false;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || cs.contentVisibility === 'hidden') {
        return false;
      }
      return true;
    }

    function describe(el: Element): string {
      const tag = el.tagName.toLowerCase();
      const name =
        el.getAttribute('aria-label') ??
        (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
      const id = el.id ? `#${el.id}` : '';
      return `${tag}${id}${name ? ` "${name}"` : ''}`;
    }

    const out: { idx: number; label: string }[] = [];
    let idx = 0;
    for (const el of Array.from(document.querySelectorAll(CANDIDATES))) {
      const html = el as HTMLElement;
      if ((html as HTMLButtonElement).disabled) continue;
      if (html.inert) continue;
      if (html.tabIndex < 0) continue;
      if (!visible(html)) continue;
      html.dataset.a11yIdx = String(idx);
      out.push({ idx, label: describe(html) });
      idx++;
    }
    return out;
  });
}

export async function tabbablesInsideAriaHidden(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-a11y-idx]'))
      .filter(el => el.closest('[aria-hidden="true"]'))
      .map(el => `${el.tagName.toLowerCase()}[data-a11y-idx="${el.dataset.a11yIdx}"]`),
  );
}

const READ_ACTIVE = () => {
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body || el === document.documentElement) {
    return { idx: null, label: el ? el.tagName.toLowerCase() : 'none', ring: false, ringSource: '' };
  }

  let ring = false;
  let ringSource = '';
  let node: HTMLElement | null = el;
  for (let depth = 0; node && depth < 4; node = node.parentElement, depth++) {
    const cs = getComputedStyle(node);
    if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) {
      ring = true;
      ringSource = depth === 0 ? 'outline' : `outline on ancestor +${depth}`;
      break;
    }
    if (depth === 0 && cs.boxShadow && cs.boxShadow !== 'none') {
      ring = true;
      ringSource = 'box-shadow';
      break;
    }
  }

  const idxAttr = el.dataset.a11yIdx;
  const name =
    el.getAttribute('aria-label') ??
    (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return {
    idx: idxAttr === undefined ? -1 : Number(idxAttr),
    label: `${el.tagName.toLowerCase()}${name ? ` "${name}"` : ''}`,
    ring,
    ringSource,
  };
};

export async function readActive(page: Page): Promise<Stop> {
  return page.evaluate(READ_ACTIVE);
}

export async function walk(page: Page, count: number, back = false): Promise<Stop[]> {
  const key = back ? 'Shift+Tab' : 'Tab';
  const stops: Stop[] = [];
  for (let i = 0; i < count; i++) {
    await page.keyboard.press(key);
    stops.push(await readActive(page));
  }
  return stops;
}

export function formatStops(stops: Stop[]): string {
  return stops.map((s, i) => `  ${i}: idx=${s.idx} ${s.label}`).join('\n');
}
