import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOURLY_RETENTION_HOURS,
  MAX_TABLE_ROWS,
  ROLLUP_MARGIN_HOURS,
  WINDOW_HOURS,
  bucketHour,
  epochHour,
  flattenDayHashes,
  flattenMonthHashes,
  flattenSignerHashes,
  flattenTraffic,
  foldDayFields,
  hourStart,
  readAgentTraffic,
  rollupCommands,
  rollupEligibleDays,
  summarizeSigners,
  summarizeTraffic,
  toFieldMap,
  windowStart,
} from '../src/lib/agent-traffic.mjs';
import {
  CLOSED_DAYS_KEY,
  DAYS_KEY,
  LEGACY_KEY_VERSION,
  MONTHS_KEY,
  OTHER_SIGNER_HOST,
  ROLLUP_LOCK_KEY,
  dayKeyFor,
  daysKeyFor,
  hitKeys,
  a2aKeyFor,
  mcpKeyFor,
  monthKeyFor,
  monthsKeyFor,
  signersKeyFor,
  unverifiedKeyFor,
  clientNamesKeyFor,
} from '../src/lib/agent-hits.mjs';
import { withoutBudget } from './helpers/without-budget.mjs';

const NOW = new Date('2026-08-06T14:37:00.000Z');
const NOW_HOUR = epochHour(NOW);

function bucket(hoursAgo, event, family, path, count, verification = '') {
  const at = hourStart(NOW_HOUR - hoursAgo);
  return {
    day: at.toISOString().slice(0, 10),
    field: `${at.toISOString().slice(11, 13)}|${event}|${family}|${path}|${verification}`,
    count: String(count),
  };
}

function dayHashesFrom(buckets) {
  const byDay = new Map();
  for (const { day, field, count } of buckets) {
    const fields = byDay.get(day) ?? {};
    fields[field] = count;
    byDay.set(day, fields);
  }
  return [...byDay.entries()].map(([day, fields]) => ({ day, fields }));
}

function summarize(buckets, now = NOW) {
  return summarizeTraffic(flattenDayHashes(dayHashesFrom(buckets)), now);
}

test('a field the writer produced is a field the reader parses', () => {
  const written = hitKeys({
    event: 'surface',
    path: '/llms.txt',
    ua: 'curl/8.4.0',
    now: new Date('2026-08-06T06:12:00.000Z'),
  });

  const [row] = flattenDayHashes([{ day: written.day, fields: { [written.field]: '3' } }]);

  assert.equal(row.event, 'surface');
  assert.equal(row.family, 'curl');
  assert.equal(row.path, '/llms.txt');
  assert.equal(row.count, 3);
  assert.equal(hourStart(row.hour).toISOString(), '2026-08-06T06:00:00.000Z');
});

test('a field that does not match the schema is dropped, not guessed at', () => {
  const rows = flattenDayHashes([
    {
      day: '2026-08-06',
      fields: {
        '06|surface|curl|/llms.txt|': '2',
        '06|surface|curl': '9',
        '06|invented|curl|/llms.txt|': '9',
        'xx|surface|curl|/llms.txt|': '9',
        '07|surface|curl|/agents.md|': 'not-a-number',
        '08|surface|curl|/agents.md|': '0',
      },
    },
  ]);

  assert.deepEqual(
    rows.map((row) => row.path),
    ['/llms.txt']
  );
});

test('a day that is not a date contributes nothing', () => {
  assert.equal(bucketHour('not-a-day', '06'), null);
  assert.equal(flattenDayHashes([{ day: 'not-a-day', fields: { '06|surface|curl|/llms.txt|': '1' } }]).length, 0);
});

test('a window is the last N hour buckets, ending with the one in progress', () => {
  assert.equal(windowStart(NOW_HOUR, 24), NOW_HOUR - 23);
  assert.equal(windowStart(NOW_HOUR, 168), NOW_HOUR - 167);
  assert.equal(windowStart(NOW_HOUR, 720), NOW_HOUR - 719);
});

test('each window counts exactly the buckets inside it', () => {
  const summary = summarize([
    bucket(0, 'surface', 'curl', '/llms.txt', 1),
    bucket(23, 'surface', 'curl', '/llms.txt', 1),
    bucket(24, 'surface', 'curl', '/llms.txt', 1),
    bucket(167, 'surface', 'curl', '/llms.txt', 1),
    bucket(168, 'surface', 'curl', '/llms.txt', 1),
    bucket(719, 'surface', 'curl', '/llms.txt', 1),
    bucket(720, 'surface', 'curl', '/llms.txt', 1),
  ]);

  assert.equal(summary.totals.day, 2);
  assert.equal(summary.totals.week, 4);
  assert.equal(summary.totals.month, 6);
  assert.equal(summary.totals.total, 7);
});

test('a window has no timezone: the same buckets give the same numbers whatever the wall clock', () => {
  const midnightish = new Date('2026-08-06T00:30:00.000Z');
  const before = summarizeTraffic(
    flattenDayHashes(
      dayHashesFrom([
        {
          day: hourStart(epochHour(midnightish) - 12)
            .toISOString()
            .slice(0, 10),
          field: `${hourStart(epochHour(midnightish) - 12)
            .toISOString()
            .slice(11, 13)}|surface|curl|/llms.txt|`,
          count: '1',
        },
      ])
    ),
    midnightish
  );
  assert.equal(before.totals.day, 1);
  assert.equal(before.totals.total, 1);
});

test('the windows are the ones the section renders', () => {
  assert.deepEqual(WINDOW_HOURS, { day: 24, week: 168, month: 720 });
});

test('surfaces, clients and pages split by event class the way the tables do', () => {
  const summary = summarize([
    bucket(1, 'surface', 'claudebot', '/agents.md', 4),
    bucket(2, 'surface', 'curl', '/llms.txt', 6),
    bucket(3, 'markdown', 'claudebot', '/about', 2),
  ]);

  assert.deepEqual(
    summary.surfaces.rows.map((row) => [row.path, row.total]),
    [
      ['/llms.txt', 6],
      ['/agents.md', 4],
    ]
  );
  assert.deepEqual(
    summary.pages.rows.map((row) => [row.path, row.total]),
    [['/about', 2]]
  );
  assert.deepEqual(
    summary.clients.rows.map((row) => [row.family, row.total]),
    [
      ['claudebot', 6],
      ['curl', 6],
    ]
  );
  assert.equal(summary.totals.total, 12);
  assert.equal(summary.surfaceTotals.total, 10);
  assert.equal(summary.markdownTotals.total, 2);
});

test('the client table is cut by its 7-day column, not by all-time count', () => {
  const summary = summarize([
    bucket(WINDOW_HOURS.week + 5, 'surface', 'oldbot', '/a', 500),
    bucket(1, 'surface', 'newbot', '/a', 2, 'self-reported'),
    bucket(2, 'surface', 'midbot', '/a', 9),
  ]);
  assert.deepEqual(
    summary.clients.rows.map((row) => row.family),
    ['midbot', 'newbot', 'oldbot']
  );
  const weeks = summary.clients.rows.map((row) => row.week);
  assert.deepEqual(weeks, [...weeks].sort((a, b) => b - a));
});

test('the client table has a row per client and verification state', () => {
  const summary = summarize([
    bucket(1, 'surface', 'googlebot', '/robots.txt', 4, 'signed'),
    bucket(2, 'surface', 'googlebot', '/robots.txt', 3, 'self-reported'),
    bucket(3, 'page', 'google-agent', '/about', 2, 'signed'),
    bucket(4, 'surface', 'browser', '/llms.txt', 1),
  ]);
  assert.deepEqual(
    summary.clients.rows.map((row) => [row.family, row.verification, row.total]),
    [
      ['googlebot', 'signed', 4],
      ['googlebot', 'self-reported', 3],
      ['google-agent', 'signed', 2],
      ['browser', '', 1],
    ]
  );
  assert.deepEqual(
    summary.verification.map(({ state, total, day }) => [state, total, day]),
    [
      ['signed', 6, 6],
      ['self-reported', 3, 3],
    ]
  );
});

test('rows sort by all-time count, ties broken by name so the order is stable', () => {
  const summary = summarize([
    bucket(1, 'surface', 'curl', '/zebra.txt', 5),
    bucket(1, 'surface', 'curl', '/alpha.txt', 5),
    bucket(1, 'surface', 'curl', '/middle.txt', 9),
  ]);
  assert.deepEqual(
    summary.surfaces.rows.map((row) => row.path),
    ['/middle.txt', '/alpha.txt', '/zebra.txt']
  );
});

test('last fetched is the newest bucket that surface appeared in', () => {
  const summary = summarize([
    bucket(50, 'surface', 'curl', '/llms.txt', 1),
    bucket(3, 'surface', 'gptbot', '/llms.txt', 1),
    bucket(90, 'surface', 'curl', '/llms.txt', 1),
  ]);
  const [row] = summary.surfaces.rows;
  assert.equal(hourStart(row.lastHour).toISOString(), hourStart(NOW_HOUR - 3).toISOString());
  assert.equal(hourStart(summary.lastHour).toISOString(), hourStart(NOW_HOUR - 3).toISOString());
});

test('a table is capped and says how many rows it dropped', () => {
  const buckets = Array.from({ length: MAX_TABLE_ROWS + 3 }, (_, index) =>
    bucket(1, 'surface', 'curl', `/surface-${String(index).padStart(2, '0')}.txt`, index + 1)
  );
  const summary = summarize(buckets);
  assert.equal(summary.surfaces.rows.length, MAX_TABLE_ROWS);
  assert.equal(summary.surfaces.omitted, 3);
});

test('nothing counted is a state the page can render, not an error', () => {
  const summary = summarize([]);
  assert.equal(summary.counted, false);
  assert.equal(summary.totals.total, 0);
  assert.equal(summary.lastHour, null);
  assert.deepEqual(summary.surfaces.rows, []);
});

function applyRollup(state, commands) {
  for (const [verb, ...args] of commands) {
    if (verb === 'SREM') state.days.delete(args[1]);
    else if (verb === 'SADD') state.months.add(args[1]);
    else if (verb === 'DEL') state.dayFields.delete(args[0]);
    else if (verb === 'HINCRBY') {
      const [key, field, by] = args;
      const fields = state.monthFields.get(key) ?? {};
      fields[field] = String(Number(fields[field] ?? 0) + Number(by));
      state.monthFields.set(key, fields);
    } else throw new Error(`applyRollup does not know the command ${verb}`);
  }
}

function storeFrom(buckets) {
  const state = { days: new Set(), months: new Set(), dayFields: new Map(), monthFields: new Map() };
  for (const { day, fields } of dayHashesFrom(buckets)) {
    state.days.add(day);
    state.dayFields.set(dayKeyFor(day), fields);
  }
  return state;
}

function readFrom(state) {
  return {
    dayHashes: [...state.days].sort().map((day) => ({ day, fields: state.dayFields.get(dayKeyFor(day)) ?? {} })),
    monthHashes: [...state.months]
      .sort()
      .map((month) => ({ month, fields: state.monthFields.get(monthKeyFor(month)) ?? {} })),
  };
}

test('a day is only eligible once no window can reach any hour in it', () => {
  const cutoffHoursAgo = HOURLY_RETENTION_HOURS - 1 + ROLLUP_MARGIN_HOURS;
  const dayOf = (hoursAgo) =>
    hourStart(NOW_HOUR - hoursAgo)
      .toISOString()
      .slice(0, 10);

  assert.deepEqual(rollupEligibleDays([dayOf(0), dayOf(cutoffHoursAgo)], NOW), []);
  assert.deepEqual(rollupEligibleDays([dayOf(cutoffHoursAgo + 48)], NOW), [dayOf(cutoffHoursAgo + 48)]);
});

test('a day name that is not a date is left alone rather than rewritten', () => {
  assert.deepEqual(rollupEligibleDays(['not-a-day', '', 'hits:v1:day:2020-01-01'], NOW), []);
});

test('folding sums the hours away and drops exactly what the reader drops', () => {
  assert.deepEqual(
    foldDayFields({
      '06|surface|curl|/llms.txt|': '2',
      '09|surface|curl|/llms.txt|': '3',
      '11|surface|gptbot|/llms.txt|': '1',
      '06|surface|curl': '9',
      '06|invented|curl|/llms.txt|': '9',
      'xx|surface|curl|/llms.txt|': '9',
      '07|surface|curl|/agents.md|': 'not-a-number',
      '08|surface|curl|/agents.md|': '0',
    }),
    { 'surface|curl|/llms.txt|': 5, 'surface|gptbot|/llms.txt|': 1 }
  );
});

test('the fold order removes a day from the set before it adds it to a month', () => {
  const commands = rollupCommands([{ day: '2026-05-04', fields: { '06|surface|curl|/llms.txt|': '2' } }]);
  assert.deepEqual(commands, [
    ['SREM', DAYS_KEY, '2026-05-04'],
    ['SADD', MONTHS_KEY, '2026-05'],
    ['HINCRBY', monthKeyFor('2026-05'), 'surface|curl|/llms.txt|', '2'],
    ['DEL', dayKeyFor('2026-05-04')],
    ['DEL', signersKeyFor('2026-05-04')],
    ['DEL', mcpKeyFor('2026-05-04')],
    ['DEL', a2aKeyFor('2026-05-04')],
    ['DEL', unverifiedKeyFor('2026-05-04')],
    ['DEL', clientNamesKeyFor('2026-05-04')],
  ]);
});

test('a day with nothing foldable in it is removed without minting a month', () => {
  assert.deepEqual(rollupCommands([{ day: '2026-05-04', fields: { 'xx|bad|field': '3' } }]), [
    ['SREM', DAYS_KEY, '2026-05-04'],
    ['DEL', dayKeyFor('2026-05-04')],
    ['DEL', signersKeyFor('2026-05-04')],
    ['DEL', mcpKeyFor('2026-05-04')],
    ['DEL', a2aKeyFor('2026-05-04')],
    ['DEL', unverifiedKeyFor('2026-05-04')],
    ['DEL', clientNamesKeyFor('2026-05-04')],
  ]);
});

function signerBucket(hoursAgo, host, count) {
  const at = hourStart(NOW_HOUR - hoursAgo);
  return { day: at.toISOString().slice(0, 10), field: `${at.toISOString().slice(11, 13)}|${host}`, count: String(count) };
}

test('a signers field the writer produced is one the reader parses, and anything else is dropped', () => {
  const written = hitKeys({
    event: 'surface',
    path: '/llms.txt',
    ua: 'curl/8',
    verification: 'signed',
    signerHost: 'signer.example',
    now: NOW,
  });
  const rows = flattenSignerHashes([
    {
      day: written.day,
      fields: {
        [written.signerField]: '3',
        '14|Signer.Example': '1',
        '14|signer.example|x': '1',
        'xx|signer.example': '1',
        [`14|${OTHER_SIGNER_HOST}`]: '0',
      },
    },
    { day: 'not-a-day', fields: { '14|signer.example': '9' } },
  ]);
  assert.deepEqual(rows, [{ hour: NOW_HOUR, host: 'signer.example', count: 3 }]);
});

test('the Signers table totals each host over the windows and leads with the 7-day column', () => {
  const rows = flattenSignerHashes(dayHashesFrom([
    signerBucket(0, 'late.example', 1),
    signerBucket(3, 'steady.example', 2),
    signerBucket(100, 'steady.example', 2),
    signerBucket(400, 'steady.example', 2),
    signerBucket(50, 'quiet.example', 10),
    signerBucket(300, OTHER_SIGNER_HOST, 4),
  ]));
  const signers = summarizeSigners(rows, NOW);
  assert.deepEqual(
    signers.rows.map(({ host, day, week, month, total }) => [host, day, week, month, total]),
    [
      ['quiet.example', 0, 10, 10, 10],
      ['steady.example', 2, 4, 6, 6],
      ['late.example', 1, 1, 1, 1],
      [OTHER_SIGNER_HOST, 0, 0, 4, 4],
    ]
  );
  assert.equal(signers.omitted, 0);
  const many = flattenSignerHashes(
    dayHashesFrom(Array.from({ length: MAX_TABLE_ROWS + 3 }, (_, i) => signerBucket(i, `host-${i}.example`, 1)))
  );
  assert.equal(summarizeSigners(many, NOW).rows.length, MAX_TABLE_ROWS);
  assert.equal(summarizeSigners(many, NOW).omitted, 3);
});

test('signer rows never reach the traffic totals', () => {
  const summary = summarizeTraffic(flattenTraffic({ dayHashes: [], monthHashes: [], signerHashes: [{ day: '2026-08-06', fields: { '14|signer.example': '5' } }] }), NOW);
  assert.equal(summary.totals.total, 0);
});

test('month rows carry no hour, so they reach the all-time total and no rolling window', () => {
  const rows = flattenMonthHashes([{ month: '2026-05', fields: { 'surface|curl|/llms.txt|': '7' } }]);
  assert.deepEqual(rows, [{ hour: null, event: 'surface', family: 'curl', path: '/llms.txt', verification: '', count: 7 }]);

  const summary = summarizeTraffic(rows, NOW);
  assert.equal(summary.totals.total, 7);
  assert.deepEqual([summary.totals.day, summary.totals.week, summary.totals.month], [0, 0, 0]);
  assert.equal(summary.lastHour, null);
  assert.equal(summary.surfaces.rows[0].lastHour, null);
});

test('a month field that is not what the schema promises is dropped, not guessed at', () => {
  assert.deepEqual(
    flattenMonthHashes([
      {
        month: '2026-05',
        fields: {
          'surface|curl|/llms.txt|': '2',
          '06|surface|curl|/llms.txt|': '9',
          'surface|curl': '9',
          'invented|curl|/llms.txt|': '9',
          'surface|curl|/agents.md|': '0',
        },
      },
    ]).map((row) => row.path),
    ['/llms.txt']
  );
});

test('rolling old days up changes no number the page renders', () => {
  const buckets = [
    bucket(0, 'surface', 'curl', '/llms.txt', 4),
    bucket(30, 'surface', 'claudebot', '/agents.md', 3),
    bucket(700, 'markdown', 'curl', '/about', 2),
    bucket(1600, 'surface', 'curl', '/llms.txt', 5),
    bucket(1601, 'surface', 'curl', '/llms.txt', 1),
    bucket(2000, 'surface', 'googlebot', '/sitemap-index.xml', 8),
    bucket(2200, 'markdown', 'claude-user', '/writing/accessibility-and-ai', 6),
  ];

  const state = storeFrom(buckets);
  const before = summarizeTraffic(flattenTraffic(readFrom(state)), NOW);

  const read = readFrom(state);
  const eligible = new Set(rollupEligibleDays([...state.days], NOW));
  assert.ok(eligible.size >= 3, 'the fixture must actually have days to roll up');
  applyRollup(state, rollupCommands(read.dayHashes.filter(({ day }) => eligible.has(day))));

  const after = summarizeTraffic(flattenTraffic(readFrom(state)), NOW);

  assert.deepEqual(after.totals, before.totals);
  assert.deepEqual(after.surfaceTotals, before.surfaceTotals);
  assert.deepEqual(after.markdownTotals, before.markdownTotals);
  for (const table of ['surfaces', 'clients', 'pages']) {
    assert.deepEqual(
      after[table].rows.map(({ lastHour, ...rest }) => rest),
      before[table].rows.map(({ lastHour, ...rest }) => rest),
      table
    );
    assert.equal(after[table].omitted, before[table].omitted, table);
  }
  assert.equal(after.lastHour, before.lastHour);
  const googlebot = after.clients.rows.find((row) => row.family === 'googlebot');
  assert.equal(googlebot.lastHour, null);
  assert.equal(googlebot.total, 8);

  assert.equal(state.days.size, 3);
  assert.ok(state.months.size > 0);
});

test('rolling up twice is not a double count, because a folded day leaves the set', () => {
  const state = storeFrom([bucket(1000, 'surface', 'curl', '/llms.txt', 5)]);
  const first = readFrom(state);
  applyRollup(state, rollupCommands(first.dayHashes));

  const second = readFrom(state);
  assert.deepEqual(second.dayHashes, []);
  applyRollup(state, rollupCommands(second.dayHashes));

  assert.equal(summarizeTraffic(flattenTraffic(readFrom(state)), NOW).totals.total, 5);
});

test('HGETALL is accepted as a flat array or as an object', () => {
  assert.deepEqual(toFieldMap(['06|surface|curl|/llms.txt|', '3']), { '06|surface|curl|/llms.txt|': '3' });
  assert.deepEqual(toFieldMap({ '06|surface|curl|/llms.txt|': 3 }), { '06|surface|curl|/llms.txt|': '3' });
  assert.deepEqual(toFieldMap(null), {});
});

test('no store configured makes no network call at all', async () => {
  let called = false;
  const result = await readAgentTraffic({
    now: NOW,
    env: {},
    fetchImpl: async () => {
      called = true;
      throw new Error('should not be called');
    },
  });
  assert.equal(called, false);
  assert.deepEqual(result, { ok: false, reason: 'no-store' });
});

test('the reader asks for both sets, then one HGETALL per day and per month, by imported key names', async () => {
  const sent = [];
  const result = await readAgentTraffic({
    env: { UPSTASH_REDIS_REST_URL: 'https://store.example/', UPSTASH_REDIS_REST_TOKEN: 't' },
    now: NOW,
    fetchImpl: async (url, init) => {
      sent.push({ url, commands: withoutBudget(JSON.parse(init.body)) });
      const first = sent.length === 1;
      return new Response(
        JSON.stringify(
          first
            ? [
                { result: ['2026-08-01'] },
                { result: ['2026-05'] },
                { result: ['2026-08-06', '2026-08-05'] },
                { result: [] },
              ]
            : [
                { result: ['06|surface|curl|/llms.txt', '7'] },
                { result: ['06|surface|curl|/llms.txt|signed', '2'] },
                { result: ['14|surface|gptbot|/agents.md|ip-verified', '1'] },
                { result: ['surface|curl|/llms.txt', '40'] },
                { result: ['06|signer.example', '2'] },
                { result: [] },
                { result: [] },
                { result: [] },
                { result: [] },
                { result: [] },
                { result: [] },
                { result: ['07|crawler.example|member-directory', '3'] },
              ]
        ),
        { status: 200 }
      );
    },
  });

  assert.equal(sent[0].url, 'https://store.example/pipeline');
  assert.deepEqual(sent[0].commands, [
    ['SMEMBERS', daysKeyFor(LEGACY_KEY_VERSION)],
    ['SMEMBERS', monthsKeyFor(LEGACY_KEY_VERSION)],
    ['SMEMBERS', DAYS_KEY],
    ['SMEMBERS', MONTHS_KEY],
    ['HGETALL', CLOSED_DAYS_KEY],
  ]);
  assert.deepEqual(sent[1].commands, [
    ['HGETALL', 'hits:v1:day:2026-08-01'],
    ['HGETALL', dayKeyFor('2026-08-05')],
    ['HGETALL', dayKeyFor('2026-08-06')],
    ['HGETALL', 'hits:v1:month:2026-05'],
    ['HGETALL', signersKeyFor('2026-08-05')],
    ['HGETALL', signersKeyFor('2026-08-06')],
    ['HGETALL', mcpKeyFor('2026-08-05')],
    ['HGETALL', mcpKeyFor('2026-08-06')],
    ['HGETALL', a2aKeyFor('2026-08-05')],
    ['HGETALL', a2aKeyFor('2026-08-06')],
    ['HGETALL', unverifiedKeyFor('2026-08-05')],
    ['HGETALL', unverifiedKeyFor('2026-08-06')],
  ]);
  assert.deepEqual(sent.slice(2).flatMap(({ commands }) => commands).map(([name, key, day]) => [name, key, day]), [['HSET', CLOSED_DAYS_KEY, '2026-08-05']]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.dayHashes[0], { day: '2026-08-01', version: 'v1', fields: { '06|surface|curl|/llms.txt': '7' } });
  assert.deepEqual(result.dayHashes[1], {
    day: '2026-08-05',
    version: 'v2',
    fields: { '06|surface|curl|/llms.txt|signed': '2' },
  });
  assert.deepEqual(result.monthHashes[0], { month: '2026-05', version: 'v1', fields: { 'surface|curl|/llms.txt': '40' } });
  assert.deepEqual(result.signerHashes, [
    { day: '2026-08-05', fields: { '06|signer.example': '2' } },
    { day: '2026-08-06', fields: {} },
  ]);
  assert.deepEqual(result.unverifiedHashes, [
    { day: '2026-08-05', fields: {} },
    { day: '2026-08-06', fields: { '07|crawler.example|member-directory': '3' } },
  ]);
  assert.deepEqual(flattenSignerHashes(result.signerHashes), [
    { hour: bucketHour('2026-08-05', '06'), host: 'signer.example', count: 2 },
  ]);

  const rows = flattenTraffic(result);
  assert.deepEqual(
    rows.map(({ family, verification, count }) => [family, verification, count]),
    [
      ['curl', '', 7],
      ['curl', 'signed', 2],
      ['gptbot', 'self-reported', 1],
      ['curl', '', 40],
    ]
  );
});

test('a month name the schema would not have written is never turned into a key', async () => {
  const sent = [];
  const result = await readAgentTraffic({
    env: { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 't' },
    now: NOW,
    fetchImpl: async (_url, init) => {
      sent.push(withoutBudget(JSON.parse(init.body)));
      return new Response(
        JSON.stringify(
          sent.length === 1
            ? [{ result: [] }, { result: [] }, { result: [] }, { result: ['2026-13', 'nonsense', '2026-07'] }]
            : [{ result: [] }]
        ),
        { status: 200 }
      );
    },
  });

  assert.deepEqual(sent[1], [['HGETALL', monthKeyFor('2026-07')]]);
  assert.equal(result.ok, true);
});

test('two empty sets are a successful read of nothing', async () => {
  const result = await readAgentTraffic({
    now: NOW,
    env: { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 't' },
    fetchImpl: async () =>
      new Response(JSON.stringify([{ result: [] }, { result: [] }, { result: [] }, { result: [] }]), { status: 200 }),
  });
  assert.deepEqual(result, { ok: true, dayHashes: [], monthHashes: [], signerHashes: [], mcpHashes: [], a2aHashes: [], unverifiedHashes: [] });
});

test('a store that errors is a reason, never a throw', async () => {
  const status = await readAgentTraffic({
    now: NOW,
    env: { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 't' },
    fetchImpl: async () => new Response('nope', { status: 500 }),
  });
  assert.equal(status.ok, false);

  const thrown = await readAgentTraffic({
    now: NOW,
    env: { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 't' },
    fetchImpl: async () => {
      throw new Error('ECONNRESET');
    },
  });
  assert.equal(thrown.ok, false);

  const garbage = await readAgentTraffic({
    now: NOW,
    env: { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 't' },
    fetchImpl: async () => new Response('{"not":"an array"}', { status: 200 }),
  });
  assert.equal(garbage.ok, false);
});

function storeFetch({ days, months = [], dayFields = {}, legacyDays = [], legacyDayFields = {}, lock = 'OK', sent }) {
  return async (_url, init) => {
    const commands = JSON.parse(init.body);
    sent.push(withoutBudget(commands));
    if (commands[0][0] === 'SMEMBERS') {
      return new Response(
        JSON.stringify([{ result: legacyDays }, { result: [] }, { result: days }, { result: months }]),
        { status: 200 }
      );
    }
    const results = commands.map((command) => {
      if (command[0] === 'SET') return { result: lock };
      if (command[0] === 'HGETALL') {
        const legacy = command[1].match(/^hits:v1:day:(.+)$/);
        if (legacy) return { result: legacyDayFields[legacy[1]] ?? [] };
        if (command[1].startsWith('hits:v2:signers:')) return { result: [] };
        const day = command[1].replace(/^hits:v2:day:/, '');
        return { result: dayFields[day] ?? [] };
      }
      return { result: 1 };
    });
    return new Response(JSON.stringify(results), { status: 200 });
  };
}

test('a render with an eligible day takes the lock in the read pipeline and then folds it', async () => {
  const old = hourStart(NOW_HOUR - 1600)
    .toISOString()
    .slice(0, 10);
  const today = NOW.toISOString().slice(0, 10);
  const sent = [];

  const result = await readAgentTraffic({
    env: { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 't' },
    now: NOW,
    fetchImpl: storeFetch({
      days: [today, old],
      dayFields: { [old]: ['06|surface|curl|/llms.txt|', '5'] },
      sent,
    }),
  });

  assert.equal(sent[1].at(-1)[0], 'SET');
  assert.equal(sent[1].at(-1)[1], ROLLUP_LOCK_KEY);
  assert.deepEqual(sent[1].at(-1).slice(3), ['NX', 'EX', '60']);

  assert.equal(sent.length, 3, 'the fold is one further pipeline');
  assert.deepEqual(sent[2], [
    ['SREM', DAYS_KEY, old],
    ['SADD', MONTHS_KEY, old.slice(0, 7)],
    ['HINCRBY', monthKeyFor(old.slice(0, 7)), 'surface|curl|/llms.txt|', '5'],
    ['DEL', dayKeyFor(old)],
    ['DEL', signersKeyFor(old)],
    ['DEL', mcpKeyFor(old)],
    ['DEL', a2aKeyFor(old)],
    ['DEL', unverifiedKeyFor(old)],
    ['DEL', clientNamesKeyFor(old)],
  ]);

  assert.equal(result.ok, true);
  assert.equal(summarizeTraffic(flattenTraffic(result), NOW).totals.total, 5);
});

test('a v1 day folds into a v1 month, in the v1 shape', async () => {
  const old = hourStart(NOW_HOUR - 1600)
    .toISOString()
    .slice(0, 10);
  const sent = [];
  const result = await readAgentTraffic({
    env: { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 't' },
    now: NOW,
    fetchImpl: storeFetch({
      days: [],
      legacyDays: [old],
      legacyDayFields: { [old]: ['06|surface|curl|/llms.txt', '5'] },
      sent,
    }),
  });

  assert.equal(sent[1].at(-1)[1], ROLLUP_LOCK_KEY, 'one lock for both versions');
  assert.deepEqual(sent[2], [
    ['SREM', daysKeyFor(LEGACY_KEY_VERSION), old],
    ['SADD', monthsKeyFor(LEGACY_KEY_VERSION), old.slice(0, 7)],
    ['HINCRBY', monthKeyFor(old.slice(0, 7), LEGACY_KEY_VERSION), 'surface|curl|/llms.txt', '5'],
    ['DEL', dayKeyFor(old, LEGACY_KEY_VERSION)],
  ]);
  assert.equal(summarizeTraffic(flattenTraffic(result), NOW).totals.total, 5);
});

test('losing the lock skips the fold and leaves the read exactly as it is', async () => {
  const old = hourStart(NOW_HOUR - 1600)
    .toISOString()
    .slice(0, 10);
  const sent = [];

  const result = await readAgentTraffic({
    env: { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 't' },
    now: NOW,
    fetchImpl: storeFetch({ days: [old], dayFields: { [old]: ['06|surface|curl|/llms.txt|', '5'] }, lock: null, sent }),
  });

  assert.equal(sent.length, 2, 'no fold pipeline is sent');
  assert.equal(result.ok, true);
  assert.equal(summarizeTraffic(flattenTraffic(result), NOW).totals.total, 5);
});

test('a render with nothing to fold never asks for the lock at all', async () => {
  const sent = [];
  await readAgentTraffic({
    env: { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 't' },
    now: NOW,
    fetchImpl: storeFetch({ days: [NOW.toISOString().slice(0, 10)], sent }),
  });
  assert.equal(sent.length, 2);
  assert.ok(!sent[1].some((command) => command[0] === 'SET'));
});

test('a fold that fails is still a successful read', async () => {
  const old = hourStart(NOW_HOUR - 1600)
    .toISOString()
    .slice(0, 10);
  let call = 0;
  const result = await readAgentTraffic({
    env: { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 't' },
    now: NOW,
    fetchImpl: async (url, init) => {
      call += 1;
      if (call === 3) return new Response('nope', { status: 500 });
      return storeFetch({ days: [old], dayFields: { [old]: ['06|surface|curl|/llms.txt|', '5'] }, sent: [] })(url, init);
    },
  });

  assert.equal(call, 3, 'the fold was attempted');
  assert.equal(result.ok, true);
  assert.equal(summarizeTraffic(flattenTraffic(result), NOW).totals.total, 5);
});

test('the fixture is opt-in, never reaches a store, and fills every window', async () => {
  let called = false;
  const result = await readAgentTraffic({
    env: {
      AGENT_TRAFFIC_FIXTURE: '1',
      UPSTASH_REDIS_REST_URL: 'https://store.example',
      UPSTASH_REDIS_REST_TOKEN: 't',
    },
    fetchImpl: async () => {
      called = true;
      throw new Error('should not be called');
    },
    now: NOW,
  });

  assert.equal(called, false);
  assert.equal(result.ok, true);
  const summary = summarizeTraffic(flattenTraffic(result), NOW);
  assert.ok(summary.totals.day > 0, '24-hour window is populated');
  assert.ok(summary.totals.week > summary.totals.day, '7-day window is larger');
  assert.ok(summary.totals.month > summary.totals.week, '30-day window is larger');
  assert.ok(summary.pages.rows.length > 0, 'the markdown table has rows');

  const signers = summarizeSigners(flattenSignerHashes(result.signerHashes), NOW);
  assert.deepEqual(
    signers.rows.map(({ host, week, month }) => [host, week, month]),
    [
      ['signer.example', 4, 9],
      ['agent.example.net', 2, 2],
      [OTHER_SIGNER_HOST, 0, 1],
    ]
  );

  assert.ok(result.monthHashes.length > 0, 'the fixture includes a rolled-up month');
  assert.ok(summary.totals.total > summary.totals.month, 'the month rows land in the all-time total');
  const daysOnly = summarizeTraffic(flattenDayHashes(result.dayHashes), NOW);
  assert.deepEqual(
    summary.surfaces.rows.map((row) => row.path).sort(),
    daysOnly.surfaces.rows.map((row) => row.path).sort()
  );
});

test('secondary hashes are only read for days within the 32-day lookback, while day hashes stay at 62 days', async () => {
  const recentDay = hourStart(NOW_HOUR - 24).toISOString().slice(0, 10);
  const olderDay = hourStart(NOW_HOUR - 45 * 24).toISOString().slice(0, 10);
  const sent = [];

  const result = await readAgentTraffic({
    env: { KV_REST_API_URL: 'https://store.example', KV_REST_API_TOKEN: 't' },
    now: NOW,
    fetchImpl: async (_url, init) => {
      const commands = JSON.parse(init.body);
      sent.push(withoutBudget(commands));
      if (sent.length === 1) {
        return new Response(
          JSON.stringify([{ result: [] }, { result: [] }, { result: [olderDay, recentDay] }, { result: [] }]),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify(commands.map(() => ({ result: [] }))),
        { status: 200 }
      );
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(sent[1], [
    ['HGETALL', dayKeyFor(olderDay)],
    ['HGETALL', dayKeyFor(recentDay)],
    ['HGETALL', signersKeyFor(recentDay)],
    ['HGETALL', mcpKeyFor(recentDay)],
    ['HGETALL', a2aKeyFor(recentDay)],
    ['HGETALL', unverifiedKeyFor(recentDay)],
  ]);
});
