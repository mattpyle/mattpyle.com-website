#!/usr/bin/env node
import { globSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { addTimes } from '../agents/steward/scripts/save-test-times.mjs';
import { readTimes } from '../agents/steward/scripts/shard-record.mjs';
import { readSavedTimes } from '../agents/steward/scripts/test-seconds.mjs';
import { TIMES_FILE } from './guard-reporter.mjs';
import { SPEC_FOLDER, SPEC_PATTERN } from './lib/guard-tests.mjs';

const [folder, target] = process.argv.slice(2);
const measured = globSync(`*/${TIMES_FILE}`, { cwd: folder }).flatMap((found) => readTimes(join(folder, found)));
if (measured.length === 0) throw new Error(`No spec time under ${folder}.`);

const specs = globSync(SPEC_PATTERN, { cwd: fileURLToPath(new URL(`../${SPEC_FOLDER}`, import.meta.url)) }).map((spec) => spec.split(sep).join('/'));
const times = addTimes(readSavedTimes(target), measured, specs);
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify({ files: Object.fromEntries(times) })}\n`);
console.log(`${measured.length} spec times added. ${times.size} spec files have one.`);
