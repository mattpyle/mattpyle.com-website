import { createHash } from 'node:crypto';

/**
 * @param {{ url: string, privateJwk: { kty: string, crv: string, x: string, d: string }, agent: string, memberValue: string, label?: string, ua?: string, now: Date }} options
 */
export async function signedWithAnyAgent({ url, privateJwk, agent, memberValue, label = 'sig1', ua = 'curl/8.7.1', now }) {
  const target = new URL(url);
  const created = Math.floor(now.getTime() / 1000);
  const keyid = createHash('sha256')
    .update(`{"crv":"Ed25519","kty":"OKP","x":"${privateJwk.x}"}`)
    .digest('base64url');
  const agentComponent = agent.trim().startsWith('"') ? '"signature-agent"' : `"signature-agent";key="${label}"`;
  const signatureParams =
    `("@authority" "@path" ${agentComponent});created=${created};expires=${created + 300}` +
    `;keyid="${keyid}";alg="ed25519";tag="web-bot-auth"`;
  const base = [
    `"@authority": ${target.host}`,
    `"@path": ${target.pathname}`,
    `${agentComponent}: ${memberValue}`,
    `"@signature-params": ${signatureParams}`,
  ].join('\n');
  const key = await crypto.subtle.importKey('jwk', privateJwk, { name: 'Ed25519' }, false, ['sign']);
  const signature = Buffer.from(await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(base))).toString('base64');
  return new Request(url, {
    headers: {
      'User-Agent': ua,
      'Signature-Agent': agent,
      'Signature-Input': `${label}=${signatureParams}`,
      Signature: `${label}=:${signature}:`,
    },
  });
}
