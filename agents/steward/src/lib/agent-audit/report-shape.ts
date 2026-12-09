import type { ReportIntegrity } from './result.js';

export function renderedNothing(sampled: number, rendered: number): boolean {
  return sampled > 0 && rendered === 0;
}

export function reportIntegrity(input: { sampled: number; rendered: number }): ReportIntegrity {
  if (!renderedNothing(input.sampled, input.rendered)) {
    return { status: 'clean' };
  }
  return {
    status: 'degraded',
    reason:
      `0 of ${input.sampled} sampled page(s) were rendered, so every rendered-experience check in ` +
      'this report is an error rather than a measurement. The fetch-based checks above it are ' +
      'unaffected and can be read normally. Re-running the audit is worth a try; if it degrades ' +
      "again, the browser half of the auditor is what is broken, not the audited site.",
  };
}
