/**
 * An in-memory stand-in for the slice of the GitHub REST API that
 * `lib/github-contents.ts` uses.
 *
 * It exists because the Scorecard's persistence moved off the filesystem on
 * 2026-08-14. `archiveScorecardRun`'s guarantees — append-only, suffix on
 * collision, `latest.json` mirrors the newest record — were previously tested
 * against a temp directory, and that whole file would otherwise have had to be
 * deleted along with the `writeFile` it exercised. The guarantees did not
 * change when the storage did, and one of them (append-only) is there because
 * it was once broken in a way that destroyed the only copy of a run's per-page
 * detail. Losing the tests with the implementation would have been the
 * expensive kind of tidy.
 *
 * **It models the one API behaviour those guarantees now rest on**: a Contents
 * `PUT` with no `sha` is a create, and it fails with 422 if the path already
 * exists. That is what replaced the filesystem's `flag: 'wx'`, and a fake that
 * let a create silently overwrite would pass a test suite while the real thing
 * lost data.
 *
 * Deliberately not a general GitHub simulator. It answers exactly the routes
 * this codebase calls and throws loudly on anything else, so a new call site
 * shows up as an explicit failure here rather than as an undefined field three
 * frames away.
 */

import { FAKE_APP_SLUG, FAKE_INSTALLATION_TOKEN, installFakeAppCredentials } from './fake-github-app.js';

export interface FakeRepoFile {
  text: string;
  sha: string;
}

export interface FakeGitHub {
  /** `branch → (path → file)`. Inspect it directly in assertions. */
  branches: Map<string, Map<string, FakeRepoFile>>;
  /** Every PR opened, in order. */
  pulls: Array<{
    number: number;
    head: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
    /** The head commit. Defaults to `head-<number>`. */
    sha?: string;
    /** Defaults to open. */
    state?: 'open' | 'closed';
    /** Comments on the PR, oldest first. */
    comments?: string[];
    /**
     * The PR's timeline as `GET /issues/{n}/timeline` lists it, oldest first.
     * The draft mutations append `convert_to_draft` and `ready_for_review` by
     * the app's bot; a test pushes a person's event itself.
     */
    timeline?: Array<{ event: string; actor: { login: string } | null }>;
    /**
     * The files the PR changes, as `GET /pulls/{n}/files` lists them. Defaults to
     * none. A bare name lists with no `status`; an object carries one.
     */
    files?: Array<string | { filename: string; status: string }>;
    /** `owner/name` of the head repository. Defaults to the site repository. */
    headRepo?: string;
    /** Set once merged, by the fake's merge route or by a test. */
    merged?: boolean;
    mergeSha?: string;
    /** When set, the merge route refuses with this status and message. */
    refuseMerge?: { status: number; message: string };
    /**
     * Set on a PR opened through `POST /pulls` from a branch the fake made. With
     * no `sha` and no `files`, its head is its branch's head, its files are the
     * branch's changes since it was cut, and a merge applies them to the base.
     */
    followsBranch?: boolean;
  }>;
  /** Check runs per commit, as `GET /commits/{sha}/check-runs` lists them. */
  checkRuns: Map<string, Array<{ name: string; status: string; conclusion: string | null }>>;
  /** Every merge request, in order. */
  merges: Array<{ number: number; body: Record<string, unknown> }>;
  /**
   * Every deployment GitHub lists, newest first as the API lists them. Push one
   * to script a preview: `statuses` newest first, `environment_url` on the
   * status that carries the URL.
   */
  deployments: Array<{
    id: number;
    sha: string;
    environment: string;
    statuses: Array<{ state: string; environment_url?: string }>;
  }>;
  /** Every issue opened, in order, numbered from 101. */
  issues: Array<{
    number: number;
    title: string;
    body: string;
    state: 'open' | 'closed';
    stateReason: string | null;
    comments: string[];
    /** Who opened it. Absent reads as Steward's App, which opens every issue the fake creates. */
    creator?: string;
  }>;
  /** Every ref update, in order. `force` is what the request asked for. */
  refUpdates: Array<{ branch: string; sha: string; force: boolean }>;
  /**
   * GitHub's lag after a Git Data write: the next `unseen` fast-forwards to a
   * commit the fake holds answer 422 "Object does not exist", as the real API
   * did on 2026-12-05.
   */
  refLag: { unseen: number };
  /** Commit messages per branch, oldest first, one per commit that landed. */
  history(branch: string): string[];
  /** Simulates another writer: one commit on `branch` that sets `path`. */
  push(branch: string, path: string, text: string, message?: string): void;
  /** Every request, as `METHOD /path`, for asserting call shape and count. */
  calls: string[];
  /** Scripts the GraphQL folder query: refuse it with a message, or truncate these paths' text. */
  tree: { refuse?: string; truncated: Set<string> };
  /** The `owner/name` each request in `calls` addressed, index for index. */
  repos: string[];
  file(branch: string, path: string): FakeRepoFile | undefined;
  json(branch: string, path: string): any;
  restore(): void;
}

const MASTER = 'master';

/**
 * Content-addressed rather than a counter, because `readRepoFile` hands the sha
 * straight back to `writeRepoFile` as an optimistic-concurrency token and a
 * fake whose shas were sequential would pass a test that a real mismatched sha
 * would fail.
 */
function shaOf(text: string): string {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0;
  return `sha-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export interface FakeGitHubOptions {
  /** Files present on the default branch before anything runs. */
  seed?: Record<string, string>;
  /** The seeded branch's name. `master` (the site repository) unless given; the findings store uses `main`. */
  defaultBranch?: string;
}

/**
 * Installs the fake over `globalThis.fetch` and returns a handle. Call
 * `restore()` in an `after` hook.
 *
 * Sets the GitHub App variables too (`helpers/fake-github-app.ts`): the token
 * provider throws a non-retryable `AuthError` without them, which would fail
 * every test here for a reason unrelated to what they assert. The fake serves the
 * app routes, which are not recorded in `calls`, and answers 401 to a repository
 * call that lacks the installation token.
 */
export function installFakeGitHub(options: FakeGitHubOptions = {}): FakeGitHub {
  const DEFAULT_BRANCH = options.defaultBranch ?? MASTER;
  const realFetch = globalThis.fetch;
  const appAuth = installFakeAppCredentials();

  const branches = new Map<string, Map<string, FakeRepoFile>>();
  const base = new Map<string, FakeRepoFile>();
  for (const [path, text] of Object.entries(options.seed ?? {})) {
    base.set(path, { text, sha: shaOf(text) });
  }
  branches.set(DEFAULT_BRANCH, base);

  const pulls: FakeGitHub['pulls'] = [];
  const checkRuns: FakeGitHub['checkRuns'] = new Map();
  const merges: FakeGitHub['merges'] = [];
  const deployments: FakeGitHub['deployments'] = [];
  const issues: FakeGitHub['issues'] = [];
  const calls: string[] = [];
  const repos: string[] = [];
  const tree: FakeGitHub['tree'] = { truncated: new Set() };
  const refUpdates: FakeGitHub['refUpdates'] = [];
  const refLag: FakeGitHub['refLag'] = { unseen: 0 };

  // Git Data model: a head per branch, and a snapshot of the tree behind every
  // commit sha, so a ref update can be checked for being a fast forward.
  let seq = 0;
  const heads = new Map<string, string>();
  const snapshots = new Map<string, { files: Map<string, FakeRepoFile>; parent?: string; message: string }>();
  const trees = new Map<string, Map<string, FakeRepoFile>>();
  const blobs = new Map<string, string>();
  const history = new Map<string, string[]>();
  // The tree each branch was cut from, so a PR that follows its branch lists its own diff.
  const cutFrom = new Map<string, Map<string, FakeRepoFile>>();
  const headOf = (pull: FakeGitHub['pulls'][number]): string =>
    pull.sha ?? (pull.followsBranch ? heads.get(pull.head) ?? `head-${pull.number}` : `head-${pull.number}`);
  function branchDiff(branch: string): Array<{ filename: string; status: string }> {
    const from = cutFrom.get(branch) ?? new Map<string, FakeRepoFile>();
    const now = branches.get(branch) ?? new Map<string, FakeRepoFile>();
    const out: Array<{ filename: string; status: string }> = [];
    for (const [path, file] of now) {
      const was = from.get(path);
      if (!was) out.push({ filename: path, status: 'added' });
      else if (was.text !== file.text) out.push({ filename: path, status: 'modified' });
    }
    for (const path of from.keys()) if (!now.has(path)) out.push({ filename: path, status: 'removed' });
    return out;
  }
  function advance(branch: string, message: string): string {
    const sha = `commit-${++seq}`;
    snapshots.set(sha, { files: new Map(branches.get(branch)), parent: heads.get(branch), message });
    heads.set(branch, sha);
    history.set(branch, [...(history.get(branch) ?? []), message]);
    return sha;
  }
  advance(DEFAULT_BRANCH, 'seed');

  globalThis.fetch = (async (input: any, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.host !== 'api.github.com') {
      throw new Error(`fake GitHub received a request to ${url.host}; only api.github.com is modelled`);
    }
    const served = appAuth.handle(url, init);
    if (served) return served;
    if (((init?.headers ?? {}) as Record<string, string>).Authorization !== `Bearer ${FAKE_INSTALLATION_TOKEN}`) {
      return response(401, { message: 'Bad credentials' });
    }
    const method = (init?.method ?? 'GET').toUpperCase();
    // The repo prefix is constant for every call this codebase makes.
    const route = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '');
    calls.push(`${method} ${route}`);
    repos.push(/^\/repos\/([^/]+\/[^/]+)/.exec(url.pathname)?.[1] ?? '');
    const body = init?.body ? JSON.parse(String(init.body)) : {};

    // GET /repos/{owner}/{repo}
    if (method === 'GET' && route === '') {
      return response(200, { default_branch: DEFAULT_BRANCH });
    }

    // GET /git/ref/heads/{branch}
    const refMatch = /^\/git\/ref\/heads\/(.+)$/.exec(route);
    if (method === 'GET' && refMatch) {
      const branch = decodeURIComponent(refMatch[1]);
      if (!branches.has(branch)) return response(404, { message: 'Not Found' });
      return response(200, { object: { sha: heads.get(branch) } });
    }

    // POST /git/refs — create a branch. 422 when it exists, which is the signal
    // `resetBranch` and `ensureBranch` both branch on.
    if (method === 'POST' && route === '/git/refs') {
      const branch = String(body.ref).replace('refs/heads/', '');
      if (branches.has(branch)) {
        return response(422, { message: 'Reference already exists' });
      }
      // Branching copies the tree, so a write to the branch cannot mutate base.
      branches.set(branch, new Map(branches.get(DEFAULT_BRANCH)));
      heads.set(branch, heads.get(DEFAULT_BRANCH)!);
      cutFrom.set(branch, new Map(branches.get(DEFAULT_BRANCH)));
      return response(201, { ref: body.ref });
    }

    // PATCH /git/refs/heads/{branch}. `force: true` is the reset back to base.
    // Without it, GitHub accepts only a descendant of the current head.
    const patchRef = /^\/git\/refs\/heads\/(.+)$/.exec(route);
    if (method === 'PATCH' && patchRef) {
      const branch = decodeURIComponent(patchRef[1]);
      refUpdates.push({ branch, sha: String(body.sha), force: body.force === true });
      if (body.force === true) {
        branches.set(branch, new Map(branches.get(DEFAULT_BRANCH)));
        heads.set(branch, heads.get(DEFAULT_BRANCH)!);
        cutFrom.set(branch, new Map(branches.get(DEFAULT_BRANCH)));
        return response(200, { ref: `refs/heads/${branch}` });
      }
      const target = snapshots.get(String(body.sha));
      if (!target || !branches.has(branch)) return response(422, { message: 'Object does not exist' });
      if (refLag.unseen > 0) {
        refLag.unseen--;
        return response(422, { message: 'Object does not exist' });
      }
      if (target.parent !== heads.get(branch)) {
        return response(422, { message: 'Update is not a fast forward' });
      }
      branches.set(branch, new Map(target.files));
      heads.set(branch, String(body.sha));
      history.set(branch, [...(history.get(branch) ?? []), target.message]);
      return response(200, { ref: `refs/heads/${branch}`, object: { sha: body.sha } });
    }

    // The Git Data path the archive commits through: blob, commit read, tree, commit.
    if (method === 'POST' && route === '/git/blobs') {
      const sha = `blob-${++seq}`;
      blobs.set(sha, Buffer.from(String(body.content), 'base64').toString('utf8'));
      return response(201, { sha });
    }
    const getCommit = /^\/git\/commits\/(.+)$/.exec(route);
    if (method === 'GET' && getCommit) {
      const snap = snapshots.get(getCommit[1]);
      if (!snap) return response(404, { message: 'Not Found' });
      const treeSha = `tree-${getCommit[1]}`;
      trees.set(treeSha, snap.files);
      return response(200, { sha: getCommit[1], tree: { sha: treeSha } });
    }
    // GET /commits/{sha}: the files the commit changes against its parent.
    const commitRoute = /^\/commits\/([^/]+)$/.exec(route);
    if (method === 'GET' && commitRoute) {
      const snap = snapshots.get(commitRoute[1]);
      if (!snap) return response(404, { message: 'Not Found' });
      const was = (snap.parent ? snapshots.get(snap.parent)?.files : undefined) ?? new Map<string, FakeRepoFile>();
      const files: Array<{ filename: string; status: string }> = [];
      for (const [path, file] of snap.files) {
        const before = was.get(path);
        if (!before) files.push({ filename: path, status: 'added' });
        else if (before.text !== file.text) files.push({ filename: path, status: 'modified' });
      }
      return response(200, { sha: commitRoute[1], files });
    }
    if (method === 'POST' && route === '/git/trees') {
      const files = new Map(trees.get(String(body.base_tree)));
      for (const entry of body.tree as Array<{ path: string; sha: string }>) {
        const text = blobs.get(entry.sha);
        if (text === undefined) return response(422, { message: 'blob does not exist' });
        files.set(entry.path, { text, sha: shaOf(text) });
      }
      const sha = `tree-${++seq}`;
      trees.set(sha, files);
      return response(201, { sha });
    }
    if (method === 'POST' && route === '/git/commits') {
      const files = trees.get(String(body.tree));
      if (!files) return response(422, { message: 'tree does not exist' });
      const sha = `commit-${++seq}`;
      snapshots.set(sha, { files, parent: String(body.parents?.[0]), message: String(body.message) });
      return response(201, { sha });
    }

    // GET /contents/{path}?ref=
    const contents = /^\/contents\/(.+)$/.exec(route);
    if (method === 'GET' && contents) {
      const path = decodeURIComponent(contents[1]);
      const ref = url.searchParams.get('ref') ?? DEFAULT_BRANCH;
      const tree = branches.get(ref);
      const file = tree?.get(path);
      if (!file) {
        // A directory is any path some file sits under; the API answers with
        // its immediate children, folders included.
        const children = new Map<string, 'file' | 'dir'>();
        for (const filePath of tree?.keys() ?? []) {
          if (!filePath.startsWith(`${path}/`)) continue;
          const [name, ...rest] = filePath.slice(path.length + 1).split('/');
          children.set(name, rest.length > 0 ? 'dir' : 'file');
        }
        if (children.size === 0) return response(404, { message: 'Not Found' });
        return response(
          200,
          [...children].map(([name, type]) => ({ name, path: `${path}/${name}`, type })),
        );
      }
      return response(200, {
        path,
        sha: file.sha,
        encoding: 'base64',
        content: Buffer.from(file.text, 'utf8').toString('base64'),
        download_url: `https://raw.example.invalid/${path}`,
      });
    }

    // PUT /contents/{path} — the write. This is the behaviour the archive's
    // append-only guarantee now rests on, so it is modelled exactly:
    //   no `sha`  → create, 422 if the path exists
    //   with `sha`→ update, 409 if it does not match what is there
    if (method === 'PUT' && contents) {
      const path = decodeURIComponent(contents[1]);
      const branch = String(body.branch);
      const tree = branches.get(branch);
      if (!tree) return response(404, { message: `branch ${branch} does not exist` });
      const existing = tree.get(path);
      if (!body.sha && existing) {
        return response(422, {
          message: `Invalid request. "sha" wasn't supplied for an existing file.`,
        });
      }
      if (body.sha && existing && existing.sha !== body.sha) {
        return response(409, { message: 'does not match' });
      }
      const text = Buffer.from(String(body.content), 'base64').toString('utf8');
      tree.set(path, { text, sha: shaOf(text) });
      const commitSha = advance(branch, String(body.message));
      return response(200, { commit: { sha: commitSha }, content: { sha: shaOf(text) } });
    }

    // GET /pulls?head=, or with no head every PR: the fix-PR wait's list.
    if (method === 'GET' && route === '/pulls') {
      const head = url.searchParams.get('head');
      if (head === null) {
        return response(200, pulls.map((p) => ({ number: p.number, html_url: prUrl(p.number), head: { ref: p.head } })));
      }
      const branch = head.split(':')[1] ?? '';
      const open = pulls.filter((p) => p.head === branch);
      return response(200, open.map((p) => ({ number: p.number, html_url: prUrl(p.number) })));
    }

    // GET /issues?state=open: open issues, and every PR as GitHub lists them,
    // with `pull_request` set. `state=all` adds the closed issues. One page.
    if (method === 'GET' && route === '/issues') {
      if (Number(url.searchParams.get('page') ?? '1') > 1) return response(200, []);
      const everyState = url.searchParams.get('state') === 'all';
      // `creator` filters by who opened it, as GitHub does; the fake's pull requests are the App's.
      const creator = url.searchParams.get('creator');
      const bot = `${FAKE_APP_SLUG}[bot]`;
      return response(200, [
        ...pulls.filter(() => creator === null || creator === bot).map((p) => ({ number: p.number, html_url: prUrl(p.number), body: p.body, pull_request: {} })),
        ...issues
          .filter((i) => everyState || i.state === 'open')
          .filter((i) => creator === null || (i.creator ?? bot) === creator)
          .map((i) => ({ number: i.number, html_url: issueUrl(i.number), body: i.body })),
      ]);
    }

    if (method === 'POST' && route === '/issues') {
      const number = 100 + issues.length + 1;
      issues.push({ number, title: String(body.title), body: String(body.body), state: 'open', stateReason: null, comments: [] });
      return response(201, { number, html_url: issueUrl(number) });
    }

    // GET and POST /issues/{n}/comments on a pull request: GitHub files a PR's
    // conversation comments under its issue number.
    const prComments = /^\/issues\/(\d+)\/comments$/.exec(route);
    const commentedPull = prComments ? pulls.find((p) => p.number === Number(prComments[1])) : undefined;
    if (commentedPull && !issues.some((i) => i.number === commentedPull.number)) {
      commentedPull.comments ??= [];
      // A comment's id is its PR number times 1000 plus its index, so the edit route finds it.
      if (method === 'GET') {
        return response(200, commentedPull.comments.map((text, i) => ({ id: commentedPull.number * 1000 + i, body: text })));
      }
      if (method === 'POST') {
        commentedPull.comments.push(String(body.body));
        return response(201, {});
      }
    }

    // PATCH /issues/comments/{id}: an edit of a PR comment the GET above numbered.
    const editComment = /^\/issues\/comments\/(\d+)$/.exec(route);
    if (method === 'PATCH' && editComment) {
      const id = Number(editComment[1]);
      const pull = pulls.find((p) => p.number === Math.floor(id / 1000));
      const index = id % 1000;
      if (!pull?.comments || index >= pull.comments.length) return response(404, { message: 'Not Found' });
      pull.comments[index] = String(body.body);
      return response(200, { id, body: pull.comments[index] });
    }

    // GET /issues/{n}/timeline on a pull request, one page.
    const timelineRoute = /^\/issues\/(\d+)\/timeline$/.exec(route);
    if (method === 'GET' && timelineRoute) {
      const pull = pulls.find((p) => p.number === Number(timelineRoute[1]));
      if (!pull) return response(404, { message: 'Not Found' });
      const page = Number(url.searchParams.get('page') ?? '1');
      const perPage = Number(url.searchParams.get('per_page') ?? '30');
      return response(200, (pull.timeline ?? []).slice((page - 1) * perPage, page * perPage));
    }

    // GET /deployments?sha=&environment=, and a deployment's statuses.
    if (method === 'GET' && route === '/deployments') {
      const sha = url.searchParams.get('sha');
      const environment = url.searchParams.get('environment');
      const list = deployments.filter((d) => (!sha || d.sha === sha) && (!environment || d.environment === environment));
      return response(200, list.map((d) => ({ id: d.id, sha: d.sha, environment: d.environment })));
    }
    const statusRoute = /^\/deployments\/(\d+)\/statuses$/.exec(route);
    if (method === 'GET' && statusRoute) {
      const deployment = deployments.find((d) => d.id === Number(statusRoute[1]));
      if (!deployment) return response(404, { message: 'Not Found' });
      return response(200, deployment.statuses);
    }

    const issueRoute = /^\/issues\/(\d+)(\/comments)?$/.exec(route);
    if (issueRoute) {
      const issue = issues.find((i) => i.number === Number(issueRoute[1]));
      if (!issue) return response(404, { message: 'Not Found' });
      if (method === 'GET' && !issueRoute[2]) {
        return response(200, {
          number: issue.number,
          state: issue.state,
          body: issue.body,
          user: { login: issue.creator ?? `${FAKE_APP_SLUG}[bot]` },
        });
      }
      if (method === 'GET' && issueRoute[2]) {
        return response(200, issue.comments.map((text, i) => ({ id: issue.number * 1000 + i, body: text })));
      }
      if (method === 'POST' && issueRoute[2]) {
        issue.comments.push(String(body.body));
        return response(201, {});
      }
      if (method === 'PATCH' && !issueRoute[2]) {
        issue.state = body.state === 'closed' ? 'closed' : issue.state;
        issue.stateReason = body.state_reason ?? null;
        return response(200, { number: issue.number, state: issue.state });
      }
    }

    if (method === 'POST' && route === '/pulls') {
      const number = pulls.length + 1;
      pulls.push({
        number,
        head: String(body.head),
        base: String(body.base),
        title: String(body.title),
        body: String(body.body),
        draft: body.draft === true,
        ...(cutFrom.has(String(body.head)) ? { followsBranch: true } : {}),
      });
      return response(201, { number, html_url: prUrl(number) });
    }

    const patchPull = /^\/pulls\/(\d+)$/.exec(route);
    if (method === 'PATCH' && patchPull) {
      const number = Number(patchPull[1]);
      const pull = pulls.find((p) => p.number === number);
      if (pull) {
        pull.title = String(body.title);
        pull.body = String(body.body);
      }
      return response(200, { number, html_url: prUrl(number) });
    }

    // GET /commits/{sha}/check-runs
    const checkRunsRoute = /^\/commits\/([^/]+)\/check-runs$/.exec(route);
    if (method === 'GET' && checkRunsRoute) {
      // `check_name` filters by the run's name, as GitHub does.
      const name = url.searchParams.get('check_name');
      const runs = checkRuns.get(decodeURIComponent(checkRunsRoute[1])) ?? [];
      return response(200, { check_runs: name === null ? runs : runs.filter((run) => run.name === name) });
    }

    // GET /pulls/{n}/files
    const filesRoute = /^\/pulls\/(\d+)\/files$/.exec(route);
    if (method === 'GET' && filesRoute) {
      const pull = pulls.find((p) => p.number === Number(filesRoute[1]));
      if (!pull) return response(404, { message: 'Not Found' });
      if (!pull.files && pull.followsBranch && pull.sha === undefined) return response(200, branchDiff(pull.head));
      return response(200, (pull.files ?? []).map((f) => (typeof f === 'string' ? { filename: f } : f)));
    }

    // PUT /pulls/{n}/merge. Models the head-sha guard and a scripted refusal.
    const mergeRoute = /^\/pulls\/(\d+)\/merge$/.exec(route);
    if (method === 'PUT' && mergeRoute) {
      const number = Number(mergeRoute[1]);
      merges.push({ number, body });
      const pull = pulls.find((p) => p.number === number);
      if (!pull) return response(404, { message: 'Not Found' });
      if (pull.refuseMerge) return response(pull.refuseMerge.status, { message: pull.refuseMerge.message });
      if (body.sha && body.sha !== headOf(pull)) {
        return response(409, { message: 'Head branch was modified. Review and try the merge again.' });
      }
      if (pull.followsBranch && pull.sha === undefined && !pull.files) {
        // The branch's own changes land on the base, so two merges of different files both stand.
        const tree = branches.get(pull.base)!;
        for (const change of branchDiff(pull.head)) {
          if (change.status === 'removed') tree.delete(change.filename);
          else tree.set(change.filename, branches.get(pull.head)!.get(change.filename)!);
        }
        advance(pull.base, `Merge pull request #${number}`);
      }
      pull.merged = true;
      pull.state = 'closed';
      pull.mergeSha = `merge-${number}`;
      return response(200, { sha: pull.mergeSha, merged: true });
    }

    // GET /pulls/{n}: what the draft flip reads first.
    if (method === 'GET' && patchPull) {
      const number = Number(patchPull[1]);
      const pull = pulls.find((p) => p.number === number);
      if (!pull) return response(404, { message: 'Not Found' });
      return response(200, {
        number,
        html_url: prUrl(number),
        title: pull.title,
        body: pull.body,
        created_at: '2026-11-27T17:00:00Z',
        merged_at: pull.merged === true ? '2026-11-27T20:00:00Z' : null,
        draft: pull.draft,
        state: pull.state ?? 'open',
        merged: pull.merged === true,
        merge_commit_sha: pull.mergeSha ?? null,
        head: {
          ref: pull.head,
          sha: headOf(pull),
          repo: { full_name: pull.headRepo ?? 'mattpyle/mattpyle.com-website' },
        },
        base: { ref: pull.base },
        node_id: `PR_${number}`,
      });
    }

    // POST /graphql, the folder query: one branch folder's entries, each file
    // with its text. `tree` scripts a refusal or a truncated blob.
    if (method === 'POST' && url.pathname === '/graphql' && String(body.query).includes('... on Tree')) {
      if (tree.refuse) return response(200, { errors: [{ message: tree.refuse }] });
      const expression = String(body.variables?.expression);
      const colon = expression.indexOf(':');
      const dir = `${expression.slice(colon + 1)}/`;
      const files = branches.get(expression.slice(0, colon));
      const entries = new Map<string, unknown>();
      for (const [filePath, file] of files ?? []) {
        if (!filePath.startsWith(dir)) continue;
        const [name, ...rest] = filePath.slice(dir.length).split('/');
        const truncated = tree.truncated.has(filePath);
        const text = truncated ? file.text.slice(0, 10) : file.text;
        entries.set(name, { name, object: rest.length > 0 ? {} : { text, isTruncated: truncated } });
      }
      const object = entries.size > 0 ? { entries: [...entries.values()] } : null;
      return response(200, { data: { repository: { object } } });
    }

    // POST /graphql: the two draft mutations this codebase sends, each recorded
    // on the timeline as the app's bot.
    if (method === 'POST' && url.pathname === '/graphql') {
      const pull = pulls.find((p) => `PR_${p.number}` === body.variables?.id);
      const query = String(body.query);
      const bot = { login: `${FAKE_APP_SLUG}[bot]` };
      if (pull && query.includes('convertPullRequestToDraft')) {
        pull.draft = true;
        (pull.timeline ??= []).push({ event: 'convert_to_draft', actor: bot });
        return response(200, { data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } });
      }
      if (pull && query.includes('markPullRequestReadyForReview')) {
        pull.draft = false;
        (pull.timeline ??= []).push({ event: 'ready_for_review', actor: bot });
        return response(200, { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
      }
      return response(200, { errors: [{ message: 'not modelled' }] });
    }

    throw new Error(`fake GitHub has no route for ${method} ${route} — add it deliberately`);
  }) as typeof fetch;

  return {
    branches,
    pulls,
    tree,
    checkRuns,
    merges,
    deployments,
    issues,
    calls,
    repos,
    refUpdates,
    refLag,
    history: (branch) => history.get(branch) ?? [],
    push(branch, path, text, message = `external push to ${path}`) {
      branches.get(branch)!.set(path, { text, sha: shaOf(text) });
      advance(branch, message);
    },
    file: (branch, path) => branches.get(branch)?.get(path),
    json(branch, path) {
      const file = branches.get(branch)?.get(path);
      if (!file) throw new Error(`${path} is not on ${branch}`);
      return JSON.parse(file.text);
    },
    restore() {
      globalThis.fetch = realFetch;
      appAuth.restore();
    },
  };
}

function prUrl(number: number): string {
  return `https://github.com/mattpyle/mattpyle.com-website/pull/${number}`;
}

function issueUrl(number: number): string {
  return `https://github.com/mattpyle/mattpyle.com-website/issues/${number}`;
}
