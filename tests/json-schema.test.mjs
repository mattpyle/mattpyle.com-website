import assert from 'node:assert/strict';
import test from 'node:test';
import { KEYWORDS, validate } from '../scripts/lib/json-schema.mjs';

const ANNOTATIONS = new Set(['$schema', '$comment', '$defs', '$id', 'title', 'description', 'examples']);

const REJECTS = {
  $ref: { schema: { $ref: '#/$defs/name', $defs: { name: { type: 'string' } } }, bad: 1, good: 'a' },
  anyOf: { schema: { anyOf: [{ type: 'string' }, { type: 'boolean' }] }, bad: 1, good: true },
  type: { schema: { type: 'integer' }, bad: 1.5, good: 2 },
  enum: { schema: { enum: ['a', 'b'] }, bad: 'c', good: 'b' },
  const: { schema: { const: 'a' }, bad: 'b', good: 'a' },
  minItems: { schema: { minItems: 2 }, bad: [1], good: [1, 2] },
  maxItems: { schema: { maxItems: 1 }, bad: [1, 2], good: [1] },
  pattern: { schema: { pattern: '^a+$' }, bad: 'ab', good: 'aa' },
  minLength: { schema: { minLength: 2 }, bad: '😀', good: '😀😀' },
  maxLength: { schema: { maxLength: 1 }, bad: 'ab', good: '😀' },
  minimum: { schema: { minimum: 1 }, bad: 0, good: 1 },
  maximum: { schema: { maximum: 6 }, bad: 7, good: 6 },
  items: { schema: { items: { type: 'string' } }, bad: ['a', 1], good: ['a', 'b'] },
  required: { schema: { required: ['a'] }, bad: { b: 1 }, good: { a: 1 } },
  properties: { schema: { properties: { a: { type: 'string' } } }, bad: { a: 1 }, good: { a: 'x', b: 1 } },
  additionalProperties: {
    schema: { properties: { a: {} }, additionalProperties: false },
    bad: { a: 1, b: 1 },
    good: { a: 1 },
  },
  propertyNames: { schema: { propertyNames: { pattern: '^[a-z]+$' } }, bad: { Ab: 1 }, good: { ab: 1 } },
};

const errorsFor = (schema, value) => validate(value, schema, schema, '', []);

test('every keyword the validator accepts rejects a value that breaks it', () => {
  const unproven = Object.keys(KEYWORDS).filter((keyword) => !ANNOTATIONS.has(keyword) && !REJECTS[keyword]);
  assert.deepEqual(unproven, [], 'a listed keyword needs a fixture here that it rejects');

  for (const [keyword, { schema, bad, good }] of Object.entries(REJECTS)) {
    assert.ok(Object.hasOwn(KEYWORDS, keyword), `${keyword}: fixture for a keyword the validator does not list`);
    assert.notDeepEqual(errorsFor(schema, bad), [], `${keyword}: accepted ${JSON.stringify(bad)}`);
    assert.deepEqual(errorsFor(schema, good), [], `${keyword}: rejected ${JSON.stringify(good)}`);
  }
});

test('a keyword the validator does not list throws instead of passing', () => {
  assert.throws(() => errorsFor({ multipleOf: 2 }, 3), /unimplemented keyword "multipleOf"/);
});

test('an annotation keyword changes no result', () => {
  for (const keyword of ANNOTATIONS) {
    const schema = { type: 'string', [keyword]: keyword === '$defs' ? {} : 'x' };
    assert.deepEqual(errorsFor(schema, 'a'), []);
    assert.notDeepEqual(errorsFor(schema, 1), []);
  }
});

test('a required array may be empty only when its schema says so', () => {
  const schema = (list) => ({ required: ['list'], properties: { list } });
  assert.deepEqual(errorsFor(schema({ minItems: 0 }), { list: [] }), []);
  assert.deepEqual(errorsFor(schema({}), { list: [] }), ['/list: required array is empty']);
});
