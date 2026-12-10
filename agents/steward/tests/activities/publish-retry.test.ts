import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MockActivityEnvironment } from '@temporalio/testing';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';

const exec = promisify(execFile);

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-publish-retry-'));
const origin = path.join(root, 'origin.git');
const site = path.join(root, 'site');
const worktree = path.join(root, 'worktree');
process.env.STEWARD_SITE_DIR = site;
process.env.STEWARD_WORKTREE_DIR = worktree;
process.env.STEWARD_TIMEZONE = 'America/Vancouver';

const { publishPost, classifyGitFailure, localIsoDate } = await import('../../src/activities/publish.js');
const { worktreeLockState } = await import('../../src/lib/worktree-lock.js');
const { ApplicationFailure } = await import('@temporalio/activity');

async function sh(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd });
  return stdout.trim();
}

function draft(title: string): string {
  return ['---', `title: "${title}"`, 'draft: true', '---', '', 'Body text.', ''].join('\n');
}

const SLUGS = ['retry-post', 'locked-post', 'cancelled-post', 'hooked-post', 'declined-post'];

let fake: FakeGitHub;

before(async () => {
  await fs.mkdir(origin);
  await sh(origin, 'init', '--bare', '-b', 'master');
  await sh(root, 'clone', origin, site);
  await sh(site, 'config', 'user.email', 'test@example.com');
  await sh(site, 'config', 'user.name', 'Test');
  await fs.mkdir(path.join(site, 'src', 'content', 'writing'), { recursive: true });
  for (const slug of SLUGS) {
    await fs.writeFile(path.join(site, 'src', 'content', 'writing', `${slug}.md`), draft(slug));
  }
  await sh(site, 'add', '.');
  await sh(site, 'commit', '-m', 'drafts');
  await sh(site, 'push', 'origin', 'master');
  fake = installFakeGitHub();
});

after(async () => {
  fake?.restore();
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

async function reportFor(slug: string) {
  const raw = await fs.readFile(path.join(site, 'src', 'content', 'writing', `${slug}.md`), 'utf8');
  return {
    schemaVersion: 1,
    slug,
    collection: 'writing',
    mode: 'gate',
    file: `src/content/writing/${slug}.md`,
    contentSha256: createHash('sha256').update(Buffer.from(raw, 'utf8')).digest('hex'),
    reviewedAt: '2026-12-09T00:00:00.000Z',
    workflowId: 'wf',
    runId: 'run',
    passes: [],
    patches: [],
    overall: 'pass',
    summary: 'PASS',
    human: { decision: 'approved' },
    publish: {},
  } as never;
}

const FIRST_SCHEDULED = Date.UTC(2026, 11, 10, 5, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function attempt(n: number, currentAttemptAt: number) {
  return new MockActivityEnvironment({
    attempt: n,
    scheduledTimestampMs: FIRST_SCHEDULED,
    currentAttemptScheduledTimestampMs: currentAttemptAt,
  });
}

async function publishedBytes(slug: string): Promise<string> {
  return sh(origin, 'show', `steward/publish-${slug}:src/content/writing/${slug}.md`);
}

test('the publish date is the first scheduled day in STEWARD_TIMEZONE, not the UTC day', () => {
  assert.equal(new Date(FIRST_SCHEDULED).toISOString().slice(0, 10), '2026-12-10');
  assert.equal(localIsoDate(FIRST_SCHEDULED, 'America/Vancouver'), '2026-12-09');
});

test('two attempts on different days write identical bytes, and a retry after the merge returns the merged pull request', async () => {
  const report = await reportFor('retry-post');
  const beats: unknown[] = [];
  const first = attempt(1, FIRST_SCHEDULED);
  first.on('heartbeat', (d: unknown) => beats.push(d));
  const one = await first.run(publishPost, { report });
  const bytesOne = await publishedBytes('retry-post');

  assert.match(bytesOne, /^date: 2026-12-09$/m);
  assert.match(bytesOne, /^draft: false$/m);
  assert.ok(beats.length > 0, 'publishPost heartbeats');

  const two = await attempt(2, FIRST_SCHEDULED + 2 * DAY).run(publishPost, { report });
  assert.equal(await publishedBytes('retry-post'), bytesOne, 'a retry two days later writes the same bytes');
  assert.equal(two.prUrl, one.prUrl);
  assert.equal(fake.pulls.filter((p) => p.head === 'steward/publish-retry-post').length, 1);

  await sh(origin, 'update-ref', 'refs/heads/master', 'refs/heads/steward/publish-retry-post');
  const pull = fake.pulls.find((p) => p.head === 'steward/publish-retry-post')!;
  pull.merged = true;
  pull.state = 'closed';

  const three = await attempt(3, FIRST_SCHEDULED + 3 * DAY).run(publishPost, { report });
  assert.equal(three.prUrl, one.prUrl, 'a retry after the merge answers with the merged pull request');
  assert.equal(three.committed, false);
  assert.equal(fake.pulls.length, 1, 'no second pull request is opened');
});

test('a stale index.lock from a stopped attempt does not fail the next one', async () => {
  const report = await reportFor('locked-post');
  const gitDir = await sh(worktree, 'rev-parse', '--absolute-git-dir');
  await fs.writeFile(path.join(gitDir, 'index.lock'), '');

  const published = await attempt(2, FIRST_SCHEDULED).run(publishPost, { report });

  assert.match(published.prUrl, /\/pull\/\d+$/);
  assert.match(await publishedBytes('locked-post'), /^draft: false$/m);
  await assert.rejects(fs.stat(path.join(gitDir, 'index.lock')));
});

test('a timed-out attempt stops its git before the retry runs any', async () => {
  const report = await reportFor('cancelled-post');
  const hooks = path.join(site, '.git', 'hooks');
  const marker = path.join(root, 'push-started').split(path.sep).join('/');
  await fs.mkdir(hooks, { recursive: true });
  await fs.writeFile(path.join(hooks, 'pre-push'), `#!/bin/sh\ntouch "${marker}"\nsleep 300\n`, { mode: 0o755 });

  const timedOut = attempt(1, FIRST_SCHEDULED);
  const started = Date.now();
  const first = timedOut.run(publishPost, { report });
  const firstSettled = first.then(
    () => ({ ok: true, at: Date.now() }),
    (err: unknown) => ({ ok: false, err, at: Date.now() }),
  );
  for (let i = 0; i < 400; i++) {
    if (await fs.stat(marker).then(() => true, () => false)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await fs.stat(marker);

  const second = attempt(2, FIRST_SCHEDULED).run(publishPost, { report });
  for (let i = 0; i < 200 && worktreeLockState().waiting.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.deepEqual(worktreeLockState(), {
    holder: 'publishPost:cancelled-post',
    waiting: ['publishPost:cancelled-post'],
  }, 'the retry waits while the timed-out attempt still holds the worktree');

  await fs.rm(path.join(hooks, 'pre-push'));
  timedOut.cancel('TIMED_OUT');

  const settled = await firstSettled;
  assert.equal(settled.ok, false, 'the timed-out attempt stops');
  assert.ok(settled.at - started < 20_000, 'its push and hook are killed, not left to run for 300 s');
  const published = await second;
  assert.match(published.prUrl, /\/pull\/\d+$/);
  assert.match(await publishedBytes('cancelled-post'), /^draft: false$/m);
});

test('a push the local pre-push hook refuses stops at once, and carries the hook\'s own line', async () => {
  const hook = path.join(site, '.git', 'hooks', 'pre-push');
  await fs.writeFile(
    hook,
    '#!/bin/sh\necho \'pre-push: this worktree has no install. Run `npm ci`, then push again.\' >&2\nexit 1\n',
    { mode: 0o755 },
  );
  try {
    await assert.rejects(
      attempt(1, FIRST_SCHEDULED).run(publishPost, { report: await reportFor('hooked-post') }),
      (err: unknown) => {
        assert.ok(err instanceof ApplicationFailure, `expected an ApplicationFailure, got ${String(err)}`);
        assert.equal(err.type, 'PrePushHookFailed');
        assert.equal(err.nonRetryable, true);
        assert.match(err.message, /pre-push: this worktree has no install\. Run `npm ci`, then push again\./);
        assert.doesNotMatch(err.message, /failed to push some refs/);
        return true;
      },
    );
  } finally {
    await fs.rm(hook, { force: true });
  }
});

test('a push the remote refuses is PushRejected, not a local hook failure', async () => {
  const hook = path.join(origin, 'hooks', 'pre-receive');
  await fs.mkdir(path.dirname(hook), { recursive: true });
  await fs.writeFile(hook, '#!/bin/sh\necho "branch rule says no" >&2\nexit 1\n', { mode: 0o755 });
  try {
    await assert.rejects(
      attempt(1, FIRST_SCHEDULED).run(publishPost, { report: await reportFor('declined-post') }),
      (err: unknown) => {
        assert.ok(err instanceof ApplicationFailure, `expected an ApplicationFailure, got ${String(err)}`);
        assert.equal(err.type, 'PushRejected');
        assert.equal(err.nonRetryable, true);
        assert.match(err.message, /pre-receive hook declined/);
        return true;
      },
    );
  } finally {
    await fs.rm(hook, { force: true });
  }
});

test('a refused push or a refused credential stops the retries at once; a network failure does not', () => {
  const rejected = classifyGitFailure(
    new Error('git push failed (exit 1): ! [rejected] steward/publish-x -> steward/publish-x (stale info)'),
    'push',
  );
  assert.ok(rejected instanceof ApplicationFailure);
  assert.equal(rejected.type, 'PushRejected');
  assert.equal(rejected.nonRetryable, true);

  const lease = classifyGitFailure(
    new Error(
      'git push --force-with-lease -u origin steward/publish-x failed (exit 1): To https://github.com/o/r.git\n' +
        ' ! [rejected]        steward/publish-x -> steward/publish-x (stale info)\n' +
        "error: failed to push some refs to 'https://github.com/o/r.git'",
    ),
    'push',
  );
  assert.equal((lease as InstanceType<typeof ApplicationFailure>).type, 'PushRejected', 'a lease refusal has a ref status line, so it is not a hook failure');

  const hook = classifyGitFailure(new Error('git push failed (exit 1): ! [remote rejected] x -> x (pre-receive hook declined)'), 'push');
  assert.equal((hook as InstanceType<typeof ApplicationFailure>).type, 'PushRejected');

  const auth = classifyGitFailure(new Error("git fetch failed (exit 128): fatal: Authentication failed for 'https://github.com/o/r.git/'"), 'fetch');
  assert.equal((auth as InstanceType<typeof ApplicationFailure>).type, 'AuthError');
  assert.equal((auth as InstanceType<typeof ApplicationFailure>).nonRetryable, true);

  const network = new Error("git push failed (exit 128): fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 502");
  assert.equal(classifyGitFailure(network, 'push'), network, 'a 5xx stays retryable');
  const dns = new Error("git fetch failed (exit 128): fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com");
  assert.equal(classifyGitFailure(dns, 'fetch'), dns);
});
