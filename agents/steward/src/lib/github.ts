import { createSign } from 'node:crypto';

import { ApplicationFailure } from '@temporalio/activity';

const API = 'https://api.github.com';
const API_VERSION = '2022-11-28';

export const APP_ID_ENV = 'STEWARD_GITHUB_APP_ID';
export const APP_KEY_ENV = 'STEWARD_GITHUB_APP_PRIVATE_KEY';
export const INSTALLATION_ID_ENV = 'STEWARD_GITHUB_APP_INSTALLATION_ID';

const JWT_BACKDATE_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 600;

export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

export interface GitHubAppIdentity {
  slug: string;
  installationId: number;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function authError(message: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(message, 'AuthError');
}

function describeInstallation(installation: any): string {
  return `${installation?.account?.login ?? 'unknown account'} (id ${installation?.id})`;
}

export const GITHUB_TIMEOUTS = { call: 20_000, log: 45_000 };

export const RATE_LIMIT_MIN_DELAY_MS = 60_000;
export const RATE_LIMIT_MAX_DELAY_MS = 60 * 60_000;

const SNIPPET_CHARS = 200;

export interface GitHubAnswer {
  status: number;
  ok: boolean;
  headers: Headers;
  text: string;
}

export async function fetchGitHub(
  url: string,
  init: RequestInit,
  what: string,
  timeoutMs: number = GITHUB_TIMEOUTS.call,
): Promise<GitHubAnswer> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    const res = await fetch(url, { ...init, signal });
    const text = await res.text();
    return { status: res.status, ok: res.ok, headers: res.headers, text };
  } catch (err) {
    if (!timeout.aborted || init.signal?.aborted) throw err;
    throw new Error(`GitHub call timed out after ${timeoutMs / 1000} s: ${what}`, { cause: err });
  }
}

function readBody(text: string): { json: boolean; body: any; message: string } {
  try {
    const body = text ? JSON.parse(text) : {};
    return { json: true, body, message: String(body?.message ?? text) };
  } catch {
    const flat = text.replace(/\s+/g, ' ').trim();
    const message = flat.length > SNIPPET_CHARS ? `${flat.slice(0, SNIPPET_CHARS)}...` : flat;
    return { json: false, body: { message }, message };
  }
}

export function rateLimitFailure(
  answer: GitHubAnswer,
  what: string,
  now: number = Date.now(),
): ApplicationFailure | undefined {
  const { status, headers } = answer;
  if (status !== 403 && status !== 429) return undefined;
  const { message } = readBody(answer.text);
  const retryAfter = headers.get('retry-after');
  let kind: string;
  let asked = RATE_LIMIT_MIN_DELAY_MS;
  if (retryAfter !== null) {
    kind = `secondary, ${status}`;
    asked = Number(retryAfter) * 1000;
  } else if (headers.get('x-ratelimit-remaining') === '0') {
    kind = `primary, ${status}`;
    asked = Number(headers.get('x-ratelimit-reset') ?? Number.NaN) * 1000 - now;
  } else if (/secondary rate limit/i.test(message)) {
    kind = `secondary, ${status}`;
  } else if (status === 429) {
    kind = '429';
  } else {
    return undefined;
  }
  const delay = Number.isFinite(asked)
    ? Math.min(RATE_LIMIT_MAX_DELAY_MS, Math.max(RATE_LIMIT_MIN_DELAY_MS, Math.ceil(asked)))
    : RATE_LIMIT_MIN_DELAY_MS;
  return ApplicationFailure.create({
    message: `GitHub rate limit (${kind}) for ${what}: ${message}. Retry in ${Math.ceil(delay / 1000)} s.`,
    type: 'RateLimited',
    nonRetryable: false,
    nextRetryDelay: delay,
  });
}

function parseJson(text: string): any {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export class GitHubAppTokenProvider {
  private readonly pem: string;
  private identity?: GitHubAppIdentity;
  private cached?: { token: string; expiresAt: number };
  private minting?: Promise<string>;

  constructor(
    private readonly appId: string,
    privateKeyBase64: string,
    private readonly now: () => number = Date.now,
    private readonly installationOverride?: string,
  ) {
    this.pem = Buffer.from(privateKeyBase64, 'base64').toString('utf8');
    if (!this.pem.includes('-----BEGIN')) {
      throw authError(`${APP_KEY_ENV} is not the base64 of a PEM private key.`);
    }
  }

  jwt(): string {
    const iat = Math.floor(this.now() / 1000) - JWT_BACKDATE_SECONDS;
    const signingInput =
      `${base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.` +
      base64Url(JSON.stringify({ iat, exp: iat + JWT_LIFETIME_SECONDS, iss: this.appId }));
    let signature: Buffer;
    try {
      signature = createSign('RSA-SHA256').update(signingInput).sign(this.pem);
    } catch {
      throw authError(`${APP_KEY_ENV} does not hold a usable RSA private key.`);
    }
    return `${signingInput}.${base64Url(signature)}`;
  }

  private async appCall(pathname: string, method: 'GET' | 'POST'): Promise<any> {
    const res = await fetchGitHub(
      `${API}${pathname}`,
      {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.jwt()}`,
          'X-GitHub-Api-Version': API_VERSION,
        },
      },
      `${method} ${pathname}`,
    );
    const limited = rateLimitFailure(res, pathname);
    if (limited) throw limited;
    const body = parseJson(res.text);
    if (res.ok) return body;
    const text = readBody(res.text).message;
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw authError(
        `GitHub rejected the app credential (${res.status}) for ${pathname}: ${body.message ?? text}. ` +
          `Check that ${APP_ID_ENV} and ${APP_KEY_ENV} belong to the same app and that the app is installed.`,
      );
    }
    throw new Error(`GitHub ${res.status} for ${pathname}: ${body.message ?? text}`);
  }

  async resolve(): Promise<GitHubAppIdentity> {
    if (this.identity) return this.identity;
    if (this.installationOverride) {
      const app = await this.appCall('/app', 'GET');
      this.identity = { slug: String(app.slug ?? this.appId), installationId: Number(this.installationOverride) };
      return this.identity;
    }
    const installations = await this.appCall('/app/installations?per_page=100', 'GET');
    if (!Array.isArray(installations)) {
      throw authError(`GitHub answered the installation list for app ${this.appId} in a shape Steward cannot read.`);
    }
    const listed = installations.length === 0 ? 'none' : installations.map(describeInstallation).join(', ');
    let installation: any;
    if (installations.length === 1) {
      installation = installations[0];
    } else if (installations.length === 0) {
      throw authError(
        `GitHub app ${this.appId} has no installations. Install it on the account that owns both repositories.`,
      );
    } else {
      throw authError(
        `GitHub app ${this.appId} has ${installations.length} installations (${listed}). Set ${INSTALLATION_ID_ENV} to the one that owns both repositories.`,
      );
    }
    this.identity = { slug: String(installation.app_slug ?? this.appId), installationId: Number(installation.id) };
    return this.identity;
  }

  async token(): Promise<string> {
    if (this.cached && this.now() < this.cached.expiresAt - TOKEN_REFRESH_MARGIN_MS) return this.cached.token;
    this.minting ??= this.mint().finally(() => {
      this.minting = undefined;
    });
    return this.minting;
  }

  invalidate(): void {
    this.cached = undefined;
  }

  private async mint(): Promise<string> {
    const { installationId } = await this.resolve();
    const body = await this.appCall(`/app/installations/${installationId}/access_tokens`, 'POST');
    const expiresAt = Date.parse(String(body.expires_at));
    if (typeof body.token !== 'string' || !body.token || Number.isNaN(expiresAt)) {
      throw new Error('GitHub answered the installation token request without a token or an expiry.');
    }
    this.cached = { token: body.token, expiresAt };
    return body.token;
  }
}

let current: { key: string; provider: GitHubAppTokenProvider } | undefined;

function appProvider(): GitHubAppTokenProvider {
  const appId = process.env[APP_ID_ENV];
  const privateKey = process.env[APP_KEY_ENV];
  const missing = [appId ? '' : APP_ID_ENV, privateKey ? '' : APP_KEY_ENV].filter(Boolean);
  if (!appId || !privateKey) {
    throw authError(
      `${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not set. Steward authenticates to GitHub as an installed GitHub App, ` +
        `and the publish leg cannot open a PR without it.`,
    );
  }
  const installationOverride = process.env[INSTALLATION_ID_ENV]?.trim() || undefined;
  if (installationOverride && !/^\d+$/.test(installationOverride)) {
    throw authError(`${INSTALLATION_ID_ENV} must be the installation's numeric id.`);
  }
  const key = `${appId}\n${privateKey}\n${installationOverride ?? ''}`;
  if (current?.key !== key) {
    current = { key, provider: new GitHubAppTokenProvider(appId, privateKey, Date.now, installationOverride) };
  }
  return current.provider;
}

export function installationToken(): Promise<string> {
  try {
    return appProvider().token();
  } catch (err) {
    return Promise.reject(err);
  }
}

export function dropInstallationToken(): void {
  current?.provider.invalidate();
}

export async function resolveGitHubApp(): Promise<GitHubAppIdentity> {
  return appProvider().resolve();
}

export interface GitHubBoot {
  appId: string;
  identity: GitHubAppIdentity | null;
  unresolvedReason?: string;
}

export async function resolveGitHubAppForBoot(): Promise<GitHubBoot> {
  const appId = process.env[APP_ID_ENV] ?? '';
  try {
    return { appId, identity: await resolveGitHubApp() };
  } catch (err) {
    if (err instanceof ApplicationFailure && err.type === 'AuthError') throw err;
    return { appId, identity: null, unresolvedReason: err instanceof Error ? err.message : String(err) };
  }
}

export function describeGitHubBoot(boot: GitHubBoot): string {
  return boot.identity
    ? `app ${boot.identity.slug} installation ${boot.identity.installationId}`
    : `app ${boot.appId} installation unresolved`;
}

async function authedFetch(
  pathname: string,
  init: RequestInit,
  headers: Record<string, string>,
  timeoutMs?: number,
): Promise<GitHubAnswer> {
  const send = async () => {
    const token = await installationToken();
    return fetchGitHub(
      `${API}${pathname}`,
      {
        ...init,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': API_VERSION,
          ...headers,
          ...((init.headers as Record<string, string> | undefined) ?? {}),
        },
      },
      `${init.method ?? 'GET'} ${pathname}`,
      timeoutMs,
    );
  };
  const first = await send();
  if (first.status !== 401) return first;
  dropInstallationToken();
  return send();
}

export async function gh(pathname: string, init?: RequestInit): Promise<any> {
  const res = await authedFetch(pathname, init ?? {}, { 'Content-Type': 'application/json' });

  const limited = rateLimitFailure(res, pathname);
  if (limited) throw limited;
  const { json, body, message } = readBody(res.text);

  if (res.ok) {
    if (json) return body;
    throw new Error(`GitHub ${res.status} for ${pathname}: the body is not JSON: ${message}`);
  }

  if (res.status === 401 || res.status === 403) {
    throw ApplicationFailure.nonRetryable(
      `GitHub rejected the credential (${res.status}): ${message}. Check the GitHub App's permissions (contents, pull requests and issues read and write) and that it is installed on the repository.`,
      'AuthError',
    );
  }
  if (res.status === 404) {
    throw ApplicationFailure.nonRetryable(
      `GitHub returned 404 for ${pathname}. Either the repository or path is wrong, or the app's installation cannot see it.`,
      'NotFound',
    );
  }
  if (res.status === 422) {
    throw ApplicationFailure.nonRetryable(
      `GitHub rejected the request as unprocessable (422): ${message}. ${JSON.stringify(body.errors ?? [])}`,
      'UnprocessableRequest',
    );
  }
  throw new Error(`GitHub ${res.status} for ${pathname}: ${message}`);
}

export async function ghResponse(
  pathname: string,
  init?: RequestInit,
): Promise<{ status: number; ok: boolean; body: any }> {
  const res = await authedFetch(pathname, init ?? {}, { 'Content-Type': 'application/json' });
  const limited = rateLimitFailure(res, pathname);
  if (limited) throw limited;
  const { body, message } = readBody(res.text);
  if (res.status === 401) {
    throw ApplicationFailure.nonRetryable(
      `GitHub rejected the credential (401): ${message}. Check the GitHub App's permissions and installation.`,
      'AuthError',
    );
  }
  if (res.status >= 500) throw new Error(`GitHub ${res.status} for ${pathname}: ${message}`);
  return { status: res.status, ok: res.ok, body };
}

export async function authRetryable<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof ApplicationFailure && err.type === 'AuthError' && err.nonRetryable) {
      dropInstallationToken();
      throw ApplicationFailure.create({ message: err.message, type: err.type, nonRetryable: false });
    }
    throw err;
  }
}

export async function ghText(pathname: string): Promise<string | null> {
  const res = await authedFetch(pathname, {}, {}, GITHUB_TIMEOUTS.log);
  if (res.ok) return res.text;
  if (res.status === 404 || res.status === 410) return null;
  const limited = rateLimitFailure(res, pathname);
  if (limited) throw limited;
  throw new Error(`GitHub ${res.status} for ${pathname}: ${readBody(res.text).message}`);
}

export async function convertPrToDraft(repo: string, number: number): Promise<void> {
  const data = await gh(`/repos/${repo}/pulls/${number}`);
  if (data.draft === true) return;
  const reply = await gh('/graphql', {
    method: 'POST',
    body: JSON.stringify({
      query: 'mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } } }',
      variables: { id: data.node_id },
    }),
  });
  if (Array.isArray(reply.errors) && reply.errors.length > 0) {
    throw new Error(
      `GitHub refused to make ${repo}#${number} a draft: ${reply.errors.map((e: { message?: string }) => e.message).join('; ')}`,
    );
  }
}

export async function markPrReady(repo: string, number: number): Promise<void> {
  const data = await gh(`/repos/${repo}/pulls/${number}`);
  if (data.draft !== true) return;
  const reply = await gh('/graphql', {
    method: 'POST',
    body: JSON.stringify({
      query: 'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }',
      variables: { id: data.node_id },
    }),
  });
  if (Array.isArray(reply.errors) && reply.errors.length > 0) {
    throw new Error(
      `GitHub refused to mark ${repo}#${number} ready: ${reply.errors.map((e: { message?: string }) => e.message).join('; ')}`,
    );
  }
}

const TIMELINE_PAGES = 10;

export async function lastDraftedBy(repo: string, number: number): Promise<string | null> {
  let actor: string | null = null;
  for (let page = 1; page <= TIMELINE_PAGES; page++) {
    const events = (await gh(`/repos/${repo}/issues/${number}/timeline?per_page=100&page=${page}`)) as {
      event?: string;
      actor?: { login?: string } | null;
    }[];
    if (!Array.isArray(events)) break;
    for (const e of events) {
      if (e.event === 'convert_to_draft') actor = e.actor?.login ?? null;
    }
    if (events.length < 100) break;
  }
  return actor;
}

export async function stewardBotLogin(): Promise<string> {
  return `${(await resolveGitHubApp()).slug}[bot]`;
}
