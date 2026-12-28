export const ROTATE_STEPS = ['issue', 'store', 'push', 'env', 'wait', 'verify', 'retire'] as const;
export type RotateStep = (typeof ROTATE_STEPS)[number];

export interface RotateTarget {
  railwayProject: string;
  railwayService: string;
  railwayEnvironment: string;
  opVault: string;
  readyMarker: string;
}

export interface CredentialSpec {
  name: string;
  target?: Partial<RotateTarget>;
  envVar?: string;
  railwayVariable?: string;
  handCopySteps?: string[];
  needsVariable?: string;
  issuer: 'tcld' | 'manual';
  serviceAccount?: string;
  keyDisplayName?: string;
  pasteLabel: string;
  manualSteps: string[];
  retireSteps?: string[];
  dated: boolean;
  verify: string;
  verifyPlan: string;
  verifyDone: string;
  ready?: { field: string; value: string };
  checkValue(value: string): string | null;
}

export interface RotateState {
  version: 1;
  credential: string;
  startedAt: string;
  done: RotateStep[];
  duration: string;
  newKeyId?: string;
  oldKeyId?: string;
  orphanKeyId?: string;
  deletedKeyIds?: string[];
  expires?: string;
  priorDeploymentId?: string;
  pushedAt?: string;
  deploymentId?: string;
  retireNote?: string;
}

export interface OpField {
  id: string;
  label: string;
  type: string;
  purpose?: string;
  value?: string;
}
export interface OpItem {
  fields: OpField[];
}

export interface TcldKey {
  keyId: string;
  token: string;
  expires?: string;
}
export interface TcldListedKey {
  id: string;
  name?: string;
  expires?: string;
  disabled?: boolean;
  created?: string;
}

export interface RailwayDeployment {
  id: string;
  status: string;
  createdAt: string;
}

export interface RotateDeps {
  now(): Date;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  isoDatePlus(from: Date, days: number): string;
  prompt: {
    secret(label: string): Promise<string>;
    line(label: string, fallback?: string): Promise<string>;
    confirm(label: string): Promise<boolean>;
  };
  state: {
    load(name: string): Promise<RotateState | null>;
    save(name: string, state: RotateState): Promise<void>;
    clear(name: string): Promise<void>;
  };
  hasTcld(): boolean;
  preflight(): Promise<string[]>;
  tcld: {
    resolveServiceAccount(name: string): Promise<string>;
    createKey(args: { serviceAccountId: string; name: string; description: string; duration: string }): Promise<TcldKey>;
    listKeys(serviceAccountId: string): Promise<TcldListedKey[]>;
    deleteKey(keyId: string): Promise<string | undefined>;
  };
  op: {
    readItem(item: string): Promise<OpItem>;
    editItem(item: string, template: { fields: Array<Record<string, unknown>> }): Promise<void>;
  };
  railway: {
    latestDeploymentId(): Promise<string | null>;
    setVariable(name: string, value: string): Promise<void>;
    deployments(): Promise<RailwayDeployment[]>;
    logs(deploymentId: string): Promise<string[]>;
  };
  env: {
    path: string;
    setLine(key: string, value: string): Promise<void | 'kept-reference'>;
  };
  verifiers: Record<string, (value: string) => Promise<void>>;
}

export interface RotateOptions {
  duration: string;
  dryRun: boolean;
  fromOp: boolean;
  restart: boolean;
  serviceAccountId?: string;
}

export interface RotateTimings {
  deployPollMs: number;
  deployTimeoutMs: number;
  readyTimeoutMs: number;
  verifyTimeoutMs: number;
  verifyFirstDelayMs: number;
  verifyMaxDelayMs: number;
  deleteTimeoutMs: number;
  deletePollMs: number;
}
export const DEFAULT_TIMINGS: RotateTimings = {
  deployPollMs: 10_000,
  deployTimeoutMs: 15 * 60_000,
  readyTimeoutMs: 3 * 60_000,
  verifyTimeoutMs: 2 * 60_000,
  verifyFirstDelayMs: 5_000,
  verifyMaxDelayMs: 20_000,
  deleteTimeoutMs: 60_000,
  deletePollMs: 5_000,
};

export class RotateStopped extends Error {
  readonly name = 'RotateStopped';
  constructor(
    readonly step: RotateStep | 'preflight',
    message: string,
    readonly remaining: RotateStep[],
  ) {
    super(message);
  }
}

export interface RotateResult {
  completed: boolean;
  deploymentId?: string;
  newKeyId?: string;
  expires?: string;
  warnings: string[];
  retire: 'deleted' | 'manual' | 'declined' | 'not-applicable' | 'pending';
  remaining: RotateStep[];
}

const DURATION_PATTERN = /^(\d+(\.\d+)?[ywdh])+$/;

export function durationDays(duration: string): number | null {
  if (!DURATION_PATTERN.test(duration)) return null;
  let hours = 0;
  for (const m of duration.matchAll(/(\d+(?:\.\d+)?)([ywdh])/g)) {
    const n = Number(m[1]);
    hours += n * { y: 365 * 24, w: 7 * 24, d: 24, h: 1 }[m[2] as 'y' | 'w' | 'd' | 'h'];
  }
  return Math.ceil(hours / 24);
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of [...secrets].filter((s) => s.length >= 6).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

const isValueName = (name: string): boolean => name.toLowerCase() === 'credential' || name.toLowerCase() === 'password';

function isValueField(f: OpField): boolean {
  return isValueName(f.id) || isValueName(f.label);
}

export function pickValueField(item: OpItem): OpField | null {
  const named = item.fields.filter(isValueField);
  if (named.length > 0) return named.find((f) => f.value) ?? named[0];
  const concealed = item.fields.filter((f) => f.type === 'CONCEALED');
  return concealed.length === 1 ? concealed[0] : null;
}

export function fieldByLabel(item: OpItem, name: string): OpField | undefined {
  const wanted = name.toLowerCase();
  return item.fields.find((f) => f.label.toLowerCase() === wanted || f.id.toLowerCase() === wanted);
}

export function secretValues(item: OpItem): string[] {
  return item.fields
    .filter((f) => f.value && (f.type === 'CONCEALED' || isValueField(f)))
    .map((f) => f.value!);
}

export function expiresValueFor(existing: OpField | undefined, isoDate: string): string {
  if (existing?.value && /^\d{9,}$/.test(existing.value)) {
    return String(Math.floor(Date.parse(`${isoDate}T12:00:00Z`) / 1000));
  }
  return isoDate;
}

export function expiresAsIso(value: string | undefined): string | null {
  if (!value) return null;
  if (/^\d{9,}$/.test(value)) return new Date(Number(value) * 1000).toISOString().slice(0, 10);
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value);
  return m ? m[1] : null;
}

export function buildTemplate(args: {
  item: OpItem;
  valueField: OpField;
  value: string;
  keyId?: string;
  expires?: string;
}): { fields: Array<Record<string, unknown>> } {
  const keep = (existing: OpField, type: string, value: string): Record<string, unknown> => ({
    id: existing.id,
    ...(existing.label ? { label: existing.label } : {}),
    type,
    value,
  });
  const fields: Array<Record<string, unknown>> = [keep(args.valueField, 'CONCEALED', args.value)];
  if (args.expires) {
    const existing = fieldByLabel(args.item, 'expires');
    const value = expiresValueFor(existing, args.expires);
    fields.push(existing ? keep(existing, existing.type, value) : { label: 'expires', type: 'STRING', value });
  }
  if (args.keyId) {
    const existing = fieldByLabel(args.item, 'key_id');
    fields.push(existing ? keep(existing, existing.type, args.keyId) : { label: 'key_id', type: 'STRING', value: args.keyId });
  }
  return { fields };
}

export function readyLineSays(line: string, field: string, value: string): boolean {
  return new RegExp(`${field}"?\\s*[:=]\\s*"?${value}\\b`).test(line);
}

const FAILED_DEPLOYMENT = new Set(['FAILED', 'CRASHED', 'REMOVED', 'SKIPPED']);

export function describePlan(
  spec: CredentialSpec,
  target: RotateTarget,
  options: RotateOptions,
  hasTcld: boolean,
  envPath: string,
): string[] {
  const viaTcld = spec.issuer === 'tcld' && hasTcld && !options.fromOp;
  const lines: string[] = [];
  if (options.fromOp) {
    lines.push(`1. issue: skipped (--from-op). The new value is already in the 1Password item "${spec.name}".`);
    lines.push('2. store: skipped (--from-op).');
  } else if (viaTcld) {
    lines.push(
      `1. issue: tcld apikey create for the ${spec.serviceAccount} service account, duration ${options.duration}.`,
    );
    lines.push(`2. store: write the value, expires and key_id into the 1Password item "${spec.name}" and read it back.`);
  } else {
    const why = spec.issuer === 'manual' ? 'this issuer has no API' : 'tcld is not on PATH';
    lines.push(`1. issue: print the console steps (${why}) and take ${spec.pasteLabel} from a hidden prompt.`);
    lines.push(`2. store: write the value${spec.dated ? ', expires and key_id' : ''} into the 1Password item "${spec.name}" and read it back.`);
  }
  lines.push(
    spec.railwayVariable
      ? `3. push: railway variable set ${spec.railwayVariable} --stdin on ${target.railwayService}/${target.railwayEnvironment}, which redeploys.`
      : spec.handCopySteps
        ? '3. push: print the steps that put the value where it is used, and ask you to confirm.'
        : '3. push: nothing to set. The 1Password item is the only copy.',
  );
  lines.push(
    spec.envVar
      ? `4. env: rewrite the ${spec.envVar} line in ${envPath}, unless it is an op:// reference (the 1Password item is then the local copy).`
      : '4. env: nothing to write. No line in the .env file holds it.',
  );
  lines.push(
    spec.railwayVariable
      ? `5. wait: the new deployment, then its log for the ready line${spec.ready ? ` with ${spec.ready.field}: ${spec.ready.value}` : ''}.`
      : '5. wait: nothing to wait for. No service redeploys.',
  );
  lines.push(`6. verify: ${spec.verifyPlan}`);
  lines.push(
    spec.issuer === 'tcld'
      ? viaTcld
        ? '7. retire: delete the old key with tcld apikey delete, after you confirm.'
        : '7. retire: print the Cloud steps to delete the old key. tcld is absent, so you delete it.'
      : spec.retireSteps
        ? '7. retire: print the steps to delete the old key, and ask you to confirm.'
        : '7. retire: nothing to delete. Regenerating the value at the issuer already ended the old one.',
  );
  return lines;
}

export async function rotateCredential(
  spec: CredentialSpec,
  target: RotateTarget,
  options: RotateOptions,
  deps: RotateDeps,
  timings: RotateTimings = DEFAULT_TIMINGS,
): Promise<RotateResult> {
  const days = durationDays(options.duration);
  if (days === null) {
    throw new RotateStopped('preflight', `--duration ${options.duration} is not a duration. Use forms like 90d or 4d12h.`, [...ROTATE_STEPS]);
  }

  if (options.dryRun) {
    deps.log(`Plan for ${spec.name} (dry run, no call is made):`);
    for (const line of describePlan(spec, target, options, deps.hasTcld(), deps.env.path)) deps.log(`  ${line}`);
    return { completed: false, retire: 'pending', remaining: [...ROTATE_STEPS], warnings: [] };
  }

  const secrets: string[] = [];
  const say = (step: RotateStep, text: string) => deps.log(`  ${step.padEnd(6)} ${redactSecrets(text, secrets)}`);

  const problems = await deps.preflight();
  if (problems.length > 0) {
    throw new RotateStopped('preflight', `Cannot start:\n${problems.map((p) => `  - ${p}`).join('\n')}`, [...ROTATE_STEPS]);
  }

  if (options.restart) await deps.state.clear(spec.name);
  let state = await deps.state.load(spec.name);
  if (state) {
    const left = ROTATE_STEPS.filter((s) => !state!.done.includes(s));
    deps.log(`Resuming ${spec.name} from ${state.startedAt}. Done: ${state.done.join(', ') || 'nothing'}. Left: ${left.join(', ')}.`);
  } else {
    state = { version: 1, credential: spec.name, startedAt: deps.now().toISOString(), done: [], duration: options.duration };
  }
  const st = state;
  const isDone = (s: RotateStep) => st.done.includes(s);
  const remaining = () => ROTATE_STEPS.filter((s) => !st.done.includes(s));
  const finish = async (s: RotateStep) => {
    if (!st.done.includes(s)) st.done.push(s);
    await deps.state.save(spec.name, st);
  };
  const stop = (step: RotateStep, err: unknown): never => {
    const raw = err instanceof Error ? err.message : String(err);
    throw new RotateStopped(step, redactSecrets(raw, secrets), remaining());
  };
  const printSteps = (steps: string[]) => steps.forEach((step, i) => deps.log(`    ${i + 1}. ${step}`));
  const hasTcld = deps.hasTcld();
  let retire: RotateResult['retire'] = 'pending';
  const warnings: string[] = [];
  const warn = (text: string) => {
    warnings.push(text);
    say('store', `WARNING: ${text}`);
  };

  if (st.orphanKeyId && !isDone('store')) {
    deps.log(`An earlier run issued key ${st.orphanKeyId} and did not store it. Nothing holds its value.`);
    if (spec.issuer === 'tcld' && hasTcld) {
      if (await deps.prompt.confirm(`Delete the orphan key ${st.orphanKeyId} now?`)) {
        try {
          await deps.tcld.deleteKey(st.orphanKeyId);
        } catch (err) {
          stop('issue', err);
        }
        st.deletedKeyIds = [...(st.deletedKeyIds ?? []), st.orphanKeyId];
        st.orphanKeyId = undefined;
        await deps.state.save(spec.name, st);
      } else {
        stop('issue', new Error(`Delete key ${st.orphanKeyId} at the issuer, then rerun.`));
      }
    } else {
      stop('issue', new Error(`Delete key ${st.orphanKeyId} in Temporal Cloud, then rerun with --restart.`));
    }
  }

  if (!isDone('store')) {
    let value: string | null = null;
    let keyId: string | undefined;
    let expires: string | undefined;

    if (options.fromOp) {
      say('issue', `skipped: the new value is already in the 1Password item "${spec.name}" (--from-op)`);
    } else if (spec.issuer === 'tcld' && hasTcld) {
      const issueStartedAt = deps.now().getTime();
      let saId: string | undefined;
      try {
        saId = options.serviceAccountId ?? (await deps.tcld.resolveServiceAccount(spec.serviceAccount!));
        say('issue', `creating a ${options.duration} key for service account ${saId}`);
        const made = await deps.tcld.createKey({
          serviceAccountId: saId,
          name: spec.keyDisplayName ?? spec.name,
          description: `Rotated by credential rotate on ${deps.isoDatePlus(deps.now(), 0)}`,
          duration: options.duration,
        });
        secrets.push(made.token);
        value = made.token;
        keyId = made.keyId;
        expires = made.expires ?? deps.isoDatePlus(deps.now(), days);
        st.orphanKeyId = keyId;
        await deps.state.save(spec.name, st);
        say('issue', `issued key ${keyId}, expires ${expires}`);
      } catch (err) {
        if (saId) {
          try {
            const made = (await deps.tcld.listKeys(saId))
              .filter((k) => k.created !== undefined && Date.parse(k.created) >= issueStartedAt - 60_000)
              .sort((a, b) => Date.parse(b.created!) - Date.parse(a.created!));
            if (made.length > 0 && made[0].id !== st.newKeyId) {
              st.orphanKeyId = made[0].id;
              await deps.state.save(spec.name, st);
              say('issue', `key ${made[0].id} was created and its value was not captured; the rerun offers to delete it`);
            }
          } catch {
          }
        }
        stop('issue', err);
      }
    } else {
      deps.log('');
      const why = spec.issuer === 'manual' ? 'This issuer has no API.' : 'tcld is not on PATH.';
      deps.log(`  ${why} Do these steps, then paste the value:`);
      printSteps(spec.manualSteps);
      if (spec.dated) deps.log(`  Expiry date to give it: ${deps.isoDatePlus(deps.now(), days)}.`);
      deps.log('');
      try {
        value = (await deps.prompt.secret(`Paste ${spec.pasteLabel}`)).trim();
        const complaint = spec.checkValue(value);
        if (complaint) throw new Error(`The pasted value is not usable: ${complaint}.`);
        secrets.push(value);
        if (spec.dated) {
          keyId = (await deps.prompt.line('Key id shown beside the key (Enter to skip)', '')).trim() || undefined;
          const entered = (await deps.prompt.line('Expiry date, YYYY-MM-DD', deps.isoDatePlus(deps.now(), days))).trim();
          if (!/^\d{4}-\d{2}-\d{2}$/.test(entered)) throw new Error(`"${entered}" is not a YYYY-MM-DD date.`);
          expires = entered;
        }
      } catch (err) {
        stop('issue', err);
      }
      say('issue', `took ${spec.pasteLabel}${expires ? `, expires ${expires}` : ''}`);
    }

    if (options.fromOp) {
      say('store', 'skipped (--from-op)');
    } else {
      let back: OpItem | undefined;
      let concealedAfter = true;
      try {
        const item = await deps.op.readItem(spec.name);
        secrets.push(...secretValues(item));
        const valueField = pickValueField(item);
        if (!valueField) {
          throw new Error(`The 1Password item "${spec.name}" has no credential or password field, and not exactly one concealed field.`);
        }
        if (!st.oldKeyId) {
          const old = fieldByLabel(item, 'key_id')?.value?.trim();
          if (old && old !== keyId && !st.deletedKeyIds?.includes(old)) st.oldKeyId = old;
        }
        await deps.op.editItem(spec.name, buildTemplate({ item, valueField, value: value!, keyId, expires }));
        back = await deps.op.readItem(spec.name);
        const backField = pickValueField(back);
        if (backField?.value !== value) throw new Error(`The 1Password item "${spec.name}" does not hold the new value after the edit.`);
        concealedAfter = backField.type === 'CONCEALED';
      } catch (err) {
        stop('store', err);
      }
      st.newKeyId = keyId;
      st.expires = expires;
      st.orphanKeyId = undefined;
      await finish('issue');
      await finish('store');
      say('store', `wrote ${spec.name} in the ${target.opVault} vault and read it back${st.oldKeyId ? `; old key id ${st.oldKeyId}` : ''}`);
      if (!concealedAfter) {
        warn(`the item's ${pickValueField(back!)?.id} field is still plain text, not concealed. Set its type to Password in the 1Password app.`);
      }
      if (expires) {
        const readBack = expiresAsIso(fieldByLabel(back!, 'expires')?.value);
        if (readBack !== expires) {
          warn(`the item reads expires as ${readBack ?? 'empty'}, not ${expires}. Set it in the 1Password app.`);
        }
      }
      if (keyId) {
        const readBack = fieldByLabel(back!, 'key_id')?.value?.trim();
        if (readBack !== keyId) {
          warn(`the item reads key_id as ${readBack ?? 'empty'}, not ${keyId}. Set it in the 1Password app, or the next rotation asks which key to retire.`);
        }
      }
    }
    value = null;
    await finish('issue');
    await finish('store');
  } else {
    say('store', 'already done');
  }

  const stored = async (step: RotateStep): Promise<string> => {
    try {
      const field = pickValueField(await deps.op.readItem(spec.name));
      if (!field?.value) throw new Error(`The 1Password item "${spec.name}" holds no value.`);
      secrets.push(field.value);
      return field.value;
    } catch (err) {
      return stop(step, err);
    }
  };

  if (isDone('push')) {
    say('push', 'already done');
  } else if (spec.railwayVariable) {
    const value = await stored('push');
    try {
      st.priorDeploymentId = (await deps.railway.latestDeploymentId()) ?? undefined;
      st.pushedAt = deps.now().toISOString();
      await deps.state.save(spec.name, st);
      await deps.railway.setVariable(spec.railwayVariable, value);
    } catch (err) {
      stop('push', err);
    }
    say('push', `set ${spec.railwayVariable} on ${target.railwayService}/${target.railwayEnvironment}; the service redeploys`);
    await finish('push');
  } else if (spec.handCopySteps) {
    deps.log(`  Copy the new value from the 1Password item "${spec.name}", then do these steps:`);
    printSteps(spec.handCopySteps);
    let placed = false;
    try {
      placed = await deps.prompt.confirm('Is the new value in place?');
    } catch (err) {
      stop('push', err);
    }
    if (!placed) stop('push', new Error('The new value is not in place yet. The old key still works.'));
    say('push', 'you confirmed that the new value is in place');
    await finish('push');
  } else {
    say('push', 'nothing to set: the 1Password item is the only copy');
    await finish('push');
  }

  if (isDone('env')) {
    say('env', 'already done');
  } else if (!spec.envVar) {
    say('env', 'nothing to write: no line in the .env file holds it');
    await finish('env');
  } else {
    const value = await stored('env');
    let kept = false;
    try {
      kept = (await deps.env.setLine(spec.envVar, value)) === 'kept-reference';
    } catch (err) {
      stop('env', err);
    }
    say(
      'env',
      kept
        ? `${spec.envVar} in ${deps.env.path} is a 1Password reference; the item "${spec.name}" is the local copy, so nothing was written`
        : `rewrote the ${spec.envVar} line in ${deps.env.path}`,
    );
    await finish('env');
  }

  if (isDone('wait')) {
    say('wait', `already done: deployment ${st.deploymentId ?? 'none'}`);
  } else if (!spec.railwayVariable) {
    say('wait', 'nothing to wait for: no service redeploys');
    await finish('wait');
  } else {
    try {
      const t0 = Date.now();
      let deployment: RailwayDeployment | undefined;
      let readyLine: string | undefined;
      const pushedAt = Date.parse(st.pushedAt ?? '') || 0;
      while (!readyLine) {
        const all = await deps.railway.deployments();
        deployment = all
          .filter((d) => d.id !== st.priorDeploymentId && Date.parse(d.createdAt) >= pushedAt - 60_000)
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
        if (deployment && FAILED_DEPLOYMENT.has(deployment.status)) {
          throw new Error(`Deployment ${deployment.id} ended ${deployment.status}.`);
        }
        if (deployment) {
          readyLine = (await deps.railway.logs(deployment.id)).find((l) => l.includes(target.readyMarker));
        }
        if (readyLine) break;
        const limit = deployment ? timings.deployTimeoutMs + timings.readyTimeoutMs : timings.deployTimeoutMs;
        if (Date.now() - t0 > limit) {
          throw new Error(
            deployment
              ? `Deployment ${deployment.id} (${deployment.status}) printed no ready line in time.`
              : 'No new Railway deployment appeared in time.',
          );
        }
        await deps.sleep(timings.deployPollMs);
      }
      if (spec.ready && !readyLineSays(readyLine, spec.ready.field, spec.ready.value)) {
        throw new Error(`Deployment ${deployment!.id} is up, but its ready line does not say ${spec.ready.field}: ${spec.ready.value}.`);
      }
      st.deploymentId = deployment!.id;
      say('wait', `deployment ${deployment!.id} is up${spec.ready ? `; ready line says ${spec.ready.field}: ${spec.ready.value}` : ''}`);
    } catch (err) {
      stop('wait', err);
    }
    await finish('wait');
  }

  if (!isDone('verify')) {
    const value = await stored('verify');
    try {
      const t0 = Date.now();
      let delay = timings.verifyFirstDelayMs;
      for (;;) {
        try {
          const verifier = deps.verifiers[spec.verify];
          if (!verifier) throw new Error(`No verify function named ${spec.verify} was supplied.`);
          await verifier(value);
          break;
        } catch (err) {
          if (Date.now() - t0 + delay > timings.verifyTimeoutMs) throw err;
          say('verify', `not yet (${(err instanceof Error ? err.message : String(err)).slice(0, 120)}); retrying in ${Math.round(delay / 1000)}s`);
          await deps.sleep(delay);
          delay = Math.min(delay * 2, timings.verifyMaxDelayMs);
        }
      }
    } catch (err) {
      stop('verify', err);
    }
    say('verify', spec.verifyDone);
    await finish('verify');
  } else {
    say('verify', 'already done');
  }

  if (!isDone('retire')) {
    if (spec.issuer !== 'tcld' && spec.retireSteps) {
      deps.log('  The new key works. Now do these steps:');
      printSteps(spec.retireSteps);
      let gone = false;
      try {
        gone = await deps.prompt.confirm('Is the old key deleted?');
      } catch (err) {
        stop('retire', err);
      }
      retire = gone ? 'deleted' : 'declined';
      say('retire', gone ? 'you confirmed that the old key is deleted' : 'the old key is still in place; rerun this command to be asked again');
      if (gone) await finish('retire');
    } else if (spec.issuer !== 'tcld') {
      retire = 'not-applicable';
      say('retire', 'nothing to delete: regenerating the ping key already ended the old one');
      await finish('retire');
    } else if (!hasTcld) {
      retire = 'manual';
      st.retireNote = 'tcld absent: delete the old key in Temporal Cloud yourself';
      const old = st.oldKeyId ? `key id ${st.oldKeyId}` : 'the key issued before today';
      say('retire', `tcld is absent. In Temporal Cloud, Settings, API keys, delete ${old} on the ${spec.serviceAccount} service account.`);
      await finish('retire');
    } else {
      try {
        let oldId = st.oldKeyId;
        if (oldId) {
          const saId = options.serviceAccountId ?? (await deps.tcld.resolveServiceAccount(spec.serviceAccount!));
          if (!(await deps.tcld.listKeys(saId)).some((k) => k.id === oldId)) {
            say('retire', `the recorded old key ${oldId} is no longer in the service account key list; nothing to delete`);
            oldId = undefined;
            retire = 'not-applicable';
          }
        } else {
          const saId = options.serviceAccountId ?? (await deps.tcld.resolveServiceAccount(spec.serviceAccount!));
          const others = (await deps.tcld.listKeys(saId)).filter((k) => k.id !== st.newKeyId);
          if (others.length === 0) {
            say('retire', 'the service account holds no other key; nothing to delete');
            retire = 'not-applicable';
          } else {
            say('retire', 'the item has no key_id for the old key. The service account holds:');
            others.forEach((k, i) => deps.log(`           ${i + 1}. ${k.id}${k.name ? ` (${k.name})` : ''}${k.expires ? ` expires ${k.expires}` : ''}${k.disabled ? ' (disabled)' : ''}`));
            const pick = (await deps.prompt.line('Number of the old key to delete (Enter to skip)', '')).trim();
            const chosen = /^\d+$/.test(pick) ? others[Number(pick) - 1] : undefined;
            oldId = chosen?.id;
          }
        }
        if (oldId) {
          if (oldId === st.newKeyId) throw new Error('The old key id equals the new key id; refusing to delete it.');
          if (await deps.prompt.confirm(`Delete the old key ${oldId} at Temporal Cloud?`)) {
            const requested = await deps.tcld.deleteKey(oldId);
            retire = 'deleted';
            say('retire', `delete requested for old key ${oldId}${requested ? ` (issuer state: ${requested})` : ''}`);
            await finish('retire');
            try {
              const saId = options.serviceAccountId ?? (await deps.tcld.resolveServiceAccount(spec.serviceAccount!));
              const t0 = Date.now();
              let gone = false;
              for (;;) {
                if (!(await deps.tcld.listKeys(saId)).some((k) => k.id === oldId)) {
                  gone = true;
                  break;
                }
                if (Date.now() - t0 + timings.deletePollMs > timings.deleteTimeoutMs) break;
                await deps.sleep(timings.deletePollMs);
              }
              say(
                'retire',
                gone
                  ? `old key ${oldId} no longer appears in the service account key list`
                  : `old key ${oldId} is still listed after ${Math.round(timings.deleteTimeoutMs / 1000)}s; the issuer finishes the delete on its own, so check the list later`,
              );
            } catch (err) {
              say('retire', `could not confirm the delete (${err instanceof Error ? err.message : String(err)}); the request was sent`);
            }
          } else {
            retire = 'declined';
            say('retire', `left old key ${oldId} in place; rerun this command to be asked again`);
          }
        } else if (retire !== 'not-applicable') {
          retire = 'declined';
          say('retire', 'no key chosen; rerun this command to be asked again');
        } else {
          await finish('retire');
        }
      } catch (err) {
        stop('retire', err);
      }
    }
  } else {
    say('retire', 'already done');
  }

  const completed = isDone('retire');
  if (completed) await deps.state.clear(spec.name);
  return {
    completed,
    deploymentId: st.deploymentId,
    newKeyId: st.newKeyId,
    expires: st.expires,
    retire: retire === 'pending' ? 'not-applicable' : retire,
    remaining: remaining(),
    warnings,
  };
}
