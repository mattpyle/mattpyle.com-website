import type { Finding, PassResult } from './report.js';

export const EPRIME_RULE = 'write-good.E-Prime';

function checkNameOf(message: string): string {
  const paren = message.indexOf(' (');
  return paren === -1 ? message : message.slice(0, paren);
}

export function isEprimeFinding(finding: Finding): boolean {
  return finding.pass === 'vale' && checkNameOf(finding.message) === EPRIME_RULE;
}

export function selectEprimeFindings(passes: PassResult[]): Finding[] {
  const vale = passes.find((p) => p.pass === 'vale');
  if (!vale) return [];
  return vale.findings.filter(isEprimeFinding);
}
