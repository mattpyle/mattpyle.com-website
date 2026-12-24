import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { BundleOptions, InjectedSinks } from '@temporalio/worker';
import type { PatchAnswerSinks } from './patched-shim.js';

const shimPath = fileURLToPath(new URL('./patched-shim.ts', import.meta.url));
const realWorkflowPath = createRequire(import.meta.url).resolve('@temporalio/workflow');

export const reportPatchedAnswers: NonNullable<BundleOptions['webpackConfigHook']> = (config) => ({
  ...config,
  resolve: {
    ...config.resolve,
    alias: {
      ...(config.resolve?.alias as Record<string, string> | undefined),
      '@temporalio/workflow$': shimPath,
      'steward-real-temporal-workflow$': realWorkflowPath,
    },
  },
});

export function patchedAnswerSinks(answer: (runId: string, patchId: string, value: boolean) => void): InjectedSinks<PatchAnswerSinks> {
  return {
    patchAnswers: { answer: { fn: (info, id, value) => answer(info.runId, id, value), callDuringReplay: true } },
  };
}

interface MarkerEvent {
  markerRecordedEventAttributes?: {
    markerName?: string | null;
    details?: Record<string, { payloads?: { data?: Uint8Array | null }[] | null }> | null;
  } | null;
}

export function patchMarkers(history: { events?: readonly MarkerEvent[] | null }): { id: string; deprecated: boolean }[] {
  return (history.events ?? []).flatMap((event) => {
    const marker = event.markerRecordedEventAttributes;
    if (marker?.markerName !== 'core_patch') return [];
    const data = marker.details?.['patch-data']?.payloads?.[0]?.data;
    if (!data) throw new Error('a patch marker holds no patch data');
    const patch = JSON.parse(Buffer.from(data).toString('utf8')) as { id: string; deprecated?: boolean };
    return [{ id: patch.id, deprecated: patch.deprecated === true }];
  });
}

export interface PatchesInCode {
  patched: string[];
  deprecated: string[];
}

export function patchesInCode(workflowsDir: string): PatchesInCode {
  const source = fs
    .readdirSync(workflowsDir)
    .filter((file) => file.endsWith('.ts'))
    .map((file) => fs.readFileSync(path.join(workflowsDir, file), 'utf8'))
    .join('\n');
  const ids = new Map([...source.matchAll(/\bconst (\w+) = '([^']+)'/g)].map((m) => [m[1]!, m[2]!]));
  const calls = (name: string) => {
    const found = [...source.matchAll(new RegExp(`\\b${name}\\(\\s*(\\w+)\\s*\\)`, 'g'))].map((m) => {
      const id = ids.get(m[1]!);
      if (!id) throw new Error(`${name}(${m[1]}) names no constant in ${workflowsDir}`);
      return id;
    });
    return [...new Set(found)].sort();
  };
  return { patched: calls('patched'), deprecated: calls('deprecatePatch') };
}

export class PatchUse {
  readonly #onOldCode = new Map<string, Set<string>>();
  readonly #holdingMarker = new Map<string, Set<string>>();

  answered(runId: string, patchId: string, value: boolean): void {
    if (!value) this.#add(this.#onOldCode, patchId, runId);
  }

  holds(runId: string, history: Parameters<typeof patchMarkers>[0]): void {
    for (const { id, deprecated } of patchMarkers(history)) if (!deprecated) this.#add(this.#holdingMarker, id, runId);
  }

  report(code: PatchesInCode): string[] {
    return [
      ...this.#split(code.patched, this.#onOldCode, 'old code can go, because no open run takes it', 'old code is still needed'),
      ...this.#split(code.deprecated, this.#holdingMarker, 'deprecatePatch can go, because no open run holds the marker', 'deprecatePatch is still needed'),
    ];
  }

  #add(to: Map<string, Set<string>>, patchId: string, runId: string): void {
    to.set(patchId, (to.get(patchId) ?? new Set()).add(runId));
  }

  #split(ids: string[], users: Map<string, Set<string>>, free: string, needed: string): string[] {
    const unused = ids.filter((id) => !users.has(id));
    const used = ids.filter((id) => users.has(id)).map((id) => `${id} (${users.get(id)!.size} open)`);
    return [
      ...(unused.length > 0 ? [`patches whose ${free}: ${unused.join(', ')}`] : []),
      ...(used.length > 0 ? [`patches whose ${needed}: ${used.join(', ')}`] : []),
    ];
  }
}
