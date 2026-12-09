import type { APIRoute } from 'astro';
import scorecardRuns from '../data/scorecard-runs.json' with { type: 'json' };
import { SCORECARD, passingGates, scorecardGates, type ScorecardRunRecord } from '../data/scorecard';
import { SITE_ORIGIN } from '../data/site-origin.mjs';

export const prerender = true;

const RUNS = scorecardRuns as ScorecardRunRecord[];

const CANONICAL = `${SITE_ORIGIN}/scorecard/`;

function serialiseRun(run: ScorecardRunRecord) {
  return {
    id: run.id,
    date: run.iso,
    timestamp: run.timestamp ?? null,
    scope: run.scope,
    tools: run.tools,
    entry: run.entry,
    commentary: run.commentary,
    gatesPassing: passingGates(run.metrics),
    gateCount: run.metrics.length,
    readingBudget: run.readingBudget ?? null,
    gates: scorecardGates(run.metrics).map((gate, index) => ({
      name: gate.label,
      score: gate.score,
      value: gate.value,
      maximum: gate.maximum,
      status: gate.status,
      description: run.metrics[index].description,
    })),
  };
}

export const GET: APIRoute = () => {
  const body = {
    source: CANONICAL,
    description: SCORECARD.description,
    runs: RUNS.map(serialiseRun),
  };

  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Link: `<${CANONICAL}>; rel="canonical"`,
      'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
      'Access-Control-Allow-Origin': '*',
    },
  });
};
