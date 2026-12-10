import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { CHANGELOG_PAGE_SIZE, changelogPaths, compareChangelogEntries } from '../src/lib/changelog-order.ts';

const { generatePaginateFunction } = await import(
  pathToFileURL('node_modules/astro/dist/core/render/paginate.js').href
);
const paginate = generatePaginateFunction(
  {
    params: ['...page'],
    segments: [[{ content: 'changelog', dynamic: false, spread: false }], [{ content: '...page', dynamic: true, spread: true }]],
  },
  '/',
  'always',
);

function entry({
  id,
  title = id,
  date = '2026-07-17',
  publishedAt,
  significance = 'minor',
  type = 'feature',
}) {
  return {
    id,
    data: {
      title,
      date: new Date(`${date}T00:00:00.000Z`),
      ...(publishedAt ? { publishedAt: new Date(publishedAt) } : {}),
      significance,
      type,
    },
  };
}

test('orders changelog entries by date before same-day tie-breakers', () => {
  const entries = [
    entry({ id: 'older-major', date: '2026-07-16', significance: 'major' }),
    entry({ id: 'newer-patch', date: '2026-07-17', significance: 'patch' }),
  ];

  assert.deepEqual(entries.sort(compareChangelogEntries).map(({ id }) => id), [
    'newer-patch',
    'older-major',
  ]);
});

test('uses publication timestamp when a same-day entry has one', () => {
  const entries = [
    entry({ id: 'unknown-time', significance: 'major' }),
    entry({ id: 'earlier', publishedAt: '2026-07-17T18:00:00Z' }),
    entry({ id: 'later', publishedAt: '2026-07-17T19:00:00Z' }),
  ];

  assert.deepEqual(entries.sort(compareChangelogEntries).map(({ id }) => id), [
    'later',
    'earlier',
    'unknown-time',
  ]);
});

test('falls back to significance, launch type, title, then id', () => {
  const entries = [
    entry({ id: 'patch', significance: 'patch' }),
    entry({ id: 'minor-zulu', title: 'Zulu' }),
    entry({ id: 'minor-alpha-b', title: 'Alpha' }),
    entry({ id: 'minor-alpha-a', title: 'Alpha' }),
    entry({ id: 'minor-launch', title: 'Launch', type: 'launch' }),
    entry({ id: 'major', significance: 'major' }),
  ];

  assert.deepEqual(entries.sort(compareChangelogEntries).map(({ id }) => id), [
    'major',
    'minor-launch',
    'minor-alpha-a',
    'minor-alpha-b',
    'minor-zulu',
    'patch',
  ]);
});

test('every changelog page carries the newest date of the whole collection, not of its own slice', () => {
  const count = CHANGELOG_PAGE_SIZE + 5;
  const entries = Array.from({ length: count }, (_, day) =>
    entry({ id: `entry-${day}`, date: `2026-07-${String(day + 1).padStart(2, '0')}` }),
  ).reverse();
  const shuffled = [...entries.slice(7), ...entries.slice(0, 7)];

  const paths = changelogPaths(shuffled, paginate);

  assert.equal(paths.length, 2);
  assert.notEqual(paths[1].props.page.data[0].data.date.getTime(), entries[0].data.date.getTime());
  for (const path of paths) {
    assert.equal(path.props.latest?.toISOString(), '2026-07-25T00:00:00.000Z', `page ${path.props.page.currentPage}`);
  }
});

test('an empty changelog has no newest date', () => {
  const [only] = changelogPaths([], paginate);
  assert.equal(only.props.latest, null);
});
