#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_SCHEMA, dump, loadAll, mergeTag, timestampTag } from 'js-yaml';
import { ENTRIES_DIR } from './lib/fix-metadata.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export { ENTRIES_DIR };
const ORIGIN = 'https://www.mattpyle.com';
const REPO = 'mattpyle/mattpyle.com-website';

export const FORBIDDEN = ['verify/', 'finding/', 'vercel.app', 'docs/', '.claude/'];

const READ_SCHEMA = CORE_SCHEMA.withTags(timestampTag, mergeTag);

function splitFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return null;
  return { data: loadAll(m[1], { schema: READ_SCHEMA })[0] ?? {}, body: m[2] };
}

function section(body, name) {
  const parts = body.split(/^## /m).filter((p) => p.startsWith(`${name}\n`));
  return parts.length ? parts.at(-1).slice(name.length + 1) : '';
}

function iso(v) {
  if (v instanceof Date) return v.toISOString();
  if (typeof v !== 'string' || !v) return null;
  const s = v.replace(/T(\d{2})(\d{2})Z$/, 'T$1:$2:00Z');
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const CHECK_LINE = /^\d+\. (Pass|Fail), `(\w+)` on (?:\d+ URLs \(([^)]*)\)|(\S+?))(?: at (\d+x\d+))?\. Expected: ([\s\S]*)\. Measured: ([\s\S]*?)\.?$/;

const unquote = (s) =>
  s.replace(/"((?:[^"\\]|\\.)*)"/g, (m, inner) => (inner.includes('\\"') ? '`' + inner.replace(/\\"/g, '"') + '`' : m));

function parseChecks(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = line.match(CHECK_LINE);
    if (!m) continue;
    out.push({
      passed: m[1] === 'Pass',
      method: m[2],
      urls: (m[3] ? m[3].split(', ') : [m[4]]).map(sitePath),
      ...(m[5] ? { viewport: m[5] } : {}),
      expected: unquote(m[6]),
      measured: unquote(m[7]),
    });
  }
  return out;
}

function sitePath(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  return u.origin === ORIGIN ? `${u.pathname}${u.search}${u.hash}` : url;
}

const VERIFIED_LINE = /^Steward (?:ran this finding's checks against production|confirmed this finding's fix by its deploy) at (\S+?)\. Outcome: (\w+)\./m;

export function readFinding(file) {
  const parsed = splitFrontmatter(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));
  if (!parsed) return null;
  const { data: fm, body } = parsed;
  const prUrl = fm.links?.pr;
  if (!prUrl || !['resolved', 'reopened'].includes(fm.status)) return null;

  const verification = section(body, 'Verification');
  const verified = verification.match(VERIFIED_LINE);
  const checks = parseChecks(verification);
  const before = parseChecks(section(body, 'Measured at the verdict'));
  for (const c of checks) {
    const b = before.find((x) => x.urls.join() === c.urls.join() && x.expected === c.expected);
    if (b) c.before = b.measured;
  }

  const firstVerifyUrl = Array.isArray(fm.verify) ? [fm.verify[0]?.url].flat()[0] : undefined;
  const happenedUrl = section(body, 'What happened').match(/https?:\/\/[^\s,)`]+/)?.[0];

  return {
    key: fm.key_short,
    type: fm.type,
    kind: fm.kind,
    status: fm.status === 'reopened' ? 'reopened' : 'fixed',
    confirmedBy: fm.resolved_by === 'deploy' || verified?.[2] === 'confirmed' ? 'deploy' : 'check',
    where: sitePath(firstVerifyUrl ?? happenedUrl ?? ORIGIN),
    pr: Number(String(prUrl).split('/').pop()),
    found: typeof fm.first_seen === 'string' ? fm.first_seen : iso(fm.first_seen)?.slice(0, 10),
    approved: iso(fm.verdict_at),
    verified: verified ? iso(verified[1]) : null,
    checks,
  };
}

export function readFindings(dir) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md') && !['INDEX.md', 'README.md'].includes(f))
    .map((f) => readFinding(path.join(dir, f)))
    .filter(Boolean);
}

export function readEntries(dir = ENTRIES_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => {
      const text = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n');
      const parsed = splitFrontmatter(text);
      return { file: f, text, key: parsed?.data?.key, data: parsed?.data ?? {}, body: parsed?.body ?? '' };
    });
}

export const entryFile = (key) => `${key.toLowerCase()}.md`;

function pullRequest(n) {
  const out = execFileSync('gh', ['pr', 'view', String(n), '--repo', REPO, '--json', 'title,createdAt,mergedAt'], { encoding: 'utf8' });
  const pr = JSON.parse(out);
  return { number: n, title: pr.title, opened: pr.createdAt, merged: pr.mergedAt };
}

export function entryText(f, pr) {
  const facts = {
    key: f.key,
    title: '',
    slug: '',
    lead: '',
    type: f.type,
    kind: f.kind,
    status: f.status,
    confirmedBy: f.confirmedBy,
    where: f.where,
    visual: false,
    found: f.found,
    approved: f.approved,
    ...(f.verified ? { verified: f.verified } : {}),
    changes: [pr.merged ? pr : { number: pr.number, title: pr.title, opened: pr.opened }],
    checks: f.checks,
  };
  const head = dump(facts, { lineWidth: -1, quoteStyle: 'double', noRefs: true });
  return `---\n${head}---\n`;
}

function main(argv) {
  const args = argv.slice(2);
  const dir = args.find((a) => !a.startsWith('--') && !/^MP-/.test(a));
  const check = args.includes('--check');
  const onlyArg = args[args.indexOf('--only') + 1];
  const only = args.includes('--only') && onlyArg ? new Set(onlyArg.split(',')) : null;
  if (!dir || !fs.existsSync(dir)) {
    console.error('usage: node scripts/fix-log-entries.mjs <findings-dir> [--check] [--only MP-1,MP-2]');
    process.exit(2);
  }

  const findings = readFindings(dir);
  const entries = readEntries();
  const have = new Set(entries.map((e) => e.key));

  if (check) {
    const missing = findings.filter((f) => !have.has(f.key)).map((f) => f.key);
    const counts = new Map();
    for (const e of entries) counts.set(e.key, (counts.get(e.key) ?? 0) + 1);
    const repeated = [...counts].filter(([, n]) => n > 1).map(([k]) => k);
    const wanted = new Set(findings.map((f) => f.key));
    const extra = entries.filter((e) => !wanted.has(e.key)).map((e) => e.key);
    const unwritten = entries.filter((e) => !e.data.title || !e.data.slug || !e.data.lead || !e.body.trim()).map((e) => e.key);
    const leaks = entries.flatMap((e) => FORBIDDEN.filter((s) => e.text.includes(s)).map((s) => `${e.file}: ${s}`));
    console.log(`findings in the log: ${findings.length}; entries: ${entries.length}`);
    console.log(`missing: ${missing.length}${missing.length ? ` (${missing.join(', ')})` : ''}`);
    console.log(`repeated: ${repeated.length}${repeated.length ? ` (${repeated.join(', ')})` : ''}`);
    console.log(`not in the log: ${extra.length}${extra.length ? ` (${extra.join(', ')})` : ''}`);
    console.log(`unwritten: ${unwritten.length}${unwritten.length ? ` (${unwritten.join(', ')})` : ''}`);
    console.log(`forbidden strings: ${leaks.length}${leaks.length ? `\n  ${leaks.join('\n  ')}` : ''}`);
    process.exit(missing.length || repeated.length || leaks.length ? 1 : 0);
  }

  fs.mkdirSync(ENTRIES_DIR, { recursive: true });
  let wrote = 0;
  for (const f of findings) {
    if (only && !only.has(f.key)) continue;
    const file = path.join(ENTRIES_DIR, entryFile(f.key));
    if (have.has(f.key) || fs.existsSync(file)) continue;
    fs.writeFileSync(file, entryText(f, pullRequest(f.pr)), { flag: 'wx' });
    console.log(`wrote ${path.relative(ROOT, file)}`);
    wrote++;
  }
  console.log(`${wrote} written; ${findings.length - wrote} already had an entry or were skipped`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv);
