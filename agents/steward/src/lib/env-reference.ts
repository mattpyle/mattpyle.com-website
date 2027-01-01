import { OP_REFERENCE_PREFIX } from './shim-decision.mjs';

export function isOpReference(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().replace(/^["']/, '').startsWith(OP_REFERENCE_PREFIX);
}

export function unresolvedReferenceRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  const name = Object.keys(env).find((key) => isOpReference(env[key]));
  if (name === undefined) return null;
  return (
    `Refusing to start: ${name} is still a 1Password reference (op://...), so Steward would use the ` +
    'reference text as the credential. Run the command through `steward <verb>`, which resolves ' +
    'references with `op run`, and not through `npx tsx`, `node --env-file` or an editor run button. ' +
    'If `steward` is not on PATH, run `npm link` once in agents/steward.'
  );
}

export interface OpLocation {
  vault: string;
  item: string;
}

export function parseOpReference(value: string | undefined): OpLocation | null {
  if (value === undefined || !isOpReference(value)) return null;
  const [vault, item] = value
    .trim()
    .replace(/^["']|["']$/g, '')
    .slice(OP_REFERENCE_PREFIX.length)
    .split('/');
  return vault && item ? { vault, item } : null;
}

function envLineValue(text: string, key: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    if (trimmed.slice(0, eq).trim() !== key) continue;
    return trimmed.slice(eq + 1);
  }
  return undefined;
}

export function envLineIsReference(text: string, key: string): boolean {
  return isOpReference(envLineValue(text, key));
}

export function envLineReference(text: string, key: string): OpLocation | null {
  return parseOpReference(envLineValue(text, key));
}
