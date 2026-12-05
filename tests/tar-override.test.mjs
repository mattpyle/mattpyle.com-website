import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import test from 'node:test';

const adapterRequire = createRequire(import.meta.resolve('@astrojs/vercel'));
const nftRequire = createRequire(adapterRequire.resolve('@vercel/nft'));

test('tar 8 is safe under node-pre-gyp only while loading @vercel/nft loads no module from tar', (t) => {
  const loaded = [];
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      loaded.push(url);
      return nextLoad(url, context);
    },
  });
  t.after(() => hooks.deregister());

  adapterRequire('@vercel/nft');

  assert.ok(
    loaded.some((url) => url.includes('/node_modules/@mapbox/node-pre-gyp/')),
    'the load hook saw no node-pre-gyp module, so this test can prove nothing about tar',
  );
  assert.deepEqual(
    loaded.filter((url) => url.includes('/node_modules/tar/')),
    [],
    'loading @vercel/nft now loads tar, and tar 8 breaks node-pre-gyp calls: the tar override in package.json is no longer safe',
  );
});

test('the tar override stays only while @mapbox/node-pre-gyp asks a tar range that leaves out version 8', () => {
  const preGypRequire = createRequire(nftRequire.resolve('@mapbox/node-pre-gyp/package.json'));
  const { version, dependencies } = preGypRequire('./package.json');
  const semver = preGypRequire('semver');
  const range = dependencies?.tar;

  assert.ok(
    range && !semver.intersects(range, '>=8.0.0'),
    `@mapbox/node-pre-gyp ${version} asks tar ${range ? `"${range}"` : 'nowhere'}. ` +
      'Remove the "@mapbox/node-pre-gyp" entry from "overrides" in package.json, then regenerate package-lock.json.',
  );
});
