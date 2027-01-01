import { z } from 'zod';
import type { SitePlan } from './tools.js';

export const Caps = z.object({
  turns: z.number().int().positive(),
  toolCallsPerTurn: z.number().int().positive(),
  deepAudits: z.number().int().nonnegative(),
  // platform: a session recorded before this cap existed has no value for it, and must replay as it ran, with no cap.
  fastAudits: z.number().int().nonnegative().optional(),
  tokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  idleSeconds: z.number().int().positive(),
  lifetimeSeconds: z.number().int().positive(),
  // platform: the last reply is only on the stream and a closed agent's stream cannot be read, so the grace period is what lets the caller read it.
  closeGraceSeconds: z.number().int().nonnegative(),
});
export type Caps = z.infer<typeof Caps>;

export const DEFAULT_CAPS: Required<Caps> = {
  turns: 12,
  toolCallsPerTurn: 5,
  deepAudits: 1,
  fastAudits: 10,
  tokens: 150_000,
  maxOutputTokens: 16_000,
  idleSeconds: 30 * 60,
  lifetimeSeconds: 2 * 60 * 60,
  closeGraceSeconds: 60,
};

export const END_REASONS = ['cap:turns', 'cap:tool_calls', 'cap:tokens', 'cap:lifetime', 'model:unavailable'] as const;
export type EndReason = (typeof END_REASONS)[number];

export interface Reply {
  turn: number;
  text: string;
  plans?: SitePlan[];
}

export interface Session {
  caps: Caps;
  turns: number;
  toolCallsThisTurn: number;
  deepAudits: number;
  fastAudits: number;
  totalTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  unmeteredTokens: number;
  ended: { reason: EndReason; turn: number } | null;
  lastReply: Reply | null;
  replies: Reply[];
}

export function newSession(caps: Caps): Session {
  return {
    caps,
    turns: 0,
    toolCallsThisTurn: 0,
    deepAudits: 0,
    fastAudits: 0,
    totalTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    unmeteredTokens: 0,
    ended: null,
    lastReply: null,
    replies: [],
  };
}

export function withReply(s: Session, text: string, plans: SitePlan[] = []): Session {
  const entry: Reply = { turn: s.turns, text, ...(plans.length > 0 ? { plans } : {}) };
  const earlier = s.replies.filter((r) => r.turn !== entry.turn);
  return { ...s, lastReply: entry, replies: [...earlier, entry].slice(-s.caps.turns) };
}

export function tokensUsed(s: Session): number {
  return s.totalTokens;
}

export function tokensLeft(s: Session): number {
  return Math.max(1, s.caps.tokens - tokensUsed(s));
}

export function modelCallsPerTurn(caps: Caps): number {
  return caps.toolCallsPerTurn + 1;
}

export function capReached(s: Session, stopReason: string | undefined): EndReason | null {
  if (stopReason === 'limitTurns' || s.toolCallsThisTurn > s.caps.toolCallsPerTurn) return 'cap:tool_calls';
  if (stopReason === 'limitTotalTokens' || tokensUsed(s) >= s.caps.tokens) return 'cap:tokens';
  if (s.turns >= s.caps.turns) return 'cap:turns';
  return null;
}

export function capsFromEnv(env: Record<string, string | undefined>): Caps {
  const pick = (name: string, fallback: number): number => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
    return n;
  };
  return Caps.parse({
    turns: pick('CONSULTANT_CAP_TURNS', DEFAULT_CAPS.turns),
    toolCallsPerTurn: pick('CONSULTANT_CAP_TOOL_CALLS', DEFAULT_CAPS.toolCallsPerTurn),
    deepAudits: pick('CONSULTANT_CAP_DEEP_AUDITS', DEFAULT_CAPS.deepAudits),
    fastAudits: pick('CONSULTANT_CAP_FAST_AUDITS', DEFAULT_CAPS.fastAudits),
    tokens: pick('CONSULTANT_CAP_TOKENS', DEFAULT_CAPS.tokens),
    maxOutputTokens: pick('CONSULTANT_CAP_OUTPUT_TOKENS', DEFAULT_CAPS.maxOutputTokens),
    // platform: the harness reads the idle close from the agent definition before any activity runs, so idleSeconds cannot come from the environment.
    idleSeconds: DEFAULT_CAPS.idleSeconds,
    lifetimeSeconds: pick('CONSULTANT_CAP_LIFETIME_SECONDS', DEFAULT_CAPS.lifetimeSeconds),
    closeGraceSeconds: DEFAULT_CAPS.closeGraceSeconds,
  });
}
