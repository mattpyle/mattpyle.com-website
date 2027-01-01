import signingKeys from '../data/steward-signing-keys.json' with { type: 'json' };
import { STEWARD_AGENT_TOKEN } from './steward-identity.mjs';
import { OWN_SIGNERS, verifiersFromKeySet, verifyRequestSignature } from './web-bot-auth.mjs';

const STEWARD_SIGNER = OWN_SIGNERS.find(({ family }) => family === STEWARD_AGENT_TOKEN)?.identifier;

/**
 * @param {Request} request
 * @param {{ keySet?: unknown, now?: Date }} [options]
 * @returns {Promise<boolean>}
 */
export async function isSignedBySteward(request, { keySet = signingKeys, now } = {}) {
  const signer = await verifyRequestSignature(request, {
    now,
    verifiersFor: async ({ identifier }) => (identifier === STEWARD_SIGNER ? verifiersFromKeySet(keySet) : null),
  });
  return signer !== null;
}
