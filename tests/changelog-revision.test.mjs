import assert from 'node:assert/strict';
import test from 'node:test';
import { changelogRevisedOn } from '../src/lib/changelog-revision.ts';

const day = (iso) => new Date(iso);

test('no updated date means no revision', () => {
  assert.equal(changelogRevisedOn({ date: day('2026-07-24') }), null);
});

test('updated on the ship day is not a revision', () => {
  assert.equal(changelogRevisedOn({ date: day('2026-07-24'), updated: day('2026-07-24') }), null);
});

test('updated after the ship day is a revision when there is no publishedAt', () => {
  const updated = day('2026-08-02');
  assert.equal(changelogRevisedOn({ date: day('2026-07-24'), updated }), updated);
});

test('updated before the publication instant is not a revision', () => {
  // Retro mode: shipped 24 Jul, written 2 Aug, published 2 Aug 22:45 -07:00.
  assert.equal(
    changelogRevisedOn({
      date: day('2026-07-24'),
      publishedAt: day('2026-08-02T22:45:00-07:00'),
      updated: day('2026-08-02'),
    }),
    null,
  );
});

test('updated after the publication instant is a revision', () => {
  const updated = day('2026-08-10');
  assert.equal(
    changelogRevisedOn({
      date: day('2026-07-24'),
      publishedAt: day('2026-08-02T22:45:00-07:00'),
      updated,
    }),
    updated,
  );
});
