import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeGitHub, type FakeGitHub } from '../helpers/fake-github.js';
import { DEFECT_FINDING, DEFECT_KEY } from '../helpers/finding-fixtures.js';
import {
  readFindingSettings,
  readSiteAutoFix,
  siteAutoFix,
  siteStopAfter,
  siteWatches,
} from '../../src/activities/findings.js';
import {
  parseIssueUrl,
} from '../../src/lib/findings.js';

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

  seed(DEFECT_FINDING, { [config]: 'site:\n  name: mattpyle.com\nauto_fix: true\n' });
  assert.deepEqual(await read(), {
    stopAfter: 'resolved',
    origin: 'https://www.mattpyle.com',
    autoFix: true,
    watch: false,
    review: false,
    status: 'approved',
    kind: 'defect',
    refusal: null,
  });

  fake?.restore();
  seed(DEFECT_FINDING, { [config]: 'auto_fix: true\nreview_fixes: true\n' });
  assert.equal((await read()).review, true, 'review_fixes: true turns the second reader on');

  for (const text of ['auto_fix: true\nstop_after: verdict\n', 'auto_fix: true\nsite:\n  stop_after: verdict\n']) {
    fake?.restore();
    seed(DEFECT_FINDING, { [config]: text });
    const stopped = await read();
    assert.equal(stopped.stopAfter, 'verdict');
    assert.equal(stopped.origin, 'https://www.mattpyle.com');
  }

  fake?.restore();
  seed(DEFECT_FINDING);
  const bare = await read();
  assert.equal(bare.autoFix, false);
  assert.equal(bare.review, false, 'no config, no review');
  assert.equal(bare.stopAfter, 'resolved');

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
  assert.equal((await temporal('site:\n  stop_after: verdict\n  after_verdict: watch\n')).watch, true);
  assert.equal((await temporal('after_verdict: watch\n')).watch, true);
  assert.equal((await temporal('site:\n  stop_after: verdict\n')).watch, false);
  assert.equal((await temporal()).watch, false);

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
