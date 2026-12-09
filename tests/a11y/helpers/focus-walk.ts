import type { Page } from '@playwright/test';
import { readActive, type Stop } from './keyboard';

export interface RingStop extends Stop {
  name: string;
  video: boolean;
  ratio: number;
  cutOff: string[];
}

function isVideoStop(stop: Stop): boolean {
  return stop.idx === -1 && stop.label.startsWith('video');
}

export function isInsideNativeMediaControls(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const focused = document.activeElement;
    return focused instanceof HTMLVideoElement && focused.controls && !focused.matches(':focus-visible');
  });
}

export function focusRing(page: Page): Promise<{ name: string; ratio: number; cutOff: string[] }> {
  return page.evaluate(async () => {
    const transitions = document.getAnimations().filter(animation => animation instanceof CSSTransition);
    await Promise.all(transitions.map(transition => transition.finished.catch(() => null)));

    const focused = document.activeElement as HTMLElement;
    const name = `${focused.tagName.toLowerCase()} "${(focused.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)}"`;
    let framed: HTMLElement | null = focused;
    for (let depth = 0; framed && depth < 4 && getComputedStyle(framed).outlineStyle === 'none'; depth++) {
      framed = framed.parentElement;
    }
    if (!framed || getComputedStyle(framed).outlineStyle === 'none') return { name, ratio: 0, cutOff: [] };

    const ring = getComputedStyle(framed);
    const offset = parseFloat(ring.outlineOffset);
    const box = framed.getBoundingClientRect();

    const cutOff = new Set<string>();
    for (let node = framed.parentElement; node && node !== document.body; node = node.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(node);
      const frame = node.getBoundingClientRect();
      const left = frame.left + node.clientLeft;
      const top = frame.top + node.clientTop;
      if (overflowX !== 'visible') {
        if (box.left - offset <= left + 0.5) cutOff.add('left');
        if (box.right + offset >= left + node.clientWidth - 0.5) cutOff.add('right');
      }
      if (overflowY !== 'visible') {
        if (box.top - offset <= top + 0.5) cutOff.add('top');
        if (box.bottom + offset >= top + node.clientHeight - 0.5) cutOff.add('bottom');
      }
    }

    const canvas = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
    const paint = (colour: string) => {
      canvas.fillStyle = colour;
      canvas.fillRect(0, 0, 1, 1);
    };
    const luminance = () => {
      const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data, byte => {
        const c = byte / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };

    const reach = offset + parseFloat(ring.outlineWidth) / 2;
    const line = framed.getClientRects()[0];
    const middleX = (Math.max(line.left, 0) + Math.min(line.right, innerWidth)) / 2;
    const middleY = (Math.max(line.top, 0) + Math.min(line.bottom, innerHeight)) / 2;
    const ratios = [
      [middleX, line.top - reach],
      [middleX, line.bottom + reach],
      [line.left - reach, middleY],
      [line.right + reach, middleY],
    ]
      .filter(([x, y]) => x >= 0 && x < innerWidth && y >= 0 && y < innerHeight)
      .map(([x, y]) => {
        const painted = document.elementsFromPoint(x, y).filter(element => reach < 0 || !framed.contains(element));
        paint('white');
        for (const element of painted.reverse()) paint(getComputedStyle(element).backgroundColor);
        const behind = luminance();
        paint(ring.outlineColor);
        const over = luminance();
        return (Math.max(behind, over) + 0.05) / (Math.min(behind, over) + 0.05);
      })
      .sort((a, b) => a - b);

    return { name, ratio: ratios[Math.floor((ratios.length - 1) / 2)] ?? 0, cutOff: [...cutOff] };
  });
}

export async function walkRings(page: Page, stops: number): Promise<{ stops: RingStop[]; mediaControlStops: number }> {
  const seen: RingStop[] = [];
  let mediaControlStops = 0;
  let videoStops = 0;
  for (let press = 0; press < stops + mediaControlStops + videoStops; press++) {
    await page.keyboard.press('Tab');
    if (await isInsideNativeMediaControls(page)) {
      mediaControlStops++;
      continue;
    }
    const stop = await readActive(page);
    const video = isVideoStop(stop);
    if (video) videoStops++;
    seen.push({ ...stop, video, ...(await focusRing(page)) });
  }
  return { stops: seen, mediaControlStops };
}

export async function walkBack(page: Page, stops: number): Promise<Stop[]> {
  const seen: Stop[] = [];
  for (let press = 0, skipped = 0; press < stops + skipped; press++) {
    await page.keyboard.press('Shift+Tab');
    if (await isInsideNativeMediaControls(page)) {
      skipped++;
      continue;
    }
    const stop = await readActive(page);
    if (isVideoStop(stop)) skipped++;
    else seen.push(stop);
  }
  return seen;
}

export function faintRings(stops: RingStop[]): string[] {
  const faint: string[] = [];
  for (const { name, ratio, cutOff } of stops) {
    if (cutOff.length) faint.push(`${name} is cut off on the ${cutOff.join(', ')}`);
    else if (ratio < 3) faint.push(`${name} at ${ratio.toFixed(2)}:1`);
  }
  return faint;
}
