import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  currentBranch,
  defaultBranch,
  git,
  headSha,
  inProgressOperation,
  pathState,
} from './git.js';
import { resolvePostPayload } from './post-payload.js';

export interface CleanupInput {
  repoDir: string;
  relPath: string;
  slug: string;
  reviewedSha256: string;
}

export type CleanupGuard = 'lossless' | 'branch' | 'fast-forward';

export interface CleanupRefusal {
  guard: CleanupGuard;
  why: string;
  commands: string[];
}

export type CleanupResult =
  | {
      ok: true;
      deleted: boolean;
      companionsDeleted: string[];
      companionsRestored: string[];
      pulled: boolean;
      base: string;
      from: string;
      to: string;
    }
  | { ok: false; refusal: CleanupRefusal };

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function refuse(guard: CleanupGuard, why: string, commands: string[]): CleanupResult {
  return { ok: false, refusal: { guard, why, commands } };
}

async function matchesUpstream(repoDir: string, base: string, posix: string): Promise<boolean> {
  try {
    const upstream = await git(repoDir, ['rev-parse', `origin/${base}:${posix}`]);
    const local = await git(repoDir, ['hash-object', '--', posix]);
    return upstream === local;
  } catch {
    return false;
  }
}

async function carriedUpstream(repoDir: string, base: string, posix: string): Promise<boolean> {
  try {
    await git(repoDir, ['cat-file', '-e', `origin/${base}:${posix}`]);
    return true;
  } catch {
    return false;
  }
}

async function dirtyPaths(repoDir: string): Promise<string[]> {
  const out = await git(repoDir, ['status', '--porcelain']);
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const rest = line.slice(line.indexOf(' ') + 1).trim();
      const arrow = rest.lastIndexOf(' -> ');
      return arrow === -1 ? rest : rest.slice(arrow + 4);
    })
    .map((p) => p.replace(/^"|"$/g, ''));
}

export async function cleanupPublishedTwin(input: CleanupInput): Promise<CleanupResult> {
  const { repoDir, relPath, slug } = input;
  const posix = relPath.split(path.sep).join('/');
  const abs = path.join(repoDir, relPath);

  const base = await defaultBranch(repoDir);
  if (!base) {
    return refuse(
      'branch',
      "This checkout has no `origin/HEAD`, so there is no way to tell which branch is the base. " +
        'Setting it is a one-off.',
      ['git remote set-head origin -a', `steward cleanup ${slug}`],
    );
  }

  try {
    await git(repoDir, ['fetch', 'origin', base]);
  } catch (err) {
    return refuse(
      'fast-forward',
      `Could not fetch origin/${base}: ${(err as Error).message.split('\n')[0]}`,
      ['git fetch origin', `steward cleanup ${slug}`],
    );
  }

  let twin: Buffer | null = null;
  try {
    twin = await fs.readFile(abs);
  } catch {
  }

  if (twin) {
    const state = await pathState(repoDir, posix);
    if (state === 'unknown') {
      return refuse('lossless', `Could not read git status for ${posix} in ${repoDir}.`, [
        `cd ${repoDir}`,
        `git status --porcelain -- ${posix}`,
      ]);
    }
    if (state === 'clean' && (await matchesUpstream(repoDir, base, posix))) {
      twin = null;
    } else if (state !== 'untracked') {
      return refuse(
        'lossless',
        `${posix} is tracked by git (${state === 'clean' ? 'committed' : 'staged or modified'}), ` +
          `not an untracked twin. Deleting a file git is holding a copy of is not lossless, ` +
          `so cleanup refuses it.`,
        [
          `git log --oneline origin/${base}..HEAD -- ${posix}`,
          `git pull --ff-only origin ${base}`,
          `# if the pull reports an add/add conflict, keep origin's published copy:`,
          `#   git checkout --theirs -- ${posix}`,
        ],
      );
    } else {
      const actual = sha256(twin);
      if (actual !== input.reviewedSha256) {
        return refuse(
          'lossless',
          `${posix} does not match the draft that was reviewed and published ` +
            `(reviewed ${input.reviewedSha256.slice(0, 12)}, on disk ${actual.slice(0, 12)}). ` +
            `It has changed since it was reviewed, so those edits exist nowhere else and ` +
            `deleting it would lose them.`,
          [
            `git show origin/${base}:${posix} > /tmp/published.md`,
            `git diff --no-index -- /tmp/published.md ${posix}`,
            `# then, once you are sure nothing in it is worth keeping:`,
            `rm ${posix}`,
            `git pull --ff-only origin ${base}`,
          ],
        );
      }

      try {
        await git(repoDir, ['cat-file', '-e', `origin/${base}:${posix}`]);
      } catch {
        return refuse(
          'lossless',
          `origin/${base} does not carry ${posix} yet, so the publish PR has not merged. ` +
            `The local file is currently the only copy of this draft; deleting it now would ` +
            `destroy it.`,
          [`# merge the publish PR on GitHub first, then:`, `steward cleanup ${slug}`],
        );
      }
    }
  }

  const companionsDeleted: string[] = [];
  const companionsRestored: string[] = [];
  const handled = new Set<string>([posix]);

  let companions: string[] = [];
  try {
    const payload = await resolvePostPayload(repoDir, relPath, { compareRef: 'HEAD' });
    companions = payload.files.filter((f) => f !== payload.post);
  } catch {
  }

  for (const companion of companions) {
    const state = await pathState(repoDir, companion);
    if (state === 'clean' || state === 'unknown') continue;

    if (!(await carriedUpstream(repoDir, base, companion))) continue;

    if (!(await matchesUpstream(repoDir, base, companion))) {
      return refuse(
        'lossless',
        `${companion} rides this post's publish commit, and the copy on disk does not match ` +
          `the one origin/${base} carries. It holds changes that exist nowhere else, so ` +
          `cleanup will not touch it.`,
        [
          `git diff origin/${base} -- ${companion}`,
          `# then commit, stash or discard it, and:`,
          `steward cleanup ${slug}`,
        ],
      );
    }

    handled.add(companion);
    if (state === 'untracked') {
      companionsDeleted.push(companion);
    } else {
      companionsRestored.push(companion);
    }
  }

  const branch = await currentBranch(repoDir);
  if (branch !== base) {
    return refuse(
      'branch',
      `The checkout is on \`${branch}\`, not \`${base}\`. Cleanup only ever touches the base ` +
        `branch, because switching branches under you is exactly the surprise it exists to avoid.`,
      [`git switch ${base}`, `steward cleanup ${slug}`],
    );
  }

  const operation = await inProgressOperation(repoDir);
  if (operation) {
    return refuse(
      'branch',
      `There is ${operation} in progress in this checkout. Finishing it is yours to do, and ` +
        `pulling underneath it would make the mess worse.`,
      ['git status', `# finish or abort it, then:`, `steward cleanup ${slug}`],
    );
  }

  const from = await headSha(repoDir);
  const target = await git(repoDir, ['rev-parse', `origin/${base}`]);

  let canFastForward = true;
  try {
    await git(repoDir, ['merge-base', '--is-ancestor', 'HEAD', `origin/${base}`]);
  } catch {
    canFastForward = false;
  }
  if (!canFastForward) {
    return refuse(
      'fast-forward',
      `HEAD is not an ancestor of origin/${base}, so the checkout has diverged and the pull ` +
        `cannot fast-forward. Reconciling divergent history is a decision, not a cleanup.`,
      [
        `git log --oneline origin/${base}..HEAD`,
        `git pull --rebase origin ${base}   # or merge, if you prefer`,
        `steward cleanup ${slug}`,
      ],
    );
  }

  const incoming = (await git(repoDir, ['diff', '--name-only', 'HEAD', `origin/${base}`]))
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const dirty = new Set((await dirtyPaths(repoDir)).filter((p) => !handled.has(p)));
  const collisions = incoming.filter((p) => dirty.has(p));
  if (collisions.length > 0) {
    return refuse(
      'fast-forward',
      `The incoming commits change ${collisions.join(', ')}, which you have uncommitted work in. ` +
        `The pull would refuse, and it would refuse after the twin had already been deleted.`,
      [
        `git status --porcelain`,
        `# commit or stash that work, then:`,
        `steward cleanup ${slug}`,
      ],
    );
  }

  const held = new Map<string, Buffer>();
  for (const companion of [...companionsDeleted, ...companionsRestored]) {
    held.set(companion, await fs.readFile(path.join(repoDir, companion)));
  }

  let deleted = false;
  if (twin) {
    await fs.rm(abs);
    deleted = true;
  }
  for (const companion of companionsDeleted) {
    await fs.rm(path.join(repoDir, companion));
  }
  for (const companion of companionsRestored) {
    await git(repoDir, ['checkout', 'HEAD', '--', companion]);
  }

  try {
    await git(repoDir, ['pull', '--ff-only', 'origin', base]);
  } catch (err) {
    if (twin) await fs.writeFile(abs, twin);
    for (const [companion, bytes] of held) {
      await fs.mkdir(path.dirname(path.join(repoDir, companion)), { recursive: true });
      await fs.writeFile(path.join(repoDir, companion), bytes);
    }
    return refuse(
      'fast-forward',
      `The fast-forward pull failed after every guard passed: ` +
        `${(err as Error).message.split('\n').slice(0, 3).join(' ')}. ` +
        `Nothing was changed; the local files have been restored.`,
      [`git pull --ff-only origin ${base}`],
    );
  }

  return {
    ok: true,
    deleted,
    companionsDeleted,
    companionsRestored,
    pulled: target !== from,
    base,
    from,
    to: await headSha(repoDir),
  };
}
