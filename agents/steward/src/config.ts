import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { unresolvedReferenceRefusal } from './lib/env-reference.js';
import { NO_SITE_DIR, resolveSiteDir } from './lib/site-dir.js';
import { guardTestCredentials, TEST_GUARDED_VARIABLES } from './lib/test-credential-guard.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export const STEWARD_DIR = path.resolve(here, '..');

function loadDotEnv(skip: ReadonlySet<string>): void {
  const envPath = path.join(STEWARD_DIR, '.env');
  let raw: string;
  try {
    raw = fs.readFileSync(envPath, 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!key || skip.has(key) || process.env[key] !== undefined) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadDotEnv(new Set(guardTestCredentials() ? TEST_GUARDED_VARIABLES : []));

const unresolved = unresolvedReferenceRefusal();
if (unresolved !== null) {
  console.error(`
${unresolved}
`);
  process.exit(1);
}

export const REPO_ROOT = path.resolve(STEWARD_DIR, '..', '..');

export const SITE_DIR = resolveSiteDir(REPO_ROOT);
if (SITE_DIR === NO_SITE_DIR) fs.mkdirSync(NO_SITE_DIR, { recursive: true });

export const WORKTREE_DIR =
  process.env.STEWARD_WORKTREE_DIR ??
  path.resolve(SITE_DIR, '..', 'mattpyle.com-steward-worktree');

export const PROD_ORIGIN = process.env.STEWARD_PROD_ORIGIN ?? 'https://www.mattpyle.com';

export const SITEMAP_URL = `${PROD_ORIGIN}/sitemap-index.xml`;

export const SCORECARD_MAX_AGE_DAYS_DEFAULT = 7;

export const STEWARD_TIMEZONE = process.env.STEWARD_TIMEZONE ?? 'America/Vancouver';

export const SCORECARD_RUNS_PATH = 'src/data/scorecard-runs.json';

export const GITHUB_REPO = process.env.STEWARD_GITHUB_REPO ?? 'mattpyle/mattpyle.com-website';

export const ARGUS_REPO = process.env.ARGUS_REPO ?? 'mattpyle/argus';

export const FINDINGS_DEFAULT_SITE = 'mattpyle-com';

export const HEALTHCHECK_BASE = (process.env.STEWARD_HEALTHCHECK_BASE ?? '').replace(/\/+$/, '');

export const METRICS_API_KEY = process.env.TEMPORAL_METRICS_API_KEY ?? '';

export const METRICS_ENDPOINT = 'https://metrics.temporal.io/v1/metrics';

export const MODEL = process.env.STEWARD_MODEL || null;

export const FIX_LOG_MODEL = process.env.STEWARD_FIX_LOG_MODEL || null;

export const FIX_MODEL = process.env.STEWARD_FIX_MODEL || 'opus';
export const FIX_REVIEW_MODEL = process.env.STEWARD_FIX_REVIEW_MODEL || 'opus';

export const TEMPORAL_ADDRESS = process.env.TEMPORAL_ADDRESS ?? 'localhost:7233';
export const NAMESPACE = process.env.TEMPORAL_NAMESPACE ?? 'default';

const TEMPORAL_API_KEY = process.env.TEMPORAL_API_KEY ?? '';

export const IS_TEMPORAL_CLOUD = TEMPORAL_API_KEY !== '';

const TEMPORAL_READ_ONLY_API_KEY = process.env.TEMPORAL_READ_ONLY_API_KEY ?? '';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isLoopbackAddress(address: string): boolean {
  const host = address.startsWith('[')
    ? address.slice(0, address.indexOf(']') + 1)
    : address.split(':')[0];
  return LOOPBACK_HOSTS.has(host);
}

export interface TemporalConnectionOptions {
  address: string;
  tls?: boolean;
  apiKey?: string;
  metadata?: Record<string, string>;
}

export function resolveTemporalConnection(
  address: string,
  namespace: string,
  apiKey: string,
): TemporalConnectionOptions {
  if (apiKey === '') {
    if (!isLoopbackAddress(address)) {
      throw new Error(
        `TEMPORAL_ADDRESS is ${address}, which is not the local dev server, but TEMPORAL_API_KEY ` +
          'is unset. Set the key in agents/steward/.env, or point the address back at ' +
          'localhost:7233. Connecting to a remote service without credentials fails later with ' +
          'an error that names neither cause.',
      );
    }
    return { address };
  }
  return {
    address,
    tls: true,
    apiKey,
    metadata: { 'temporal-namespace': namespace },
  };
}

export function temporalConnectionOptions(): TemporalConnectionOptions {
  return resolveTemporalConnection(TEMPORAL_ADDRESS, NAMESPACE, TEMPORAL_API_KEY);
}

export type TemporalKeyName = 'TEMPORAL_API_KEY' | 'TEMPORAL_READ_ONLY_API_KEY';

export interface TemporalKeys {
  apiKey: string;
  readOnlyKey: string;
}

export interface TemporalChoice {
  options: TemporalConnectionOptions;
  keyName: TemporalKeyName | null;
  keyLine: string;
}

export function chooseTemporalConnection(
  address: string,
  namespace: string,
  keys: TemporalKeys,
  reads: boolean,
): TemporalChoice {
  const localServer = keys.apiKey === '' && isLoopbackAddress(address);
  const useReadOnly = reads && !localServer && keys.readOnlyKey !== '';
  const key = useReadOnly ? keys.readOnlyKey : keys.apiKey;
  const options = resolveTemporalConnection(address, namespace, key);
  if (key === '') return { options, keyName: null, keyLine: 'temporal key: none (local dev server)' };
  const keyName: TemporalKeyName = useReadOnly ? 'TEMPORAL_READ_ONLY_API_KEY' : 'TEMPORAL_API_KEY';
  const unset = reads && !useReadOnly ? ' (TEMPORAL_READ_ONLY_API_KEY is not set)' : '';
  return { options, keyName, keyLine: `temporal key: ${keyName}${unset}` };
}

export interface TemporalTarget {
  address: string;
  namespace: string;
}

export const OWN_TARGET: TemporalTarget = { address: TEMPORAL_ADDRESS, namespace: NAMESPACE };

export function publicAuditTarget(
  own: TemporalTarget = OWN_TARGET,
  publicNamespace: string = process.env.TEMPORAL_PUBLIC_AUDIT_NAMESPACE ?? '',
): TemporalTarget {
  if (isLoopbackAddress(own.address)) return own;
  if (publicNamespace === '' || publicNamespace === own.namespace) {
    throw new Error(
      'TEMPORAL_PUBLIC_AUDIT_NAMESPACE must name the namespace the public audits run in, which is not ' +
        "Steward's own. Set it in agents/steward/.env.",
    );
  }
  return { address: own.address.replace(own.namespace, publicNamespace), namespace: publicNamespace };
}

export function temporalChoice(reads: boolean, target: TemporalTarget = OWN_TARGET): TemporalChoice {
  const keys = { apiKey: TEMPORAL_API_KEY, readOnlyKey: TEMPORAL_READ_ONLY_API_KEY };
  return chooseTemporalConnection(target.address, target.namespace, keys, reads);
}

export {
  QUEUE_AUDIT,
  QUEUE_AUDIT_FAST,
  QUEUE_FINDINGS,
  QUEUE_FINDINGS_CHECKS,
  QUEUE_FINDINGS_WATCH,
  QUEUE_FIX,
  QUEUE_HEAVY,
  QUEUE_LIGHT,
} from './lib/task-queues.js';
import { QUEUE_AUDIT, QUEUE_AUDIT_FAST, QUEUE_HEAVY, QUEUE_LIGHT } from './lib/task-queues.js';

export function localWorkerQueues(isCloud: boolean): readonly string[] {
  return isCloud ? [QUEUE_LIGHT, QUEUE_HEAVY] : [QUEUE_LIGHT, QUEUE_HEAVY, QUEUE_AUDIT, QUEUE_AUDIT_FAST];
}

export const LOCAL_WORKER_QUEUES: readonly string[] = localWorkerQueues(IS_TEMPORAL_CLOUD);

export const HOSTED_ACTIVITY_CONCURRENCY = 1;

export const HOSTED_FAST_ACTIVITY_CONCURRENCY = 4;

export const HOSTED_FINDINGS_ACTIVITY_CONCURRENCY = 10;

export const HOSTED_FINDINGS_CHECKS_ACTIVITY_CONCURRENCY = 2;

export const HOSTED_FINDINGS_WATCH_ACTIVITY_CONCURRENCY = 1;

export const HOSTED_FIX_ACTIVITY_CONCURRENCY = 1;

export const WORKER_READY_LOG = 'steward worker polling';

export const REVIEWS_DIR = process.env.STEWARD_REVIEWS_DIR
  ? path.resolve(process.env.STEWARD_REVIEWS_DIR)
  : path.join(STEWARD_DIR, 'reviews');

export const DRAFT_REVIEWS_DIR = path.join(
  path.dirname(REVIEWS_DIR),
  `.${path.basename(REVIEWS_DIR)}-drafts`,
);

export const SCORECARD_ARCHIVE_REL = 'agents/steward/reviews/_scorecard';

export const SCORECARD_ARCHIVE_BRANCH = 'steward/scorecard-archive';

export const AUDIT_OUT_DIR = path.join(STEWARD_DIR, '.cache', 'audits');

export const CSPELL_CONFIG = process.env.STEWARD_CSPELL_CONFIG
  ? path.resolve(process.env.STEWARD_CSPELL_CONFIG)
  : path.join(REPO_ROOT, 'cspell.shared.yaml');
export const RUBRICS_DIR = path.join(STEWARD_DIR, 'src', 'rubrics');

const READS_TEMPORAL_CLOUD =
  IS_TEMPORAL_CLOUD || (TEMPORAL_READ_ONLY_API_KEY !== '' && !isLoopbackAddress(TEMPORAL_ADDRESS));

export const WEB_UI = READS_TEMPORAL_CLOUD ? 'https://cloud.temporal.io' : 'http://localhost:8233';

export const ENABLE_AI_TELLS = false;
export const ENABLE_TELL_CITATIONS = true;
export const ENABLE_BUILD_AUDIT = true;
export const ENABLE_EPRIME_ALTERNATIVES = true;
export const ENABLE_PUBLISH_LEG = process.env.STEWARD_ENABLE_PUBLISH_LEG === 'false' ? false : true;

export const COLLECTIONS = ['writing', 'changelog'] as const;
export type Collection = (typeof COLLECTIONS)[number];

export function isCollection(v: string): v is Collection {
  return (COLLECTIONS as readonly string[]).includes(v);
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function assertValidSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new Error(
      `Invalid slug ${JSON.stringify(slug)}. Slugs are lowercase kebab-case ` +
        `(letters, digits, single hyphens) and name an entry inside a content ` +
        `collection — no path separators, no traversal, no extension.`,
    );
  }
}

export function isValidSlug(slug: string): boolean {
  return SLUG_RE.test(slug);
}

export function postRelPath(slug: string, collection: Collection = 'writing'): string {
  assertValidSlug(slug);
  return `src/content/${collection}/${slug}.md`;
}

export function urlPathFor(slug: string, collection: Collection = 'writing'): string {
  assertValidSlug(slug);
  return `/${collection}/${slug}/`;
}

export function resolveArchivePath(relPath: string): string {
  return path.resolve(REPO_ROOT, relPath);
}

export function workflowIdFor(slug: string, collection: Collection = 'writing'): string {
  return collection === 'writing'
    ? `steward-review-${slug}`
    : `steward-review-${collection}-${slug}`;
}

export const MCP_HOST = process.env.STEWARD_MCP_HOST ?? '127.0.0.1';
export const MCP_PORT = Number(process.env.STEWARD_MCP_PORT ?? 8765);

export const MCP_ALLOWED_HOSTS = (process.env.STEWARD_MCP_ALLOWED_HOSTS ?? '')
  .split(',')
  .map((host) => host.trim())
  .filter(Boolean);

export function parseWorkflowId(workflowId: string): { slug: string; collection: Collection } {
  const rest = workflowId.replace(/^steward-review-/, '');
  for (const collection of COLLECTIONS) {
    if (collection === 'writing') continue;
    const prefix = `${collection}-`;
    if (rest.startsWith(prefix)) return { slug: rest.slice(prefix.length), collection };
  }
  return { slug: rest, collection: 'writing' };
}
