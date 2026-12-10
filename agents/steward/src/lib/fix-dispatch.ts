export function dispatchWorkflowId(site: string): string {
  return `dispatch/${site}`;
}

export interface SlotRequest {
  workflowId: string;
  key: string;
  paths: string[];
  ticket: number;
  at: string;
}

export interface SlotEntry extends SlotRequest {
  grantedAt?: string;
  sharedWith?: string[];
}

export interface DispatchState {
  site: string;
  holders: SlotEntry[];
  waiters: SlotEntry[];
}

export interface SlotRelease {
  workflowId: string;
  ticket: number;
  reason: string;
}

export interface SlotGrant {
  ticket: number;
}

export interface SlotWiden {
  workflowId: string;
  ticket: number;
  paths: string[];
}

export interface WidenApplied {
  added: string[];
  shared: Array<{ workflowId: string; key: string; paths: string[] }>;
}

const LINE_SUFFIX = /(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/;

const PATH_SHAPE = /^[A-Za-z0-9_.[\]-]+(?:\/[A-Za-z0-9_.[\]-]+)+$/;

export function causePaths(cause: string | null | undefined): string[] {
  if (!cause) return [];
  const paths = new Set<string>();
  for (const match of cause.matchAll(/`([^`]+)`/g)) {
    const token = match[1].trim().replace(LINE_SUFFIX, '');
    if (!PATH_SHAPE.test(token)) continue;
    const segments = token.split('/');
    const first = segments[0];
    if (first.includes('.') && !first.startsWith('.')) continue;
    const last = segments[segments.length - 1];
    const hasExtension = /[^.]\.[A-Za-z0-9]+$/.test(last);
    if (!hasExtension && segments.length < 3) continue;
    paths.add(token);
  }
  return [...paths].sort();
}

function shares(a: string[], b: string[]): string | null {
  for (const path of a) if (b.includes(path)) return path;
  return null;
}

export function applyRequest(state: DispatchState, request: SlotRequest): { regrant: boolean } {
  const same = (e: SlotEntry) => e.workflowId === request.workflowId && e.ticket === request.ticket;
  if (state.holders.some(same)) return { regrant: true };
  if (state.waiters.some(same)) return { regrant: false };
  state.holders = state.holders.filter((e) => e.workflowId !== request.workflowId);
  state.waiters = state.waiters.filter((e) => e.workflowId !== request.workflowId);
  state.waiters.push({ ...request, paths: [...new Set(request.paths)].sort() });
  return { regrant: false };
}

export function applyRelease(state: DispatchState, release: Pick<SlotRelease, 'workflowId' | 'ticket'>): boolean {
  const named = (e: SlotEntry) => e.workflowId === release.workflowId && e.ticket === release.ticket;
  const before = state.holders.length + state.waiters.length;
  state.holders = state.holders.filter((e) => !named(e));
  state.waiters = state.waiters.filter((e) => !named(e));
  const dropped = state.holders.length + state.waiters.length !== before;
  if (dropped) forgetShared(state, [release.workflowId]);
  return dropped;
}

function forgetShared(state: DispatchState, gone: string[]): void {
  for (const holder of state.holders) {
    if (!holder.sharedWith) continue;
    const left = holder.sharedWith.filter((id) => !gone.includes(id));
    if (left.length > 0) holder.sharedWith = left;
    else delete holder.sharedWith;
  }
}

export function applyWiden(state: DispatchState, widen: SlotWiden): WidenApplied | null {
  const holder = state.holders.find((e) => e.workflowId === widen.workflowId && e.ticket === widen.ticket);
  if (!holder) return null;
  const added = [...new Set(widen.paths)].filter((path) => !holder.paths.includes(path)).sort();
  if (added.length === 0) return { added, shared: [] };
  holder.paths = [...holder.paths, ...added].sort();
  const shared: WidenApplied['shared'] = [];
  for (const other of state.holders) {
    if (other === holder) continue;
    const common = added.filter((path) => other.paths.includes(path));
    if (common.length === 0) continue;
    holder.sharedWith = [...new Set([...(holder.sharedWith ?? []), other.workflowId])].sort();
    other.sharedWith = [...new Set([...(other.sharedWith ?? []), holder.workflowId])].sort();
    shared.push({ workflowId: other.workflowId, key: other.key, paths: common });
  }
  return { added, shared };
}

export function dropEnded(state: DispatchState, running: Set<string>): string[] {
  const ended = [...state.holders, ...state.waiters].map((e) => e.workflowId).filter((id) => !running.has(id));
  state.holders = state.holders.filter((e) => running.has(e.workflowId));
  state.waiters = state.waiters.filter((e) => running.has(e.workflowId));
  forgetShared(state, ended);
  return [...new Set(ended)];
}

export function slotBlocker(state: DispatchState, workflowId: string): { key: string; path: string; held: boolean } | null {
  const index = state.waiters.findIndex((e) => e.workflowId === workflowId);
  if (index < 0) return null;
  const entry = state.waiters[index];
  for (const holder of state.holders) {
    const path = shares(entry.paths, holder.paths);
    if (path) return { key: holder.key, path, held: true };
  }
  for (const earlier of state.waiters.slice(0, index)) {
    const path = shares(entry.paths, earlier.paths);
    if (path) return { key: earlier.key, path, held: false };
  }
  return null;
}

export function planGrants(state: DispatchState, at: string): SlotEntry[] {
  const granted: SlotEntry[] = [];
  for (let i = 0; i < state.waiters.length; ) {
    const entry = state.waiters[i];
    if (slotBlocker(state, entry.workflowId)) {
      i++;
      continue;
    }
    state.waiters.splice(i, 1);
    const holder = { ...entry, grantedAt: at };
    state.holders.push(holder);
    granted.push(holder);
  }
  return granted;
}

export function waitingSlotLine(state: DispatchState | null, workflowId: string, paths: string[] | undefined): string {
  const named = paths && paths.length > 0 ? paths.join(', ') : 'no path';
  if (!state) return `waiting-slot: names ${named}; the dispatcher did not answer`;
  const blocker = slotBlocker(state, workflowId);
  if (blocker) {
    return `waiting-slot: ${blocker.path}, behind ${blocker.key} (${blocker.held ? 'in flight' : 'queued first'})`;
  }
  if (state.holders.some((e) => e.workflowId === workflowId)) return `waiting-slot: granted, the run is taking it (names ${named})`;
  return `waiting-slot: names ${named}; not in the dispatcher's queue yet`;
}
