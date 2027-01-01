import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const adapterRequire = createRequire(import.meta.resolve('@astrojs/vercel'));
const nftRequire = createRequire(adapterRequire.resolve('@vercel/nft/package.json'));

test('the glob override stays only while @vercel/nft asks a glob range that leaves out version 15', () => {
  const { version, dependencies } = nftRequire('./package.json');
  const semver = createRequire(nftRequire.resolve('@mapbox/node-pre-gyp/package.json'))('semver');
  const range = dependencies?.glob;

  assert.ok(
    range && !semver.intersects(range, '>=15.0.0'),
    `@vercel/nft ${version} asks glob ${range ? `"${range}"` : 'nowhere'}. ` +
      'Remove the "@vercel/nft" entry from "overrides" in package.json, then regenerate package-lock.json.',
  );
});
