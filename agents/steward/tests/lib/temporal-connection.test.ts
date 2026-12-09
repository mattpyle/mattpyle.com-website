import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTemporalConnection } from '../../src/config.js';

const CLOUD_ADDRESS = 'ns.acct.tmprl.cloud:7233';
const CLOUD_NAMESPACE = 'ns.acct';

test('no API key means the local dev server, plaintext', () => {
  const opts = resolveTemporalConnection('localhost:7233', 'default', '');
  assert.deepEqual(opts, { address: 'localhost:7233' });
});

test('every loopback form the dev server binds is accepted', () => {
  for (const address of ['localhost:7233', '127.0.0.1:7233', '[::1]:7233']) {
    assert.deepEqual(resolveTemporalConnection(address, 'default', ''), { address }, address);
  }
});

test('an API key means Cloud: TLS on, key attached, namespace in the metadata', () => {
  const opts = resolveTemporalConnection(CLOUD_ADDRESS, CLOUD_NAMESPACE, 'secret-key');
  assert.deepEqual(opts, {
    address: CLOUD_ADDRESS,
    tls: true,
    apiKey: 'secret-key',
    metadata: { 'temporal-namespace': CLOUD_NAMESPACE },
  });
});

test('the namespace header is sent even though the namespace endpoint implies it', () => {
  const opts = resolveTemporalConnection(CLOUD_ADDRESS, CLOUD_NAMESPACE, 'secret-key');
  assert.equal(opts.metadata?.['temporal-namespace'], CLOUD_NAMESPACE);
});

test('a remote address with no key is refused, and the error names both fixes', () => {
  assert.throws(
    () => resolveTemporalConnection(CLOUD_ADDRESS, CLOUD_NAMESPACE, ''),
    (err: Error) => {
      assert.match(err.message, /TEMPORAL_API_KEY/);
      assert.match(err.message, /agents\/steward\/\.env/);
      assert.match(err.message, /localhost:7233/);
      return true;
    },
  );
});

test('a hostname that only looks loopback is still refused', () => {
  for (const address of ['localhost.example.com:7233', '127.0.0.1.example.com:7233']) {
    assert.throws(() => resolveTemporalConnection(address, 'default', ''), /TEMPORAL_API_KEY/, address);
  }
});

test('the key never leaks into the address or the metadata', () => {
  const opts = resolveTemporalConnection(CLOUD_ADDRESS, CLOUD_NAMESPACE, 'secret-key');
  assert.equal(opts.address.includes('secret-key'), false);
  assert.equal(JSON.stringify(opts.metadata).includes('secret-key'), false);
});
