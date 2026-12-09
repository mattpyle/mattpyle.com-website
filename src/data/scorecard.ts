import { SCORECARD_VERIFIED, formatVerifiedLabel } from './sitemap-lastmod.mjs';
import scorecardRunsJson from './scorecard-runs.json' with { type: 'json' };

export type ScorecardStatus = 'Pass' | 'Partial' | 'Fail';
export type IsoTimestamp = `${number}-${number}-${number}T${number}:${number}:${number}${
  | 'Z'
  | `+${number}:${number}`
  | `-${number}:${number}`}`;

interface ScorecardVerification {
  iso: string;
  label: string;
  timestamp?: IsoTimestamp;
}

export interface ScorecardMetric {
  name: string;
  value: string;
  maximum: string;
  status: ScorecardStatus;
  description: string;
}

export interface ScorecardReadingBudget {
  pages: number;
  text: { lowest: number; url: string };
  markdown: { lowest: number; url: string } | null;
}

export interface ScorecardSnapshot {
  description: string;
  verified: ScorecardVerification;
  scope: string;
  tools: readonly string[];
  entry: string;
  commentary: string;
  metrics: readonly ScorecardMetric[];
  readingBudget?: ScorecardReadingBudget;
}

export interface ScorecardHistoryRun {
  id: string;
  verified: ScorecardVerification;
  scope: string;
  tools: readonly string[];
  entry: string;
  commentary: string;
  metrics: readonly ScorecardMetric[];
}

export interface ScorecardRunRecord {
  id: string;
  iso: string;
  timestamp?: IsoTimestamp;
  scope: string;
  tools: string[];
  entry: string;
  commentary: string;
  metrics: ScorecardMetric[];
  readingBudget?: ScorecardReadingBudget;
}

const RUNS = scorecardRunsJson as ScorecardRunRecord[];

function toVerification(run: ScorecardRunRecord): ScorecardVerification {
  return {
    iso: run.iso,
    label: formatVerifiedLabel(run.iso),
    timestamp: run.timestamp,
  };
}

const [latest, ...history] = RUNS;

export const SCORECARD: ScorecardSnapshot = {
  description: 'Live Lighthouse accessibility, performance, and SEO scores for this site, plus agentic browsing checks, with the full history of every run.',
  verified: SCORECARD_VERIFIED,
  scope: latest.scope,
  tools: latest.tools,
  entry: latest.entry,
  commentary: latest.commentary,
  metrics: latest.metrics,
  ...(latest.readingBudget ? { readingBudget: latest.readingBudget } : {}),
};

export const SCORECARD_TIMESTAMP: IsoTimestamp | undefined = latest.timestamp;

export const SCORECARD_HISTORY: readonly ScorecardHistoryRun[] = history.map((run) => ({
  id: run.id,
  verified: toVerification(run),
  scope: run.scope,
  tools: run.tools,
  entry: run.entry,
  commentary: run.commentary,
  metrics: run.metrics,
}));

export interface ScorecardGate {
  name: string;
  label: string;
  score: string;
  value: number;
  maximum: number;
  status: ScorecardStatus;
}

export function scorecardGates(metrics: readonly ScorecardMetric[] = SCORECARD.metrics): ScorecardGate[] {
  return metrics.map((metric) => {
    const value = Number(metric.value);
    const maximum = Number(metric.maximum);
    return {
      name: metric.name.toLowerCase(),
      label: metric.name,
      score: maximum === 100 ? metric.value : `${metric.value}/${metric.maximum}`,
      value: Number.isFinite(value) ? value : 0,
      maximum: Number.isFinite(maximum) && maximum > 0 ? maximum : 1,
      status: metric.status,
    };
  });
}

export function passingGates(metrics: readonly ScorecardMetric[] = SCORECARD.metrics): number {
  return metrics.filter((metric) => metric.status === 'Pass').length;
}
