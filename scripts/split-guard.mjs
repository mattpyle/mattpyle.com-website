#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';

import { writeList } from '../agents/steward/scripts/shard-record.mjs';
import { shardOf } from '../agents/steward/scripts/shard-tests.mjs';
import { readSavedTimes } from '../agents/steward/scripts/test-seconds.mjs';
import { SPEC_FOLDER, describeHalf, listedTests, specSeconds } from './lib/guard-tests.mjs';

const [half, halves, listFile, folder] = process.argv.slice(2);
const { GUARD_TIMES_FILE, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;

const tests = listedTests(JSON.parse(readFileSync(listFile, 'utf8')));
const saved = readSavedTimes(GUARD_TIMES_FILE);
const all = [...new Set(tests.map(({ spec }) => spec))].sort();
const specs = shardOf(all, Number(half), Number(halves), specSeconds(tests, saved));
if (specs.length === 0) throw new Error(`Guard half ${half} has no spec file, and Playwright with no file named runs them all.`);

writeList(folder, 'selected', tests.map(({ line }) => line));
const summary = describeHalf(Number(half), specs, saved);
console.log(summary);
if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `${summary}\n`);
const output = `specs=${specs.map((spec) => `${SPEC_FOLDER}/${spec}`).join(' ')}\n`;
if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, output);
else process.stdout.write(output);
