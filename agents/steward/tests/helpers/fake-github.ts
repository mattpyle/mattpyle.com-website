import { FAKE_APP_SLUG, FAKE_INSTALLATION_TOKEN, installFakeAppCredentials } from './fake-github-app.js';

export interface FakeRepoFile {
  text: string;
  sha: string;
}

export interface FakeGitHub {
  branches: Map<string, Map<string, FakeRepoFile>>;
  pulls: Array<{
    number: number;
    head: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
    sha?: string;
    state?: 'open' | 'closed';
    comments?: string[];
    timeline?: Array<{ event: string; actor: { login: string } | null }>;
    files?: Array<string | { filename: string; status: string }>;
    headRepo?: string;
    merged?: boolean;
    mergeSha?: string;
    refuseMerge?: { status: number; message: string };
    followsBranch?: boolean;
  }>;
  checkRuns: Map<string, Array<{ name: string; status: string; conclusion: string | null }>>;
  vercelStatus: Map<string, { state: string; description: string } | 'refused'>;
  merges: Array<{ number: number; body: Record<string, unknown> }>;
  deployments: Array<{
    id: number;
    sha: string;
    environment: string;
    statuses: Array<{ state: string; environment_url?: string }>;
  }>;
  issues: Array<{
    number: number;
    title: string;
    body: string;
    state: 'open' | 'closed';
    stateReason: string | null;
    comments: string[];
    creator?: string;
  }>;
  refUpdates: Array<{ branch: string; sha: string; force: boolean }>;
  refLag: { unseen: number };
  history(branch: string): string[];
  push(branch: string, path: string, text: string, message?: string): void;
  calls: string[];
  tree: { refuse?: string; truncated: Set<string> };
  repos: string[];
  file(branch: string, path: string): FakeRepoFile | undefined;
  json(branch: string, path: string): any;
  restore(): void;
}

const MASTER = 'master';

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
  seed?: Record<string, string>;
  defaultBranch?: string;
}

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
  const vercelStatus: FakeGitHub['vercelStatus'] = new Map();
  const issues: FakeGitHub['issues'] = [];
  const calls: string[] = [];
  const repos: string[] = [];
  const tree: FakeGitHub['tree'] = { truncated: new Set() };
  const refUpdates: FakeGitHub['refUpdates'] = [];
  const refLag: FakeGitHub['refLag'] = { unseen: 0 };

  let seq = 0;
  const heads = new Map<string, string>();
  const snapshots = new Map<string, { files: Map<string, FakeRepoFile>; parent?: string; message: string }>();
  const trees = new Map<string, Map<string, FakeRepoFile>>();
  const blobs = new Map<string, string>();
  const history = new Map<string, string[]>();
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
  function filesAt(ref: string): Map<string, FakeRepoFile> | undefined {
    const headed = [...heads].find(([, sha]) => sha === ref)?.[0];
    return branches.get(headed ?? ref) ?? snapshots.get(ref)?.files;
  }
  function pointBranch(branch: string, sha: string): boolean {
    const files = filesAt(sha);
    if (!files) return false;
    if (refLag.unseen > 0) {
      refLag.unseen--;
      return false;
    }
    const baseHead = heads.get(DEFAULT_BRANCH)!;
    const messages: string[] = [];
    for (let at: string | undefined = sha; at && at !== baseHead; at = snapshots.get(at)?.parent) {
      messages.unshift(snapshots.get(at)!.message);
    }
    branches.set(branch, new Map(files));
    heads.set(branch, sha);
    cutFrom.set(branch, new Map(branches.get(DEFAULT_BRANCH)));
    history.set(branch, messages);
    if (sha === baseHead) for (const pull of pulls) if (pull.head === branch && !pull.merged) pull.state = 'closed';
    return true;
  }

  globalThis.fetch = (async (input: any, init?: RequestInit): Promise<Response> => {
    init?.signal?.throwIfAborted();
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
    const route = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '');
    calls.push(`${method} ${route}`);
    repos.push(/^\/repos\/([^/]+\/[^/]+)/.exec(url.pathname)?.[1] ?? '');
    const body = init?.body ? JSON.parse(String(init.body)) : {};

    if (method === 'GET' && route === '') {
      return response(200, { default_branch: DEFAULT_BRANCH });
    }

    const refMatch = /^\/git\/ref\/heads\/(.+)$/.exec(route);
    if (method === 'GET' && refMatch) {
      const branch = decodeURIComponent(refMatch[1]);
      if (!branches.has(branch)) return response(404, { message: 'Not Found' });
      return response(200, { object: { sha: heads.get(branch) } });
    }

    if (method === 'POST' && route === '/git/refs') {
      const branch = String(body.ref).replace('refs/heads/', '');
      if (branches.has(branch)) {
        return response(422, { message: 'Reference already exists' });
      }
      if (!pointBranch(branch, String(body.sha))) return response(422, { message: 'Object does not exist' });
      return response(201, { ref: body.ref });
    }

    const patchRef = /^\/git\/refs\/heads\/(.+)$/.exec(route);
    if (method === 'PATCH' && patchRef) {
      const branch = decodeURIComponent(patchRef[1]);
      refUpdates.push({ branch, sha: String(body.sha), force: body.force === true });
      if (body.force === true) {
        if (!pointBranch(branch, String(body.sha))) return response(422, { message: 'Object does not exist' });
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
    if (method === 'GET' && route === '/commits') {
      const listed: Array<{ sha: string; parents: Array<{ sha: string }> }> = [];
      const size = Number(url.searchParams.get('per_page') ?? 30);
      for (let sha = url.searchParams.get('sha') ?? undefined; sha && listed.length < size; sha = snapshots.get(sha)?.parent) {
        const parent = snapshots.get(sha)?.parent;
        listed.push({ sha, parents: parent ? [{ sha: parent }] : [] });
      }
      return response(200, listed);
    }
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
    const compareRoute = /^\/compare\/([^/.]+)\.\.\.([^/.]+)$/.exec(route);
    if (method === 'GET' && compareRoute) {
      const [, baseSha, headSha] = compareRoute;
      const baseSnap = snapshots.get(baseSha);
      const headSnap = snapshots.get(headSha);
      if (!baseSnap || !headSnap) return response(404, { message: 'Not Found' });
      let ahead = false;
      for (let at: string | undefined = headSha; at; at = snapshots.get(at)?.parent) {
        if (at === baseSha) {
          ahead = true;
          break;
        }
      }
      const files: Array<{ filename: string; status: string }> = [];
      for (const [path, file] of headSnap.files) {
        const before = baseSnap.files.get(path);
        if (!before) files.push({ filename: path, status: 'added' });
        else if (before.text !== file.text) files.push({ filename: path, status: 'modified' });
      }
      for (const path of baseSnap.files.keys()) if (!headSnap.files.has(path)) files.push({ filename: path, status: 'removed' });
      return response(200, { status: baseSha === headSha ? 'identical' : ahead ? 'ahead' : 'diverged', files });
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

    const contents = /^\/contents\/(.+)$/.exec(route);
    if (method === 'GET' && contents) {
      const path = decodeURIComponent(contents[1]);
      const ref = url.searchParams.get('ref') ?? DEFAULT_BRANCH;
      const tree = filesAt(ref);
      const file = tree?.get(path);
      if (!file) {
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

    if (method === 'GET' && route === '/pulls') {
      const head = url.searchParams.get('head');
      if (head === null) {
        return response(200, pulls.map((p) => ({ number: p.number, html_url: prUrl(p.number), head: { ref: p.head } })));
      }
      const branch = head.split(':')[1] ?? '';
      const wanted = url.searchParams.get('state');
      const listed = pulls.filter(
        (p) => p.head === branch && (wanted === null || wanted === 'all' || (p.state ?? 'open') === wanted),
      );
      return response(
        200,
        listed.map((p) => ({
          number: p.number,
          title: p.title,
          html_url: prUrl(p.number),
          state: p.state ?? 'open',
          merged_at: p.merged === true ? '2026-11-27T20:00:00Z' : null,
        })),
      );
    }

    if (method === 'GET' && route === '/issues') {
      if (Number(url.searchParams.get('page') ?? '1') > 1) return response(200, []);
      const everyState = url.searchParams.get('state') === 'all';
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

    const prComments = /^\/issues\/(\d+)\/comments$/.exec(route);
    const commentedPull = prComments ? pulls.find((p) => p.number === Number(prComments[1])) : undefined;
    if (commentedPull && !issues.some((i) => i.number === commentedPull.number)) {
      commentedPull.comments ??= [];
      if (method === 'GET') {
        return response(200, commentedPull.comments.map((text, i) => ({ id: commentedPull.number * 1000 + i, body: text })));
      }
      if (method === 'POST') {
        commentedPull.comments.push(String(body.body));
        return response(201, {});
      }
    }

    const editComment = /^\/issues\/comments\/(\d+)$/.exec(route);
    if (method === 'PATCH' && editComment) {
      const id = Number(editComment[1]);
      const pull = pulls.find((p) => p.number === Math.floor(id / 1000));
      const index = id % 1000;
      if (!pull?.comments || index >= pull.comments.length) return response(404, { message: 'Not Found' });
      pull.comments[index] = String(body.body);
      return response(200, { id, body: pull.comments[index] });
    }

    const timelineRoute = /^\/issues\/(\d+)\/timeline$/.exec(route);
    if (method === 'GET' && timelineRoute) {
      const pull = pulls.find((p) => p.number === Number(timelineRoute[1]));
      if (!pull) return response(404, { message: 'Not Found' });
      const page = Number(url.searchParams.get('page') ?? '1');
      const perPage = Number(url.searchParams.get('per_page') ?? '30');
      return response(200, (pull.timeline ?? []).slice((page - 1) * perPage, page * perPage));
    }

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

    const checkRunsRoute = /^\/commits\/([^/]+)\/check-runs$/.exec(route);
    if (method === 'GET' && checkRunsRoute) {
      const name = url.searchParams.get('check_name');
      const runs = checkRuns.get(decodeURIComponent(checkRunsRoute[1])) ?? [];
      const named = name === null ? runs : runs.filter((run) => run.name === name);
      const size = Number(url.searchParams.get('per_page') ?? 30);
      const from = (Number(url.searchParams.get('page') ?? 1) - 1) * size;
      return response(200, { total_count: named.length, check_runs: named.slice(from, from + size) });
    }

    const filesRoute = /^\/pulls\/(\d+)\/files$/.exec(route);
    if (method === 'GET' && filesRoute) {
      const pull = pulls.find((p) => p.number === Number(filesRoute[1]));
      if (!pull) return response(404, { message: 'Not Found' });
      if (!pull.files && pull.followsBranch && pull.sha === undefined) return response(200, branchDiff(pull.head));
      return response(200, (pull.files ?? []).map((f) => (typeof f === 'string' ? { filename: f } : f)));
    }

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

    if (method === 'POST' && url.pathname === '/graphql' && String(body.query).includes('object(oid: $oid)')) {
      const status = vercelStatus.get(String(body.variables?.oid));
      if (status === 'refused') return response(200, { errors: [{ message: 'Resource not accessible by integration' }] });
      const nodes = [{ __typename: 'CheckRun' }, ...(status ? [{ __typename: 'StatusContext', context: 'Vercel', ...status }] : [])];
      return response(200, { data: { repository: { object: { statusCheckRollup: { contexts: { nodes } } } } } });
    }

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
    vercelStatus,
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
