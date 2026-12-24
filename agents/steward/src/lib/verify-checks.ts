import { isAllowed, parseRobots, type ParsedRobots } from './agent-audit/robots.js';

export const VERIFY_KINDS = ['status', 'header', 'text', 'markdown', 'selector', 'js'] as const;
export type VerifyKind = (typeof VERIFY_KINDS)[number];

export interface VerifyCheck {
  url: string | string[];
  kind: VerifyKind;
  expect: unknown;
  viewport?: string;
  status?: number;
}

export interface VerifyCheckResult {
  n: number;
  url: string | string[];
  kind: VerifyKind;
  pass: boolean;
  expected: string;
  measured: string;
  viewport?: string;
}

export const VERIFY_CHECKS_MAX = 12;

export const VERIFY_URLS_MAX = 20;

export const BROWSER_KINDS: readonly VerifyKind[] = ['selector', 'js'];

export const BODY_KINDS: readonly VerifyKind[] = ['text', 'markdown'];

export function checkUrls(url: string | string[]): string[] {
  return Array.isArray(url) ? url : [url];
}

export const DEFAULT_VIEWPORT = '1280x800';

export interface Viewport {
  width: number;
  height: number;
}

export function parseViewport(value: unknown): Viewport | null {
  const match = typeof value === 'string' ? /^([1-9]\d{2,3})x([1-9]\d{2,3})$/.exec(value) : null;
  if (!match) return null;
  const [width, height] = [Number(match[1]), Number(match[2])];
  return width >= 100 && width <= 4096 && height >= 100 && height <= 4096 ? { width, height } : null;
}

const STRING_MAX = 2_000;

export function checkOrigins(origin: string, hosts: readonly string[] = []): string[] {
  const own = new URL(origin).origin;
  const others = hosts.map((host) => `https://${host.toLowerCase()}`).filter((other) => other !== own);
  return [own, ...new Set(others)];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= STRING_MAX;

const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

function keysAre(value: Record<string, unknown>, ...allowed: string[][]): boolean {
  const keys = Object.keys(value).sort().join(',');
  return allowed.some((form) => [...form].sort().join(',') === keys);
}

function textExpectProblem(expect: unknown): string | null {
  if (!isRecord(expect)) return 'expect is not a mapping';
  if (keysAre(expect, ['contains'])) return isText(expect.contains) ? null : 'contains is not a string';
  if (keysAre(expect, ['count', 'of'])) {
    return isCount(expect.count) && isText(expect.of) ? null : 'count is not a whole number or of is not a string';
  }
  if (keysAre(expect, ['capture', 'equals'])) {
    if (!isText(expect.capture) || typeof expect.equals !== 'string') return 'capture or equals is not a string';
    try {
      new RegExp(expect.capture);
    } catch {
      return 'capture is not a regular expression';
    }
    return null;
  }
  return 'expect is none of {contains}, {count, of}, {capture, equals}';
}

function expectProblem(kind: VerifyKind, expect: unknown): string | null {
  switch (kind) {
    case 'status':
      return Number.isInteger(expect) && (expect as number) >= 100 && (expect as number) <= 599
        ? null
        : 'expect is not an HTTP status code';
    case 'header': {
      if (!isRecord(expect) || !isText(expect.name)) return 'expect has no header name';
      if (keysAre(expect, ['name', 'equals'])) return typeof expect.equals === 'string' ? null : 'equals is not a string';
      if (keysAre(expect, ['name', 'contains'])) return isText(expect.contains) ? null : 'contains is not a string';
      if (keysAre(expect, ['name', 'absent'])) return expect.absent === true ? null : 'absent is not true';
      return 'expect is none of {name, equals}, {name, contains}, {name, absent}';
    }
    case 'text':
    case 'markdown':
      return textExpectProblem(expect);
    case 'selector': {
      if (!isRecord(expect) || !isText(expect.selector)) return 'expect has no selector';
      if (keysAre(expect, ['selector', 'count'])) return isCount(expect.count) ? null : 'count is not a whole number';
      if (keysAre(expect, ['selector', 'text'])) return typeof expect.text === 'string' ? null : 'text is not a string';
      if (keysAre(expect, ['selector', 'attribute', 'equals'])) {
        return isText(expect.attribute) && typeof expect.equals === 'string' ? null : 'attribute or equals is not a string';
      }
      return 'expect is none of {selector, count}, {selector, text}, {selector, attribute, equals}';
    }
    case 'js':
      if (!isRecord(expect) || !keysAre(expect, ['expression', 'equals'])) return 'expect is not {expression, equals}';
      return isText(expect.expression) ? null : 'expression is not a string';
  }
}

export function validateVerifyBlock(
  raw: unknown,
  origin: string,
  hosts: readonly string[] = [],
): { checks: VerifyCheck[]; problems: string[] } {
  const problems: string[] = [];
  if (!Array.isArray(raw)) return { checks: [], problems: ['verify is not a list'] };
  if (raw.length > VERIFY_CHECKS_MAX) problems.push(`verify has ${raw.length} checks, over ${VERIFY_CHECKS_MAX}`);
  const allowed = checkOrigins(origin, hosts);
  const production = allowed[0];

  const checks: VerifyCheck[] = [];
  raw.forEach((item, i) => {
    const at = `verify check ${i + 1}`;
    if (!isRecord(item) || !keysAre(item, ['url', 'kind', 'expect'], ['url', 'kind', 'expect', 'viewport'], ['url', 'kind', 'expect', 'status'])) {
      problems.push(`${at} is not {url, kind, expect}, with a viewport or a status or without`);
      return;
    }
    if (!VERIFY_KINDS.includes(item.kind as VerifyKind)) {
      problems.push(`${at} has the unknown kind "${String(item.kind)}"`);
      return;
    }
    const kind = item.kind as VerifyKind;
    const list = Array.isArray(item.url);
    if (list && BROWSER_KINDS.includes(kind)) {
      problems.push(`${at} (${kind}): a list of URLs applies to status, header, text and markdown checks only`);
    } else if (list && (item.url as unknown[]).length === 0) {
      problems.push(`${at} has an empty list of URLs`);
    } else if (list && (item.url as unknown[]).length > VERIFY_URLS_MAX) {
      problems.push(`${at} lists ${(item.url as unknown[]).length} URLs, over ${VERIFY_URLS_MAX}`);
    } else {
      for (const [j, value] of (list ? (item.url as unknown[]) : [item.url]).entries()) {
        const which = list ? `${at} URL ${j + 1}` : at;
        let url: URL | undefined;
        try {
          url = new URL(String(value));
        } catch {
        }
        if (typeof value !== 'string' || !url) problems.push(list ? `${which} is not a full URL` : `${at} has no full URL`);
        else if (!allowed.includes(url.origin)) {
          problems.push(
            allowed.length === 1
              ? `${which} names ${url.origin}, not the production origin ${production}`
              : `${which} names ${url.origin}, which is none of the site's origins (${allowed.join(', ')})`,
          );
        }
      }
    }
    const wrong = expectProblem(kind, item.expect);
    if (wrong) problems.push(`${at} (${kind}): ${wrong}`);
    const hasViewport = Object.prototype.hasOwnProperty.call(item, 'viewport');
    if (hasViewport && !BROWSER_KINDS.includes(kind)) {
      problems.push(`${at} (${kind}): a viewport applies to selector and js checks only`);
    } else if (hasViewport && !parseViewport(item.viewport)) {
      problems.push(`${at} (${kind}): viewport ${show(item.viewport)} is not "<width>x<height>", each 100 to 4096`);
    }
    const hasStatus = Object.prototype.hasOwnProperty.call(item, 'status');
    if (hasStatus && !BODY_KINDS.includes(kind)) {
      problems.push(`${at} (${kind}): a status applies to text and markdown checks only`);
    } else if (hasStatus && !(Number.isInteger(item.status) && (item.status as number) >= 100 && (item.status as number) <= 599)) {
      problems.push(`${at} (${kind}): status ${show(item.status)} is not an HTTP status code, 100 to 599`);
    }
    checks.push({
      url: list ? (item.url as unknown[]).map(String) : String(item.url),
      kind,
      expect: item.expect,
      ...(hasViewport ? { viewport: String(item.viewport) } : {}),
      ...(hasStatus ? { status: item.status as number } : {}),
    });
  });
  return problems.length > 0 ? { checks: [], problems } : { checks, problems };
}

export const VERCEL_BYPASS_HEADER = 'x-vercel-protection-bypass';

export function onOrigin(checks: VerifyCheck[], origin: string): VerifyCheck[] {
  const target = new URL(origin);
  const swap = (value: string) => {
    const url = new URL(value);
    url.protocol = target.protocol;
    url.host = target.host;
    return url.toString();
  };
  return checks.map((check) => ({ ...check, url: Array.isArray(check.url) ? check.url.map(swap) : swap(check.url) }));
}

export function readOriginAs(value: string, from: string, to: string): string {
  if (from === to) return value;
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return value.replace(new RegExp(`${escaped}(?![A-Za-z0-9-]|\\.[A-Za-z0-9])`, 'g'), () => to);
}

function readJsonAs(value: unknown, from: string, to: string): unknown {
  if (typeof value === 'string') return readOriginAs(value, from, to);
  if (Array.isArray(value)) return value.map((item) => readJsonAs(item, from, to));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, readJsonAs(item, from, to)]));
  }
  return value;
}

const REDIRECTS_MAX = 10;

export function bypassFetch(origin: string, secret: string, base: typeof fetch = fetch): typeof fetch {
  const allowed = new URL(origin).origin;
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    let url = new URL(input instanceof Request ? input.url : String(input));
    for (let hop = 0; ; hop++) {
      const headers = new Headers(init.headers);
      if (url.origin === allowed) headers.set(VERCEL_BYPASS_HEADER, secret);
      else headers.delete(VERCEL_BYPASS_HEADER);
      const res = await base(url, { ...init, headers, redirect: 'manual' });
      const location = res.headers.get('location');
      if (init.redirect === 'manual' || res.status < 300 || res.status > 399 || !location || hop >= REDIRECTS_MAX) {
        return res;
      }
      url = new URL(location, url);
    }
  }) as typeof fetch;
}

export interface PageProbe {
  evaluate(url: string, expression: string, viewport: Viewport): Promise<unknown>;
}

export interface CheckRunner {
  fetch: typeof fetch;
  openProbe: () => Promise<PageProbe & { close(): Promise<void> }>;
  userAgent: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  readAs?: { from: string; to: string };
}

export class CheckUnavailable extends Error {
  override name = 'CheckUnavailable';
}

export class CheckBroken extends Error {
  override name = 'CheckBroken';
}

export class CheckDisallowed extends Error {
  override name = 'CheckDisallowed';
}

const BODY_MAX = 5_000_000;
const show = (value: unknown) => JSON.stringify(value) ?? 'undefined';
const clip = (text: string, max = 300) => (text.length > max ? `${text.slice(0, max)}…` : text);

function occurrences(body: string, needle: string): number {
  let count = 0;
  for (let at = body.indexOf(needle); at >= 0; at = body.indexOf(needle, at + needle.length)) count++;
  return count;
}

type Verdict = Pick<VerifyCheckResult, 'pass' | 'expected' | 'measured' | 'viewport'>;

function judgeText(body: string, expect: Record<string, unknown>): Verdict {
  if ('contains' in expect) {
    const count = occurrences(body, String(expect.contains));
    return { pass: count > 0, expected: `contains ${show(expect.contains)}`, measured: `${count} occurrences` };
  }
  if ('of' in expect) {
    const count = occurrences(body, String(expect.of));
    return {
      pass: count === expect.count,
      expected: `${expect.count} occurrences of ${show(expect.of)}`,
      measured: `${count} occurrences`,
    };
  }
  const match = new RegExp(String(expect.capture)).exec(body);
  const captured = match ? (match[1] ?? match[0]) : null;
  return {
    pass: captured === expect.equals,
    expected: `${show(expect.capture)} captures ${show(expect.equals)}`,
    measured: captured === null ? 'no match' : clip(show(captured)),
  };
}

function selectorExpression(expect: Record<string, unknown>): string {
  const selector = JSON.stringify(expect.selector);
  if ('count' in expect) return `document.querySelectorAll(${selector}).length`;
  if ('text' in expect) {
    return `(() => { const el = document.querySelector(${selector}); return el ? el.textContent.replace(/\\s+/g, ' ').trim() : null; })()`;
  }
  return `(() => { const el = document.querySelector(${selector}); return el ? el.getAttribute(${JSON.stringify(expect.attribute)}) : null; })()`;
}

function judgeSelector(value: unknown, expect: Record<string, unknown>): Verdict {
  const selector = show(expect.selector);
  if ('count' in expect) {
    return { pass: value === expect.count, expected: `${expect.count} elements match ${selector}`, measured: `${show(value)} elements` };
  }
  const missing = value === null ? 'no element matches' : null;
  if ('text' in expect) {
    return { pass: value === expect.text, expected: `${selector} has the text ${show(expect.text)}`, measured: missing ?? clip(show(value)) };
  }
  return {
    pass: value === expect.equals,
    expected: `${selector} has ${String(expect.attribute)}=${show(expect.equals)}`,
    measured: missing ?? clip(show(value)),
  };
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const [ka, kb] = [Object.keys(a), Object.keys(b)];
  return ka.length === kb.length && ka.every((k) => sameJson((a as any)[k], (b as any)[k]));
}

export async function runChecks(checks: VerifyCheck[], runner: CheckRunner): Promise<VerifyCheckResult[]> {
  const timeoutMs = runner.timeoutMs ?? 30_000;
  const signal = runner.signal;
  let probe: (PageProbe & { close(): Promise<void> }) | undefined;
  const onAbort = () => void probe?.close().catch(() => {});
  const stopped = () => signal?.throwIfAborted();

  const read = (text: string): string => (runner.readAs ? readOriginAs(text, runner.readAs.from, runner.readAs.to) : text);
  const readValue = (value: unknown): unknown => (runner.readAs ? readJsonAs(value, runner.readAs.from, runner.readAs.to) : value);

  const request = async (url: string, init: RequestInit = {}): Promise<Response> => {
    try {
      return await runner.fetch(url, {
        ...init,
        headers: { 'User-Agent': runner.userAgent, ...(init.headers ?? {}) },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      stopped();
      throw new CheckUnavailable(`${url} did not answer: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const robotsToken = runner.userAgent.split('/')[0];
  const robotsByOrigin = new Map<string, ParsedRobots | null>();
  const robotsFor = async (origin: string): Promise<ParsedRobots | null> => {
    const known = robotsByOrigin.get(origin);
    if (known !== undefined) return known;
    const url = `${origin}/robots.txt`;
    const res = await request(url);
    const html = (res.headers.get('content-type') ?? '').toLowerCase().includes('text/html');
    const readable = res.status === 200 && !html;
    const robots = readable ? parseRobots((await res.text()).slice(0, BODY_MAX)) : null;
    if (!readable) await res.body?.cancel().catch(() => {});
    if (res.status >= 500) throw new CheckUnavailable(`${url} answered ${res.status}, so no page there may be requested`);
    robotsByOrigin.set(origin, robots);
    return robots;
  };

  const disallowedBy = async (url: string): Promise<string | null> => {
    const { origin, pathname, search } = new URL(url);
    if (pathname === '/robots.txt') return null;
    const robots = await robotsFor(origin);
    const verdict = robots && isAllowed(robots, robotsToken, `${pathname}${search}`);
    if (!verdict || verdict.allowed) return null;
    return `${origin}/robots.txt disallows ${url} to ${robotsToken}${verdict.rule ? ` ("Disallow: ${verdict.rule.path}")` : ''}`;
  };

  const requireAllowed = async (): Promise<void> => {
    const refused: string[] = [];
    for (const [i, check] of checks.entries()) {
      for (const url of checkUrls(check.url)) {
        stopped();
        const reason = await disallowedBy(url);
        if (reason) refused.push(`check ${i + 1}: ${reason}`);
      }
    }
    if (refused.length > 0) throw new CheckDisallowed(`not checked, and no page was requested: ${refused.join('; ')}`);
  };

  const follow = async (start: string, init: RequestInit): Promise<Response> => {
    let url = start;
    for (let hop = 0; ; hop++) {
      const res = await request(url, { ...init, redirect: 'manual' });
      const location = res.headers.get('location');
      if (init.redirect === 'manual' || res.status < 300 || res.status > 399 || !location) return res;
      await res.body?.cancel().catch(() => {});
      if (hop >= REDIRECTS_MAX) throw new CheckUnavailable(`${start} redirected more than ${REDIRECTS_MAX} times`);
      url = new URL(location, url).href;
      const reason = await disallowedBy(url);
      if (reason) throw new CheckDisallowed(`not checked: ${start} redirects, and ${reason}`);
    }
  };

  const get = async (check: VerifyCheck, url: string, init: RequestInit = {}): Promise<Response> => {
    const res = await follow(url, init);
    if (res.status >= 500 && !(check.kind === 'status' && check.expect === res.status)) {
      throw new CheckUnavailable(`${url} answered ${res.status}`);
    }
    return res;
  };

  const judge = async (check: VerifyCheck, url: string): Promise<Verdict> => {
    const expect = check.expect as Record<string, unknown>;
    switch (check.kind) {
      case 'status': {
        const res = await get(check, url, { redirect: 'manual' });
        return { pass: res.status === check.expect, expected: `status ${String(check.expect)}`, measured: `status ${res.status}` };
      }
      case 'header': {
        const res = await get(check, url);
        const raw = res.headers.get(String(expect.name));
        const value = raw === null ? null : read(raw);
        const measured = value === null ? 'absent' : clip(show(value));
        if ('absent' in expect) return { pass: value === null, expected: `no ${String(expect.name)} header`, measured };
        if ('equals' in expect) {
          return { pass: value === expect.equals, expected: `${String(expect.name)}: ${show(expect.equals)}`, measured };
        }
        return {
          pass: value !== null && value.includes(String(expect.contains)),
          expected: `${String(expect.name)} contains ${show(expect.contains)}`,
          measured,
        };
      }
      case 'text':
      case 'markdown': {
        const markdown = check.kind === 'markdown';
        const res = await get(check, url, markdown ? { headers: { Accept: 'text/markdown' } } : {});
        const type = (res.headers.get('content-type') ?? '').toLowerCase();
        const verdict = judgeText(read((await res.text()).slice(0, BODY_MAX)), expect);
        const wanted = check.status ?? 200;
        if (wanted !== 200) verdict.expected = `${verdict.expected}, on status ${wanted}`;
        if (res.status !== wanted) return { ...verdict, pass: false, measured: `status ${res.status}` };
        if (markdown && !type.includes('text/markdown')) {
          return { ...verdict, pass: false, measured: `content-type ${clip(show(type))}, not markdown` };
        }
        return verdict;
      }
      case 'selector':
      case 'js': {
        probe ??= await runner.openProbe();
        stopped();
        const expression = check.kind === 'js' ? String(expect.expression) : selectorExpression(expect);
        const viewport = check.viewport ?? DEFAULT_VIEWPORT;
        const size = parseViewport(viewport);
        if (!size) throw new CheckBroken(`viewport ${show(viewport)} is not "<width>x<height>"`);
        const value = readValue(await probe.evaluate(url, expression, size));
        if (check.kind === 'selector') return { ...judgeSelector(value, expect), viewport };
        return {
          pass: sameJson(value, expect.equals),
          expected: `${clip(String(expect.expression))} is ${show(expect.equals)}`,
          measured: clip(show(value)),
          viewport,
        };
      }
    }
  };

  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await requireAllowed();
    const results: VerifyCheckResult[] = [];
    for (const [i, check] of checks.entries()) {
      stopped();
      const row = { n: i + 1, url: check.url, kind: check.kind };
      if (!Array.isArray(check.url)) {
        results.push({ ...row, ...(await judge(check, check.url)) });
        continue;
      }
      const verdicts: (Verdict & { url: string })[] = [];
      for (const url of check.url) verdicts.push({ url, ...(await judge(check, url)) });
      const failed = verdicts.filter((verdict) => !verdict.pass);
      const passed = `${verdicts.length - failed.length} of ${verdicts.length} pass`;
      results.push({
        ...row,
        pass: failed.length === 0,
        expected: verdicts[0].expected,
        measured: failed.length === 0 ? passed : `${passed}; failed: ${failed.map((f) => `${f.url} (${f.measured})`).join(', ')}`,
      });
    }
    return results;
  } catch (err) {
    stopped();
    throw err;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await probe?.close().catch(() => {});
  }
}
