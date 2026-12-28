import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { envLineIsReference } from './env-reference.js';
import { run } from './proc.js';
import type {
  CredentialSpec,
  OpItem,
  RailwayDeployment,
  RotateDeps,
  RotateState,
  RotateTarget,
  TcldKey,
  TcldListedKey,
} from './credential-rotate.js';

const RAILWAY_GRAPHQL = 'https://backboard.railway.com/graphql/v2';

export function parseJsonOutput(text: string): unknown {
  const start = text.search(/[[{]/);
  if (start < 0) throw new Error('the command printed no JSON');
  const open = text[start];
  const end = text.lastIndexOf(open === '{' ? '}' : ']');
  return JSON.parse(text.slice(start, end + 1));
}

function walk(value: unknown, visit: (o: Record<string, unknown>) => void): void {
  if (Array.isArray(value)) {
    for (const v of value) walk(v, visit);
  } else if (value && typeof value === 'object') {
    visit(value as Record<string, unknown>);
    for (const v of Object.values(value as Record<string, unknown>)) walk(v, visit);
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

export function parseTcldKey(stdout: string): TcldKey {
  const parsed = parseJsonOutput(stdout);
  const json = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([k]) => k !== 'requestStatus'))
    : parsed;
  let keyId: string | undefined;
  let token: string | undefined;
  let expires: string | undefined;
  walk(json, (o) => {
    keyId ??= str(o.apiKeyId) ?? str(o.keyId) ?? str(o.id);
    token ??= str(o.secretKey) ?? str(o.token) ?? str(o.secret);
    expires ??= str(o.expiryTime) ?? str(o.expiry) ?? str(o.expiresAt);
  });
  if (!keyId || !token) throw new Error('tcld printed no key id and token in the shape this command expects');
  const iso = expires && /^\d{4}-\d{2}-\d{2}/.test(expires) ? expires.slice(0, 10) : undefined;
  return { keyId, token, expires: iso };
}

export function findServiceAccountId(stdout: string, name: string): string {
  const json = parseJsonOutput(stdout);
  let found: string | undefined;
  walk(json, (o) => {
    const spec = o.spec && typeof o.spec === 'object' ? (o.spec as Record<string, unknown>) : {};
    if ((str(spec.name) ?? str(o.name)) === name) found ??= str(o.id) ?? str(o.serviceAccountId);
  });
  if (!found) throw new Error(`tcld lists no service account named ${name}. Pass --service-account-id.`);
  return found;
}

export function tcldDeleteInvocation(keyId: string): { args: string[]; env: NodeJS.ProcessEnv } {
  return { args: ['apikey', 'delete', '--id', keyId], env: { AUTO_CONFIRM: 'true' } };
}

export function parseRequestState(stdout: string): string | undefined {
  try {
    const json = parseJsonOutput(stdout) as { requestStatus?: { state?: unknown } };
    return str(json?.requestStatus?.state);
  } catch {
    return undefined;
  }
}

export function parseTcldKeyList(stdout: string): TcldListedKey[] {
  const json = parseJsonOutput(stdout);
  const keys: TcldListedKey[] = [];
  walk(json, (o) => {
    const id = str(o.id) ?? str(o.keyId);
    if (!id || o.token !== undefined) return;
    const spec = o.spec && typeof o.spec === 'object' ? (o.spec as Record<string, unknown>) : {};
    if (!o.spec && !str(o.displayName) && !str(o.name)) return;
    const expiry = str(spec.expiryTime) ?? str(o.expiryTime);
    keys.push({
      id,
      name: str(spec.displayName) ?? str(o.displayName) ?? str(o.name),
      expires: expiry?.slice(0, 10),
      disabled: spec.disabled === true ? true : undefined,
      created: str(o.createdTime),
    });
  });
  return keys;
}

export interface RailwayTarget {
  project: string;
  serviceId: string;
  environmentId: string;
}

export function parseRailwayStatus(stdout: string, service: string, environment: string): RailwayTarget {
  const json = parseJsonOutput(stdout) as Record<string, unknown>;
  const project = str(json.name) ?? '';
  let serviceId: string | undefined;
  let environmentId: string | undefined;
  walk(json, (o) => {
    if (str(o.serviceName) === service) serviceId ??= str(o.serviceId);
    if (str(o.name) === service) serviceId ??= str(o.id);
  });
  walk(json.environments, (o) => {
    if (str(o.name) === environment) environmentId ??= str(o.id);
  });
  if (!serviceId || !environmentId) {
    throw new Error(`railway status lists no ${service} service in ${environment} for project ${project || '(unknown)'}`);
  }
  return { project, serviceId, environmentId };
}

export function replaceEnvLine(text: string, key: string, value: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  if (/[\r\n]/.test(value)) throw new Error(`The value for ${key} contains a line break, which a .env line cannot hold.`);
  const quoted = value !== value.trim() ? `"${value}"` : value;
  const line = `${key}=${quoted}`;
  const pattern = new RegExp(`^(?:export\\s+)?${key}\\s*=.*$`, 'm');
  if (pattern.test(text)) {
    return text.replace(pattern, () => line);
  }
  const needsBreak = text !== '' && !text.endsWith('\n');
  return `${text}${needsBreak ? eol : ''}${line}${eol}`;
}

export function resolveBinary(name: string, siblings: string[] = []): string | null {
  const win = process.platform === 'win32';
  const exts = win ? ['.exe', '.com'] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (fs.existsSync(candidate)) return candidate;
    }
    if (win) {
      for (const rel of siblings) {
        if (fs.existsSync(path.join(dir, `${name}.cmd`))) {
          const sibling = path.join(dir, rel);
          if (fs.existsSync(sibling)) return sibling;
        }
      }
    }
  }
  return null;
}

const RAILWAY_SIBLING = path.join('node_modules', '@railway', 'cli', 'bin', 'railway.exe');

function needTerminal(): void {
  if (!process.stdin.isTTY) throw new Error('This step needs a terminal. Run the command in a terminal tab.');
}

async function promptLine(label: string, fallback = ''): Promise<string> {
  needTerminal();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer: string = await new Promise((resolve) => rl.question(`  ${label}${fallback ? ` [${fallback}]` : ''}: `, resolve));
    return answer.trim() || fallback;
  } finally {
    rl.close();
  }
}

async function promptSecret(label: string): Promise<string> {
  needTerminal();
  const stdin = process.stdin;
  process.stdout.write(`  ${label} (input is hidden): `);
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(buffer);
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          return reject(new Error('Cancelled.'));
        }
        if (ch === '\u007f' || ch === '\b') buffer = buffer.slice(0, -1);
        else buffer += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

export interface RealDepsOptions {
  checkout: string;
  envFile: string;
  target: RotateTarget;
  needs: Pick<CredentialSpec, 'railwayVariable' | 'needsVariable'>;
  verifiers: RotateDeps['verifiers'];
  timeZone: string;
  log(line: string): void;
}

export async function mainCheckout(dir: string): Promise<string> {
  const result = await run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir });
  const common = result.stdout.trim();
  return result.exitCode === 0 && common ? path.dirname(common) : dir;
}

function railwayToken(): string {
  const file = path.join(os.homedir(), '.railway', 'config.json');
  let token: string | undefined;
  try {
    token = (JSON.parse(fs.readFileSync(file, 'utf8')) as { user?: { token?: string } }).user?.token;
  } catch {
  }
  if (!token) throw new Error('No Railway session token in ~/.railway/config.json. Run `railway login`.');
  return token;
}

export function createRealDeps(options: RealDepsOptions): { deps: RotateDeps; secretsToMask: () => string[] } {
  const { target: where } = options;
  const envPath = path.join(options.checkout, ...options.envFile.split('/'));
  const cacheDir = path.join(path.dirname(envPath), '.cache');
  const statePath = (name: string) => path.join(cacheDir, `credential-rotate-${name}.json`);
  const masked: string[] = [];

  const tcldBinary = () => resolveBinary('tcld');
  const need = (bin: string | null, name: string, hint: string): string => {
    if (!bin) throw new Error(`${name} is not on PATH. ${hint}`);
    return bin;
  };
  const opBinary = () => need(resolveBinary('op'), 'op', 'Install the 1Password CLI.');
  const railwayBinary = () => need(resolveBinary('railway', [RAILWAY_SIBLING]), 'railway', 'Install the Railway CLI.');

  async function runChecked(bin: string, args: string[], input?: string, cwd?: string, env?: NodeJS.ProcessEnv): Promise<string> {
    const result = await run(bin, args, { input, cwd, env });
    if (result.exitCode !== 0) {
      const name = path.basename(bin).replace(/\.exe$/, '');
      throw new Error(`${name} ${args.slice(0, 2).join(' ')} exited ${result.exitCode}: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
    }
    return result.stdout;
  }

  let target: RailwayTarget | null = null;
  const railwayTarget = async (): Promise<RailwayTarget> => {
    if (target) return target;
    const out = await runChecked(railwayBinary(), ['status', '--json'], undefined, options.checkout);
    const parsed = parseRailwayStatus(out, where.railwayService, where.railwayEnvironment);
    if (parsed.project !== where.railwayProject) {
      throw new Error(`The Railway CLI in ${options.checkout} links project ${parsed.project || '(none)'}, not ${where.railwayProject}.`);
    }
    target = parsed;
    return parsed;
  };

  async function graphql<T>(query: string, variables: Record<string, string | number>): Promise<T> {
    const token = railwayToken();
    masked.push(token);
    const res = await fetch(RAILWAY_GRAPHQL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let body: { data?: T; errors?: unknown };
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`Railway answered ${res.status} with a body that is not JSON`);
    }
    if (!res.ok || body.errors) throw new Error(`Railway answered ${res.status}: ${JSON.stringify(body.errors ?? '').slice(0, 300)}`);
    return body.data as T;
  }

  const deployments = async (): Promise<RailwayDeployment[]> => {
    const t = await railwayTarget();
    const data = await graphql<{ deployments: { edges: Array<{ node: RailwayDeployment }> } }>(
      `query($s: String!, $e: String!) {
        deployments(first: 8, input: { serviceId: $s, environmentId: $e }) { edges { node { id status createdAt } } }
      }`,
      { s: t.serviceId, e: t.environmentId },
    );
    return data.deployments.edges.map((edge) => edge.node);
  };

  const deps: RotateDeps = {
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: options.log,
    isoDatePlus: (from, days) =>
      new Intl.DateTimeFormat('en-CA', { timeZone: options.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
        new Date(from.getTime() + days * 86_400_000),
      ),
    prompt: {
      secret: promptSecret,
      line: promptLine,
      confirm: async (label) => /^y(es)?$/i.test(await promptLine(`${label} (y/N)`, 'n')),
    },
    state: {
      load: async (name) => {
        try {
          return JSON.parse(await fsp.readFile(statePath(name), 'utf8')) as RotateState;
        } catch {
          return null;
        }
      },
      save: async (name, state) => {
        await fsp.mkdir(cacheDir, { recursive: true });
        await fsp.writeFile(statePath(name), `${JSON.stringify(state, null, 2)}\n`);
      },
      clear: async (name) => {
        await fsp.rm(statePath(name), { force: true });
      },
    },
    hasTcld: () => tcldBinary() !== null,
    preflight: async () => {
      const problems: string[] = [];
      if (!resolveBinary('op')) problems.push('op (the 1Password CLI) is not on PATH.');
      if (options.needs.needsVariable && !process.env[options.needs.needsVariable]) {
        problems.push(`${options.needs.needsVariable} is not set. Add it to ${envPath}.`);
      }
      const usesRailway = options.needs.railwayVariable !== undefined;
      if (usesRailway && !resolveBinary('railway', [RAILWAY_SIBLING])) problems.push('railway is not on PATH, or its npm package has no railway.exe beside the shim.');
      if (!fs.existsSync(envPath)) {
        problems.push(`${envPath} does not exist. A worktree has none: pass --checkout <the main checkout>.`);
      }
      if (usesRailway && problems.length === 0) {
        try {
          await railwayTarget();
        } catch (err) {
          problems.push(err instanceof Error ? err.message : String(err));
        }
      }
      return problems;
    },
    tcld: {
      resolveServiceAccount: async (name) => {
        const bin = need(tcldBinary(), 'tcld', 'Install it, then run `tcld login`.');
        return findServiceAccountId(await runChecked(bin, ['service-account', 'list']), name);
      },
      createKey: async ({ serviceAccountId, name, description, duration }) => {
        const bin = need(tcldBinary(), 'tcld', 'Install it, then run `tcld login`.');
        const out = await runChecked(bin, [
          'apikey', 'create',
          '--name', name,
          '--description', description,
          '--duration', duration,
          '--service-account-id', serviceAccountId,
        ]);
        const key = parseTcldKey(out);
        masked.push(key.token);
        return key;
      },
      listKeys: async (serviceAccountId) => {
        const bin = need(tcldBinary(), 'tcld', 'Install it, then run `tcld login`.');
        return parseTcldKeyList(await runChecked(bin, ['apikey', 'list', '--owner-type', 'service-account', '--owner-id', serviceAccountId]));
      },
      deleteKey: async (keyId) => {
        const bin = need(tcldBinary(), 'tcld', 'Install it, then run `tcld login`.');
        const call = tcldDeleteInvocation(keyId);
        return parseRequestState(await runChecked(bin, call.args, undefined, undefined, call.env));
      },
    },
    op: {
      readItem: async (item) => {
        const out = await runChecked(opBinary(), ['item', 'get', item, '--vault', where.opVault, '--format', 'json']);
        const parsed = JSON.parse(out) as { fields?: OpItem['fields'] };
        return { fields: (parsed.fields ?? []).map((f) => ({ ...f, label: f.label ?? '' })) };
      },
      editItem: async (item, template) => {
        await runChecked(opBinary(), ['item', 'edit', item, '--vault', where.opVault], JSON.stringify(template));
      },
    },
    railway: {
      latestDeploymentId: async () => {
        const all = await deployments();
        const newest = [...all].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
        return newest?.id ?? null;
      },
      setVariable: async (name, value) => {
        await railwayTarget();
        await runChecked(
          railwayBinary(),
          ['variable', 'set', name, '--stdin', '-s', where.railwayService, '-e', where.railwayEnvironment],
          value,
          options.checkout,
        );
      },
      deployments,
      logs: async (deploymentId) => {
        const data = await graphql<{ deploymentLogs: Array<{ message: string; attributes?: Array<{ key: string; value: string }> }> }>(
          `query($d: String!, $n: Int!) { deploymentLogs(deploymentId: $d, limit: $n) { message attributes { key value } } }`,
          { d: deploymentId, n: 500 },
        );
        return data.deploymentLogs.map((l) => [l.message, ...(l.attributes ?? []).map((a) => `${a.key}: ${a.value}`)].join(' '));
      },
    },
    env: {
      path: envPath,
      setLine: async (key, value) => {
        const before = await fsp.readFile(envPath, 'utf8');
        if (envLineIsReference(before, key)) return 'kept-reference';
        const after = replaceEnvLine(before, key, value);
        const temp = `${envPath}.rotate-${process.pid}`;
        await fsp.writeFile(temp, after, { mode: 0o600 });
        await fsp.rename(temp, envPath);
      },
    },
    verifiers: options.verifiers,
  };
  return { deps, secretsToMask: () => masked };
}
