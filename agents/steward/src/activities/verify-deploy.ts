import { log } from '../lib/logger.js';
import { PROD_ORIGIN, urlPathFor, type Collection } from '../config.js';

export interface VerificationRow {
  check: string;
  url: string;
  ok: boolean;
  detail: string;
}

export interface VerifyDeployInput {
  slug: string;
  collection?: Collection;
  title: string;
  origin?: string;
}

export interface VerifyDeployResult {
  deployVerified: boolean;
  verification: VerificationRow[];
}

interface PlannedCheck {
  check: string;
  url: string;
  run(fetchImpl: typeof fetch): Promise<{ ok: boolean; detail: string }>;
}

function contentType(res: Response): string {
  return (res.headers.get('content-type') ?? '').toLowerCase();
}

export function buildVerificationPlan(
  slug: string,
  collection: Collection,
  origin: string,
  title: string,
): PlannedCheck[] {
  const base = origin.replace(/\/+$/, '');
  const canonicalPath = urlPathFor(slug, collection);
  const canonicalUrl = `${base}${canonicalPath}`;
  const mdUrl = `${base}/${collection}/${slug}.md`;

  const checks: PlannedCheck[] = [
    {
      check: 'html',
      url: canonicalUrl,
      async run(f) {
        const res = await f(canonicalUrl);
        if (res.status !== 200) return { ok: false, detail: `expected 200, got ${res.status}` };
        const ct = contentType(res);
        if (!ct.includes('text/html')) return { ok: false, detail: `content-type is "${ct}"` };
        const body = await res.text();
        if (!body.includes(title)) {
          return { ok: false, detail: `200 text/html, but the body does not contain the title "${title}"` };
        }
        return { ok: true, detail: `200 text/html, title present` };
      },
    },
    {
      check: 'markdown-negotiated',
      url: canonicalUrl,
      async run(f) {
        const res = await f(canonicalUrl, { headers: { Accept: 'text/markdown' } });
        if (res.status !== 200) return { ok: false, detail: `expected 200, got ${res.status}` };
        const vary = res.headers.get('vary') ?? '';
        if (!/accept/i.test(vary)) {
          return {
            ok: false,
            detail: `Vary header is "${vary}" — must include Accept, or the edge cache will serve HTML and markdown interchangeably`,
          };
        }
        const body = await res.text();
        if (!body.startsWith('---')) {
          return { ok: false, detail: `body does not start with frontmatter (got "${body.slice(0, 40)}…")` };
        }
        return { ok: true, detail: '200, Vary: Accept present, frontmatter body' };
      },
    },
    {
      check: 'markdown-direct',
      url: mdUrl,
      async run(f) {
        const res = await f(mdUrl);
        if (res.status !== 200) return { ok: false, detail: `expected 200, got ${res.status}` };
        const body = await res.text();
        if (!body.startsWith('---')) {
          return { ok: false, detail: `body does not start with frontmatter (got "${body.slice(0, 40)}…")` };
        }
        return { ok: true, detail: '200, frontmatter body' };
      },
    },
    {
      check: 'llms.txt',
      url: `${base}/llms.txt`,
      async run(f) {
        const res = await f(`${base}/llms.txt`);
        if (res.status !== 200) return { ok: false, detail: `expected 200, got ${res.status}` };
        const body = await res.text();
        return body.includes(slug)
          ? { ok: true, detail: 'slug present' }
          : { ok: false, detail: `200, but the slug "${slug}" is absent` };
      },
    },
    {
      check: 'sitemap',
      url: `${base}/sitemap-index.xml`,
      async run(f) {
        const idxRes = await f(`${base}/sitemap-index.xml`);
        if (idxRes.status !== 200) {
          return { ok: false, detail: `sitemap-index.xml: expected 200, got ${idxRes.status}` };
        }
        const idx = await idxRes.text();
        const locs = [...idx.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim());
        if (locs.length === 0) return { ok: false, detail: 'sitemap-index.xml referenced no sitemaps' };
        for (const loc of locs) {
          const subRes = await f(loc);
          if (subRes.status !== 200) continue;
          const sub = await subRes.text();
          if (sub.includes(canonicalUrl)) {
            return { ok: true, detail: `canonical URL present in ${loc}` };
          }
        }
        return {
          ok: false,
          detail: `canonical URL ${canonicalUrl} not found in any of ${locs.length} referenced sitemap(s)`,
        };
      },
    },
    {
      check: 'og-image',
      url: `${base}/og/${collection}/${slug}.png`,
      async run(f) {
        const url = `${base}/og/${collection}/${slug}.png`;
        const res = await f(url);
        if (res.status !== 200) return { ok: false, detail: `expected 200, got ${res.status}` };
        const ct = contentType(res);
        return ct.includes('image/png')
          ? { ok: true, detail: '200 image/png' }
          : { ok: false, detail: `content-type is "${ct}", expected image/png` };
      },
    },
  ];

  if (collection === 'writing') {
    checks.push({
      check: 'rss',
      url: `${base}/rss.xml`,
      async run(f) {
        const res = await f(`${base}/rss.xml`);
        if (res.status !== 200) return { ok: false, detail: `expected 200, got ${res.status}` };
        const body = await res.text();
        return body.includes(slug)
          ? { ok: true, detail: 'slug present' }
          : { ok: false, detail: `200, but the slug "${slug}" is absent` };
      },
    });
  }

  return checks;
}

export async function verifyDeploy(input: VerifyDeployInput): Promise<VerifyDeployResult> {
  const collection = input.collection ?? 'writing';
  const origin = input.origin ?? PROD_ORIGIN;
  const plan = buildVerificationPlan(input.slug, collection, origin, input.title);

  const verification: VerificationRow[] = [];
  for (const planned of plan) {
    try {
      const { ok, detail } = await planned.run(fetch);
      verification.push({ check: planned.check, url: planned.url, ok, detail });
    } catch (err) {
      verification.push({
        check: planned.check,
        url: planned.url,
        ok: false,
        detail: `request failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const deployVerified = verification.every((r) => r.ok);
  log.info(
    {
      activity: 'verifyDeploy',
      slug: input.slug,
      collection,
      deployVerified,
      failed: verification.filter((r) => !r.ok).map((r) => r.check),
    },
    'verifyDeploy complete',
  );

  return { deployVerified, verification };
}
