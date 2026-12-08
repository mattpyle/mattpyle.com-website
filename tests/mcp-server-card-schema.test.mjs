import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { validate } from '../scripts/lib/json-schema.mjs';

const json = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
const schema = json('scripts/lib/mcp-server-card.schema.json');
const card = json('public/mcp/server-card');
const errorsFor = (value) => validate(value, schema, schema, '', []);
const withRemote = (change) => ({ ...card, remotes: [{ ...card.remotes[0], ...change }] });

test('a mistyped key in the Server Card fails the build instead of being ignored', () => {
  assert.deepEqual(errorsFor(card), []);
  assert.equal(errorsFor({ ...card, descripton: 'x' }).length, 1);
  assert.equal(errorsFor(withRemote({ uri: 'x' })).length, 1);
});

test('the Server Card refuses an address template and a plain-http website, because a client reads it as written', () => {
  assert.equal(errorsFor({ ...card, websiteUrl: 'http://www.mattpyle.com/steward' }).length, 1);
  assert.equal(errorsFor(withRemote({ url: '{origin}/mcp' })).length, 1);
});
