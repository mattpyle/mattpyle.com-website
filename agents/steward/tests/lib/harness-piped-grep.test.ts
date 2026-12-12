import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const scripts = new URL('../../scripts/', import.meta.url);
const PIPED_QUIET_GREP = /(?<!\|)\|(?!\|)(?:\s|\\\n)*grep\s+(?:-\S+\s+)*?(?:-[A-Za-z]*q[A-Za-z]*|--quiet|--silent)\b/;

const readsAPipeQuietly = (script: string): boolean => script.includes('pipefail') && PIPED_QUIET_GREP.test(script);

test('the check catches a quiet grep on a pipe, and passes one on a file', () => {
  assert.ok(readsAPipeQuietly('set -o pipefail\ndocker logs x 2>&1 | grep -q done'));
  assert.ok(readsAPipeQuietly('set -o pipefail\ndocker logs x |\n  grep -F --quiet done'));
  assert.ok(!readsAPipeQuietly('set -o pipefail\nfalse || grep -q done log.txt'));
});

test('no shell script under pipefail pipes into a quiet grep', () => {
  const offenders = fs
    .readdirSync(scripts)
    .filter((name) => name.endsWith('.sh'))
    .filter((name) => readsAPipeQuietly(fs.readFileSync(new URL(name, scripts), 'utf8')));
  assert.deepEqual(offenders, []);
});
