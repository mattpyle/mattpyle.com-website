import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/activity';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { DEFECT_FINDING, DEFECT_KEY, OPPORTUNITY_FINDING, OPPORTUNITY_KEY } from '../helpers/finding-fixtures.js';
import {
  awaitFixPr,
  findFixPr,
  openFixIssue,
  readFindingSettings,
  readSiteAutoFix,
  siteAutoFix,
  siteStopAfter,
  siteWatches,
} from '../../src/activities/findings.js';
import {
  FIX_ISSUE_HEADER,
  fixIssueBody,
  fixAttemptMarker,
  fixIssueRetryComment,
  fixIssueMarker,
  fixIssueTitle,
  fixIssueVerdictLine,
  fixPrBranchPrefix,
  parseIssueUrl,
} from '../../src/lib/findings.js';

/**
 * The fix issue (findings-loop design, decisions 26 to 28): the body
 * `claude-code-action` reads, the one-finding-one-open-issue rule, and the
 * branch-prefix match the PR wait polls on. Against the fake GitHub, which
 * answers for the findings repository and the site repository alike.
 */

const REPO = 'mattpyle/argus';
const SITE = 'mattpyle-com';
const FINDING = `sites/${SITE}/findings/${DEFECT_KEY}.md`;
const SITE_REPO = 'mattpyle/mattpyle.com-website';

let fake: FakeGitHub | undefined;

afterEach(() => {
  fake?.restore();
  fake = undefined;
});

function seed(finding: string = DEFECT_FINDING, extra: Record<string, string> = {}): FakeGitHub {
  fake = installFakeGitHub({ defaultBranch: 'main', seed: { [FINDING]: finding, ...extra } });
  return fake;
}

const open = (supersedes: { url: string; reason: string } | null = null, attemptKey: string | null = null) =>
  openFixIssue({ repo: REPO, site: SITE, key: DEFECT_KEY, findingPath: FINDING, supersedes, attemptKey });

/**
 * GitHub's open-issue list as it read one second after a close (STW-742): it
 * still holds every issue, closed ones included. Every other call goes to the
 * fake as it stands.
 */
function staleIssueList(gh: FakeGitHub): void {
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = (async (req: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof req === 'string' ? req : req instanceof URL ? req.href : req.url);
    if ((init?.method ?? 'GET') === 'GET' && url.pathname.endsWith('/issues') && url.searchParams.get('state') === 'open') {
      const listed = gh.issues.map((i) => ({ number: i.number, html_url: `https://github.com/${SITE_REPO}/issues/${i.number}`, body: i.body }));
      return new Response(JSON.stringify(url.searchParams.get('page') === '1' ? listed : []), { status: 200 });
    }
    return fakeFetch(req, init);
  }) as typeof fetch;
}

test('the issue body is the six-line header, the finding without its frontmatter, the verdict under the H1, and the marker last', () => {
  const body = fixIssueBody(SITE, DEFECT_KEY, DEFECT_FINDING, 'Approved by Matt via steward finding approve.');
  const lines = body.split('\n');
  assert.equal(FIX_ISSUE_HEADER.split('\n').length - 1, 6, 'six lines, the last one blank');
  assert.ok(body.startsWith(FIX_ISSUE_HEADER), 'the header first');
  assert.ok(lines[0].startsWith('@claude '), 'the mention that starts the Action');
  assert.equal(lines[4], '---');
  assert.equal(lines[6], '# /scorecard\'s run history says "Accessibility: 100/100 (Fail)", a perfect score labelled as a failure');
  assert.equal(lines[7], '');
  assert.equal(lines[8], 'Verdict: approved by Matt via steward finding approve.');
  assert.equal(lines[9], '');
  assert.equal(lines[10], '## Who wanted what');
  assert.ok(!body.includes('verdict_source:'), 'no frontmatter');
  assert.ok(body.includes('## How to measure'), 'the measure the Action is told to meet');
  assert.ok(body.trimEnd().endsWith(fixIssueMarker(SITE, DEFECT_KEY)));
  assert.equal(fixIssueMarker(SITE, DEFECT_KEY), `<!-- steward-finding: ${SITE}/${DEFECT_KEY} -->`);
});

test('the verdict line keeps a reason that opens with "Approved" and prefixes any other', () => {
  assert.equal(fixIssueVerdictLine('Approved in part: teach hoistBlockLinks.'), 'Verdict: approved in part: teach hoistBlockLinks.');
  assert.equal(fixIssueVerdictLine('Add the Link header in middleware.ts.'), 'Verdict: approved. Add the Link header in middleware.ts.');
  assert.equal(fixIssueVerdictLine(''), 'Verdict: approved.');
  assert.equal(fixIssueVerdictLine(null), 'Verdict: approved.');
});

test('a bare "approve" adds nothing, and a reason over several lines stays one line', () => {
  assert.equal(fixIssueVerdictLine('approve'), 'Verdict: approved.');
  assert.equal(fixIssueVerdictLine('Approved.'), 'Verdict: approved.');
  assert.equal(
    fixIssueVerdictLine('Approved in part: link the study.\n  Rejected: the rewrite of the second paragraph.'),
    'Verdict: approved in part: link the study. Rejected: the rewrite of the second paragraph.',
  );
});

test('a partial approval reaches the Action word for word, as the line under the H1, and the header makes it the scope', () => {
  const reason = 'Approved in part: link the study in the first sentence; rejected: rewriting the second paragraph.';
  const body = fixIssueBody(SITE, OPPORTUNITY_KEY, OPPORTUNITY_FINDING, reason);
  const lines = body.split('\n');
  const h1 = lines.findIndex((line) => line.startsWith('# '));
  assert.equal(lines[h1 + 2], 'Verdict: approved in part: link the study in the first sentence; rejected: rewriting the second paragraph.');
  assert.match(lines[2], /The Verdict line below is the scope: a part it rejects is out of scope\./);
  assert.equal(FIX_ISSUE_HEADER.split('\n').length - 1, 6, 'the header keeps its six lines');
});

test('the header widens the fix to every place that states the fact and nothing else, says where facts hide, and makes an aimed look part of done', () => {
  const rules = FIX_ISSUE_HEADER.split('\n')[2];
  assert.match(rules, /The fix covers every place that states the fact, unless the Verdict line below rejects it; the finding's Fix may not name them all\./);
  assert.ok(!rules.includes('no adjacent tidying'), 'the old narrowing sentence is gone');
  assert.ok(!rules.includes('Change only what the finding needs'), 'the old narrowing sentence is gone');
  assert.match(rules, /The row "A changed fact about the site or its author" in `CHANGE-KINDS\.md` lists where facts hide\./);
  assert.match(rules, /Search the whole tree for the old words; the list says where to start\./);
  assert.match(rules, /Change nothing that is not this fact\./);
  assert.match(rules, /Done is the "How to measure" check passing on the Vercel preview and a look with `npm run look` at every page your change reaches, aimed with `--find` at the changed text/);
  assert.match(rules, /for every change read the text, the rendered HTML, the markdown twin and the two aimed pictures it leaves;/);
  assert.ok(!rules.includes('layout or style'), 'the pictures are read on every change');
  assert.match(rules, /for a file with no page such as `agents\.md`, read the served file\./);
  assert.ok(rules.includes('Aim `--find` with the sentence as it reads on the page, with no backticks, asterisks, link targets or tags, and with the words on both sides of any code, link or emphasis, because a join between two words is caught only when the aim crosses it; if the sentence is over 200 characters, aim with the clause that crosses the join.'), 'aim with the page text, across every seam');
  assert.ok(!rules.includes('the whole sentence you wrote'), 'not a copy of the source');
  assert.match(rules, /The PR says what you looked at and at which widths\./);
  assert.equal(FIX_ISSUE_HEADER.split('\n').length - 1, 6, 'still six lines');
});

test('the header tells the fixer to leave the fix log entry to Steward (STW-710)', () => {
  const rules = FIX_ISSUE_HEADER.split('\n')[2];
  assert.match(rules, /Leave `src\/content\/fixes\/` alone: Steward writes the fix log entry for this fix into the PR once the preview test passes\./);
});

test('openFixIssue opens an issue for an approved one-page opportunity, with its verdict reason as the scope', async () => {
  const key = 'content-reading-budget-study-uncited--changelog-agent-reading-budget';
  const finding = [
    '---',
    `key: ${key}`,
    'status: approved',
    'kind: opportunity',
    'verdict_reason: "Approved in part: link the study; rejected: restyle the entry."',
    'verify:',
    '  - url: "https://www.mattpyle.com/changelog/agent-reading-budget/"',
    '    kind: text',
    '    expect:',
    '      contains: "peec.ai"',
    '---',
    '',
    '# The entry never links to its study',
    '',
    '## What would serve them',
    '',
    'Link the study in the first sentence.',
    '',
    '## How to measure',
    '',
    'The entry links to peec.ai.',
    '',
  ].join('\n');
  const path = `sites/${SITE}/findings/${key}.md`;
  const gh = seed(finding, { [path]: finding });
  const issue = await openFixIssue({ repo: REPO, site: SITE, key, findingPath: path, supersedes: null });
  assert.equal(issue.reused, false);
  assert.equal(gh.issues.length, 1);
  const body = gh.issues[0].body;
  assert.ok(body.includes('\nVerdict: approved in part: link the study; rejected: restyle the entry.\n'), 'the scope line, read back');
  assert.ok(body.includes('## How to measure'));
  assert.ok(body.trimEnd().endsWith(fixIssueMarker(SITE, key)));
});

test('openFixIssue opens one issue for a list check over three pages, and the body names every page', async () => {
  const key = 'seo-share-card-generic--three-pages';
  const pages = ['/a', '/b', '/c'];
  const finding = [
    '---',
    `key: ${key}`,
    'status: approved',
    'kind: opportunity',
    'verdict_reason: "approve"',
    'verify:',
    '  - url:',
    ...pages.map((p) => `      - "https://www.mattpyle.com${p}/"`),
    '    kind: text',
    '    expect:',
    '      contains: "og:image"',
    '---',
    '',
    '# Three pages share one generic card',
    '',
    '## How to measure',
    '',
    'Each page names its own card.',
    '',
  ].join('\n');
  const path = `sites/${SITE}/findings/${key}.md`;
  const gh = seed(finding, { [path]: finding });
  const issue = await openFixIssue({ repo: REPO, site: SITE, key, findingPath: path, supersedes: null });
  assert.equal(issue.reused, false);
  assert.equal(gh.issues.length, 1);
  const body = gh.issues[0].body;
  let from = 0;
  for (const p of pages) {
    const at = body.indexOf(`https://www.mattpyle.com${p}/`, from);
    assert.ok(at >= 0, `the issue body names ${p}, in list order`);
    from = at;
  }
});

test('a direction opens no issue', async () => {
  const gh = seed(DEFECT_FINDING.replace('kind: defect', 'kind: direction'));
  await assert.rejects(open(), (err: unknown) => err instanceof ApplicationFailure && err.type === 'FindingNotFixable');
  assert.equal(gh.issues.length, 0);
});

test('the title is the H1, cut to GitHub\'s 256 characters', () => {
  assert.equal(fixIssueTitle(DEFECT_FINDING), '/scorecard\'s run history says "Accessibility: 100/100 (Fail)", a perfect score labelled as a failure');
  const long = DEFECT_FINDING.replace(/^# .*$/m, `# ${'x'.repeat(300)}`);
  assert.equal(fixIssueTitle(long).length, 256);
});

test('openFixIssue opens one issue in the site repository and returns its number and URL', async () => {
  const gh = seed();
  const issue = await open();
  assert.deepEqual(issue, { repo: SITE_REPO, number: 101, url: `https://github.com/${SITE_REPO}/issues/101`, reused: false, commented: false });
  assert.equal(gh.issues.length, 1);
  assert.equal(gh.issues[0].title, fixIssueTitle(DEFECT_FINDING));
  assert.equal(gh.issues[0].body, fixIssueBody(SITE, DEFECT_KEY, DEFECT_FINDING, 'Approved by Matt via steward finding approve.'));
  const post = gh.calls.indexOf('POST /issues');
  assert.equal(gh.repos[post], SITE_REPO, 'the issue goes to the site repository');
  assert.equal(gh.repos[gh.calls.findIndex((c) => c.startsWith('GET /contents/'))], REPO, 'the finding comes from the findings repository');
});

test('a retried openFixIssue reuses the open issue that carries the key, and a PR that quotes it does not count', async () => {
  const gh = seed();
  // A PR whose body quotes the marker, as the Action's might: GitHub lists it among issues.
  gh.pulls.push({ number: 7, head: 'claude/issue-5-x', base: 'master', title: 'x', body: fixIssueMarker(SITE, DEFECT_KEY), draft: false });
  const first = await open();
  const second = await open();
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(second.number, first.number);
  assert.equal(gh.issues.length, 1, 'one finding, one issue');
});

test('a new attempt on an open issue comments there once, and no issue closes or opens', async () => {
  const gh = seed();
  const first = await open();
  const prUrl = `https://github.com/${SITE_REPO}/pull/402`;
  const supersedes = { url: first.url, reason: `${prUrl} closed unmerged` };
  const second = await open(supersedes, 'run-1/2');

  assert.deepEqual(second, { repo: SITE_REPO, number: first.number, url: first.url, reused: true, commented: true });
  assert.equal(gh.issues.length, 1, 'one finding, one issue');
  assert.equal(gh.issues[0].state, 'open');
  assert.deepEqual(gh.issues[0].comments, [`@claude ${prUrl} closed unmerged. Fix the finding in this issue again.\n\n${fixAttemptMarker('run-1/2')}`]);
  assert.equal(gh.calls.filter((c) => c.startsWith('PATCH')).length, 0, 'nothing closes the issue');

  // A retry of that call: the attempt's marker is there, so no second comment.
  assert.deepEqual(await open(supersedes, 'run-1/2'), second);
  assert.equal(gh.issues[0].comments.length, 1);

  // The next attempt comments once more, under its own marker.
  await open({ url: first.url, reason: 'No PR within 60 minutes.' }, 'run-1/3');
  assert.equal(gh.issues[0].comments.length, 2);
  assert.equal(gh.issues.length, 1);
});

test('a comment that fails to post is posted once by the retry that follows', async () => {
  const gh = seed();
  const first = await open();
  const fakeFetch = globalThis.fetch;
  let refused = 0;
  globalThis.fetch = (async (req: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'POST' && String(req instanceof Request ? req.url : req).endsWith('/comments') && refused < 2) {
      refused++;
      return new Response(JSON.stringify({ message: 'Server Error' }), { status: 500 });
    }
    return fakeFetch(req, init);
  }) as typeof fetch;
  const supersedes = { url: first.url, reason: 'No PR within 60 minutes' };

  await assert.rejects(open(supersedes, 'run-1/2'), /GitHub 500/);
  await assert.rejects(open(supersedes, 'run-1/2'), /GitHub 500/);
  await open(supersedes, 'run-1/2');

  assert.equal(gh.issues[0].state, 'open');
  assert.equal(gh.issues[0].comments.length, 1);
});

test('a new attempt whose last issue is closed opens a new one, while GitHub\'s list still shows the closed issue open', async () => {
  const gh = seed();
  const first = await open();
  // A person closed it; the list read after that still holds it (STW-742).
  gh.issues[0].state = 'closed';
  staleIssueList(gh);

  const second = await open({ url: first.url, reason: `No PR from ${first.url} within 60 minutes.` }, 'run-1/2');

  assert.equal(second.reused, false, 'the closed issue is never reused');
  assert.equal(second.commented, false);
  assert.notEqual(second.number, first.number);
  assert.equal(gh.issues.length, 2);
  assert.equal(gh.issues[1].state, 'open');
  assert.deepEqual(gh.issues[0].comments, [], 'a closed issue gets no comment');
});

test('the retry comment opens with @claude and reads as one sentence whatever the reason ends with', () => {
  assert.equal(fixIssueRetryComment('No PR from x within 60 minutes.'), '@claude No PR from x within 60 minutes. Fix the finding in this issue again.');
  assert.equal(fixIssueRetryComment(''), '@claude The last attempt ended without a merged fix. Fix the finding in this issue again.');
});

test('a finding the fixer would refuse opens no issue', async () => {
  const gh = seed(DEFECT_FINDING.replace('kind: defect', 'kind: opportunity'));
  await assert.rejects(open(), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure);
    assert.equal(err.type, 'FindingNotFixable');
    assert.equal(err.nonRetryable, true);
    return true;
  });
  assert.equal(gh.issues.length, 0);
});

test('a site with no known repository is refused before anything is read', async () => {
  const gh = seed();
  await assert.rejects(
    openFixIssue({ repo: REPO, site: 'temporal-io', key: DEFECT_KEY, findingPath: FINDING }),
    (err: unknown) => err instanceof ApplicationFailure && err.type === 'UnknownSite',
  );
  assert.deepEqual(gh.calls, []);
});

test('awaitFixPr matches the head branch prefix claude/issue-<n>- exactly, and says "not yet" until it is there', async () => {
  const gh = seed();
  assert.equal(fixPrBranchPrefix(101), 'claude/issue-101-');
  // Neither of these is issue 101's: a longer number, and a person's branch.
  gh.pulls.push({ number: 1, head: 'claude/issue-1010-20261016-0338', base: 'master', title: 'a', body: '', draft: false });
  gh.pulls.push({ number: 2, head: 'fix/issue-101', base: 'master', title: 'b', body: 'Fixes #101', draft: false });

  await assert.rejects(awaitFixPr({ repo: SITE_REPO, issueNumber: 101 }), (err: unknown) => {
    assert.ok(err instanceof ApplicationFailure);
    assert.equal(err.type, 'FixPrNotOpen');
    assert.equal(err.nonRetryable, false, 'retryable: the workflow polls on it');
    return true;
  });

  gh.pulls.push({ number: 3, head: 'claude/issue-101-20261016-0338', base: 'master', title: 'c', body: '', draft: false });
  assert.deepEqual(await awaitFixPr({ repo: SITE_REPO, issueNumber: 101 }), {
    prUrl: `https://github.com/${SITE_REPO}/pull/3`,
    branch: 'claude/issue-101-20261016-0338',
  });
});

test('awaitFixPr and findFixPr take a PR from an earlier issue of the run, and findFixPr answers null in place of "not yet"', async () => {
  const gh = seed();
  // Issue 102 is the current one; 101 got no PR in its own wait.
  const wait = { repo: SITE_REPO, issueNumber: 102, earlierIssueNumbers: [101] };
  assert.equal(await findFixPr(wait), null);
  await assert.rejects(awaitFixPr(wait), (err: unknown) => err instanceof ApplicationFailure && err.type === 'FixPrNotOpen');
  // Not issue 101's, nor 102's.
  gh.pulls.push({ number: 1, head: 'claude/issue-1010-20261126-0338', base: 'master', title: 'a', body: '', draft: false });
  assert.equal(await findFixPr(wait), null);

  // The first Action run's late PR.
  gh.pulls.push({ number: 4, head: 'claude/issue-101-20261126-0410', base: 'master', title: 'd', body: '', draft: false });
  const late = { prUrl: `https://github.com/${SITE_REPO}/pull/4`, branch: 'claude/issue-101-20261126-0410' };
  assert.deepEqual(await findFixPr(wait), late);
  assert.deepEqual(await awaitFixPr(wait), late);
  // Without the earlier issue, the same read matches nothing: the field is the whole widening.
  assert.equal(await findFixPr({ repo: SITE_REPO, issueNumber: 102 }), null);
});

test('the PR wait never takes a PR the run already took on the same issue, while GitHub\'s list still shows it open', async () => {
  const gh = seed();
  // The last attempt's PR from issue 101, closed unmerged. GitHub's list
  // still returns it, as the fake's list does for every PR.
  gh.pulls.push({ number: 1, head: 'claude/issue-101-20261204-0510', base: 'master', title: 'a', body: '', draft: false, state: 'closed' });
  const wait = { repo: SITE_REPO, issueNumber: 101, excludePrUrls: [`https://github.com/${SITE_REPO}/pull/1`] };

  assert.equal(await findFixPr(wait), null);
  await assert.rejects(awaitFixPr(wait), (err: unknown) => err instanceof ApplicationFailure && err.type === 'FixPrNotOpen');

  // The Action's PR from the comment on the same issue.
  gh.pulls.push({ number: 2, head: 'claude/issue-101-20261204-0620', base: 'master', title: 'b', body: '', draft: false });
  const next = { prUrl: `https://github.com/${SITE_REPO}/pull/2`, branch: 'claude/issue-101-20261204-0620' };
  assert.deepEqual(await awaitFixPr(wait), next);
  assert.deepEqual(await findFixPr(wait), next);
});

test('auto_fix is the literal true at the top of the site config, and a site with no config has none', async () => {
  assert.equal(siteAutoFix('site:\n  name: x\nauto_fix: true\n'), true);
  assert.equal(siteAutoFix('auto_fix: "true"\n'), false);
  assert.equal(siteAutoFix('site:\n  auto_fix: true\n'), false);
  assert.equal(siteAutoFix('# comments only\n'), false);

  seed(DEFECT_FINDING, { [`sites/${SITE}/config.yaml`]: 'site:\n  name: mattpyle.com\nauto_fix: true\n' });
  assert.equal(await readSiteAutoFix({ repo: REPO, site: SITE }), true);
  assert.equal(await readSiteAutoFix({ repo: REPO, site: 'temporal-io' }), false);
});

test('readFindingSettings reads the stop point, the flag and the gate from the site config and the finding file as they stand', async () => {
  assert.equal(siteStopAfter('stop_after: verdict\n'), 'verdict');
  assert.equal(siteStopAfter('site:\n  name: temporal.io\n  stop_after: verdict\n'), 'verdict', 'nested under site, as temporal-io writes it');
  assert.equal(siteStopAfter('auto_fix: true\n'), null);

  const config = `sites/${SITE}/config.yaml`;
  const read = () => readFindingSettings({ repo: REPO, site: SITE, key: DEFECT_KEY, findingPath: FINDING });

  // A site that fixes findings, with the flag on and a defect the gate accepts.
  seed(DEFECT_FINDING, { [config]: 'site:\n  name: mattpyle.com\nauto_fix: true\n' });
  assert.deepEqual(await read(), {
    stopAfter: 'resolved',
    origin: 'https://www.mattpyle.com',
    autoFix: true,
    watch: false,
    status: 'approved',
    kind: 'defect',
    refusal: null,
  });

  // The site's own stop point, at either level, ends a run at the verdict; the origin is still known.
  for (const text of ['auto_fix: true\nstop_after: verdict\n', 'auto_fix: true\nsite:\n  stop_after: verdict\n']) {
    fake?.restore();
    seed(DEFECT_FINDING, { [config]: text });
    const stopped = await read();
    assert.equal(stopped.stopAfter, 'verdict');
    assert.equal(stopped.origin, 'https://www.mattpyle.com');
  }

  // No config.yaml: no flag, and no stop point of the site's own.
  fake?.restore();
  seed(DEFECT_FINDING);
  const bare = await read();
  assert.equal(bare.autoFix, false);
  assert.equal(bare.stopAfter, 'resolved');

  // A site the worker knows no production origin for stops at the verdict, whatever its config says.
  fake?.restore();
  seed(DEFECT_FINDING, { 'sites/temporal-io/config.yaml': 'auto_fix: true\n', 'sites/temporal-io/findings/x.md': DEFECT_FINDING });
  const unknown = await readFindingSettings({ repo: REPO, site: 'temporal-io', key: 'x', findingPath: 'sites/temporal-io/findings/x.md' });
  assert.equal(unknown.stopAfter, 'verdict');
  assert.equal(unknown.origin, null);
  assert.equal(unknown.refusal, 'Steward knows no site repository for temporal-io');
});

test('readFindingSettings answers watch only for a site with the after_verdict key and no fixer', async () => {
  assert.equal(siteWatches('after_verdict: watch\n'), true);
  assert.equal(siteWatches('site:\n  stop_after: verdict\n  after_verdict: watch\n'), true, 'nested under site, beside stop_after');
  assert.equal(siteWatches('after_verdict: stop\n'), false);
  assert.equal(siteWatches('stop_after: verdict\n'), false);

  const temporal = (config?: string) => {
    fake?.restore();
    seed(DEFECT_FINDING, { 'sites/temporal-io/findings/x.md': DEFECT_FINDING, ...(config ? { 'sites/temporal-io/config.yaml': config } : {}) });
    return readFindingSettings({ repo: REPO, site: 'temporal-io', key: 'x', findingPath: 'sites/temporal-io/findings/x.md' });
  };
  // A site with no fixer: the key turns watching on, beside stop_after or alone.
  assert.equal((await temporal('site:\n  stop_after: verdict\n  after_verdict: watch\n')).watch, true);
  assert.equal((await temporal('after_verdict: watch\n')).watch, true);
  // Without the key, or with no config at all, nothing changes.
  assert.equal((await temporal('site:\n  stop_after: verdict\n')).watch, false);
  assert.equal((await temporal()).watch, false);

  // A site with a fixer never watches, whatever its config says.
  fake?.restore();
  seed(DEFECT_FINDING, { [`sites/${SITE}/config.yaml`]: 'auto_fix: true\nafter_verdict: watch\n' });
  const fixer = await readFindingSettings({ repo: REPO, site: SITE, key: DEFECT_KEY, findingPath: FINDING });
  assert.equal(fixer.watch, false);
  assert.equal(fixer.stopAfter, 'resolved');
});

test('readFindingSettings returns the gate\'s refusal, and a missing or unparsable finding as a refusal, never a failure', async () => {
  const read = () => readFindingSettings({ repo: REPO, site: SITE, key: DEFECT_KEY, findingPath: FINDING });

  seed(DEFECT_FINDING.replace('kind: defect', 'kind: direction'));
  const direction = await read();
  assert.equal(direction.kind, 'direction');
  assert.equal(direction.refusal, 'its kind is direction, not defect or opportunity');

  fake?.restore();
  seed(DEFECT_FINDING.replace('status: approved', 'status: resolved'));
  const resolved = await read();
  assert.equal(resolved.status, 'resolved', 'the status a parked run closes on');
  assert.equal(resolved.refusal, 'its status is resolved, not approved');

  fake?.restore();
  fake = installFakeGitHub({ defaultBranch: 'main', seed: { 'sites/other.md': 'x' } });
  const missing = await read();
  assert.equal(missing.status, null);
  assert.equal(missing.refusal, `${FINDING} is not in ${REPO}`);

  fake?.restore();
  seed('---\nstatus: [approved\n---\n\n# Broken\n');
  const broken = await read();
  assert.equal(broken.status, null);
  assert.match(broken.refusal ?? '', /^its file does not parse: /);
});

test('parseIssueUrl reads an issue URL and nothing else', () => {
  assert.deepEqual(parseIssueUrl(`https://github.com/${SITE_REPO}/issues/101`), { repo: SITE_REPO, number: 101 });
  assert.equal(parseIssueUrl(`https://github.com/${SITE_REPO}/pull/101`), null);
});
