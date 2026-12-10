import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DefaultLogger, Worker, bundleWorkflowCode, type Logger, type WorkflowBundleOption } from '@temporalio/worker';
import { sendHealthPing } from './health-ping.js';
import { log } from './logger.js';

export type BundleRole = 'default' | 'public';

export const BUNDLE_ROLES: readonly BundleRole[] = ['default', 'public'];

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));

export const WORKFLOW_BUNDLE_DIR = path.join(packageRoot, '.workflow-bundles');

export const WORKFLOW_ENTRIES: Readonly<Record<BundleRole, string>> = {
  default: path.join(packageRoot, 'src', 'workflows', 'index.ts'),
  public: path.join(packageRoot, 'src', 'workflows', 'public-audit.ts'),
};

const BUNDLE_FILE_NAMES: Readonly<Record<BundleRole, string>> = {
  default: 'default.js',
  public: 'public.js',
};

export const BUNDLE_FIXTURES: Readonly<Record<BundleRole, string>> = {
  default: path.join(packageRoot, 'tests', 'fixtures', 'histories', 'phase1c-build-audit.json'),
  public: path.join(packageRoot, 'tests', 'fixtures', 'histories', 'stage3-audit-site-fanout.json'),
};

export const PREBUILT_BUNDLES_ENV = 'STEWARD_WORKFLOW_BUNDLES';
export const PREBUILT_BUNDLES_VALUE = 'prebuilt';

export function bundleFilePath(role: BundleRole, dir: string = WORKFLOW_BUNDLE_DIR): string {
  return path.resolve(dir, BUNDLE_FILE_NAMES[role]);
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export interface WrittenBundle {
  role: BundleRole;
  file: string;
  sha256: string;
  bytes: number;
}

export async function writeWorkflowBundles(
  dir: string = WORKFLOW_BUNDLE_DIR,
  logger: Logger = new DefaultLogger('WARN'),
): Promise<WrittenBundle[]> {
  await fs.mkdir(dir, { recursive: true });
  const written: WrittenBundle[] = [];
  for (const role of BUNDLE_ROLES) {
    const { code } = await bundleWorkflowCode({ workflowsPath: WORKFLOW_ENTRIES[role], logger });
    const file = bundleFilePath(role, dir);
    await fs.writeFile(file, code, 'utf8');
    written.push({ role, file, sha256: sha256(code), bytes: Buffer.byteLength(code) });
  }
  return written;
}

export interface CheckedBundle {
  role: BundleRole;
  file: string;
  fixture: string;
}

async function fixtureWorkflowId(fixture: string): Promise<string> {
  const idsFile = path.join(path.dirname(fixture), 'workflow-ids.json');
  const ids = JSON.parse(await fs.readFile(idsFile, 'utf8')) as Record<string, string>;
  const id = ids[path.basename(fixture)];
  if (!id) throw new Error(`${idsFile} has no workflow ID for ${path.basename(fixture)}`);
  return id;
}

export async function checkWorkflowBundles(dir: string = WORKFLOW_BUNDLE_DIR): Promise<CheckedBundle[]> {
  const checked: CheckedBundle[] = [];
  for (const role of BUNDLE_ROLES) {
    const file = bundleFilePath(role, dir);
    await fs.access(file);
    const fixture = BUNDLE_FIXTURES[role];
    const history: unknown = JSON.parse(await fs.readFile(fixture, 'utf8'));
    await Worker.runReplayHistory({ workflowBundle: { codePath: file } }, history, await fixtureWorkflowId(fixture));
    checked.push({ role, file, fixture });
  }
  return checked;
}

export interface HostedBundle {
  option: WorkflowBundleOption;
  source: 'file' | 'built at start';
  file?: string;
  sha256: string;
  reason?: string;
  fallback: boolean;
}

export interface ResolveHostedBundleDeps {
  dir?: string;
  logger?: Logger;
  readFile?: (file: string) => Promise<Buffer>;
  bundle?: (entry: string, logger: Logger) => Promise<{ code: string }>;
  send?: typeof sendHealthPing;
}

export function describeBundle(bundle: HostedBundle): { source: HostedBundle['source']; file?: string; sha256: string; reason?: string } {
  return {
    source: bundle.source,
    ...(bundle.file ? { file: bundle.file } : {}),
    sha256: bundle.sha256,
    ...(bundle.reason ? { reason: bundle.reason } : {}),
  };
}

async function buildAtStart(
  role: BundleRole,
  reason: string,
  fallback: boolean,
  deps: ResolveHostedBundleDeps,
): Promise<HostedBundle> {
  const logger = deps.logger ?? new DefaultLogger('WARN');
  const bundle = deps.bundle ?? ((entry: string, each: Logger) => bundleWorkflowCode({ workflowsPath: entry, logger: each }));
  const { code } = await bundle(WORKFLOW_ENTRIES[role], logger);
  return { option: { code }, source: 'built at start', sha256: sha256(code), reason, fallback };
}

export async function resolveHostedBundle(
  role: BundleRole,
  env: Record<string, string | undefined>,
  deps: ResolveHostedBundleDeps = {},
): Promise<HostedBundle> {
  if (env[PREBUILT_BUNDLES_ENV] !== PREBUILT_BUNDLES_VALUE) {
    const reason = `not in the image: ${PREBUILT_BUNDLES_ENV} is not "${PREBUILT_BUNDLES_VALUE}"`;
    log.info({ role, reason }, 'workflow bundle built at start');
    return buildAtStart(role, reason, false, deps);
  }
  const file = bundleFilePath(role, deps.dir);
  try {
    const bytes = await (deps.readFile ?? fs.readFile)(file);
    return { option: { codePath: file }, source: 'file', file, sha256: sha256(bytes), fallback: false };
  } catch (err) {
    const reason = `${file} could not be read: ${err instanceof Error ? err.message : String(err)}`;
    log.error({ role, file, reason }, 'workflow bundle: the image has no readable bundle file; building it at start');
    void (deps.send ?? sendHealthPing)('run-shape', {
      ok: false,
      summary: `workflow bundle: ${reason}; the ${role} worker built its bundle at start and serves`,
    }).catch(() => undefined);
    return buildAtStart(role, reason, true, deps);
  }
}

export async function prepareHostedWorkflows<G>(steps: {
  resolve: () => Promise<HostedBundle>;
  gate: (bundle: HostedBundle) => Promise<G>;
}): Promise<{ bundle: HostedBundle; gate: G }> {
  const bundle = await steps.resolve();
  const gate = await steps.gate(bundle);
  return { bundle, gate };
}
