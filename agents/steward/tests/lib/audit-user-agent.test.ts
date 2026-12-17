import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApplicationFailure } from '@temporalio/activity';
import { MockActivityEnvironment } from '@temporalio/testing';
import { AxeFramesError } from '../../src/lib/axe-chrome.js';
import { auditUrl } from '../../src/lib/audit-engine.js';
import type { AuditRunners } from '../../src/lib/audit-engine.js';
import { AUDIT_USER_AGENT } from '../../src/lib/agent-audit/safe-fetch.js';
import { SIGNING_KEY_ENV, generateSigningKey, signerFromJwk } from '../../src/lib/agent-audit/request-signing.js';
import type { PageAuditOutcome } from '../../src/lib/scorecard-aggregate.js';

function recordingRunners(): {
  runners: AuditRunners;
  axeOpts: Array<Record<string, unknown>>;
  lighthouseOpts: Array<Record<string, unknown>>;
} {
  const axeOpts: Array<Record<string, unknown>> = [];
  const lighthouseOpts: Array<Record<string, unknown>> = [];
  const runners: AuditRunners = {
    async axe(_url, _signal, opts = {}) {
      axeOpts.push(opts as Record<string, unknown>);
      return { violations: [], raw: [] };
    },
    async lighthouse(_url, _signal, opts = {}) {
      lighthouseOpts.push(opts as Record<string, unknown>);
      return {} as Awaited<ReturnType<AuditRunners['lighthouse']>>;
    },
  };
  return { runners, axeOpts, lighthouseOpts };
}

const UA = 'steward-audit/9.9.9 (+https://example.test/steward)';

test('auditUrl sets the User-Agent in all three places', async () => {
  const { runners, axeOpts, lighthouseOpts } = recordingRunners();
  await auditUrl('https://example.test/', new AbortController().signal, {
    userAgent: UA,
    runners,
  });

  assert.equal(axeOpts.length, 1);
  assert.equal(axeOpts[0].userAgent, UA);

  assert.equal(lighthouseOpts.length, 1);
  assert.deepEqual(lighthouseOpts[0].flags, { emulatedUserAgent: UA });
  assert.deepEqual(lighthouseOpts[0].chromeFlags, [`--user-agent=${UA}`]);
});

test('auditUrl without a User-Agent leaves both tools at Chrome defaults', async () => {
  const { runners, axeOpts, lighthouseOpts } = recordingRunners();
  await auditUrl('https://example.test/', new AbortController().signal, { runners });

  assert.equal(axeOpts[0].userAgent, undefined);
  assert.equal(lighthouseOpts[0].flags, undefined);
  assert.equal(lighthouseOpts[0].chromeFlags, undefined);
});

test('auditUrl with a signer asks Lighthouse to sign for the audited origin and sets no extra headers', async () => {
  const { runners, axeOpts, lighthouseOpts } = recordingRunners();
  const signer = signerFromJwk(generateSigningKey().privateJwk);
  await auditUrl('https://example.test/writing/', new AbortController().signal, { userAgent: UA, signer, runners });

  assert.deepEqual(lighthouseOpts[0].flags, { emulatedUserAgent: UA });
  const signing = lighthouseOpts[0].signing as { signer: unknown; origin: string };
  assert.equal(signing.signer, signer);
  assert.equal(signing.origin, 'https://example.test');
  assert.equal(Object.keys(axeOpts[0]).includes('extraHeaders'), false);
});

test('auditUrl with no signer gives Lighthouse no extra headers', async () => {
  const { runners, lighthouseOpts } = recordingRunners();
  await auditUrl('https://example.test/', new AbortController().signal, { userAgent: UA, signer: null, runners });
  assert.deepEqual(lighthouseOpts[0].flags, { emulatedUserAgent: UA });
  assert.equal(lighthouseOpts[0].signing, undefined);
});

process.env.STEWARD_SITE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
);
const { auditLiveUrl } = await import('../../src/activities/scorecard.js');

function recordingFetch(): { fetch: typeof fetch; asked: Array<{ accept: string; ua: string }> } {
  const asked: Array<{ accept: string; ua: string }> = [];
  const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const accept = headers.get('accept') ?? '';
    asked.push({ accept, ua: headers.get('user-agent') ?? '' });
    return accept.includes('markdown')
      ? new Response('---\ntitle: Home\n---\n\n# Home\n\nHello.\n', { headers: { 'content-type': 'text/markdown' } })
      : new Response('<!doctype html><nav><a href="/">Home</a></nav><main><p>Hello there, reader.</p></main>', {
          headers: { 'content-type': 'text/html' },
        });
  }) as typeof fetch;
  return { fetch: impl, asked };
}

test('auditLiveUrl audits as steward-audit', async () => {
  const { runners, axeOpts, lighthouseOpts } = recordingRunners();
  const { fetch: fetchImpl, asked } = recordingFetch();
  const env = new MockActivityEnvironment();
  const outcome = (await env.run(() => auditLiveUrl('https://www.mattpyle.com/', { runners, fetch: fetchImpl }))) as PageAuditOutcome;

  assert.equal(axeOpts[0].userAgent, AUDIT_USER_AGENT);
  assert.deepEqual(lighthouseOpts[0].flags, { emulatedUserAgent: AUDIT_USER_AGENT });
  assert.match(AUDIT_USER_AGENT, /^steward-audit\//);

  assert.deepEqual(asked, [
    { accept: 'text/html', ua: AUDIT_USER_AGENT },
    { accept: 'text/markdown', ua: AUDIT_USER_AGENT },
  ]);
  assert.ok(outcome.ok);
  assert.ok(outcome.ok && outcome.readingBudget, 'the page carries its reading budget');
  if (outcome.ok && outcome.readingBudget) {
    assert.ok(outcome.readingBudget.text.share > 0 && outcome.readingBudget.text.share < 100);
    assert.ok(outcome.readingBudget.markdown && outcome.readingBudget.markdown.share < 100);
  }
});

test('auditLiveUrl signs Lighthouse and both reading-budget fetches when the worker holds the key', async (t) => {
  process.env[SIGNING_KEY_ENV] = JSON.stringify(generateSigningKey().privateJwk);
  t.after(() => delete process.env[SIGNING_KEY_ENV]);
  const { runners, lighthouseOpts } = recordingRunners();
  const inputs: string[] = [];
  const { fetch: answer } = recordingFetch();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    inputs.push(new Headers(init?.headers).get('signature-input') ?? '');
    return answer(input, init);
  }) as typeof fetch;
  const env = new MockActivityEnvironment();
  await env.run(() => auditLiveUrl('https://www.mattpyle.com/', { runners, fetch: fetchImpl }));

  assert.deepEqual(lighthouseOpts[0].flags, { emulatedUserAgent: AUDIT_USER_AGENT });
  assert.equal((lighthouseOpts[0].signing as { origin: string }).origin, 'https://www.mattpyle.com');
  assert.equal(inputs.length, 2);
  for (const input of inputs) assert.match(input, /^sig1=\("@method" "@authority" "@path" "signature-agent";key="sig1"\)/);
});

test('auditLiveUrl keeps the page when the reading-budget fetch fails', async () => {
  const { runners } = recordingRunners();
  const failing = (async () => {
    throw new Error('ECONNRESET');
  }) as unknown as typeof fetch;
  const env = new MockActivityEnvironment();
  const outcome = (await env.run(() => auditLiveUrl('https://www.mattpyle.com/', { runners, fetch: failing }))) as PageAuditOutcome;
  assert.ok(outcome.ok);
  assert.equal(outcome.ok && outcome.readingBudget, undefined);
});

test('auditLiveUrl carries the Lighthouse version the report stamped', async () => {
  const { runners } = recordingRunners();
  const stamped: AuditRunners = {
    ...runners,
    async lighthouse(...args) {
      const lhr = await runners.lighthouse(...args);
      return { ...lhr, lighthouseVersion: '13.5.0' };
    },
  };
  const { fetch: fetchImpl } = recordingFetch();
  const env = new MockActivityEnvironment();
  const outcome = (await env.run(() => auditLiveUrl('https://www.mattpyle.com/', { runners: stamped, fetch: fetchImpl }))) as PageAuditOutcome;
  assert.ok(outcome.ok);
  assert.equal(outcome.ok && outcome.lighthouseVersion, '13.5.0');

  const bare = (await env.run(() => auditLiveUrl('https://www.mattpyle.com/', { runners, fetch: fetchImpl }))) as PageAuditOutcome;
  assert.ok(bare.ok);
  assert.equal(bare.ok && 'lighthouseVersion' in bare, false);
});

test('auditLiveUrl fails a page that holds an iframe without a retry, under its own error type', async () => {
  const { runners } = recordingRunners();
  const framed: AuditRunners = {
    ...runners,
    async axe(url) {
      throw new AxeFramesError(url);
    },
  };
  const env = new MockActivityEnvironment();
  await assert.rejects(
    env.run(() => auditLiveUrl('https://www.mattpyle.com/framed/', { runners: framed, fetch: recordingFetch().fetch })),
    (err: unknown) =>
      err instanceof ApplicationFailure &&
      err.nonRetryable === true &&
      err.type === 'AxeFramesError' &&
      err.message === new AxeFramesError('https://www.mattpyle.com/framed/').message,
  );
});

test('auditLiveUrl with skipLighthouse runs axe and the reading budget and leaves Lighthouse alone', async () => {
  const { runners, axeOpts, lighthouseOpts } = recordingRunners();
  const { fetch: fetchImpl } = recordingFetch();
  const env = new MockActivityEnvironment();
  const outcome = (await env.run(() =>
    auditLiveUrl('https://www.mattpyle.com/', { runners, fetch: fetchImpl, skipLighthouse: true }),
  )) as PageAuditOutcome;
  assert.equal(axeOpts.length, 1);
  assert.equal(lighthouseOpts.length, 0);
  assert.ok(outcome.ok);
  assert.equal(outcome.ok && outcome.lighthouseSkipped, true);
  assert.deepEqual(outcome.ok && outcome.scores, {});
  assert.deepEqual(outcome.ok && outcome.agenticChecks, []);
  assert.ok(outcome.ok && outcome.readingBudget);
});

test('auditLiveUrl reports the axe-core version the repository pins', async () => {
  const { runners } = recordingRunners();
  const { fetch: fetchImpl } = recordingFetch();
  const env = new MockActivityEnvironment();
  const outcome = (await env.run(() => auditLiveUrl('https://www.mattpyle.com/', { runners, fetch: fetchImpl }))) as PageAuditOutcome;
  const pinned = (JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> })
    .dependencies['axe-core'];
  assert.ok(outcome.ok);
  assert.equal(outcome.ok && outcome.axeVersion, pinned);
});
