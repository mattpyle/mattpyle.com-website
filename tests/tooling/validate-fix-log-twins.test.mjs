import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkMeasureTwin } from '../../scripts/validate-fix-log-twins.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/validate-fix-log-twins.mjs', import.meta.url));

const entry = (label) => ({
  data: {
    slug: 'a-fix',
    title: 'A fix',
    measures: [{ label, before: 'before', after: 'after', quoted: false }],
  },
});

const twin = (label) => `---
title: A fix
---

# A fix

## About this fix

- fixed: 3 Dec 2026
- type: content

## What happened

Text.

## Before and after

${label}

| Before | After |
| --- | --- |
| before | after |
`;

test('a label with an underscore matches its twin, which escapes the underscore', () => {
  assert.doesNotThrow(() => checkMeasureTwin(entry('the get_audit tool'), twin('the get\_audit tool')));
});

test('a label that is missing from the twin still fails', () => {
  assert.throws(() => checkMeasureTwin(entry('the get_audit tool'), twin('another label')), /the label is missing/);
});

test('a build with no fix log entry fails and says so', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fix-log-twins-'));
  try {
    mkdirSync(join(dir, 'scripts/lib'), { recursive: true });
    writeFileSync(join(dir, 'scripts/lib/fix-entries.mjs'), 'export const readEntries = () => [];');
    copyFileSync(SCRIPT, join(dir, 'scripts/validate-fix-log-twins.mjs'));
    const result = spawnSync(process.execPath, [join(dir, 'scripts/validate-fix-log-twins.mjs')], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /the fixes collection has entries/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
