import { SIGNING_KEY_ENV, generateSigningKey, type PublicJwk } from './agent-audit/request-signing.js';

export interface GeneratedKeyPair {
  privateJwk: Record<string, string>;
  publicJwk: PublicJwk;
}

export function describeKeyPair({ privateJwk, publicJwk }: GeneratedKeyPair): string[] {
  return [
    'A new Web Bot Auth key pair for steward-audit. Nothing was written.',
    '',
    `Private key. Store it in the password manager, then set it, as one line, in agents/steward/.env and on the hosted worker:`,
    `${SIGNING_KEY_ENV}=${JSON.stringify(privateJwk)}`,
    '',
    'Public key. Add it to the "keys" array in src/data/steward-signing-keys.json, beside any key still in use:',
    JSON.stringify(publicJwk),
    '',
    `keyid: ${publicJwk.kid}`,
  ];
}

export function runKeysGenerate(opts: { json?: boolean }, write: (line: string) => void = console.log): void {
  const pair = generateSigningKey();
  if (opts.json) {
    write(JSON.stringify(pair));
    return;
  }
  for (const line of describeKeyPair(pair)) write(line);
}
