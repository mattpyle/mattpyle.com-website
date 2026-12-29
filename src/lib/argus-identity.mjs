import signingKeys from '../data/argus-signing-keys.json' with { type: 'json' };
import { buildDirectory } from './steward-identity.mjs';

export const ARGUS_DIRECTORY_PATH = '/.well-known/argus/http-message-signatures-directory';
export const ARGUS_SIGNATURE_AGENT_CARD_PATH = '/.well-known/argus/signature-agent-card';

export const ARGUS_USER_AGENT =
  'Mozilla/5.0 (compatible; Argus site inspector; +https://www.mattpyle.com/argus)';
export const ARGUS_AGENT_TOKEN = 'argus';

/**
 * @returns {{ keys: Array<Record<string, string>> }}
 */
export function buildArgusDirectory(keys = signingKeys.keys) {
  return buildDirectory(keys);
}

/**
 * @param {string} origin
 */
export function buildArgusSignatureAgentCard(origin) {
  const base = origin.replace(/\/+$/, '');
  return {
    client_id: `${base}${ARGUS_SIGNATURE_AGENT_CARD_PATH}`,
    client_name: 'Argus',
    client_uri: `${base}/argus/`,
    jwks_uri: `${base}${ARGUS_DIRECTORY_PATH}`,
    web_bot_auth: {
      'expected-user-agent': ARGUS_USER_AGENT,
      'rfc9309-product-token': ARGUS_AGENT_TOKEN,
      'rfc9309-compliance': true,
      trigger: 'crawler',
      'targeted-content':
        'Site inspection: pages, robots.txt, sitemaps, llms.txt, markdown versions of pages, feeds and the well-known discovery documents',
      'rate-control': 'robots.txt Disallow for the argus token; Argus then requests only robots.txt',
      'known-urls': ['/robots.txt', '/', '/sitemap.xml', '/llms.txt', '/.well-known/*'],
    },
  };
}
