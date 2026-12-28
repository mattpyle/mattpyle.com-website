import { Client, Connection } from '@temporalio/client';
import { OWN_TARGET, temporalChoice, type TemporalTarget } from '../config.js';

export const TEMPORAL_READ_VERBS = [
  'status',
  'inbox',
  'replay-check',
  'scorecard-schedule status',
  'finding list',
  'finding status',
  'finding report',
  'finding recheck-schedule describe',
] as const;

export const TEMPORAL_WRITE_VERBS = [
  'review',
  'audit',
  'approve',
  'reject',
  'apply',
  'rereview',
  'update',
  'scorecard',
  'scorecard-schedule create',
  'scorecard-schedule pause',
  'scorecard-schedule unpause',
  'scorecard-schedule trigger',
  'scorecard-schedule delete',
  'finding approve',
  'finding reject',
  'finding recheck',
  'finding recheck-schedule create',
  'finding recheck-schedule pause',
  'finding recheck-schedule unpause',
  'finding recheck-schedule trigger',
  'finding fix',
  'finding retest',
  'finding review',
  'finding resume',
  'finding measure-now',
  'finding verify',
  'console',
  'mcp-serve',
] as const;

export type TemporalVerb = (typeof TEMPORAL_READ_VERBS)[number] | (typeof TEMPORAL_WRITE_VERBS)[number];

export function verbOnlyReads(verb: TemporalVerb): boolean {
  return (TEMPORAL_READ_VERBS as readonly string[]).includes(verb);
}

function announceReadKey(verb: TemporalVerb, keyLine: string): void {
  if (verbOnlyReads(verb)) console.error(`  ${keyLine}`);
}

export async function openTemporal(
  verb: TemporalVerb,
  announce: (verb: TemporalVerb, keyLine: string) => void = announceReadKey,
  target: TemporalTarget = OWN_TARGET,
): Promise<Client> {
  const { options, keyLine } = temporalChoice(verbOnlyReads(verb), target);
  announce(verb, keyLine);
  const connection = await Connection.connect(options);
  return new Client({ connection, namespace: target.namespace });
}
