import type { ReviewState } from './report.js';

export interface InboxHint {
  yourTurn: boolean;
  hint: string;
}

export interface DeriveInboxHintInput {
  state: ReviewState;
  staleReason?: string;
  prUrl?: string;
}

/** `https://github.com/owner/repo/pull/42` -> `PR #42 (https://…)`. Falls back to the bare URL, then to "the PR". */
function prLabel(prUrl?: string): string {
  if (!prUrl) return 'the PR';
  const match = prUrl.match(/\/pull\/(\d+)/);
  return match ? `PR #${match[1]} (${prUrl})` : prUrl;
}

export function deriveInboxHint({ state, staleReason, prUrl }: DeriveInboxHintInput): InboxHint {
  switch (state) {
    case 'awaiting_verdict':
      return { yourTurn: true, hint: 'your turn: read the report, approve or reject' };

    case 'stale':
      return { yourTurn: true, hint: 'your turn: send `rereview` to re-check the edited file' };

    case 'applying_patches':
      return { yourTurn: false, hint: 'in progress: applying patches' };

    case 'running':
      return { yourTurn: false, hint: 'in progress: fan-out running' };

    case 'verifying_deploy':
      return { yourTurn: false, hint: 'in progress: verifying production deploy' };

    case 'waiting_for_merge':
      return { yourTurn: true, hint: `your turn: merge ${prLabel(prUrl)}; Steward picks it up on its own` };

    case 'publishing':
      if (!staleReason) {
        return { yourTurn: false, hint: 'in progress: publishing' };
      }
      if (/CI is FAILING/.test(staleReason)) {
        return {
          yourTurn: true,
          hint: `your turn: ${prLabel(prUrl)} CI is failing — fix it, then \`approve\` again to resume`,
        };
      }
      return { yourTurn: true, hint: `your turn: merge ${prLabel(prUrl)}, then re-approve` };

    case 'approved':
    case 'published':
    case 'rejected':
    case 'audited':
    case 'failed':
      return { yourTurn: false, hint: 'closed' };

    default: {
      const exhaustive: never = state;
      return { yourTurn: false, hint: `unrecognised state: ${String(exhaustive)}` };
    }
  }
}
