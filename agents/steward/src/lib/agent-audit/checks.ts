import {
  AUDIT_USER_AGENT,
  AUDIT_VERSION,
  BLOCKED_REASON_MARKERS,
  BlockedTargetError,
  BudgetExhaustedError,
  SafeFetcher,
  type FetchPolicy,
  type SafeResponse,
} from './safe-fetch.js';
import { AI_AGENTS, isAllowed, parseRobots, type ParsedRobots } from './robots.js';
import type { DeepOptions } from './deep.js';
import {
  SCHEMA_VERSION,
  countByCategory,
  countByDecisionClass,
  evidenceHeaders,
  excerpt,
  type AuditResult,
  type CheckCategory,
  type CheckEvidence,
  type CheckResult,
  type CheckStatus,
  type DecisionClass,
  type ReportIntegrity,
  type Severity,
} from './result.js';
import { reportIntegrity } from './report-shape.js';
import { describeFigure, measureReadingBudget, READING_BUDGET_CHARS } from './reading-budget.js';

export const RUN_FAILURE_MARKERS = Object.freeze({
  budgetExhausted: 'ran out of its time budget',
  robotsDisallowsAuditor: 'robots.txt disallows this auditor at the site root',
});

export const FAILURE_MARKERS = Object.freeze({ ...RUN_FAILURE_MARKERS, ...BLOCKED_REASON_MARKERS });

export const AUDIT_AGENT_TOKEN = 'steward-audit';

export const TOOL_NAME = AUDIT_AGENT_TOKEN;

export const TOOL_VERSION = AUDIT_VERSION;

type GetOutcome =
  | { kind: 'ok'; res: SafeResponse }
  | { kind: 'robots'; url: string; detail: string }
  | { kind: 'error'; url: string; message: string; fatal: boolean };

class AuditContext {
  robots: ParsedRobots | null = null;
  readonly notes: string[] = [];
  aborted: string | null = null;
  private readonly robotsByOrigin = new Map<string, ParsedRobots | null>();

  constructor(
    readonly origin: string,
    readonly fetcher: SafeFetcher,
  ) {}

  url(pathOrUrl: string): string {
    return new URL(pathOrUrl, this.origin).href;
  }

  setRobots(robots: ParsedRobots | null): void {
    this.robots = robots;
    this.robotsByOrigin.set(this.origin, robots);
  }

  private async robotsFor(origin: string): Promise<ParsedRobots | null> {
    const cached = this.robotsByOrigin.get(origin);
    if (cached !== undefined) return cached;
    let parsed: ParsedRobots | null = null;
    try {
      const res = await this.fetcher.fetch(new URL('/robots.txt', origin).href);
      if (res.status === 200 && !(res.headers['content-type'] ?? '').toLowerCase().includes('text/html')) {
        parsed = parseRobots(res.body);
      }
    } catch {
      this.fetcher.throwIfStopped();
      parsed = null;
    }
    this.robotsByOrigin.set(origin, parsed);
    return parsed;
  }

  async robotsDetail(url: string): Promise<string | null> {
    const target = new URL(url);
    const robots =
      target.origin === this.origin ? this.robots : await this.robotsFor(target.origin);
    if (!robots) return null;
    const verdict = isAllowed(robots, AUDIT_AGENT_TOKEN, `${target.pathname}${target.search}`);
    if (verdict.allowed) return null;
    const rule = verdict.rule;
    const whose = target.origin === this.origin ? 'robots.txt' : `${target.origin}/robots.txt`;
    return rule
      ? `${whose}: "Disallow: ${rule.path}" under User-agent: ${rule.agents.join(', ')}`
      : `${whose} disallows it`;
  }

  async get(pathOrUrl: string, headers?: Record<string, string>): Promise<GetOutcome> {
    const url = this.url(pathOrUrl);
    this.fetcher.throwIfStopped();
    if (this.aborted) return { kind: 'error', url, message: this.aborted, fatal: true };

    const detail = await this.robotsDetail(url);
    if (detail) return { kind: 'robots', url, detail };

    try {
      return { kind: 'ok', res: await this.fetcher.fetch(url, { headers }) };
    } catch (err) {
      this.fetcher.throwIfStopped();
      if (err instanceof BudgetExhaustedError) {
        this.aborted = `the audit ${RUN_FAILURE_MARKERS.budgetExhausted}`;
        return { kind: 'error', url, message: this.aborted, fatal: true };
      }
      if (err instanceof BlockedTargetError) {
        return { kind: 'error', url, message: err.reason, fatal: false };
      }
      return {
        kind: 'error',
        url,
        message: err instanceof Error ? err.message : String(err),
        fatal: false,
      };
    }
  }
}

function evidenceOf(
  res: SafeResponse,
  headerNames: string[] = ['content-type'],
  label?: string,
): CheckEvidence {
  const headers: Record<string, string> = {};
  for (const name of headerNames) {
    const value = res.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  const ev: CheckEvidence = { url: res.url, status: res.status, headers: evidenceHeaders(headers) };
  if (res.body) ev.excerpt = excerpt(res.body);
  const notes = [
    label,
    res.redirects.length ? `redirected via ${res.redirects.join(' → ')}` : null,
  ].filter(Boolean);
  if (notes.length) ev.note = notes.join('; ');
  return ev;
}

function contentType(res: SafeResponse): string {
  return (res.headers['content-type'] ?? '').toLowerCase();
}

function looksLikeHtml(res: SafeResponse): boolean {
  if (contentType(res).includes('text/html')) return true;
  return /^\s*(<!doctype html|<html[\s>])/i.test(res.body);
}

interface CheckSpec {
  id: string;
  title: string;
  category: CheckCategory;
  severity: Severity;
  decisionClass: DecisionClass;
}

function result(
  spec: CheckSpec,
  status: CheckStatus,
  observed: string,
  evidence: CheckEvidence[] = [],
  fix?: string,
): CheckResult {
  return { ...spec, status, observed, evidence, ...(fix ? { fix } : {}) };
}

function fromFailedGet(spec: CheckSpec, outcome: Exclude<GetOutcome, { kind: 'ok' }>): CheckResult {
  if (outcome.kind === 'robots') {
    return result(spec, 'not-applicable', `not fetched — ${outcome.detail}`, [
      { url: outcome.url, note: outcome.detail },
    ]);
  }
  return result(spec, 'error', `could not fetch: ${outcome.message}`, [
    { url: outcome.url, note: outcome.message },
  ]);
}

const ROBOTS: CheckSpec = {
  id: 'robots-txt',
  title: 'robots.txt exists and parses',
  category: 'crawlability',
  severity: 'medium',
  decisionClass: 'bestPractice',
};

async function checkRobots(ctx: AuditContext): Promise<CheckResult> {
  const outcome = await ctx.get('/robots.txt');
  if (outcome.kind !== 'ok') {
    ctx.notes.push(
      'robots.txt could not be read, so the audit fetched every path it wanted. ' +
        'A site that meant to restrict this auditor did not get the chance.',
    );
    return fromFailedGet(ROBOTS, outcome);
  }
  const res = outcome.res;
  const ev = [evidenceOf(res)];

  if (res.status === 404 || res.status === 410) {
    return result(
      ROBOTS,
      'fail',
      `${res.status} — the origin serves no robots.txt`,
      ev,
      'Add a robots.txt at the site root. Without one there is nowhere to declare your sitemap, ' +
        'and nowhere to say which AI agents may read the site — every agent has to guess, and they guess differently.',
    );
  }
  if (res.status !== 200) {
    return result(
      ROBOTS,
      'fail',
      `robots.txt returned ${res.status}`,
      ev,
      'Serve robots.txt with a 200 status. Crawlers treat a 5xx as "the whole site is off limits", ' +
        'so an erroring robots.txt is worse than a missing one.',
    );
  }
  if (looksLikeHtml(res)) {
    return result(
      ROBOTS,
      'fail',
      'robots.txt returns an HTML page, not a robots file',
      ev,
      'The path answers 200 with HTML, which usually means the site has no robots.txt and the ' +
        'framework is serving its catch-all page. Serve a real text/plain robots.txt at /robots.txt.',
    );
  }

  const parsed = parseRobots(res.body);
  ctx.setRobots(parsed);
  const ourVerdict = isAllowed(parsed, AUDIT_AGENT_TOKEN, '/');
  if (!ourVerdict.allowed) {
    ctx.notes.push(
      `${RUN_FAILURE_MARKERS.robotsDisallowsAuditor}; the checks below that needed a fetch ` +
        'are reported as not-applicable rather than failed.',
    );
  }

  if (parsed.malformedLines.length > 0) {
    return result(
      ROBOTS,
      'fail',
      `parses, but ${parsed.malformedLines.length} line(s) are not valid robots.txt directives`,
      [
        ...ev,
        {
          url: res.url,
          note: parsed.malformedLines.map((l) => `line ${l.line}: "${l.text}"`).join('; '),
        },
      ],
      'Every non-comment line must be "Field: value", and Allow/Disallow lines must come after a ' +
        'User-agent line. Crawlers skip lines they cannot parse, so a rule in a malformed line is a ' +
        'rule nobody is following.',
    );
  }

  return result(
    ROBOTS,
    'pass',
    `200, ${parsed.groups.length} user-agent group(s), ${parsed.sitemaps.length} sitemap declaration(s)`,
    ev,
  );
}

const AI_RULES: CheckSpec = {
  id: 'robots-ai-agents',
  title: 'robots.txt lets user-triggered AI agents read the site',
  category: 'crawlability',
  severity: 'high',
  decisionClass: 'provenBlocker',
};

function checkAiAgents(ctx: AuditContext): CheckResult {
  const robots = ctx.robots;
  if (!robots) {
    return result(AI_RULES, 'not-applicable', 'no readable robots.txt, so nothing is blocked');
  }

  const blocked = AI_AGENTS.filter((agent) => !isAllowed(robots, agent.token, '/').allowed);
  const blockedUserTriggered = blocked.filter((a) => a.kind === 'user-triggered');
  const blockedCrawlers = blocked.filter((a) => a.kind === 'crawler');
  const ev: CheckEvidence[] = blocked.map((agent) => {
    const rule = isAllowed(robots, agent.token, '/').rule;
    return {
      note: `${agent.token} (${agent.operator}, ${agent.kind}) is blocked at / by ${
        rule ? `"Disallow: ${rule.path}" under User-agent: ${rule.agents.join(', ')}` : 'a rule'
      }`,
    };
  });

  if (blockedUserTriggered.length > 0) {
    return result(
      AI_RULES,
      'fail',
      `${blockedUserTriggered.map((a) => a.token).join(', ')} cannot fetch the site root`,
      ev,
      `Allow the user-triggered fetchers — ${blockedUserTriggered
        .map((a) => a.token)
        .join(', ')} — even if you block the training crawlers. These agents fetch a page only ` +
        'because a person just asked about it, one page at a time. Blocking them does not protect ' +
        'the site from training corpora; it means the assistant standing in front of your reader ' +
        'has to answer from memory instead of from your page.',
    );
  }

  const observed =
    blockedCrawlers.length > 0
      ? `user-triggered agents are allowed; ${blockedCrawlers.length} training/index crawler(s) are blocked (${blockedCrawlers
          .map((a) => a.token)
          .join(', ')})`
      : `all ${AI_AGENTS.length} named AI agents may fetch the site root`;
  return result(AI_RULES, 'pass', observed, ev);
}

const CONTENT_SIGNALS: CheckSpec = {
  id: 'content-signals',
  title: 'Content Signals preferences are declared',
  category: 'crawlability',
  severity: 'low',
  decisionClass: 'emergingConvention',
};

function checkContentSignals(ctx: AuditContext, homepage: SafeResponse | null): CheckResult {
  const robots = ctx.robots;
  const fromRobots = robots?.contentSignals ?? [];
  const header = homepage?.headers['content-signal'];
  const evidence: CheckEvidence[] = [
    ...fromRobots.map((value) => ({ url: ctx.url('/robots.txt'), note: `Content-Signal: ${value}` })),
    ...(header && homepage
      ? [
          {
            url: homepage.url,
            status: homepage.status,
            headers: evidenceHeaders({ 'content-signal': header }),
          },
        ]
      : []),
  ];

  if (fromRobots.length > 0) {
    return result(
      CONTENT_SIGNALS,
      'pass',
      `declares ${fromRobots.length} Content-Signal line(s) in robots.txt` +
        (header ? ', and repeats the signal as a response header' : ''),
      evidence,
    );
  }
  if (header) {
    return result(
      CONTENT_SIGNALS,
      'pass',
      'the signal is expressed as a Content-Signal response header, but not in robots.txt, so a ' +
        'crawler that reads robots.txt to decide whether to fetch at all never sees it',
      evidence,
    );
  }
  if (!robots) {
    return result(
      CONTENT_SIGNALS,
      'not-applicable',
      'no readable robots.txt, and no Content-Signal response header',
    );
  }
  return result(
    CONTENT_SIGNALS,
    'fail',
    'no Content-Signal directive in robots.txt, and no Content-Signal response header',
    [],
    'Optional, and new. A "Content-Signal:" line in robots.txt states separately whether your ' +
      'content may be used for search indexing, for AI input (answering a question with a ' +
      'citation), and for AI training. Without it, an agent that wants to respect your wishes ' +
      'only has Allow/Disallow, which cannot express "quote me, do not train on me".',
  );
}

const SITEMAP: CheckSpec = {
  id: 'sitemap',
  title: 'A sitemap is declared in robots.txt and fetchable',
  category: 'crawlability',
  severity: 'high',
  decisionClass: 'bestPractice',
};

interface SitemapOutcome {
  check: CheckResult;
  urls: string[];
}

function extractLocs(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
}

const SITEMAP_CANDIDATE_LIMIT = 3;

async function checkSitemap(ctx: AuditContext): Promise<SitemapOutcome> {
  const declared = ctx.robots?.sitemaps ?? [];
  const all = declared.length > 0 ? declared : ['/sitemap-index.xml', '/sitemap.xml'];
  const candidates = all.slice(0, SITEMAP_CANDIDATE_LIMIT);
  const evidence: CheckEvidence[] = [];
  if (all.length > candidates.length) {
    evidence.push({
      note: `robots.txt declares ${all.length} sitemaps; only the first ${candidates.length} were fetched`,
    });
  }
  let blockedByRobots = 0;

  for (const candidate of candidates) {
    const outcome = await ctx.get(candidate);
    if (outcome.kind !== 'ok') {
      if (outcome.kind === 'robots') blockedByRobots++;
      evidence.push(
        outcome.kind === 'robots'
          ? { url: outcome.url, note: outcome.detail }
          : { url: outcome.url, note: outcome.message },
      );
      if (outcome.kind === 'error' && outcome.fatal) break;
      continue;
    }
    const res = outcome.res;
    evidence.push(evidenceOf(res));
    if (res.status !== 200) continue;
    if (!/<(urlset|sitemapindex)[\s>]/i.test(res.body)) continue;

    let urls = extractLocs(res.body);
    if (/<sitemapindex[\s>]/i.test(res.body) && urls.length > 0) {
      const sub = await ctx.get(urls[0]);
      if (sub.kind === 'ok' && sub.res.status === 200) {
        evidence.push(evidenceOf(sub.res));
        urls = extractLocs(sub.res.body);
      } else {
        return {
          check: result(
            SITEMAP,
            'fail',
            `the sitemap index at ${res.url} names ${urls.length} sitemap(s), but the first one could not be read`,
            evidence,
            'Every sitemap listed in a sitemap index has to be fetchable at the URL given. ' +
              'A crawler that follows the index and hits a dead entry indexes nothing.',
          ),
          urls: [],
        };
      }
    }

    if (urls.length === 0) {
      return {
        check: result(
          SITEMAP,
          'fail',
          `${res.url} is a valid sitemap but lists no URLs`,
          evidence,
          'The sitemap parses but is empty, so it tells a crawler nothing. Generate it from your ' +
            'published pages at build time rather than committing a placeholder.',
        ),
        urls: [],
      };
    }

    if (declared.length === 0) {
      return {
        check: result(
          SITEMAP,
          'fail',
          `a sitemap with ${urls.length} URLs exists at ${res.url}, but robots.txt does not declare it`,
          evidence,
          `Add "Sitemap: ${res.url}" to robots.txt. The file was only found here by guessing at ` +
            'conventional filenames; an agent reading robots.txt for the site map finds nothing.',
        ),
        urls,
      };
    }

    return {
      check: result(SITEMAP, 'pass', `declared in robots.txt, ${urls.length} URLs listed`, evidence),
      urls,
    };
  }

  if (blockedByRobots === candidates.length) {
    return {
      check: result(SITEMAP, 'not-applicable', 'every candidate sitemap URL is disallowed to this auditor', evidence),
      urls: [],
    };
  }

  return {
    check: result(
      SITEMAP,
      'fail',
      declared.length > 0
        ? `robots.txt declares ${declared.length} sitemap(s), none of which returned a valid sitemap`
        : 'no sitemap declared in robots.txt, and none at the conventional paths',
      evidence,
      'Publish an XML sitemap and declare it with a "Sitemap:" line in robots.txt. It is the only ' +
        'machine-readable list of what pages exist; without it a crawler discovers pages by ' +
        'following links, and anything not linked from the homepage may never be found.',
    ),
    urls: [],
  };
}

const LLMS_TXT: CheckSpec = {
  id: 'llms-txt',
  title: 'llms.txt exists and follows the spec',
  category: 'discovery',
  severity: 'medium',
  decisionClass: 'emergingConvention',
};

export interface OffFormatListItem {
  text: string;
  links: Array<{ title: string; url: string }>;
}

interface LlmsOutcome {
  check: CheckResult;
  links: Array<{ title: string; url: string }>;
  offFormatItems: OffFormatListItem[];
  parsed: boolean;
}

const LINK_SCAN_MAX = 2000;

function markdownLinksIn(line: string): Array<{ title: string; url: string }> {
  const scanned = line.length > LINK_SCAN_MAX ? line.slice(0, LINK_SCAN_MAX) : line;
  return [...scanned.matchAll(/\[([^[\]]*)\]\(([^)\s]+)(?:\s[^)]*)?\)/g)].map((m) => ({
    title: m[1].trim(),
    url: m[2].trim(),
  }));
}

export function parseLlmsTxt(text: string): {
  title: string | null;
  summary: string | null;
  sections: string[];
  links: Array<{ title: string; url: string }>;
  offFormatItems: OffFormatListItem[];
} {
  let title: string | null = null;
  let summary: string | null = null;
  const sections: string[] = [];
  const links: Array<{ title: string; url: string }> = [];
  const offFormatItems: OffFormatListItem[] = [];
  let inSection = false;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (!title && line.startsWith('# ')) {
      title = line.slice(2).trim();
      continue;
    }
    if (title && !summary && line.startsWith('> ')) {
      summary = line.slice(2).trim();
      continue;
    }
    if (line.startsWith('## ')) {
      sections.push(line.slice(3).trim());
      inSection = true;
      continue;
    }
    if (inSection && /^[-*]\s/.test(line)) {
      const m = /^[-*]\s+\[([^\]]*)\]\(([^)]+)\)/.exec(line);
      if (m) links.push({ title: m[1].trim(), url: m[2].trim() });
      else offFormatItems.push({ text: line.slice(0, 120), links: markdownLinksIn(line) });
    }
  }
  return { title, summary, sections, links, offFormatItems };
}

async function checkLlmsTxt(ctx: AuditContext): Promise<LlmsOutcome> {
  const outcome = await ctx.get('/llms.txt');
  const nothing = { links: [], offFormatItems: [], parsed: false };
  if (outcome.kind !== 'ok') return { check: fromFailedGet(LLMS_TXT, outcome), ...nothing };
  const res = outcome.res;
  const ev = [evidenceOf(res)];
  const missingFix =
    'Publish /llms.txt: an H1 with the site name, a one-line summary in a blockquote, then "##" ' +
    'sections of markdown links to the pages worth reading, each with a short note. It is the ' +
    'index an agent reads instead of crawling, and it is where you decide what represents you.';

  if (res.status !== 200) {
    return { check: result(LLMS_TXT, 'fail', `${res.status} — no llms.txt`, ev, missingFix), ...nothing };
  }
  if (looksLikeHtml(res)) {
    return {
      check: result(
        LLMS_TXT,
        'fail',
        'llms.txt returns an HTML page, so the file does not really exist',
        ev,
        `${missingFix} The path currently answers 200 with the site's HTML, which a checker that ` +
          'only looks at status codes would report as a pass.',
      ),
      ...nothing,
    };
  }

  const parsed = parseLlmsTxt(res.body);
  const problems: string[] = [];
  if (!parsed.title) problems.push('no H1 title line');
  if (parsed.links.length === 0) problems.push('no links in any section');
  if (problems.length > 0) {
    return {
      check: result(
        LLMS_TXT,
        'fail',
        `200, but ${problems.join('; ')}`,
        ev,
        'The file exists but does not follow the llms.txt format, so a parser reading it gets less ' +
          'than the text suggests. It needs "# Title" on the first line, and every list item under ' +
          'a "##" heading in the form "- [Name](https://…): note".',
      ),
      links: parsed.links,
      offFormatItems: parsed.offFormatItems,
      parsed: true,
    };
  }

  return {
    check: result(
      LLMS_TXT,
      'pass',
      `200, "${parsed.title}", ${parsed.sections.length} section(s), ${parsed.links.length} link(s)`,
      ev,
    ),
    links: parsed.links,
    offFormatItems: parsed.offFormatItems,
    parsed: true,
  };
}

const LLMS_LINKS: CheckSpec = {
  id: 'llms-txt-links',
  title: 'The links in llms.txt resolve',
  category: 'discovery',
  severity: 'medium',
  decisionClass: 'conditional',
};

const LLMS_LINK_SAMPLE = 3;

async function checkLlmsLinks(
  ctx: AuditContext,
  links: Array<{ title: string; url: string }>,
): Promise<CheckResult> {
  if (links.length === 0) {
    return result(LLMS_LINKS, 'not-applicable', 'no llms.txt links to follow');
  }
  const sample = links.slice(0, LLMS_LINK_SAMPLE);
  const evidence: CheckEvidence[] = [];
  const dead: string[] = [];
  let fetched = 0;
  let blockedByRobots = 0;

  for (const link of sample) {
    const outcome = await ctx.get(link.url);
    if (outcome.kind === 'robots') {
      blockedByRobots++;
      evidence.push({ url: outcome.url, note: outcome.detail });
      continue;
    }
    if (outcome.kind === 'error') {
      dead.push(`${link.url} (${outcome.message})`);
      evidence.push({ url: outcome.url, note: outcome.message });
      if (outcome.fatal) break;
      continue;
    }
    fetched++;
    evidence.push(evidenceOf(outcome.res));
    if (outcome.res.status !== 200) dead.push(`${link.url} (${outcome.res.status})`);
  }

  if (dead.length > 0) {
    return result(
      LLMS_LINKS,
      'fail',
      `${dead.length} of the first ${sample.length} llms.txt link(s) do not resolve: ${dead.join(', ')}`,
      evidence,
      'Every URL in llms.txt has to return 200. An agent that follows a dead link from your own ' +
        'index learns that the index is stale and falls back to crawling, which is what llms.txt ' +
        'was supposed to save it from. Generate the file from your published content at build time.',
    );
  }
  if (fetched === 0) {
    return result(
      LLMS_LINKS,
      'not-applicable',
      `all ${blockedByRobots} sampled link(s) are disallowed to this auditor by robots.txt`,
      evidence,
    );
  }
  return result(
    LLMS_LINKS,
    'pass',
    `all ${fetched} sampled link(s) return 200 (${links.length} link(s) in the file, ` +
      `${sample.length} sampled)` +
      (blockedByRobots > 0 ? `; ${blockedByRobots} of the sample was disallowed by robots.txt` : ''),
    evidence,
  );
}

const LLMS_LIST_ITEMS: CheckSpec = {
  id: 'llms-txt-list-items',
  title: 'Every llms.txt list item leads with a markdown link',
  category: 'discovery',
  severity: 'low',
  decisionClass: 'conditional',
};

function checkLlmsListItems(llms: LlmsOutcome): CheckResult {
  if (!llms.parsed) return result(LLMS_LIST_ITEMS, 'not-applicable', 'no llms.txt to read');
  if (llms.offFormatItems.length === 0) {
    return result(LLMS_LIST_ITEMS, 'pass', `all ${llms.links.length} list item(s) lead with a markdown link`);
  }

  const proseOnly = llms.offFormatItems.filter((item) => item.links.length === 0);
  const linksNotLeading = llms.offFormatItems.filter((item) => item.links.length > 0);
  const observed = [
    proseOnly.length > 0 ? `${proseOnly.length} list item(s) contain no link at all` : null,
    linksNotLeading.length > 0
      ? `${linksNotLeading.length} list item(s) carry ${linksNotLeading.reduce(
          (n, item) => n + item.links.length,
          0,
        )} link(s) but do not lead with one`
      : null,
  ]
    .filter(Boolean)
    .join('; ');

  const fix = [
    'Put a link at the front of every bullet under a "##" heading, in the form ' +
      '"- [Name](https://…): note", which is the shape the format specifies.',
    proseOnly.length > 0
      ? 'A bullet with no link in it has nothing for a client to collect, so it is invisible to the ' +
        'reader the file was written for. If the thing has no URL of its own, either link to the ' +
        "page that describes it or move the line into the section's intro prose."
      : null,
    linksNotLeading.length > 0
      ? 'A bullet whose links sit inside a sentence is not invisible — a lenient reader will still ' +
        'find them — but which link is the item, and which is an aside, is left to the reader to ' +
        'guess, and a strict reader that takes the leading link as the item finds none.'
      : null,
  ]
    .filter(Boolean)
    .join(' ');

  return result(
    LLMS_LIST_ITEMS,
    'fail',
    observed,
    llms.offFormatItems.map((item) => ({
      note:
        item.links.length === 0
          ? `no link: ${item.text}`
          : `${item.links.length} link(s), none leading: ${item.text}`,
    })),
    fix,
  );
}

const AGENTS_MD: CheckSpec = {
  id: 'agents-md',
  title: 'agents.md exists and is markdown',
  category: 'discovery',
  severity: 'medium',
  decisionClass: 'bestPractice',
};

async function checkAgentsMd(ctx: AuditContext): Promise<CheckResult> {
  const outcome = await ctx.get('/agents.md');
  if (outcome.kind !== 'ok') return fromFailedGet(AGENTS_MD, outcome);
  const res = outcome.res;
  const ev = [evidenceOf(res)];
  const fix =
    'Publish /agents.md: a short brief addressed to an AI agent visiting the site — what this site ' +
    'is, which URLs matter, what machine-readable formats exist, and what you would like an agent ' +
    'to do or not do. llms.txt is an index; agents.md is the instructions that go with it.';

  if (res.status !== 200) return result(AGENTS_MD, 'fail', `${res.status} — no agents.md`, ev, fix);
  if (looksLikeHtml(res)) {
    return result(
      AGENTS_MD,
      'fail',
      'agents.md returns an HTML page, so the file does not really exist',
      ev,
      `${fix} The path currently answers 200 with HTML, which a presence-only checker reports as a pass.`,
    );
  }
  if (res.body.trim().length < 40) {
    return result(AGENTS_MD, 'fail', `200, but the body is ${res.body.trim().length} characters`, ev, fix);
  }
  return result(
    AGENTS_MD,
    'pass',
    `200 ${contentType(res) || 'no content-type'}, ${res.body.trim().split(/\s+/).length} words`,
    ev,
  );
}

const MCP_DISCOVERY: CheckSpec = {
  id: 'mcp-discovery',
  title: 'An MCP server is discoverable from the domain',
  category: 'discovery',
  severity: 'low',
  decisionClass: 'conditional',
};

const AI_CATALOG_PATH = '/.well-known/ai-catalog.json';
const RETIRED_MCP_PATH = '/.well-known/mcp-server';
const SERVER_CARD_TYPE = 'application/mcp-server-card+json';

interface CatalogEntry {
  type?: unknown;
  url?: unknown;
  data?: unknown;
}

function parseJson(text: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
}

function serverCardEntry(catalog: SafeResponse): CatalogEntry | null {
  if (catalog.status !== 200) return null;
  const parsed = parseJson(catalog.body);
  const entries = (parsed?.value as { entries?: unknown } | null | undefined)?.entries;
  if (!Array.isArray(entries)) return null;
  return (entries as Array<CatalogEntry | null>).find((e) => e?.type === SERVER_CARD_TYPE) ?? null;
}

function deadCard(how: string, evidence: CheckEvidence[]): CheckResult {
  return result(
    MCP_DISCOVERY,
    'fail',
    `the catalogue's MCP server entry does not lead to a card: ${how}`,
    evidence,
    `Serve the server card as JSON (${SERVER_CARD_TYPE}) at the URL the catalogue entry names, or ` +
      "put it inline in the entry's data. A client that follows the catalogue to a missing card " +
      'cannot connect.',
  );
}

function failedMcpGet(
  outcome: Exclude<GetOutcome, { kind: 'ok' }>,
  evidence: CheckEvidence[],
): CheckResult {
  const failed = fromFailedGet(MCP_DISCOVERY, outcome);
  return { ...failed, evidence: [...evidence, ...failed.evidence] };
}

async function checkServerCard(
  ctx: AuditContext,
  entry: CatalogEntry,
  catalog: SafeResponse,
  evidence: CheckEvidence[],
): Promise<CheckResult> {
  if (typeof entry.data === 'object' && entry.data !== null) {
    return result(MCP_DISCOVERY, 'pass', `${AI_CATALOG_PATH} carries a server card inline`, evidence);
  }
  if (typeof entry.url !== 'string') return deadCard('it has neither url nor data', evidence);
  if (!URL.canParse(entry.url, catalog.url)) {
    return deadCard(`its url is not a URL: ${excerpt(entry.url, 120)}`, evidence);
  }

  const cardUrl = new URL(entry.url, catalog.url).href;
  const outcome = await ctx.get(cardUrl, { accept: SERVER_CARD_TYPE });
  if (outcome.kind === 'robots' || (outcome.kind === 'error' && outcome.fatal)) {
    return failedMcpGet(outcome, evidence);
  }
  if (outcome.kind === 'error') {
    return deadCard(`${cardUrl} could not be fetched: ${outcome.message}`, [
      ...evidence,
      { url: outcome.url, note: outcome.message },
    ]);
  }

  const res = outcome.res;
  const all = [...evidence, evidenceOf(res)];
  if (res.status !== 200) return deadCard(`${cardUrl} returned ${res.status}`, all);
  if (!parseJson(res.body)) return deadCard(`${cardUrl} is not valid JSON`, all);
  return result(
    MCP_DISCOVERY,
    'pass',
    `${AI_CATALOG_PATH} names a server card at ${cardUrl}, and it answers with JSON`,
    all,
  );
}

async function checkRetiredMcpPath(ctx: AuditContext, evidence: CheckEvidence[]): Promise<CheckResult> {
  const outcome = await ctx.get(RETIRED_MCP_PATH);
  if (outcome.kind === 'error' && outcome.fatal) return failedMcpGet(outcome, evidence);

  const all = [
    ...evidence,
    outcome.kind === 'ok'
      ? evidenceOf(outcome.res)
      : { url: outcome.url, note: outcome.kind === 'robots' ? outcome.detail : outcome.message },
  ];
  if (outcome.kind === 'ok' && outcome.res.status === 200 && parseJson(outcome.res.body)) {
    return result(
      MCP_DISCOVERY,
      'fail',
      `${RETIRED_MCP_PATH} answers, but ${AI_CATALOG_PATH} names no MCP server card`,
      all,
      `${RETIRED_MCP_PATH} follows an expired IETF draft. The current route is two documents: serve ` +
        `the server card at <your MCP URL>/server-card, and name it in ${AI_CATALOG_PATH} with an ` +
        `entry of type ${SERVER_CARD_TYPE}.`,
    );
  }
  return result(
    MCP_DISCOVERY,
    'fail',
    `no MCP server card in ${AI_CATALOG_PATH}, and no ${RETIRED_MCP_PATH}`,
    all,
    'Optional. If the site has an MCP server, serve its server card at <your MCP URL>/server-card ' +
      `and name it in ${AI_CATALOG_PATH}. If there is no MCP server, this is nothing to fix.`,
  );
}

async function checkMcpDiscovery(ctx: AuditContext): Promise<CheckResult> {
  const outcome = await ctx.get(AI_CATALOG_PATH);
  if (outcome.kind !== 'ok') return fromFailedGet(MCP_DISCOVERY, outcome);
  const evidence = [evidenceOf(outcome.res)];
  const entry = serverCardEntry(outcome.res);
  return entry
    ? checkServerCard(ctx, entry, outcome.res, evidence)
    : checkRetiredMcpPath(ctx, evidence);
}

const A2A_CARD: CheckSpec = {
  id: 'a2a-agent-card',
  title: 'An A2A agent card is published',
  category: 'discovery',
  severity: 'low',
  decisionClass: 'conditional',
};

async function checkAgentCard(ctx: AuditContext): Promise<CheckResult> {
  const paths = ['/.well-known/agent-card.json', '/.well-known/agent.json'];
  const evidence: CheckEvidence[] = [];
  let blockedByRobots = 0;
  for (const path of paths) {
    const outcome = await ctx.get(path);
    if (outcome.kind !== 'ok') {
      if (outcome.kind === 'error' && outcome.fatal) return fromFailedGet(A2A_CARD, outcome);
      if (outcome.kind === 'robots') blockedByRobots++;
      evidence.push(
        outcome.kind === 'robots'
          ? { url: outcome.url, note: outcome.detail }
          : { url: outcome.url, note: outcome.message },
      );
      continue;
    }
    evidence.push(evidenceOf(outcome.res));
    if (outcome.res.status !== 200 || looksLikeHtml(outcome.res)) continue;
    try {
      const card = JSON.parse(outcome.res.body) as {
        name?: unknown;
        url?: unknown;
        supportedInterfaces?: Array<{ url?: unknown }>;
      };
      const endpoint =
        typeof card.url === 'string'
          ? card.url
          : card.supportedInterfaces?.find((i) => typeof i?.url === 'string')?.url;
      if (typeof card.name !== 'string' || typeof endpoint !== 'string') {
        return result(
          A2A_CARD,
          'fail',
          `${path} is JSON but does not name the agent and an endpoint`,
          evidence,
          'An A2A agent card must carry a "name" and the URL the agent is reachable at — either a ' +
            'top-level "url", or a "supportedInterfaces" entry with one. Without both, a client that ' +
            'finds the card cannot call the agent.',
        );
      }
      return result(A2A_CARD, 'pass', `${path} names "${card.name}" at ${endpoint}`, evidence);
    } catch {
      return result(
        A2A_CARD,
        'fail',
        `${path} returned 200 but is not valid JSON`,
        evidence,
        'The agent card has to be a JSON document. Anything else is not readable by an A2A client.',
      );
    }
  }
  if (blockedByRobots === paths.length) {
    return result(A2A_CARD, 'not-applicable', 'both well-known paths are disallowed to this auditor', evidence);
  }
  return result(
    A2A_CARD,
    'fail',
    'no agent card at either well-known path',
    evidence,
    'Optional, and only relevant if this site fronts an agent other agents should call. An A2A ' +
      'agent card at /.well-known/agent-card.json declares that agent, its skills, and its endpoint.',
  );
}

const NEGOTIATION_HOME: CheckSpec = {
  id: 'markdown-negotiation-home',
  title: 'The homepage serves markdown when asked for it',
  category: 'content-access',
  severity: 'high',
  decisionClass: 'provenBlocker',
};

const NEGOTIATION_CONTENT: CheckSpec = {
  id: 'markdown-negotiation-content',
  title: 'A content page serves markdown when asked for it',
  category: 'content-access',
  severity: 'high',
  decisionClass: 'provenBlocker',
};

function textOf(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e: string) =>
      ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' })[e] ?? ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

export function pageIdentity(html: string): string | null {
  const title = /<title[^>]*>([\s\S]{0,400}?)<\/title>/i.exec(html);
  const fromTitle = title ? textOf(title[1]) : '';
  if (fromTitle) return fromTitle;
  const h1 = /<h1[^>]*>([\s\S]{0,400}?)<\/h1>/i.exec(html);
  const fromH1 = h1 ? textOf(h1[1]) : '';
  return fromH1 || null;
}

function sameContent(htmlIdentity: string | null, markdown: string): boolean | null {
  if (!htmlIdentity) return null;
  const segment = htmlIdentity
    .split(/\s+[|·—–-]\s+/)
    .sort((a, b) => b.length - a.length)[0]
    ?.trim();
  if (!segment || segment.length < 8) return null;
  return markdown.toLowerCase().includes(segment.toLowerCase());
}

interface NegotiationOutcome {
  check: CheckResult;
  html: SafeResponse | null;
  markdown: SafeResponse | null;
}

const NEGOTIATION_HEADERS = [
  'content-type',
  'vary',
  'cache-control',
  'cdn-cache-control',
  'surrogate-control',
  'age',
  'cache-status',
  'x-cache',
  'cf-cache-status',
  'x-vercel-cache',
  'x-nextjs-cache',
];

async function checkNegotiation(
  spec: CheckSpec,
  ctx: AuditContext,
  pageUrl: string,
): Promise<NegotiationOutcome> {
  const htmlOutcome = await ctx.get(pageUrl, { accept: 'text/html' });
  if (htmlOutcome.kind !== 'ok') {
    return { check: fromFailedGet(spec, htmlOutcome), html: null, markdown: null };
  }
  const html = htmlOutcome.res;
  const htmlEv = evidenceOf(html, NEGOTIATION_HEADERS, 'the plain request, Accept: text/html');
  const fix =
    'Serve the same page as markdown when the request says "Accept: text/markdown", and set ' +
    '"Vary: Accept" on both responses. An agent reading HTML spends most of its context on ' +
    'navigation and markup; markdown is the same content without the furniture. The usual ' +
    'implementation is an edge rule that rewrites the request to a .md sibling generated at build time.';

  if (html.status !== 200) {
    return {
      check: result(spec, 'error', `the page itself returned ${html.status}`, [htmlEv]),
      html,
      markdown: null,
    };
  }

  const mdOutcome = await ctx.get(pageUrl, { accept: 'text/markdown' });
  if (mdOutcome.kind !== 'ok') return { check: fromFailedGet(spec, mdOutcome), html, markdown: null };
  const md = mdOutcome.res;
  const mdEv = evidenceOf(md, NEGOTIATION_HEADERS, 'the markdown request, Accept: text/markdown');
  const evidence = [htmlEv, mdEv];

  if (md.status !== 200) {
    return {
      check: result(spec, 'fail', `Accept: text/markdown returned ${md.status}`, evidence, fix),
      html,
      markdown: null,
    };
  }
  if (looksLikeHtml(md)) {
    return {
      check: result(
        spec,
        'fail',
        'Accept: text/markdown is ignored — the response is the same HTML',
        evidence,
        fix,
      ),
      html,
      markdown: null,
    };
  }

  const vary = (html.headers['vary'] ?? '').toLowerCase();
  const varyOk = /\baccept\b/.test(vary);
  const identity = pageIdentity(html.body);
  const matches = sameContent(identity, md.body);

  if (matches === false) {
    return {
      check: result(
        spec,
        'fail',
        `markdown was served, but it does not contain the page's own title ("${identity}") — it may be a different page`,
        evidence,
        'The markdown variant has to be the same content as the HTML page. Serving the homepage, a ' +
          'stub, or a stale copy under Accept: text/markdown is worse than not negotiating at all: ' +
          'an agent has no way to tell it got the wrong page.',
      ),
      html,
      markdown: md,
    };
  }
  if (!varyOk) {
    return {
      check: result(
        spec,
        'fail',
        `markdown was served, but the HTML response's Vary header is "${vary || '(absent)'}", so a ` +
          'shared cache that stores this response has no way to know the two variants exist',
        evidence,
        'Add "Vary: Accept" to both responses. Whether this is biting right now depends on whether ' +
          'a shared cache (a CDN, a proxy) actually stores the response, which this audit cannot ' +
          "see from outside — the response's own cache-control, age and CDN cache-status headers " +
          'are in the evidence above, and they are what settles it. Where one does store it, the ' +
          'cache keeps whichever variant it saw first and serves it to everyone: a browser can get ' +
          'markdown and an agent can get HTML, intermittently, which is the hardest kind of bug to ' +
          'be told about. Setting the header costs nothing and closes the case either way.',
      ),
      html,
      markdown: md,
    };
  }

  return {
    check: result(
      spec,
      'pass',
      `Accept: text/markdown returns ${contentType(md) || 'markdown'}${
        matches === null ? '' : ', containing the page title'
      }, and the HTML response sets Vary: ${html.headers['vary']}`,
      evidence,
    ),
    html,
    markdown: md,
  };
}

const READING_BUDGET_HOME: CheckSpec = {
  id: 'reading-budget-home',
  title: "The homepage's first 8,000 characters are measured for content share",
  category: 'content-access',
  severity: 'medium',
  decisionClass: 'emergingConvention',
};

const READING_BUDGET_CONTENT: CheckSpec = {
  id: 'reading-budget-content',
  title: "A content page's first 8,000 characters are measured for content share",
  category: 'content-access',
  severity: 'medium',
  decisionClass: 'emergingConvention',
};

const READING_BUDGET_PAGE: CheckSpec = {
  id: 'reading-budget-page',
  title: "The named page's first 8,000 characters are measured for content share",
  category: 'content-access',
  severity: 'medium',
  decisionClass: 'emergingConvention',
};

const READING_BUDGET_LABELS: Record<string, string> = {
  'reading-budget-home': 'Homepage first read',
  'reading-budget-content': 'Content page first read',
  'reading-budget-page': 'Named page first read',
};

const digits = new Intl.NumberFormat('en-US');

function checkReadingBudget(
  spec: CheckSpec,
  html: SafeResponse | null,
  markdown: SafeResponse | null,
): CheckResult {
  if (!html) return result(spec, 'error', 'not measured: the page could not be fetched');
  if (html.status !== 200) {
    return result(spec, 'error', `not measured: the page returned ${html.status}`, [evidenceOf(html)]);
  }
  const measured = measureReadingBudget({ html: html.body, markdown: markdown?.body ?? null });
  const { text, markdown: md } = measured;

  const textLine =
    text.region === null
      ? `text: no main or article element, so nothing in the first ${digits.format(READING_BUDGET_CHARS)} characters counts as content (${describeFigure(text)})`
      : `text: ${describeFigure(text)} is content (the ${text.region} element)`;
  const mdLine =
    md === null
      ? 'markdown: no markdown twin to measure'
      : `markdown: ${describeFigure(md)} is content`;

  const evidence: CheckEvidence[] = [
    {
      ...evidenceOf(html, ['content-type'], 'the plain request, Accept: text/html'),
      excerpt: undefined,
      note:
        `rendered to ${digits.format(text.total)} characters of text` +
        (text.contentStart === null
          ? ''
          : `; the ${text.region} element starts at character ${digits.format(text.contentStart)}`),
    },
  ];
  if (markdown && md) {
    evidence.push({
      ...evidenceOf(markdown, ['content-type'], 'the markdown request, Accept: text/markdown'),
      excerpt: undefined,
      note:
        `${digits.format(md.total)} characters as served` +
        (md.frontMatter > 0 ? `, ${digits.format(md.frontMatter)} of them front matter` : '') +
        (md.navigationLists > 0
          ? `, ${md.navigationLists} navigation list${md.navigationLists === 1 ? '' : 's'} set aside`
          : ''),
    });
  }

  const check = result(spec, 'not-applicable', `${textLine}; ${mdLine}`, evidence);
  check.metric = { label: READING_BUDGET_LABELS[spec.id] ?? 'First read', value: text.share, unit: 'score' };
  return check;
}

const LINK_HEADERS: CheckSpec = {
  id: 'link-headers',
  title: 'The homepage advertises its alternates in a Link header',
  category: 'content-access',
  severity: 'low',
  decisionClass: 'bestPractice',
};

function checkLinkHeaders(homepage: SafeResponse | null): CheckResult {
  if (!homepage) return result(LINK_HEADERS, 'not-applicable', 'the homepage could not be fetched');
  const link = homepage.headers['link'];
  const fix =
    'Optional. An RFC 8288 "Link:" header with rel="alternate" and type="text/markdown" tells an ' +
    'agent the markdown variant exists without it having to guess and send a second request. ' +
    'Content negotiation works without it; this saves a round trip and makes the variant discoverable.';
  if (!link) {
    return result(LINK_HEADERS, 'fail', 'no Link header on the homepage', [
      { url: homepage.url, status: homepage.status, headers: {} },
    ], fix);
  }
  const ev = [{ url: homepage.url, status: homepage.status, headers: evidenceHeaders({ link }) }];
  if (!/rel\s*=\s*"?alternate"?/i.test(link)) {
    return result(
      LINK_HEADERS,
      'fail',
      `a Link header is present but declares no rel="alternate": ${excerpt(link, 120)}`,
      ev,
      fix,
    );
  }
  return result(LINK_HEADERS, 'pass', `Link header declares an alternate: ${excerpt(link, 120)}`, ev);
}

export function samplePages(origin: string, sitemapUrls: string[]): string[] {
  const pages = [`${origin}/`];
  const seen = new Set(pages);
  for (const raw of sitemapUrls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (url.origin !== origin || url.search) continue;
    if (url.pathname.replace(/\/+$/, '') === '') continue;
    const href = url.href;
    if (seen.has(href)) continue;
    seen.add(href);
    pages.push(href);
  }
  return pages;
}

export function normaliseTarget(input: string): { origin: string; url: URL } {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`;
  const url = new URL(withScheme);
  return { origin: url.origin, url };
}

export function namedPage(input: string, siteOrigin: string): string | null {
  const { url } = normaliseTarget(input);
  if (url.pathname.replace(/\/+$/, '') === '') return null;
  return `${siteOrigin}${url.pathname}`;
}

export interface RunAuditOptions {
  policy?: Partial<FetchPolicy>;
  now?: () => Date;
  deep?: false | DeepOptions;
  loadDeep?: () => Promise<{ runDeepChecks: typeof import('./deep.js').runDeepChecks }>;
  signal?: AbortSignal;
}

export function runFastAudit(
  input: string,
  opts: Omit<RunAuditOptions, 'deep' | 'loadDeep'> = {},
): Promise<AuditResult> {
  return runAudit(input, { ...opts, deep: false });
}

interface FastPass {
  ctx: AuditContext;
  fetcher: SafeFetcher;
  checks: CheckResult[];
  sitemapUrls: string[];
  origin: string;
  started: Date;
}

async function runFastPass(input: string, opts: RunAuditOptions): Promise<FastPass> {
  const now = opts.now ?? (() => new Date());
  const { origin } = normaliseTarget(input);
  const started = now();
  const fetcher = new SafeFetcher(opts.policy, started.getTime(), undefined, opts.signal);
  const ctx = new AuditContext(origin, fetcher);

  const checks: CheckResult[] = [];
  checks.push(await checkRobots(ctx));
  checks.push(checkAiAgents(ctx));
  const contentSignalsSlot = checks.length;

  const sitemap = await checkSitemap(ctx);
  checks.push(sitemap.check);

  const llms = await checkLlmsTxt(ctx);
  checks.push(llms.check);
  checks.push(await checkLlmsLinks(ctx, llms.links));
  checks.push(checkLlmsListItems(llms));
  checks.push(await checkAgentsMd(ctx));
  checks.push(await checkMcpDiscovery(ctx));
  checks.push(await checkAgentCard(ctx));

  const home = await checkNegotiation(NEGOTIATION_HOME, ctx, `${origin}/`);
  checks.push(home.check);

  const siteOrigin = home.html ? new URL(home.html.url).origin : origin;
  const contentUrl = sitemap.urls.find((u) => {
    try {
      const parsed = new URL(u);
      return parsed.origin === siteOrigin && parsed.pathname.replace(/\/+$/, '') !== '';
    } catch {
      return false;
    }
  });
  const content = contentUrl ? await checkNegotiation(NEGOTIATION_CONTENT, ctx, contentUrl) : null;
  checks.push(
    content
      ? content.check
      : result(
          NEGOTIATION_CONTENT,
          'not-applicable',
          'no content page to test — the sitemap named none, and this audit does not guess URLs',
        ),
  );

  checks.push(checkReadingBudget(READING_BUDGET_HOME, home.html, home.markdown));
  checks.push(
    content
      ? checkReadingBudget(READING_BUDGET_CONTENT, content.html, content.markdown)
      : result(READING_BUDGET_CONTENT, 'not-applicable', 'no content page to measure — the sitemap named none'),
  );

  const named = namedPage(input, siteOrigin);
  if (named) {
    const same = (a: string, b: string | undefined) =>
      b !== undefined && a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
    if (same(named, home.html?.url ?? `${siteOrigin}/`) || same(named, contentUrl)) {
      checks.push(
        result(READING_BUDGET_PAGE, 'not-applicable', `${named} is already measured by the row above`),
      );
    } else {
      const page = await checkNegotiation(READING_BUDGET_PAGE, ctx, named);
      checks.push(page.html ? checkReadingBudget(READING_BUDGET_PAGE, page.html, page.markdown) : page.check);
    }
  }

  checks.push(checkLinkHeaders(home.html));
  checks.splice(contentSignalsSlot, 0, checkContentSignals(ctx, home.html));

  return { ctx, fetcher, checks, sitemapUrls: sitemap.urls, origin, started };
}

export function assembleResult(args: {
  input: string;
  origin: string;
  startedAt: string;
  finishedAt: string;
  requests: number;
  browserPages?: number;
  integrity?: ReportIntegrity;
  checks: CheckResult[];
  notes: string[];
}): AuditResult {
  const started = Date.parse(args.startedAt);
  const finished = Date.parse(args.finishedAt);
  return {
    schemaVersion: SCHEMA_VERSION,
    tool: { name: TOOL_NAME, version: TOOL_VERSION, userAgent: AUDIT_USER_AGENT },
    target: { input: args.input, origin: args.origin },
    startedAt: args.startedAt,
    finishedAt: args.finishedAt,
    durationMs: finished - started,
    requests: args.requests,
    ...(args.browserPages === undefined ? {} : { browserPages: args.browserPages }),
    ...(args.integrity === undefined ? {} : { integrity: args.integrity }),
    categories: countByCategory(args.checks),
    decisionClasses: countByDecisionClass(args.checks),
    checks: args.checks,
    notes: args.notes,
  };
}

export async function runAudit(input: string, opts: RunAuditOptions = {}): Promise<AuditResult> {
  const now = opts.now ?? (() => new Date());
  const pass = await runFastPass(input, opts);
  const { ctx, fetcher, checks, origin, started } = pass;

  let browserPages: number | undefined;
  let integrity: ReportIntegrity | undefined;
  if (opts.deep === false) {
    ctx.notes.push(
      'Run with --fast: the rendered-experience checks (Lighthouse, axe) were skipped, so that ' +
        'category is empty rather than clean.',
    );
  } else {
    if (!opts.loadDeep) {
      throw new Error(
        'the deep tier was requested without a loadDeep option; pass ' +
          "loadDeep: () => import('./deep.js'), or call runFastAudit",
      );
    }
    const { runDeepChecks } = await opts.loadDeep();
    const deep = await runDeepChecks(
      {
        candidates: samplePages(origin, pass.sitemapUrls),
        remainingMs: () => fetcher.remainingMs(),
        policy: fetcher.policy,
        robotsDetail: (url) => ctx.robotsDetail(url),
      },
      opts.deep ?? {},
    );
    checks.push(...deep.checks);
    ctx.notes.push(...deep.notes);
    browserPages = deep.renderedPages;
    integrity = reportIntegrity({ sampled: deep.sampledPages, rendered: deep.renderedPages });
  }

  return assembleResult({
    input,
    origin,
    startedAt: started.toISOString(),
    finishedAt: now().toISOString(),
    requests: fetcher.requests,
    browserPages,
    integrity,
    checks,
    notes: ctx.notes,
  });
}

export interface DeepCandidate {
  url: string;
  disallowedBy: string | null;
}

export interface FetchChecksOutcome {
  result: AuditResult;
  sample: DeepCandidate[];
  available: number;
}

export async function runFetchChecks(
  input: string,
  opts: Omit<RunAuditOptions, 'deep' | 'loadDeep'> & { maxPages: number },
): Promise<FetchChecksOutcome> {
  const now = opts.now ?? (() => new Date());
  const pass = await runFastPass(input, opts);
  const candidates = samplePages(pass.origin, pass.sitemapUrls);
  const capped = candidates.slice(0, opts.maxPages);
  const sample: DeepCandidate[] = [];
  for (const url of capped) {
    sample.push({ url, disallowedBy: await pass.ctx.robotsDetail(url) });
  }

  return {
    result: assembleResult({
      input,
      origin: pass.origin,
      startedAt: pass.started.toISOString(),
      finishedAt: now().toISOString(),
      requests: pass.fetcher.requests,
      checks: pass.checks,
      notes: pass.ctx.notes,
    }),
    sample,
    available: candidates.length,
  };
}
