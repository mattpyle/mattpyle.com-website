import path from 'node:path';
import { z } from 'zod';
import { SITE_DIR } from '../config.js';
import { run, valeBinary, valeConfigDir } from '../lib/proc.js';
import type { Finding, PassResult, Verdict } from '../lib/report.js';
import { worstVerdict } from '../lib/report.js';
import { timed } from '../lib/logger.js';

export const ValeAlert = z
  .object({
    Check: z.string(),
    Message: z.string(),
    Severity: z.string(),
    Line: z.number(),
    Match: z.string().optional(),
    Span: z.array(z.number()).optional(),
    Link: z.string().optional(),
  })
  .loose();
export type ValeAlert = z.infer<typeof ValeAlert>;

export const ValeOutput = z.record(z.string(), z.array(ValeAlert));
export type ValeOutput = z.infer<typeof ValeOutput>;

export function valeSeverityToVerdict(severity: string): Verdict {
  return severity === 'pass' ? 'pass' : 'flag';
}

const SEVERITY_ORDER: Record<string, number> = { error: 0, warning: 1, suggestion: 2 };

export function valeAlertsToFindings(output: ValeOutput, file: string): Finding[] {
  const alerts = Object.values(output).flat();

  const sorted = [...alerts].sort(
    (a, b) =>
      (SEVERITY_ORDER[a.Severity] ?? 3) - (SEVERITY_ORDER[b.Severity] ?? 3) || a.Line - b.Line,
  );

  return sorted.map((alert, i) => ({
    id: `vale-${i + 1}`,
    pass: 'vale' as const,
    severity: valeSeverityToVerdict(alert.Severity),
    message: `${alert.Check} (${alert.Severity}): ${alert.Message}`,
    file,
    line: alert.Line,
    excerpt: alert.Match?.slice(0, 200) || undefined,
  }));
}

export async function runVale(file: string): Promise<PassResult> {
  const { result, startedAt, durationMs } = await timed('runVale', async () => {
    const binary = valeBinary();
    const configPath = path.join(valeConfigDir(), '.vale.ini');

    const { stdout, stderr, exitCode } = await run(
      binary,
      ['--config', configPath, '--output=JSON', file],
      { cwd: SITE_DIR },
    );

    if (!stdout.trim()) {
      if (exitCode !== 0) {
        throw new Error(`vale exited ${exitCode} with no output: ${stderr.trim() || '(no stderr)'}`);
      }
      return { findings: [] as Finding[], version: await valeVersion(binary) };
    }

    const parsed = ValeOutput.parse(JSON.parse(stdout));
    return { findings: valeAlertsToFindings(parsed, file), version: await valeVersion(binary) };
  });

  return {
    pass: 'vale',
    verdict: worstVerdict(result.findings.map((f) => f.severity)),
    findings: result.findings,
    patches: [],
    startedAt,
    durationMs,
    toolVersion: result.version,
  };
}

async function valeVersion(binary: string): Promise<string> {
  try {
    const { stdout } = await run(binary, ['--version']);
    return stdout.trim() || 'vale unknown';
  } catch {
    return 'vale unknown';
  }
}
