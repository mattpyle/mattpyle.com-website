import fs from 'node:fs/promises';
import path from 'node:path';
import { SITE_DIR } from '../config.js';
import type { PatchProposal, ReviewReport } from '../lib/report.js';
import { timed } from '../lib/logger.js';
import { sha256 } from './snapshot.js';

export interface ApplyPatchesInput {
  report: ReviewReport;
  patchIds: string[];
}

export interface ApplyPatchesResult {
  applied: string[];
  file: string;
  contentSha256: string;
}

export function countOccurrences(haystack: string, needle: string): number {
  if (needle === '') return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

export function applyOne(content: string, patch: PatchProposal): string {
  const matches = countOccurrences(content, patch.oldText);
  if (matches === 0) {
    throw new Error(
      `${patch.id}: the text to replace was not found in ${patch.file}. It reads "${patch.oldText}". The file has probably changed since the review — re-run \`steward rereview ${'<slug>'}\` and apply against a fresh report.`,
    );
  }
  if (matches > 1) {
    throw new Error(
      `${patch.id}: the text to replace occurs ${matches} times in ${patch.file} ("${patch.oldText}"), so there is no single unambiguous site to edit. Refusing to guess — fix this one by hand.`,
    );
  }
  return content.replace(patch.oldText, () => patch.newText);
}

export async function applyPatchesActivity(input: ApplyPatchesInput): Promise<ApplyPatchesResult> {
  const { result } = await timed('applyPatchesActivity', async () => {
    const { report, patchIds } = input;

    if (patchIds.length === 0) {
      throw new Error('No patch IDs were given. Select patches by ID, e.g. `--patches patch-1,patch-3`.');
    }

    const selected: PatchProposal[] = [];
    for (const id of patchIds) {
      const patch = report.patches.find((p) => p.id === id);
      if (!patch) {
        const available = report.patches.map((p) => p.id).join(', ') || '(none)';
        throw new Error(`No patch "${id}" in this report. Available: ${available}.`);
      }
      selected.push(patch);
    }

    const files = new Set(selected.map((p) => p.file));
    if (files.size > 1) {
      throw new Error(`Patches span multiple files (${[...files].join(', ')}); Steward edits one post at a time.`);
    }
    const file = selected[0].file;
    const abs = path.join(SITE_DIR, file);

    let content = await fs.readFile(abs, 'utf8');
    for (const patch of selected) {
      content = applyOne(content, patch);
    }

    await fs.writeFile(abs, content, 'utf8');

    return {
      applied: selected.map((p) => p.id),
      file,
      contentSha256: sha256(Buffer.from(content, 'utf8')),
    };
  });

  return result;
}
