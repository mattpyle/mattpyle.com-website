import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

export const SIGNING_KEY_ENV = 'STEWARD_WEB_BOT_AUTH_KEY';

export const SIGNATURE_AGENT_CARD_URL = 'https://www.mattpyle.com/.well-known/signature-agent-card';

export const SIGNATURE_LABEL = 'sig1';

export const SIGNATURE_LIFETIME_SECONDS = 300;

const COVERED_COMPONENTS = ['@method', '@authority', '@path'] as const;

export interface PublicJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
  kid: string;
  use: 'sig';
}

export interface RequestSigner {
  readonly keyid: string;
  readonly publicJwk: PublicJwk;
  headersFor(url: URL, method: string, now?: Date): Record<string, string>;
}

export function jwkThumbprint(x: string): string {
  return createHash('sha256').update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest('base64url');
}

export function signatureAgentMember(): string {
  return `"${SIGNATURE_AGENT_CARD_URL}";type=cimd`;
}

function authorityOf(url: URL): string {
  return url.host.toLowerCase();
}

export function signatureBase(
  url: URL,
  method: string,
  params: { created: number; expires: number; keyid: string; nonce: string },
): { base: string; signatureParams: string } {
  const componentList = [
    ...COVERED_COMPONENTS.map((name) => `"${name}"`),
    `"signature-agent";key="${SIGNATURE_LABEL}"`,
  ].join(' ');
  const signatureParams =
    `(${componentList});created=${params.created};expires=${params.expires}` +
    `;keyid="${params.keyid}";alg="ed25519";nonce="${params.nonce}";tag="web-bot-auth"`;
  const lines = [
    `"@method": ${method.toUpperCase()}`,
    `"@authority": ${authorityOf(url)}`,
    `"@path": ${url.pathname || '/'}`,
    `"signature-agent";key="${SIGNATURE_LABEL}": ${signatureAgentMember()}`,
    `"@signature-params": ${signatureParams}`,
  ];
  return { base: lines.join('\n'), signatureParams };
}

export function signerFromJwk(jwk: unknown): RequestSigner {
  if (!jwk || typeof jwk !== 'object') throw new Error('the signing key is not a JWK object');
  const { kty, crv, x, d } = jwk as Record<string, unknown>;
  if (kty !== 'OKP' || crv !== 'Ed25519' || typeof x !== 'string' || typeof d !== 'string') {
    throw new Error('the signing key must be an Ed25519 private JWK: kty "OKP", crv "Ed25519", x and d');
  }
  const privateKey: KeyObject = createPrivateKey({ key: { kty, crv, x, d }, format: 'jwk' });
  const keyid = jwkThumbprint(x);
  const publicJwk: PublicJwk = { kty: 'OKP', crv: 'Ed25519', x, kid: keyid, use: 'sig' };

  return {
    keyid,
    publicJwk,
    headersFor(url, method, now = new Date()) {
      const created = Math.floor(now.getTime() / 1000);
      const params = {
        created,
        expires: created + SIGNATURE_LIFETIME_SECONDS,
        keyid,
        nonce: randomBytes(64).toString('base64'),
      };
      const { base, signatureParams } = signatureBase(url, method, params);
      const signature = sign(null, Buffer.from(base, 'utf8'), privateKey).toString('base64');
      return {
        'signature-agent': `${SIGNATURE_LABEL}=${signatureAgentMember()}`,
        'signature-input': `${SIGNATURE_LABEL}=${signatureParams}`,
        signature: `${SIGNATURE_LABEL}=:${signature}:`,
      };
    },
  };
}

let warned = false;

export function signerFromEnv(env: Record<string, string | undefined> = process.env): RequestSigner | null {
  const raw = env[SIGNING_KEY_ENV]?.trim();
  if (!raw) return null;
  try {
    return signerFromJwk(JSON.parse(raw));
  } catch (err) {
    if (!warned) {
      warned = true;
      console.warn(
        `[steward] ${SIGNING_KEY_ENV} is set but unusable, so requests go unsigned: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }
}

export function generateSigningKey(): { privateJwk: Record<string, string>; publicJwk: PublicJwk } {
  const { privateKey } = generateKeyPairSync('ed25519');
  const { x, d } = privateKey.export({ format: 'jwk' }) as { x: string; d: string };
  const privateJwk = { kty: 'OKP', crv: 'Ed25519', x, d };
  return { privateJwk, publicJwk: signerFromJwk(privateJwk).publicJwk };
}
