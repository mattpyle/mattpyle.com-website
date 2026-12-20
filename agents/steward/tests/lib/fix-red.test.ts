import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIX_ATTEMPT_BRANCH_PREFIX, RED_SECTION_MAX, failedAnnotations, fixAttemptBranch, redRecutSection } from '../../src/lib/fix-attempt.js';
import { fixAttemptWorkflowId, recutCapReason, recutNote } from '../../src/lib/findings.js';

const CHECK = 'axe-core Playwright audit and goldens';

test('a fix attempt branch starts with the prefix the merge wait matches', () => {
  assert.ok(fixAttemptBranch(fixAttemptWorkflowId('mattpyle-com', 'k', '2026-12-20T085346Z-1')).startsWith(FIX_ATTEMPT_BRANCH_PREFIX));
});

test('only failure annotations off .github are kept', () => {
  const kept = failedAnnotations(CHECK, [
    { path: '.github', start_line: 1, annotation_level: 'failure', message: 'exit 1' },
    { path: '.github/workflows/ci.yml', start_line: 2, annotation_level: 'failure', message: 'x' },
    { path: 'tests/a.spec.ts', start_line: 3, annotation_level: 'warning', message: 'w' },
    { path: 'tests/a.spec.ts', start_line: 4, annotation_level: 'failure', message: ' broke ' },
  ]);
  assert.deepEqual(kept, [{ check: CHECK, path: 'tests/a.spec.ts', line: 4, message: 'broke' }]);
});

test('with no annotation left the section names the checks alone', () => {
  const section = redRecutSection({ sha: 'abcdef0123', checks: [CHECK], files: [], annotations: [] });
  assert.ok(section.includes(CHECK) && section.includes('abcdef0'));
  assert.deepEqual(section.split('\n').filter((line) => line.startsWith('- ')), [], 'no annotation, so no entry');
});

test(`the annotations in the prompt are held to ${RED_SECTION_MAX} characters, and the rest are counted`, () => {
  const annotations = Array.from({ length: 20 }, (_, i) => ({ check: CHECK, path: `tests/f${i}.ts`, line: i, message: 'x'.repeat(1000) }));
  const section = redRecutSection({ sha: 'abcdef0123', checks: [CHECK], files: [], annotations });
  const entries = section.split('\n').filter((line) => line.startsWith('- '));
  assert.ok(entries.length > 0 && entries.length < 20, String(entries.length));
  assert.ok(entries.join('').length <= RED_SECTION_MAX, String(entries.join('').length));
  assert.ok(section.includes(String(20 - entries.length)), 'the count of failures left out');
});

test('the cap reason and the note name each cause, and a pull request with no recorded cause reads as a conflict', () => {
  const red = { kind: 'red' as const, sha: 's', checks: [CHECK] };
  const reason = recutCapReason(['p1', 'p2'], { p2: red }, 2);
  assert.ok(['p1', 'p2', CHECK, '2'].every((part) => reason.includes(part)), reason);
  assert.ok(reason.indexOf(CHECK) > reason.indexOf('p2'), 'the check belongs to p2');
  const note = recutNote('p2', red, 1, 2);
  assert.ok(['p2', CHECK, '1', '2'].every((part) => note.includes(part)), note);
  assert.ok(!recutNote('p1', { kind: 'conflict' }, 1, 2).includes(CHECK), 'a conflict names no check');
});
