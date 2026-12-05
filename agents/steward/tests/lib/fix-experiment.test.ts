import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFECT_FINDING } from '../helpers/finding-fixtures.js';
import {
  FIX_EXPERIMENT_KEY_ENV,
  fixerArgv,
  fixerSudoEnv,
  fixExperimentBranch,
  fixExperimentPrompt,
  fixExperimentRefusal,
  fixExperimentWorkflowId,
  isolationProbeScript,
  parseIsolationProbe,
  parsePorcelainZ,
  unsupportedChange,
} from '../../src/lib/fix-experiment.js';
import { parseFrontmatter } from '../../src/lib/frontmatter.js';

/** The fix experiment's pure parts (STW-753): who runs what, with which variables, on which branch. */

const TOKEN = ['stand', 'in', 'token', 'value'].join('-');

test('every command runs as fixer through sudo -n, in the clone when a directory is given', () => {
  assert.deepEqual(fixerArgv('npm', ['test'], '/tmp/x'), ['-n', '-u', 'fixer', '-H', '--', 'env', '-C', '/tmp/x', 'npm', 'test']);
  assert.deepEqual(fixerArgv('true', []), ['-n', '-u', 'fixer', '-H', '--', 'env', 'true']);
});

test('sudo is started with PATH alone, and with the model key only when asked', () => {
  const worker = { PATH: '/x', [FIX_EXPERIMENT_KEY_ENV]: TOKEN, CLAUDE_CODE_OAUTH_TOKEN: 'o', STEWARD_GITHUB_APP_PRIVATE_KEY: 'k', TEMPORAL_API_KEY: 't' };
  assert.equal(FIX_EXPERIMENT_KEY_ENV, 'ANTHROPIC_API_KEY');
  assert.deepEqual(Object.keys(fixerSudoEnv(worker, { key: false })), ['PATH']);
  assert.deepEqual(fixerSudoEnv(worker, { key: true })[FIX_EXPERIMENT_KEY_ENV], TOKEN);
  assert.deepEqual(Object.keys(fixerSudoEnv(worker, { key: true })).sort(), [FIX_EXPERIMENT_KEY_ENV, 'PATH'], 'the subscription token is no longer passed');
  assert.deepEqual(Object.keys(fixerSudoEnv({ PATH: '/x' }, { key: true })), ['PATH'], 'no empty key variable');
});

test('the branch comes from the workflow ID, so a retry finds the same one', () => {
  const id = fixExperimentWorkflowId('mattpyle-com', 'a-key--agents-md', '2026-12-05T091200Z');
  assert.equal(id, 'fix-experiment/mattpyle-com/a-key--agents-md/2026-12-05T091200Z');
  assert.equal(fixExperimentBranch(id), 'steward/fix-experiment/mattpyle-com/a-key--agents-md/2026-12-05T091200Z');
  assert.equal(fixExperimentBranch('a b:c..d//e/'), 'steward/a-b-c.d/e');
});

test('a proposed or approved defect with a cause and a measure is taken; any other status is refused', () => {
  const proposed = DEFECT_FINDING.replace(/^status: .*$/m, 'status: proposed');
  assert.equal(fixExperimentRefusal(parseFrontmatter(proposed).data, proposed), null);
  assert.equal(fixExperimentRefusal(parseFrontmatter(DEFECT_FINDING).data, DEFECT_FINDING), null);
  for (const status of ['resolved', 'rejected', 'fixing']) {
    const text = DEFECT_FINDING.replace(/^status: .*$/m, `status: ${status}`);
    const refusal = fixExperimentRefusal(parseFrontmatter(text).data, text) ?? '';
    assert.ok(refusal.includes(`status is ${status}`), refusal);
  }
  const noCause = DEFECT_FINDING.replace(/^- Cause, from the source:.*$/m, '- Note: none.');
  assert.match(fixExperimentRefusal(parseFrontmatter(noCause).data, noCause) ?? '', /names no cause/);
});

test('the prompt carries the rules and the whole finding', () => {
  const prompt = fixExperimentPrompt(DEFECT_FINDING);
  assert.match(prompt, /Run `npm test` and `npm run check`/);
  assert.ok(prompt.includes(DEFECT_FINDING.trim()));
});

test('porcelain -z: modified and added paths, a rename counted once, and the unsupported ones named', () => {
  const changes = parsePorcelainZ(' M a.ts\0?? new dir/b.md\0R  c.ts\0old-c.ts\0 D d.ts\0');
  assert.deepEqual(changes, [
    { status: ' M', path: 'a.ts' },
    { status: '??', path: 'new dir/b.md' },
    { status: 'R ', path: 'c.ts' },
    { status: ' D', path: 'd.ts' },
  ]);
  assert.equal(unsupportedChange(changes.slice(0, 2)), null);
  assert.match(unsupportedChange(changes) ?? '', /c\.ts \(R\), d\.ts \(D\)/);
  assert.deepEqual(parsePorcelainZ(''), []);
});

test('any change under .github/ is unsupported, whatever its status or case', () => {
  assert.match(unsupportedChange([{ status: ' M', path: '.github/workflows/ci.yml' }]) ?? '', /under \.github\//);
  assert.match(unsupportedChange([{ status: '??', path: '.GitHub/x.yml' }]) ?? '', /under \.github\//);
  assert.equal(unsupportedChange([{ status: ' M', path: 'docs/.github/x.md' }]), null, 'only the top-level folder runs workflows');
  assert.equal(unsupportedChange([{ status: ' M', path: '.githubx/a.md' }]), null);
});

test('the isolation probe prints booleans and names, and its line is parsed', () => {
  const script = isolationProbeScript(42);
  assert.match(script, /\/proc\/42\/environ/);
  assert.match(script, /\/proc\/1\/environ/);
  assert.doesNotMatch(script, /Object\.values|Object\.entries/, 'the probe never prints a value');
  assert.deepEqual(parseIsolationProbe('noise\n{"envNames":["PATH"],"pid1Environ":false,"workerEnviron":true}\n'), {
    envNames: ['PATH'],
    pid1Environ: false,
    workerEnviron: true,
  });
  assert.equal(parseIsolationProbe('not json'), null);
});
