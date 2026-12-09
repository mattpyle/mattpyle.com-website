export const ARGUS_RUN_ID = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3])[0-5]\dZ$/;

export function isArgusRunId(value: unknown): value is string {
  return typeof value === 'string' && ARGUS_RUN_ID.test(value);
}

export const LOOK_RESOLVED_BY = 'review';

export type LookResolvedBy = 'look' | 'watch' | 'elsewhere';

export function hasRecheckSection(text: string, run: string): boolean {
  const heading = `## Re-check ${run}`;
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trimEnd();
    return trimmed === heading || trimmed.startsWith(`${heading} `);
  });
}

export function setFindingLookResolved(text: string, run: string): string {
  if (!isArgusRunId(run)) throw new Error(`"${run}" is not an Argus run identifier`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') throw new Error('the finding has no frontmatter block');
  const close = lines.indexOf('---', 1);
  if (close < 0) throw new Error("the finding's frontmatter block is not closed");

  const statusAt = lines.findIndex((line, i) => i > 0 && i < close && /^status:/.test(line));
  if (statusAt < 0) throw new Error('the finding has no status field');
  lines[statusAt] = 'status: resolved';

  let head = lines.slice(0, close).filter((line, i) => i === 0 || !/^resolved_by:/.test(line));
  let runAt = head.findIndex((line, i) => i > 0 && /^resolved_run:/.test(line));
  if (runAt >= 0) head[runAt] = `resolved_run: ${run}`;
  else {
    head = [...head, `resolved_run: ${run}`];
    runAt = head.length - 1;
  }
  head.splice(runAt + 1, 0, `resolved_by: ${LOOK_RESOLVED_BY}`);
  return [...head, ...lines.slice(close)].join(eol);
}

export function resolvedByLook(data: Record<string, unknown>, run: string): boolean {
  return data.status === 'resolved' && String(data.resolved_run ?? '') === run && data.resolved_by === LOOK_RESOLVED_BY;
}
