export type FindingVerdictStatus = 'approved' | 'rejected';

export const FINDING_VERDICT_SOURCES = ['cli', 'discord', 'file'] as const;
export type FindingVerdictSource = (typeof FINDING_VERDICT_SOURCES)[number];

export interface FindingVerdict {
  status: FindingVerdictStatus;
  reason: string;
  source: FindingVerdictSource;
  at: string;
}

export function isFindingVerdict(value: unknown): value is FindingVerdict {
  const v = value as FindingVerdict;
  return (
    typeof v === 'object' &&
    v !== null &&
    (v.status === 'approved' || v.status === 'rejected') &&
    (FINDING_VERDICT_SOURCES as readonly unknown[]).includes(v.source) &&
    typeof v.reason === 'string' &&
    typeof v.at === 'string'
  );
}

export function verdictSourceWrites(source: FindingVerdictSource): boolean {
  return source === 'cli' || source === 'discord';
}

const SLUG = /^[a-z0-9]+(?:-+[a-z0-9]+)*$/;

export function isFindingSlug(value: string): boolean {
  return value.length <= 200 && SLUG.test(value);
}

export function findingWorkflowId(site: string, key: string): string {
  return `finding/${site}/${key}`;
}

export function findingsDir(site: string): string {
  return `sites/${site}/findings`;
}

export function findingPath(site: string, key: string): string {
  return `${findingsDir(site)}/${key}.md`;
}

export function findingsIndexPath(site: string): string {
  return `${findingsDir(site)}/INDEX.md`;
}

export interface FindingsIndexLine {
  key: string;
  status: string;
  reason: string;
  kind: string;
  columns: string[];
  lineNumber: number;
}

function reasonColumn(text: string): number {
  const at = formatColumns(text).findIndex((name) => name.includes('reason'));
  return at >= 2 ? at : 3;
}

function kindColumn(text: string): number {
  const at = formatColumns(text).indexOf('kind');
  return at >= 2 ? at : -1;
}

function formatColumns(text: string): string[] {
  const format = /`([^`]*\|[^`]*)`/.exec(text);
  return format ? format[1].split('|').map((name) => name.trim().toLowerCase()) : [];
}

export function parseFindingsIndex(text: string): FindingsIndexLine[] {
  const reasonAt = reasonColumn(text);
  const kindAt = kindColumn(text);
  const lines = text.split(/\r?\n/);
  const entries: FindingsIndexLine[] = [];
  lines.forEach((line, lineNumber) => {
    if (!line.includes('|')) return;
    const columns = line.split('|').map((column) => column.trim());
    if (columns.length < 2 || !isFindingSlug(columns[0])) return;
    entries.push({
      key: columns[0],
      status: columns[1],
      reason: columns.length > reasonAt ? columns.slice(reasonAt).join(' | ').trim() : '',
      kind: kindAt >= 0 && kindAt < reasonAt ? (columns[kindAt] ?? '') : '',
      columns,
      lineNumber,
    });
  });
  return entries;
}

function cell(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim();
}

export function setIndexVerdict(
  text: string,
  key: string,
  status: FindingVerdictStatus,
  reason: string,
): string {
  const reasonAt = reasonColumn(text);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const entry = parseFindingsIndex(text).find((e) => e.key === key);
  if (!entry) throw new Error(`INDEX.md has no line for ${key}`);
  const columns = entry.columns.slice(0, Math.max(reasonAt, 2));
  while (columns.length < reasonAt) columns.push('');
  columns[1] = status;
  columns[reasonAt] = cell(reason);
  lines[entry.lineNumber] = columns.join(' | ');
  return lines.join(eol);
}

export const VERDICT_FIELDS = ['status', 'verdict_reason', 'verdict_at', 'verdict_source'] as const;

export function setFrontmatterVerdict(text: string, verdict: FindingVerdict): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') throw new Error('the finding has no frontmatter block');
  const close = lines.indexOf('---', 1);
  if (close < 0) throw new Error("the finding's frontmatter block is not closed");

  const values: Record<(typeof VERDICT_FIELDS)[number], string> = {
    status: verdict.status,
    verdict_reason: JSON.stringify(verdict.reason.replace(/[\r\n]+/g, ' ').trim()),
    verdict_at: verdict.at,
    verdict_source: verdict.source,
  };

  const missing: string[] = [];
  for (const field of VERDICT_FIELDS) {
    const at = lines.findIndex((line, i) => i > 0 && i < close && new RegExp(`^${field}:`).test(line));
    const line = `${field}: ${values[field]}`;
    if (at >= 0) lines[at] = line;
    else missing.push(line);
  }
  lines.splice(close, 0, ...missing);
  return lines.join(eol);
}

export interface OpenFindingWorkflow {
  workflowId: string;
  step: string | null;
  fixAttempts: number | null;
  issueUrl?: string | null;
  queried?: boolean;
}

export interface OpenFindingListing {
  runs: OpenFindingWorkflow[];
  queried: number;
  indexReads: number;
}

export function listedRuns(listing: OpenFindingWorkflow[] | OpenFindingListing): OpenFindingWorkflow[] {
  return Array.isArray(listing) ? listing : listing.runs;
}

export function fixWorkflowId(site: string, key: string): string {
  return `fix/${site}/${key}`;
}

export function findingHandoffPath(site: string, key: string): string {
  return `sites/${site}/handoffs/${key}.md`;
}

export function fixBranch(key: string): string {
  return `fix/finding-${key}`;
}

export interface FindingBullet {
  label: string;
  text: string;
}

export interface ParsedFinding {
  title: string;
  sections: Record<string, string>;
  evidence: FindingBullet[];
  cause: string | null;
  measure: string | null;
}

function unwrap(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, ' ').trim();
}

export function parseFindingBody(text: string): ParsedFinding {
  const lines = text.split(/\r?\n/);
  let start = 0;
  if (lines[0] === '---') {
    const close = lines.indexOf('---', 1);
    if (close > 0) start = close + 1;
  }
  let title = '';
  const sections: Record<string, string> = {};
  let heading: string | null = null;
  let buffer: string[] = [];
  const flush = () => {
    if (heading !== null) sections[heading] = buffer.join('\n').trim();
    buffer = [];
  };
  for (const line of lines.slice(start)) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line);
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      flush();
      heading = h2[1].toLowerCase();
    } else if (h1 && !title && heading === null) {
      title = h1[1];
    } else {
      buffer.push(line);
    }
  }
  flush();

  const bullets: FindingBullet[] = [];
  for (const raw of (sections['what happened'] ?? '').split(/\r?\n(?=- )/)) {
    if (!raw.startsWith('- ')) continue;
    const item = unwrap(raw.slice(2));
    const colon = item.indexOf(': ');
    if (colon > 0 && colon <= 40) bullets.push({ label: item.slice(0, colon), text: item.slice(colon + 2).trim() });
    else bullets.push({ label: '', text: item });
  }
  const cause = bullets.find((b) => /^cause\b/i.test(b.label));
  const measure = sections['how to measure'] ? unwrap(sections['how to measure']) : null;

  return {
    title: unwrap(title),
    sections,
    evidence: bullets.filter((b) => b !== cause),
    cause: cause ? cause.text : null,
    measure: measure || null,
  };
}

export function defectFixRefusal(data: Record<string, unknown>, parsed: ParsedFinding): string | null {
  if (data.status !== 'approved') return `its status is ${String(data.status ?? 'unset')}, not approved`;
  if (data.kind !== 'defect') return `its kind is ${String(data.kind ?? 'unset')}, not defect`;
  if (!parsed.title) return 'it has no title line';
  if (!parsed.cause) return 'its "What happened" names no cause';
  if (!parsed.measure) return 'it has no "How to measure"';
  return null;
}

function pagePath(raw: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(raw, 'https://page.invalid').pathname;
  } catch {
    return null;
  }
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

function verifyPages(data: Record<string, unknown>): string[] {
  const pages = new Set<string>();
  if (Array.isArray(data.verify)) {
    for (const check of data.verify) {
      const url = check && typeof check === 'object' ? (check as { url?: unknown }).url : undefined;
      for (const one of Array.isArray(url) ? url : [url]) {
        if (typeof one !== 'string') continue;
        const path = pagePath(one);
        if (path) pages.add(path);
      }
    }
  }
  return [...pages];
}

export function findingPages(data: Record<string, unknown>, parsed: ParsedFinding): string[] {
  const fromChecks = verifyPages(data);
  if (fromChecks.length > 0) return fromChecks;

  const pages = new Set<string>();
  const add = (raw: string) => {
    const path = pagePath(raw);
    if (path) pages.add(path);
  };
  const serve = parsed.sections['what would serve them'] ?? '';
  const bare = serve.replace(/https?:\/\/[^\s)\]>"'`,;]+/g, (url) => {
    add(url.replace(/[.:]+$/, ''));
    return ' ';
  });
  for (const match of bare.matchAll(/(?<![\w./:@~-])\/[\w~%-]+(?:[\w.~%/-]*[\w~%/-])?/g)) add(match[0]);
  return [...pages];
}

export function fixRefusal(data: Record<string, unknown>, parsed: ParsedFinding): string | null {
  if (data.kind !== 'opportunity') {
    if (data.status === 'approved' && data.kind !== 'defect') {
      return `its kind is ${String(data.kind ?? 'unset')}, not defect or opportunity`;
    }
    return defectFixRefusal(data, parsed);
  }
  if (data.status !== 'approved') return `its status is ${String(data.status ?? 'unset')}, not approved`;
  if (!parsed.title) return 'it has no title line';
  if (!parsed.measure) return 'it has no "How to measure"';
  const pages = findingPages(data, parsed);
  if (pages.length === 0) {
    return 'it names no page: its verify block has no URL and "What would serve them" gives no page path';
  }
  if (pages.length > 1 && verifyPages(data).length === 0) {
    return `it names more than one page (${pages.join(', ')}) in "What would serve them" and no verify check names a page, so no preview test can fail on its fix`;
  }
  return null;
}

export function attemptRefusal(data: Record<string, unknown>, parsed: ParsedFinding, afterPr: string | null | undefined): string | null {
  const reattempt = !!afterPr && (data.status === 'reopened' || data.status === 'fixing') && fixPrUrl(data) === afterPr;
  return fixRefusal(reattempt ? { ...data, status: 'approved' } : data, parsed);
}

export function setFrontmatterFix(text: string, prUrl: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') throw new Error('the finding has no frontmatter block');
  const close = lines.indexOf('---', 1);
  if (close < 0) throw new Error("the finding's frontmatter block is not closed");
  const inBlock = (i: number) => i > 0 && i < close;

  const statusAt = lines.findIndex((line, i) => inBlock(i) && /^status:/.test(line));
  if (statusAt < 0) throw new Error('the finding has no status field');
  lines[statusAt] = 'status: fixing';

  const pr = `  pr: ${prUrl}`;
  const linksAt = lines.findIndex((line, i) => inBlock(i) && /^links:/.test(line));
  if (linksAt < 0) {
    lines.splice(close, 0, 'links:', pr);
    return lines.join(eol);
  }
  if (!/^links:\s*(\{\s*\})?\s*$/.test(lines[linksAt])) {
    throw new Error('the finding\'s links field is not a block mapping');
  }
  lines[linksAt] = 'links:';
  let end = linksAt + 1;
  while (end < close && /^\s+\S/.test(lines[end])) end++;
  const prAt = lines.findIndex((line, i) => i > linksAt && i < end && /^\s+pr:/.test(line));
  if (prAt >= 0) lines[prAt] = pr;
  else lines.splice(linksAt + 1, 0, pr);
  return lines.join(eol);
}

const ISSUE_TITLE_MAX = 256;

export const FIX_ISSUE_HEADER = [
  '@claude Fix the approved finding below.',
  '',
  'Rules: one finding, one fix, one PR. The fix covers every place that states the fact, unless the Verdict line below rejects it; the finding\'s Fix may not name them all. The row "A changed fact about the site or its author" in `CHANGE-KINDS.md` lists where facts hide. Search the whole tree for the old words; the list says where to start. Change nothing that is not this fact. The Verdict line below is the scope: a part it rejects is out of scope. Run `npm test` and `npm run check` before you push and leave both passing. Open the PR yourself. Keep the PR body short: what changed, why, and the evidence. Done is the "How to measure" check passing on the Vercel preview and a look with `npm run look` at every page your change reaches, aimed with `--find` at the changed text: for every change read the text, the rendered HTML, the markdown twin and the two aimed pictures it leaves; for a file with no page such as `agents.md`, read the served file. Aim `--find` with the sentence as it reads on the page, with no backticks, asterisks, link targets or tags, and with the words on both sides of any code, link or emphasis, because a join between two words is caught only when the aim crosses it; if the sentence is over 200 characters, aim with the clause that crosses the join. The PR says what you looked at and at which widths. Leave `src/content/fixes/` alone: Steward writes the fix log entry for this fix into the PR once the preview test passes.',
  '',
  '---',
  '',
  '',
].join('\n');

export function fixIssueMarker(site: string, key: string): string {
  return `<!-- steward-finding: ${site}/${key} -->`;
}

export function fixIssueTitle(text: string): string {
  const title = parseFindingBody(text).title;
  return title.length <= ISSUE_TITLE_MAX ? title : `${title.slice(0, ISSUE_TITLE_MAX - 1)}…`;
}

export function fixIssueVerdictLine(reason: unknown): string {
  const text = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : '';
  if (!text || /^approved?\.?$/i.test(text)) return 'Verdict: approved.';
  if (/^approved\b/i.test(text)) return `Verdict: a${text.slice(1)}`;
  return `Verdict: approved. ${text}`;
}

export function verifyBlockSource(text: string): string | null {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') return null;
  const close = lines.indexOf('---', 1);
  if (close < 0) return null;
  const front = lines.slice(1, close);
  const at = front.findIndex((line) => /^verify:/.test(line));
  if (at < 0) return null;
  let end = at + 1;
  while (end < front.length && /^(\s|-|#|$)/.test(front[end])) end++;
  const block = front.slice(at, end);
  while (block.length > 0 && block[block.length - 1].trim() === '') block.pop();
  return block.join('\n');
}

export const FIX_ISSUE_VERIFY_HEADING = '## Verify checks';

export function fixIssueVerifyLines(text: string): string[] {
  const block = verifyBlockSource(text);
  if (block === null || /^verify:\s*\[\s*\]\s*(#.*)?$/.test(block.trim())) return [];
  return [
    FIX_ISSUE_VERIFY_HEADING,
    '',
    "Steward runs these checks on this PR's Vercel preview before the merge, and on production after it. Each `text` needle must read on your tree as its check expects, where the preview's own address counts as the production address; search your tree for the path of every needle before you push.",
    '',
    '```yaml',
    block,
    '```',
  ];
}

export function fixIssueBody(site: string, key: string, text: string, verdictReason: unknown): string {
  const lines = text.split(/\r?\n/);
  let start = 0;
  if (lines[0] === '---') {
    const close = lines.indexOf('---', 1);
    if (close > 0) start = close + 1;
  }
  const body = lines.slice(start);
  while (body.length > 0 && body[0].trim() === '') body.shift();
  while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
  const h1 = body.findIndex((line) => /^#\s+\S/.test(line));
  if (h1 >= 0) body.splice(h1 + 1, 0, '', fixIssueVerdictLine(verdictReason));
  const verify = fixIssueVerifyLines(text);
  if (verify.length > 0) body.push('', ...verify);
  return `${FIX_ISSUE_HEADER}${body.join('\n')}\n\n${fixIssueMarker(site, key)}\n`;
}

export function fixIssueRetryComment(reason: string): string {
  const why = reason.trim().replace(/\.$/, '') || 'The last attempt ended without a merged fix';
  return `@claude ${why}. Fix the finding in this issue again.`;
}

export function fixAttemptMarker(attemptKey: string): string {
  return `<!-- steward-attempt: ${attemptKey} -->`;
}

export function fixPrBranchPrefix(issueNumber: number): string {
  return `claude/issue-${issueNumber}-`;
}

export function parseIssueUrl(url: string): { repo: string; number: number } | null {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/.exec(url);
  return match ? { repo: match[1], number: Number(match[2]) } : null;
}

export function siteConfigPath(site: string): string {
  return `sites/${site}/config.yaml`;
}

export type VerifyOutcome = 'resolved' | 'reopened' | 'confirmed' | 'unverifiable';

export type VerifyBlockSource = 'finding' | 'handoff' | 'generated';

export function verifySourceLabel(source: VerifyBlockSource): string {
  return source === 'finding' ? 'finding' : `${source} (fallback)`;
}

export function verifyStamp(at: string): string {
  return at.replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '').replace(/^(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
}

export function verifyRunId(at: string): string {
  return verifyStamp(at).replace(/\d{2}Z$/, 'Z');
}

export function verifyWorkflowId(site: string, key: string, at: string): string {
  return `verify/${site}/${key}/${verifyStamp(at)}`;
}

export function fixAttemptWorkflowId(site: string, key: string, stamp: string): string {
  return `fix-attempt/${site}/${key}/${stamp}`;
}

export function verifyRefusal(data: Record<string, unknown>): string | null {
  if (data.status !== 'fixing' && data.status !== 'reopened') {
    return `its status is ${String(data.status ?? 'unset')}, not fixing or reopened`;
  }
  if (!parsePrUrl(fixPrUrl(data))) return 'it has no links.pr to a pull request';
  return null;
}

export function fixPrUrl(data: Record<string, unknown>): string {
  const links = data.links;
  const pr = typeof links === 'object' && links !== null ? (links as Record<string, unknown>).pr : undefined;
  return typeof pr === 'string' ? pr : '';
}

export function parsePrUrl(url: string): { repo: string; number: number } | null {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(url);
  return match ? { repo: match[1], number: Number(match[2]) } : null;
}

export interface VerificationRow {
  n: number;
  url: string | string[];
  kind: string;
  pass: boolean;
  expected: string;
  measured: string;
  viewport?: string;
}

export interface VerificationDeploy {
  prUrl: string;
  mergeSha: string;
  liveSha: string;
}

export interface Verification {
  status: 'resolved' | 'reopened';
  at: string;
  workflowId: string;
  source: VerifyBlockSource;
  rows: VerificationRow[];
  deploy?: VerificationDeploy;
  reason?: string;
  previewAtMerge?: string;
  atVerdict?: boolean;
}

export const VERDICT_RESOLVED_LINE = 'Every check passed at the approved verdict, so Steward opened no fix.';

export function verificationCheckLine(row: VerificationRow): string {
  return `${row.n}. ${row.pass ? 'Pass' : 'Fail'}, \`${row.kind}\` on ${rowUrlLabel(row.url)}${row.viewport ? ` at ${row.viewport}` : ''}. Expected: ${row.expected}. Measured: ${row.measured}.`;
}

function rowUrlLabel(url: string | string[]): string {
  return Array.isArray(url) ? `${url.length} URLs (${url.join(', ')})` : url;
}

export function buildVerificationSection(verification: Verification): string {
  const { deploy } = verification;
  const lines = ['## Verification', ''];
  if (deploy) {
    lines.push(
      `Steward confirmed this finding's fix by its deploy at ${verification.at}. Outcome: confirmed. Workflow \`${verification.workflowId}\`.`,
      '',
      `No check could measure the fix: the finding has no verify block. ${deploy.prUrl} merged as \`${deploy.mergeSha}\`, and production serves \`${deploy.liveSha}\`, which contains it.`,
      '',
    );
  } else {
    lines.push(
      `Steward ran this finding's checks against production at ${verification.at}. Outcome: ${verification.status}. Workflow \`${verification.workflowId}\`.`,
      '',
      `Checks from: ${verifySourceLabel(verification.source)}.`,
      '',
    );
  }
  for (const row of verification.rows) lines.push(verificationCheckLine(row));
  if (verification.atVerdict) {
    if (verification.rows.length > 0) lines.push('');
    lines.push(VERDICT_RESOLVED_LINE);
  }
  if (verification.reason) {
    if (verification.rows.length > 0) lines.push('');
    lines.push(`From the CLI: ${verification.reason}`);
  }
  if (verification.previewAtMerge) {
    lines.push('', `The fix PR merged while its last preview test failed: ${verification.previewAtMerge}.`);
  }
  while (lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}

export interface ParsedVerificationCheck {
  n: number;
  pass: boolean;
  kind: string;
  url: string;
  viewport: string | null;
  expected: string;
  measured: string;
}

export interface ParsedVerification {
  outcome: string;
  at: string | null;
  workflowId: string | null;
  checks: ParsedVerificationCheck[];
  unparsed: string[];
}

const VERIFICATION_LEAD =
  /^Steward (?:ran this finding's checks against production|confirmed this finding's fix by its deploy) at (\S+)\. Outcome: (\w+)\. Workflow `([^`]+)`\.$/;
const VERIFICATION_CHECK =
  /^(\d+)\. (Pass|Fail), `([^`]+)` on (.+?)(?: at (\d+x\d+|\d+×\d+))?\. Expected: (.*)\. Measured: (.*)\.$/;

export function parseVerificationSection(text: string): ParsedVerification | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Verification\s*$/.test(line));
  if (start < 0) return null;
  let end = lines.findIndex((line, i) => i > start && /^##\s/.test(line));
  if (end < 0) end = lines.length;
  const parsed: ParsedVerification = { outcome: '', at: null, workflowId: null, checks: [], unparsed: [] };
  for (const raw of lines.slice(start + 1, end)) {
    const line = raw.trim();
    if (!line) continue;
    const lead = VERIFICATION_LEAD.exec(line);
    if (lead) {
      parsed.at = lead[1];
      parsed.outcome = lead[2];
      parsed.workflowId = lead[3];
      continue;
    }
    const check = VERIFICATION_CHECK.exec(line);
    if (check) {
      parsed.checks.push({
        n: Number(check[1]),
        pass: check[2] === 'Pass',
        kind: check[3],
        url: check[4],
        viewport: check[5] ?? null,
        expected: check[6],
        measured: check[7],
      });
      continue;
    }
    if (/^\d+\.\s/.test(line)) parsed.unparsed.push(line);
    else if (!parsed.outcome) {
      const outcome = /Outcome: (\w+)/.exec(line);
      if (outcome) parsed.outcome = outcome[1];
    }
  }
  return parsed;
}

export function setFindingVerification(text: string, verification: Verification): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') throw new Error('the finding has no frontmatter block');
  const close = lines.indexOf('---', 1);
  if (close < 0) throw new Error("the finding's frontmatter block is not closed");
  const inBlock = (i: number) => i > 0 && i < close;

  const statusAt = lines.findIndex((line, i) => inBlock(i) && /^status:/.test(line));
  if (statusAt < 0) throw new Error('the finding has no status field');
  lines[statusAt] = `status: ${verification.status}`;

  let head = lines.slice(0, close).filter((line, i) => i === 0 || !/^resolved_by:/.test(line));
  if (verification.status === 'resolved') {
    const run = `resolved_run: ${verifyRunId(verification.at)}`;
    let runAt = head.findIndex((line, i) => i > 0 && /^resolved_run:/.test(line));
    if (runAt >= 0) head[runAt] = run;
    else {
      head = [...head, run];
      runAt = head.length - 1;
    }
    if (verification.deploy) head.splice(runAt + 1, 0, 'resolved_by: deploy');
  }

  const body = lines.slice(close);
  const sectionAt = body.findIndex((line) => /^##\s+Verification\s*$/.test(line));
  if (sectionAt >= 0) {
    let end = body.findIndex((line, i) => i > sectionAt && /^##\s/.test(line));
    if (end < 0) end = body.length;
    body.splice(sectionAt, end - sectionAt);
  }
  while (body.length > 1 && body[body.length - 1].trim() === '') body.pop();
  body.push('', ...buildVerificationSection(verification).split('\n'), '');
  return [...head, ...body].join(eol);
}

export const VERDICT_MEASURE_HEADING = '## Measured at the verdict';

export interface VerdictMeasure {
  at: string;
  workflowId: string;
  rows: VerificationRow[] | null;
  reason: string | null;
}

export function verdictMeasurePassed(measure: VerdictMeasure): boolean {
  return measure.rows !== null && measure.rows.length > 0 && measure.rows.every((row) => row.pass);
}

export function verdictMeasureLine(measure: VerdictMeasure): string {
  if (measure.rows === null) return `unmeasured: ${measure.reason ?? 'no reason recorded'}`;
  const total = measure.rows.length;
  const failed = measure.rows.filter((row) => !row.pass).map((row) => row.n);
  if (failed.length === 0) return `${total} of ${total} checks pass on production`;
  const which = failed.length === 1 ? `check ${failed[0]}` : `checks ${failed.join(', ')}`;
  return `${which} of ${total} ${failed.length === 1 ? 'fails' : 'fail'} on production`;
}

export function resolvedAtVerdict(line: string | null | undefined): boolean {
  return /checks pass on production$/.test(line ?? '');
}

export function buildVerdictMeasureSection(measure: VerdictMeasure): string {
  const lines = [VERDICT_MEASURE_HEADING, ''];
  if (measure.rows === null) {
    lines.push(
      `Steward did not measure this finding at its approved verdict, ${measure.at}: ${measure.reason ?? 'no reason recorded'}. Workflow \`${measure.workflowId}\`.`,
    );
  } else {
    lines.push(
      `Steward ran this finding's checks against production at ${measure.at}, at its approved verdict. Workflow \`${measure.workflowId}\`.`,
      '',
      ...measure.rows.map(verificationCheckLine),
    );
  }
  return lines.join('\n');
}

export function setFindingVerdictMeasure(text: string, measure: VerdictMeasure): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') throw new Error('the finding has no frontmatter block');
  const close = lines.indexOf('---', 1);
  if (close < 0) throw new Error("the finding's frontmatter block is not closed");
  const head = lines.slice(0, close);
  const body = lines.slice(close);
  const heading = (line: string) => /^##\s+Measured at the verdict\s*$/.test(line);
  const at = body.findIndex(heading);
  if (at >= 0) {
    let end = body.findIndex((line, i) => i > at && /^##\s/.test(line));
    if (end < 0) end = body.length;
    body.splice(at, end - at);
  }
  const section = buildVerdictMeasureSection(measure).split('\n');
  const verification = body.findIndex((line) => /^##\s+Verification\s*$/.test(line));
  if (verification >= 0) {
    body.splice(verification, 0, ...section, '');
  } else {
    while (body.length > 1 && body[body.length - 1].trim() === '') body.pop();
    body.push('', ...section, '');
  }
  return [...head, ...body].join(eol);
}

export interface ParsedVerdictMeasure {
  at: string | null;
  workflowId: string | null;
  measured: boolean;
  reason: string | null;
  checks: ParsedVerificationCheck[];
  unparsed: string[];
}

const VERDICT_MEASURE_LEAD =
  /^Steward ran this finding's checks against production at (\S+), at its approved verdict\. Workflow `([^`]+)`\.$/;
const VERDICT_UNMEASURED_LEAD =
  /^Steward did not measure this finding at its approved verdict, (\S+): (.*)\. Workflow `([^`]+)`\.$/;

export function parseVerdictMeasureSection(text: string): ParsedVerdictMeasure | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Measured at the verdict\s*$/.test(line));
  if (start < 0) return null;
  let end = lines.findIndex((line, i) => i > start && /^##\s/.test(line));
  if (end < 0) end = lines.length;
  const parsed: ParsedVerdictMeasure = { at: null, workflowId: null, measured: true, reason: null, checks: [], unparsed: [] };
  for (const raw of lines.slice(start + 1, end)) {
    const line = raw.trim();
    if (!line) continue;
    const lead = VERDICT_MEASURE_LEAD.exec(line);
    if (lead) {
      parsed.at = lead[1];
      parsed.workflowId = lead[2];
      continue;
    }
    const unmeasured = VERDICT_UNMEASURED_LEAD.exec(line);
    if (unmeasured) {
      parsed.at = unmeasured[1];
      parsed.measured = false;
      parsed.reason = unmeasured[2];
      parsed.workflowId = unmeasured[3];
      continue;
    }
    const check = VERIFICATION_CHECK.exec(line);
    if (check) {
      parsed.checks.push({
        n: Number(check[1]),
        pass: check[2] === 'Pass',
        kind: check[3],
        url: check[4],
        viewport: check[5] ?? null,
        expected: check[6],
        measured: check[7],
      });
      continue;
    }
    if (/^\d+\.\s/.test(line)) parsed.unparsed.push(line);
  }
  return parsed;
}

export function setIndexStatus(text: string, key: string, status: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const entry = parseFindingsIndex(text).find((e) => e.key === key);
  if (!entry) throw new Error(`INDEX.md has no line for ${key}`);
  const parts = lines[entry.lineNumber].split('|');
  parts[1] = ` ${status} `;
  lines[entry.lineNumber] = parts.join('|');
  return lines.join(eol);
}

export function setFindingReturned(text: string, prUrl: string, at: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') throw new Error('the finding has no frontmatter block');
  const close = lines.indexOf('---', 1);
  if (close < 0) throw new Error("the finding's frontmatter block is not closed");

  const statusAt = lines.findIndex((line, i) => i > 0 && i < close && /^status:/.test(line));
  if (statusAt < 0) throw new Error('the finding has no status field');
  lines[statusAt] = 'status: approved';

  return addFixAttemptLine(lines, close, `- ${at}: ${prUrl} closed unmerged. The finding is approved again.`).join(eol);
}

export function setFindingFixAttempt(text: string, at: string, note: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') throw new Error('the finding has no frontmatter block');
  const close = lines.indexOf('---', 1);
  if (close < 0) throw new Error("the finding's frontmatter block is not closed");
  return addFixAttemptLine(lines, close, `- ${at}: ${note}`).join(eol);
}

function addFixAttemptLine(lines: string[], close: number, note: string): string[] {
  if (lines.includes(note)) return lines;
  const sectionAt = lines.findIndex((line, i) => i > close && /^##\s+Fix attempts\s*$/.test(line));
  if (sectionAt >= 0) {
    let end = lines.findIndex((line, i) => i > sectionAt && /^##\s/.test(line));
    if (end < 0) end = lines.length;
    while (end > sectionAt + 1 && lines[end - 1].trim() === '') end--;
    lines.splice(end, 0, note);
    return lines;
  }
  while (lines.length > close + 1 && lines[lines.length - 1].trim() === '') lines.pop();
  lines.push('', '## Fix attempts', '', note, '');
  return lines;
}

export type FindingParkKind = 'checks-failed' | 'checks-broken' | 'error' | FixParkKind;

export const FIX_PARK_KINDS = [
  'fix-checks-failed',
  'fix-refused',
  'fix-no-change',
  'fix-agent-failed',
  'fix-publish-refused',
  'fix-failed',
  'fix-cancelled',
  'fix-base-red',
  'fix-recut-cap',
] as const;
export type FixParkKind = (typeof FIX_PARK_KINDS)[number];

const FIX_PARK_WHAT: Record<FixParkKind, string> = {
  'fix-checks-failed': 'a check failed on the fix',
  'fix-refused': 'the fix changed what a fix may not',
  'fix-no-change': 'the agent changed nothing',
  'fix-agent-failed': 'the agent could not finish',
  'fix-publish-refused': 'GitHub refused the pull request',
  'fix-failed': 'the fix attempt hit a fault',
  'fix-cancelled': 'a person cancelled the fix',
  'fix-base-red': 'CI is red on master, so no fix can start',
  'fix-recut-cap': 'the fix pull request was closed three times, after two re-cuts',
};

export type RecutCause = { kind: 'conflict' } | { kind: 'red'; sha: string; checks: string[] };

export function recutCauseLine(cause: RecutCause): string {
  return cause.kind === 'red' ? `failed ${cause.checks.map((c) => '`' + c + '`').join(', ')}` : 'conflicted with master';
}

export function recutNote(prUrl: string, cause: RecutCause, number: number, limit: number): string {
  return `${prUrl} ${recutCauseLine(cause)} and was closed; re-cut ${number} of ${limit}.`;
}

export function recutCapReason(prUrls: string[], causes: Record<string, RecutCause>, limit: number): string {
  const each = prUrls.map((prUrl) => `${prUrl} ${recutCauseLine(causes[prUrl] ?? { kind: 'conflict' })}`).join('; ');
  return `${each}. Each was closed, after ${limit} re-cuts for one request.`;
}

export function isFixParkKind(kind: string): kind is FixParkKind {
  return (FIX_PARK_KINDS as readonly string[]).includes(kind);
}

export type FindingParkStage = 'merge' | 'returned' | 'deploy' | 'verify' | 'verdict' | 'settings' | 'fix' | 'record';

export interface FindingPark {
  kind: FindingParkKind;
  stage: FindingParkStage;
  reason: string;
  since: string;
  moves: string;
  prUrl: string | null;
  commentError?: string | null;
  noticeUrl?: string | null;
  noticeError?: string | null;
  readError?: string | null;
}

export function parkTakesFix(stage: FindingParkStage): boolean {
  return stage !== 'merge' && stage !== 'verdict' && stage !== 'settings' && stage !== 'record';
}

export function parkMoves(key: string, stage: FindingParkStage): string {
  if (stage === 'verdict') {
    return `\`steward finding resume ${key}\` writes the verdict again; a new \`steward finding approve ${key}\` or \`steward finding reject ${key}\` replaces it.`;
  }
  if (stage === 'settings') return `\`steward finding resume ${key}\` reads the site's settings again.`;
  if (stage === 'record') {
    return `\`steward finding resume ${key}\` writes the fix record again and then goes on.`;
  }
  if (stage === 'fix') {
    return `\`steward finding fix ${key}\` starts a new fix attempt; \`steward finding reject ${key}\` ends the run. \`resume\` has no step to run again here. The run closes by itself when the finding file is decided.`;
  }
  const resume =
    stage === 'verify'
      ? `\`steward finding resume ${key}\` verifies again`
      : stage === 'merge'
        ? `\`steward finding resume ${key}\` waits on the merge again`
        : stage === 'deploy'
          ? `\`steward finding resume ${key}\` waits on the deploy again`
          : `\`steward finding resume ${key}\` writes the closed PR back again`;
  return parkTakesFix(stage) ? `${resume}; \`steward finding fix ${key}\` starts a new fix attempt.` : `${resume}.`;
}

export function parkLine(park: Pick<FindingPark, 'kind' | 'stage' | 'reason'>): string {
  const what = isFixParkKind(park.kind)
    ? FIX_PARK_WHAT[park.kind]
    : park.kind === 'checks-failed'
      ? 'checks failed'
      : park.kind === 'checks-broken'
        ? 'a check is broken'
        : 'error';
  return `parked at ${park.stage} (${what}): ${park.reason}`;
}

export const FIX_PARK_RESUME_REFUSAL =
  'The run is parked at its fix, so resume has nothing to run again: send a new fix attempt (request-fix), or reject the finding.';

export function fixParkResumeRefusal(stage: FindingParkStage): string | null {
  return stage === 'fix' ? FIX_PARK_RESUME_REFUSAL : null;
}

export function rejectedAtParkLine(stage: FindingParkStage | null, prUrl: string | null | undefined): string {
  if (stage === 'fix') return 'Rejected at its fix park, where no fix pull request was open.';
  return `Rejected after its fix PR ${prUrl ?? ''}, where it was parked.`;
}

export function parkCommentMarker(site: string, key: string, attempt: number, what: string): string {
  return `<!-- steward-finding-park ${site}/${key} attempt-${attempt} ${what} -->`;
}

export function parkComment(park: Pick<FindingPark, 'kind' | 'stage' | 'reason' | 'moves'>, workflowId: string): string {
  const head = isFixParkKind(park.kind)
    ? park.kind === 'fix-recut-cap'
      ? `Steward's fix attempt ended with its pull request closed and no new one: ${FIX_PARK_WHAT[park.kind]}.`
      : `Steward's fix attempt ended with no pull request: ${FIX_PARK_WHAT[park.kind]}.`
    : park.kind === 'checks-failed'
      ? 'Steward verified this fix on production, and a check failed.'
      : park.kind === 'checks-broken'
        ? 'Steward could not verify this fix: a check of the finding is broken or invalid.'
        : 'Steward stopped following this fix.';
  return [
    head,
    '',
    park.reason,
    '',
    park.stage === 'fix'
      ? `The finding's run \`${workflowId}\` is parked and stays open. It closes by itself when the finding file is decided: ${park.moves}`
      : `The finding's run \`${workflowId}\` is parked and stays open. Nothing happens on a clock: ${park.moves}`,
  ].join('\n');
}

export function breakMentions(text: string): string {
  return text.replace(/@(?=[A-Za-z0-9_])/g, '@\u200B');
}

export function fixNoticeMarkerPrefix(site: string, key: string): string {
  return `<!-- steward-fix-park ${site}/${key} `;
}

export function fixNoticeMarker(site: string, key: string, attemptKey: string): string {
  return `${fixNoticeMarkerPrefix(site, key)}${attemptKey} -->`;
}

export const FIX_NOTICE_CAUSES = ['new-attempt', 'rejected', 'decided', 'cancelled'] as const;
export type FixNoticeCause = (typeof FIX_NOTICE_CAUSES)[number];

const FIX_NOTICE_CLOSED_WHY: Record<FixNoticeCause, string> = {
  'new-attempt':
    'A new attempt at this fix was asked for, so Steward closes this issue. The attempt may wait for its turn before it starts. If it parks too, it gets an issue of its own.',
  rejected: 'The finding was rejected and its run ends, so Steward closes this issue.',
  decided: 'The finding file says that this finding is decided and its run ends, so Steward closes this issue.',
  cancelled: "The finding's run was cancelled, so nothing is parked here and Steward closes this issue.",
};

export function fixNoticeClosedMarker(site: string, key: string): string {
  return `<!-- steward-fix-park-closed ${site}/${key} -->`;
}

export function fixNoticeClosedComment(site: string, key: string, cause: FixNoticeCause): string {
  return [FIX_NOTICE_CLOSED_WHY[cause], '', fixNoticeClosedMarker(site, key)].join('\n');
}

export function fixBaseRedClosedMarker(site: string): string {
  return `<!-- steward-fix-park-closed ${site} fix-base-red -->`;
}

export function fixBaseRedClosedComment(site: string, sha: string): string {
  return [
    `Steward found \`master\` green at ${sha}, so it closes this issue. Each finding parked for it still needs its own new attempt: \`steward finding fix <key>\`.`,
    '',
    fixBaseRedClosedMarker(site),
  ].join('\n');
}

export function fixNoticeTitle(findingText: string): string {
  const title = breakMentions(`Steward parked a fix: ${parseFindingBody(findingText).title}`);
  return title.length <= ISSUE_TITLE_MAX ? title : `${title.slice(0, ISSUE_TITLE_MAX - 1)}…`;
}

const FIX_NOTICE_REASON_MAX = 300;

export function fixNoticeBody(args: {
  repo: string;
  site: string;
  key: string;
  findingPath: string;
  title: string;
  kind: FixParkKind;
  reason: string;
  attemptKey: string;
}): string {
  const oneLine = args.reason.replace(/\s+/g, ' ').trim();
  const reason = oneLine.length <= FIX_NOTICE_REASON_MAX ? oneLine : `${oneLine.slice(0, FIX_NOTICE_REASON_MAX - 1)}…`;
  const body = [
    'Steward could not fix this finding, and its run is parked. This issue starts nothing.',
    '',
    `Finding: \`${args.key}\`, ${args.title.replace(/\s+/g, ' ').trim()}`,
    `What happened: ${FIX_PARK_WHAT[args.kind]}. ${reason}`,
    `Finding file: https://github.com/${args.repo}/blob/HEAD/${args.findingPath}`,
    '',
    `To go on, run \`steward finding fix ${args.key}\` for a new attempt, or \`steward finding reject ${args.key}\` to end the run. A rejection sent through Argus ends the run too.`,
    '',
  ].join('\n');
  return `${breakMentions(body)}\n${fixNoticeMarker(args.site, args.key, args.attemptKey)}\n`;
}

export function fixIssueClosedMarker(site: string, key: string): string {
  return `<!-- steward-fix-issue-closed ${site}/${key} -->`;
}

export function fixIssueClosedComment(site: string, key: string): string {
  return [
    'Steward now runs this fix itself, so it closes this issue. A pull request that arrives from this issue after this comment is not Steward\'s fix.',
    '',
    fixIssueClosedMarker(site, key),
  ].join('\n');
}

export function fixBaseRedNoticeMarker(site: string): string {
  return `<!-- steward-fix-park ${site} fix-base-red -->`;
}

export function fixBaseRedNoticeTitle(site: string): string {
  const title = breakMentions(`Steward parked fixes: master is red on ${site}`);
  return title.length <= ISSUE_TITLE_MAX ? title : `${title.slice(0, ISSUE_TITLE_MAX - 1)}…`;
}

export function fixBaseRedNoticeBody(args: { site: string; reason: string }): string {
  const oneLine = args.reason.replace(/\s+/g, ' ').trim();
  const reason = oneLine.length <= FIX_NOTICE_REASON_MAX ? oneLine : `${oneLine.slice(0, FIX_NOTICE_REASON_MAX - 1)}…`;
  const body = [
    'Steward could not start fixes for this site, because CI is red on `master`. This issue starts nothing.',
    '',
    `Reason: ${reason}`,
    '',
    'Each finding parked for it needs its own `steward finding fix <key>` once `master` is green. Steward closes this issue at its next base check that finds `master` green, which runs when a fix starts.',
    '',
  ].join('\n');
  return `${breakMentions(body)}\n${fixBaseRedNoticeMarker(args.site)}\n`;
}

export function waitExpiredComment(wait: 'merge' | 'deploy', note: string, workflowId: string): string {
  const goesOn =
    wait === 'merge'
      ? 'The run keeps waiting: it goes on when this PR is merged or closed.'
      : 'The run keeps waiting, now every hour: it goes on when production serves this merge.';
  return [note, '', `${goesOn} The finding's run is \`${workflowId}\`.`].join('\n');
}

export interface DeploymentRecord {
  id: number;
  sha: string;
  state: string;
}

export function liveDeployment(deployments: DeploymentRecord[]): DeploymentRecord | undefined {
  return deployments.find((d) => d.state === 'success');
}

export function compareContains(status: string): boolean {
  return status === 'identical' || status === 'ahead';
}

export function waitingReasonLine(state: { waitsForPerson?: boolean }): string | null {
  return state.waitsForPerson === true ? 'waits for a person: kind is not defect, so no fix was attempted' : null;
}

export interface FailureNode {
  message?: string | null;
  applicationFailureInfo?: { type?: string | null } | null;
  timeoutFailureInfo?: unknown;
  cause?: FailureNode | null;
}

export function readableFailure(failure: FailureNode): { type: string; message: string | null } {
  if (!failure.applicationFailureInfo && !failure.timeoutFailureInfo) {
    for (let node = failure.cause; node; node = node.cause) {
      if (node.applicationFailureInfo) return { type: node.applicationFailureInfo.type || 'Failure', message: node.message ?? null };
    }
  }
  return {
    type: failure.applicationFailureInfo?.type || (failure.timeoutFailureInfo ? 'Timeout' : 'Failure'),
    message: failure.message ?? null,
  };
}

export interface PendingActivitySummary {
  activityType?: { name?: string | null } | null;
  attempt?: number | null;
  lastFailure?: FailureNode | null;
}

export function pendingActivityLine(info: PendingActivitySummary): string | null {
  const name = info.activityType?.name;
  if (!name) return null;
  const attempt = info.attempt ?? 1;
  const failure = info.lastFailure ? readableFailure(info.lastFailure).message?.trim() : undefined;
  if (attempt <= 1 && !failure) return null;
  return `${name} attempt ${attempt}${failure ? `: ${failure}` : ''}`;
}

export function stepLine(state: { step?: string; stopAfter?: string; watchingSince?: string | null; lookRun?: string | null }): string | null {
  if (!state.step) return null;
  if (state.step === 'watching') {
    const since = state.watchingSince ? `, since ${state.watchingSince}` : '';
    return `step: watching  (measures production daily until the fix is live${since})`;
  }
  if (state.step === 'recording-look') {
    return `step: recording-look  (writes Argus's look${state.lookRun ? ` ${state.lookRun}` : ''} as resolved, then ends)`;
  }
  return `step: ${state.step}  (stop after ${state.stopAfter ?? 'verdict'})`;
}

export interface PendingNextAttempt {
  activityType?: { name?: string | null } | null;
  nextAttemptScheduleTime?: { seconds?: number | { toNumber(): number } | null } | null;
}

export function nextMeasurementLine(info: PendingNextAttempt): string | null {
  if (info.activityType?.name !== 'watchFinding') return null;
  const raw = info.nextAttemptScheduleTime?.seconds;
  if (raw === undefined || raw === null) return null;
  const seconds = typeof raw === 'number' ? raw : raw.toNumber();
  return `next measurement: ${new Date(seconds * 1000).toISOString()}`;
}

export interface RunEnd {
  status: string;
  closeTime?: Date | null;
  result?: {
    outcome?: string;
    verifyWorkflowId?: string | null;
    note?: string;
    prUrl?: string | null;
    verdict?: { status: string; reason?: string; source: string; at: string } | null;
    commitSha?: string | null;
  } | null;
  failure?: string | null;
}

const CLOSED_RUN_LABELS: Record<string, string> = {
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  TERMINATED: 'terminated',
  TIMED_OUT: 'timed out',
  CONTINUED_AS_NEW: 'continued as new',
};

export function verdictLines(verdict: NonNullable<RunEnd['result']>['verdict'], commitSha: string | null | undefined): string[] {
  return [
    ...(verdict ? [`verdict: ${verdict.status} (source ${verdict.source}, at ${verdict.at})`] : []),
    ...(verdict?.reason ? [`reason: ${verdict.reason}`] : []),
    ...(commitSha ? [`commit: ${commitSha}`] : []),
  ];
}

export function runStateLines(end: RunEnd): { closed: boolean; lines: string[] } {
  const label = CLOSED_RUN_LABELS[end.status];
  if (!label) return { closed: false, lines: ['run: open'] };
  const at = end.closeTime ? ` at ${end.closeTime.toISOString()}` : '';
  const lines = [`run: ${label}${at}`];
  if (end.status === 'COMPLETED') {
    if (end.result) {
      const verify = end.result.verifyWorkflowId ? ` (verify ${end.result.verifyWorkflowId})` : '';
      lines.push(`outcome: ${end.result.outcome ?? 'verdict'}${verify}`);
      if (end.result.note) lines.push(`note: ${end.result.note}`);
      if (end.result.prUrl) lines.push(`PR: ${end.result.prUrl}`);
      lines.push(...verdictLines(end.result.verdict, end.result.commitSha));
    }
  } else if (end.failure) {
    lines.push(`failure: ${end.failure.replace(/\s+/g, ' ').trim()}`);
  }
  return { closed: true, lines };
}

export const PREVIEW_CHECKS_MARKER = '<!-- steward:preview-checks -->';

export const PREVIEW_ORIGIN_NOTE =
  "Steward read the preview's own origin as the production origin in the measured values before it compared them.";

export interface PreviewCheckRow {
  n: number;
  url: string | string[];
  kind: string;
  pass: boolean;
  expected: string;
  measured: string;
}

export interface PreviewChecksReport {
  prUrl: string;
  sha: string | null;
  results: PreviewCheckRow[] | null;
  note: string | null;
  noPreview?: true;
}

export const NO_PREVIEW_NOTE = 'Vercel built no preview of this commit.';

export function failedChecks(results: PreviewCheckRow[] | null): number[] {
  return (results ?? []).filter((row) => !row.pass).map((row) => row.n);
}

function checkNumbers(numbers: number[]): string {
  if (numbers.length === 1) return `Check ${numbers[0]}`;
  return `Checks ${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}`;
}

export interface PreviewEarlierResult {
  sha: string | null;
  line: string;
}

export type PreviewDraftAction =
  | { kind: 'drafted' }
  | { kind: 'not-open' }
  | { kind: 'readied' }
  | { kind: 'kept'; by: string | null }
  | { kind: 'held' }
  | { kind: 'released' }
  | { kind: 'stuck' }
  | { kind: 'none' };

export interface PreviewCommentContext {
  key?: string;
  earlier?: PreviewEarlierResult[];
  draft?: PreviewDraftAction;
  working?: boolean;
}

export function previewFailureRoutes(key: string): string[] {
  return [
    '1. The fix is wrong: comment `@claude` on this PR with what to change. Steward tests the new commit by itself.',
    `2. The check or Steward is wrong: correct it, then run \`steward finding retest ${key}\`. Steward tests this PR's head again.`,
    "3. Judge it yourself: mark this PR ready and merge it. The finding's Verification section records that it merged over a failed preview test.",
  ];
}

export const STILL_WORKING_NOTE =
  'Steward has not finished with this PR. A second agent may still have to read it, which can take up to an hour when it waits for another fix, and the fix log entry may still have to be written. If Steward made this PR a draft, it marks it ready once it is done, unless a check fails on the preview.';

function stillWorkingSection(): string[] {
  return ['', '### Still to come', '', STILL_WORKING_NOTE];
}

export function fixHoldComment(earlier: PreviewEarlierResult[]): string {
  const history = earlier.length === 0 ? [] : ['', 'Earlier tests of this PR, oldest first:', '', ...earlier.map(earlierLine)];
  return `${[PREVIEW_CHECKS_MARKER, 'Steward is working on this PR.', ...history, ...stillWorkingSection()].join('\n')}\n`;
}

function draftMarkLine(draft: PreviewDraftAction): string | null {
  if (draft.kind === 'released') return 'Steward held this PR as a draft while it worked, and has marked it ready for review.';
  if (draft.kind === 'stuck') return 'Steward could not mark this PR ready for review. If it is still a draft, mark it ready yourself.';
  if (draft.kind === 'kept') {
    return draft.by
      ? `This PR is still a draft: ${draft.by} made it one, not Steward, so Steward leaves it.`
      : 'This PR is still a draft, and Steward cannot tell who made it one, so Steward leaves it.';
  }
  return null;
}

function earlierLine(result: PreviewEarlierResult): string {
  return `- ${result.sha ? `\`${result.sha.slice(0, 7)}\`` : 'no commit'}: ${result.line}`;
}

export function previewChecksComment(report: PreviewChecksReport, context: PreviewCommentContext = {}): string {
  const sha = report.sha ? ` for commit \`${report.sha.slice(0, 7)}\`` : '';
  const opening = report.noPreview
    ? `Steward did not run the finding's \`verify:\` checks${sha} before the merge.`
    : `Steward ran the finding's \`verify:\` checks on this PR's preview${sha}, before the merge.`;
  const lines = [PREVIEW_CHECKS_MARKER, opening, ''];
  const earlier = context.earlier ?? [];
  const history = (): void => {
    if (earlier.length === 0) return;
    lines.push('', `Earlier tests of this PR, oldest first:`, '', ...earlier.map(earlierLine));
  };
  const draft = context.draft ?? { kind: 'none' };
  const mark = draftMarkLine(draft);
  if (!report.results) {
    lines.push(
      `> **${report.noPreview ? 'The checks were not measured.' : 'The preview was not measured.'}** ${report.note ?? 'No reason was recorded.'} The same checks run on production after the merge.${mark ? ` ${mark}` : ''}`,
    );
    history();
    if (context.working) lines.push(...stillWorkingSection());
    return `${lines.join('\n')}\n`;
  }
  const failed = failedChecks(report.results);
  if (failed.length > 0) {
    const lead = `> **${checkNumbers(failed)} ${failed.length === 1 ? 'fails' : 'fail'} on the preview.**`;
    if (draft.kind === 'not-open') {
      lines.push(`${lead} The PR is no longer open, so Steward left its draft flag alone.`);
    } else {
      lines.push(
        `${lead} Steward made this PR a draft, so that it does not merge by accident. A person decides what comes next, by one of three routes:`,
        '',
        ...previewFailureRoutes(context.key ?? '<key>'),
      );
    }
  } else {
    const lead = `> **All ${report.results.length} ${report.results.length === 1 ? 'check passes' : 'checks pass'} on the preview.**`;
    if (draft.kind === 'readied') {
      lines.push(`${lead} Steward made this PR a draft after an earlier failed test, and has marked it ready for review again.`);
    } else {
      lines.push(mark ? `${lead} ${mark}` : lead);
    }
  }
  lines.push('', PREVIEW_ORIGIN_NOTE, '');
  for (const row of report.results) {
    const where = Array.isArray(row.url) ? `${row.url.length} URLs (${row.url.join(', ')})` : row.url;
    lines.push(`${row.n}. \`${row.kind}\` ${where}`);
    lines.push(`   - Expects: ${row.expected}`);
    lines.push(`   - Measured: ${row.measured}`);
    lines.push(`   - ${row.pass ? 'Pass.' : 'Fail.'}`);
  }
  history();
  if (context.working) lines.push(...stillWorkingSection());
  return `${lines.join('\n')}\n`;
}

export interface FixReviewSection {
  sha: string | null;
  text: string | null;
  reason: string | null;
  costUsd: number | null;
  seconds: number | null;
}

export function fixReviewSection(review: FixReviewSection): string[] {
  const at = review.sha ? `commit \`${review.sha.slice(0, 7)}\`` : 'this PR';
  const lines = ['', '### The second reader', ''];
  if (review.text === null) {
    lines.push(`Not reviewed: ${review.reason ?? 'no reason was recorded'}.`);
    return lines;
  }
  const took = review.seconds === null ? '' : ` (${review.seconds} s)`;
  lines.push(`A second agent read ${at} without the fixer's account${took}.`, '', review.text.trimEnd());
  return lines;
}

export function fixPrComment(preview: (PreviewChecksReport & PreviewCommentContext) | null, draft: PreviewDraftAction | null, review: FixReviewSection): string {
  const mark = draftMarkLine(draft ?? { kind: 'none' });
  const head = preview
    ? previewChecksComment(preview, { key: preview.key, earlier: preview.earlier ?? [], draft: draft ?? { kind: 'none' } }).trimEnd()
    : `${PREVIEW_CHECKS_MARKER}\nThe finding has no \`verify:\` checks, so Steward ran none on this PR's preview.${mark ? ` ${mark}` : ''}`;
  return `${[head, ...fixReviewSection(review)].join('\n')}\n`;
}

export const PREVIEW_SKIPPED_LINE = 'skipped: the finding has no checks';

export function previewResultLine(report: PreviewChecksReport): string {
  if (!report.results) return `unmeasured: ${report.note ?? 'no reason recorded'}`;
  const failed = failedChecks(report.results);
  if (failed.length === 0) {
    return `${report.results.length} of ${report.results.length} ${report.results.length === 1 ? 'check passes' : 'checks pass'} on the preview`;
  }
  return `${checkNumbers(failed).toLowerCase()} of ${report.results.length} ${failed.length === 1 ? 'fails' : 'fail'} on the preview; PR marked draft`;
}
