import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { z } from 'astro/zod';
import { modifiedInstant, refuseUpdatedBeforeDate } from '../src/lib/entry-dates.mjs';

const schema = z
  .object({
    date: z.coerce.date(),
    updated: z.coerce.date().optional(),
    draft: z.boolean().default(false),
  })
  .superRefine(refuseUpdatedBeforeDate);

test('a published entry whose updated day is before its date is refused, naming the field', () => {
  const result = schema.safeParse({ date: '2026-07-18', updated: '2026-07-01' });
  assert.equal(result.success, false);
  assert.deepEqual(result.error.issues.map(({ path }) => path), [['updated']]);
  assert.match(result.error.issues[0].message, /updated \(2026-07-01\) is before date \(2026-07-18\)/);
});

test('the same entry as a draft passes', () => {
  assert.equal(schema.safeParse({ date: '2026-07-18', updated: '2026-07-01', draft: true }).success, true);
});

test('an updated day equal to the date passes, whatever the time of day', () => {
  assert.equal(schema.safeParse({ date: '2026-07-18', updated: '2026-07-18' }).success, true);
  assert.equal(schema.safeParse({ date: '2026-07-18T12:00:00Z', updated: '2026-07-18' }).success, true);
});

test('an entry without updated passes', () => {
  assert.equal(schema.safeParse({ date: '2026-07-18' }).success, true);
});

test('the writing and changelog schemas both apply the rule', () => {
  const config = readFileSync(new URL('../src/content.config.ts', import.meta.url), 'utf8');
  for (const name of ['writing', 'changelog']) {
    const block = config.split(/^(?=const \w+ = defineCollection\()/m).find((part) => part.startsWith(`const ${name} =`));
    assert.ok(block?.includes('.superRefine(refuseUpdatedBeforeDate)'), `the ${name} schema does not apply refuseUpdatedBeforeDate`);
  }
});

test('the modified instant is the later of the updated day and the published instant', () => {
  const published = new Date('2026-08-03T05:45:00Z');
  assert.equal(modifiedInstant(new Date('2026-08-02T00:00:00Z'), published), published);
  const later = new Date('2026-09-11T00:00:00Z');
  assert.equal(modifiedInstant(later, published), later);
});
