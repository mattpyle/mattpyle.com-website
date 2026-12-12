import assert from 'node:assert/strict';
import test from 'node:test';
import { readCard, readSchema, validateAgentCard } from '../scripts/validate-a2a-card.mjs';
import { PRODUCTION_ORIGIN } from '../src/data/site-origin.mjs';
import { A2A_METHOD, GET_TASK_METHOD } from '../src/lib/a2a-responder.mjs';
import { ASK_SKILL_ID, AUDIT_SKILL_ID, CONSULTANT_SKILL_ID, SKILL_IDS, routeMessage } from '../src/lib/a2a-audit-skill.mjs';

const schema = readSchema();

test('the published Agent Card conforms to the A2A 1.0 schema', () => {
  assert.deepEqual(validateAgentCard(readCard(), schema), []);
});

test('the card carries none of the 0.x fields the 1.0 schema dropped', () => {
  const card = readCard();
  assert.equal('url' in card, false);
  assert.equal('protocolVersion' in card, false);
  assert.equal(card.supportedInterfaces[0].protocolVersion, '1.0');
});

test('the validator rejects the 0.x field spellings rather than ignoring them', () => {
  const errors = validateAgentCard(
    { ...readCard(), url: `${PRODUCTION_ORIGIN}/a2a`, protocolVersion: '1.0' },
    schema
  );
  assert.deepEqual(errors.sort(), [
    '/protocolVersion: property is not allowed by this schema',
    '/url: property is not allowed by this schema',
  ]);
});

test('the validator catches a card that drifts from the endpoint', () => {
  const card = readCard();
  const errors = validateAgentCard(
    { ...card, supportedInterfaces: [{ ...card.supportedInterfaces[0], url: 'https://example.com/a2a' }] },
    schema
  );
  assert.deepEqual(errors, [
    `supportedInterfaces[0].url: expected ${PRODUCTION_ORIGIN}/a2a, got https://example.com/a2a`,
  ]);
});

test('the validator holds the capabilities to what the responder implements', () => {
  const card = readCard();
  assert.equal(card.capabilities.streaming, true, 'the endpoint answers SendStreamingMessage');
  assert.deepEqual(
    validateAgentCard({ ...card, capabilities: { ...card.capabilities, streaming: false } }, schema),
    ['capabilities.streaming: the responder answers SendStreamingMessage; must be true']
  );
  assert.deepEqual(
    validateAgentCard({ ...card, capabilities: { pushNotifications: false, extendedAgentCard: false } }, schema),
    ['capabilities.streaming: the responder answers SendStreamingMessage; must be true']
  );
  assert.deepEqual(
    validateAgentCard({ ...card, capabilities: { ...card.capabilities, pushNotifications: true } }, schema),
    ['capabilities.pushNotifications: the responder does not implement this; must be false']
  );
});

test('the vendored schema takes camelCase only, as specification section 5.5 requires of JSON', () => {
  const names = (node) =>
    node && typeof node === 'object' ? [...Object.keys(node.properties ?? {}), ...Object.values(node).flatMap(names)] : [];
  assert.deepEqual(names(schema).filter((name) => name.includes('_')), []);
});

test('the vendored schema adds back the required fields that the published bundle drops, and refuses an empty one', () => {
  const card = readCard();
  assert.deepEqual(validateAgentCard({ ...card, defaultInputModes: [] }, schema), [
    '/defaultInputModes: required array is empty',
  ]);

  const { skills, ...withoutSkills } = card;
  assert.ok(
    validateAgentCard(withoutSkills, schema).includes('/: missing required property "skills"')
  );
});

test('the card declares exactly the skills the endpoint dispatches', () => {
  const card = readCard();
  assert.deepEqual(card.skills.map((skill) => skill.id), [...SKILL_IDS]);

  const errors = validateAgentCard(
    { ...card, skills: [...card.skills, { id: 'explain-finding', name: 'x', description: 'y' }] },
    schema
  );
  assert.deepEqual(errors, [
    'skills: expected exactly [consult-on-a-site, audit-a-site, ask-about-site], found [consult-on-a-site, audit-a-site, ask-about-site, explain-finding]',
  ]);
});

test('the audit skill advertises both methods a caller needs and both output modes', () => {
  const audit = readCard().skills.find((skill) => skill.id === AUDIT_SKILL_ID);
  assert.match(audit.description, new RegExp(GET_TASK_METHOD));
  assert.match(audit.description, /TASK_STATE_COMPLETED/);
  assert.deepEqual(audit.outputModes, ['text/markdown', 'application/json']);
});

test('the card is Steward, and nothing in it says webmaster', () => {
  const card = readCard();
  assert.equal(card.name, 'Steward');
  assert.doesNotMatch(JSON.stringify(card), /webmaster|retro/i);
});

test('the first skill is the one a message that names no skill reaches, and its examples reach it', () => {
  const card = readCard();
  assert.equal(card.skills[0].id, CONSULTANT_SKILL_ID);
  assert.ok(card.skills.flatMap((skill) => skill.examples ?? []).length > 0, 'found no example on any skill');
  for (const example of card.skills[0].examples) {
    assert.equal(routeMessage({}, example, { model: true }).skill, CONSULTANT_SKILL_ID, example);
  }
  for (const word of ['artifact', 'contextId', 'TASK_STATE_COMPLETED', 'TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_WORKING', 'CancelTask', 'returnImmediately']) {
    assert.ok(card.skills[0].description.includes(word), word);
  }
});

test('the two skills with no model say they are reached by name', () => {
  const card = readCard();
  for (const id of [AUDIT_SKILL_ID, ASK_SKILL_ID]) {
    const skill = card.skills.find((entry) => entry.id === id);
    assert.ok(skill.description.includes(`{"skill": "${id}"}`), id);
    assert.match(skill.description, /no model/, id);
  }
});

test("every audit example the card publishes routes to the audit skill, named or by wording", () => {
  const card = readCard();
  assert.ok(card.skills.flatMap((skill) => skill.examples ?? []).length > 0, 'found no example on any skill');
  const audit = card.skills.find((skill) => skill.id === AUDIT_SKILL_ID);
  for (const example of audit.examples) {
    const named = routeMessage({ message: { metadata: { skill: AUDIT_SKILL_ID } } }, example, { model: true });
    assert.equal(named.skill, AUDIT_SKILL_ID);
    assert.ok(named.target, `"${example}" should name a target when the skill is named`);
    const route = routeMessage({}, example);
    assert.equal(route.skill, AUDIT_SKILL_ID, `"${example}" should route to the audit skill`);
    assert.ok(route.target, `"${example}" should name a target`);
  }
});

test('no ask-about-site example is caught by the audit skill', () => {
  const card = readCard();
  assert.ok(card.skills.flatMap((skill) => skill.examples ?? []).length > 0, 'found no example on any skill');
  const ask = card.skills.find((skill) => skill.id === ASK_SKILL_ID);
  for (const example of ask.examples) {
    assert.equal(routeMessage({}, example).skill, ASK_SKILL_ID, `"${example}" must stay unchanged`);
  }
});

test('the card documents the endpoint the responder actually answers on', () => {
  const card = readCard();
  const jsonrpc = card.supportedInterfaces.find((entry) => entry.protocolBinding === 'JSONRPC');
  assert.equal(jsonrpc.url, `${PRODUCTION_ORIGIN}/a2a`);
  assert.equal(A2A_METHOD, 'SendMessage');
});

test('the card declares no security scheme, because the vendored schema does not check one', () => {
  const card = readCard();
  const declared = [card.securitySchemes, card.securityRequirements, ...card.skills.map((skill) => skill.securityRequirements)];
  assert.ok(
    declared.every((value) => value === undefined),
    'vendor SecurityScheme and SecurityRequirement into scripts/lib/a2a-agent-card.schema.json before the card declares either'
  );
});
