import { basename } from 'node:path';

import { median } from '../../agents/steward/scripts/test-seconds.mjs';

export const SPEC_FOLDER = 'tests/a11y';
export const SPEC_PATTERN = '**/*.spec.ts';

/**
 * @param {string} id
 * @param {string} spec
 * @param {string[]} titles
 */
export const testLine = (id, spec, titles) => [id, spec, ...titles.filter(Boolean)].join(' › ').replace(/\s+/g, ' ');

/**
 * @param {{ suites?: object[], errors?: { message?: string }[] }} report
 * @returns {{ spec: string, line: string }[]}
 */
export function listedTests(report) {
  if (report.errors?.length) throw new Error(`Playwright could not list the guard tests: ${report.errors[0].message}`);
  const tests = [];
  const visit = (suite, titles) => {
    for (const { id, file, title } of suite.specs ?? []) tests.push({ spec: file, line: testLine(id, file, [...titles, title]) });
    for (const inner of suite.suites ?? []) visit(inner, [...titles, inner.title]);
  };
  for (const file of report.suites ?? []) visit(file, []);
  if (tests.length === 0) throw new Error('Playwright listed no guard test.');
  return tests;
}

/**
 * @param {{ spec: string }[]} tests
 * @param {Map<string, number[]>} saved
 * @returns {(spec: string) => number}
 */
export function specSeconds(tests, saved) {
  const counts = new Map();
  for (const { spec } of tests) counts.set(spec, (counts.get(spec) ?? 0) + 1);
  const timed = [...counts.keys()].filter((spec) => saved.has(spec));
  const seconds = timed.reduce((sum, spec) => sum + median(saved.get(spec)), 0);
  const testsTimed = timed.reduce((sum, spec) => sum + counts.get(spec), 0);
  const secondsPerTest = seconds > 0 ? seconds / testsTimed : 1;
  return (spec) => (saved.has(spec) ? median(saved.get(spec)) : counts.get(spec) * secondsPerTest);
}

/**
 * @param {number} half
 * @param {string[]} specs
 * @param {Map<string, number[]>} saved
 */
export function describeHalf(half, specs, saved) {
  const start = `Guard half ${half}: ${specs.length} spec files`;
  const estimated = specs.filter((spec) => !saved.has(spec));
  if (estimated.length === 0) return `${start}, each with a saved time.`;
  if (saved.size === 0) return `${start}. No times are saved, so the halves are split by number of tests and can be uneven.`;
  return `${start}. ${estimated.length} have no saved time and take an estimate: ${estimated.map((spec) => basename(spec)).join(', ')}.`;
}
