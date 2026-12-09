import signingKeys from '../data/steward-signing-keys.json' with { type: 'json' };

export const DIRECTORY_MEDIA_TYPE = 'application/http-message-signatures-directory+json';

export const DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';
export const SIGNATURE_AGENT_CARD_PATH = '/.well-known/signature-agent-card';

export const STEWARD_USER_AGENT = 'steward-audit/0.2.0 (+https://www.mattpyle.com/steward)';
export const STEWARD_AGENT_TOKEN = 'steward-audit';

/**
 * @returns {{ keys: Array<Record<string, string>> }}
 */
export function buildDirectory(keys = signingKeys.keys) {
  return {
    keys: keys.map(({ kty, crv, x, kid }) => ({ kty, crv, x, kid, use: 'sig' })),
  };
}

/**
 * @param {string} origin
 */
export function buildSignatureAgentCard(origin) {
  const base = origin.replace(/\/+$/, '');
  return {
    client_id: `${base}${SIGNATURE_AGENT_CARD_PATH}`,
    client_name: 'Steward',
    client_uri: `${base}/steward/`,
    jwks_uri: `${base}${DIRECTORY_PATH}`,
    web_bot_auth: {
      'expected-user-agent': STEWARD_USER_AGENT,
      'rfc9309-product-token': STEWARD_AGENT_TOKEN,
      'rfc9309-compliance': ['User-Agent', 'Allow', 'Disallow'],
      trigger: 'fetcher',
      'targeted-content':
        'Agent-readiness audit: robots.txt, sitemaps, llms.txt, agents.md, the well-known discovery documents and the headers of a few pages',
      'rate-control': 'robots.txt Disallow for the steward-audit token; one audit then costs one robots.txt fetch',
      'known-urls': ['/robots.txt', '/', '/sitemap.xml', '/llms.txt', '/agents.md', '/.well-known/*'],
    },
  };
}
