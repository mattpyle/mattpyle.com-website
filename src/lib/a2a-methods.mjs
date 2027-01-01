import { countWord, joinAnd } from './count-words.mjs';

export const A2A_METHOD_PHRASES = Object.freeze([
  Object.freeze({ name: 'SendMessage', phrase: null }),
  Object.freeze({ name: 'SendStreamingMessage', phrase: 'the same send as a stream of events' }),
  Object.freeze({ name: 'GetTask', phrase: 'polling a Task' }),
  Object.freeze({ name: 'CancelTask', phrase: 'canceling a Steward task that is still open' }),
]);

export const A2A_METHODS = Object.freeze(A2A_METHOD_PHRASES.map((method) => method.name));

export { countWord, joinAnd };

export function methodsClause() {
  return A2A_METHOD_PHRASES.map(({ name, phrase }) => (phrase ? `${name} for ${phrase}` : name)).join('; ');
}

export function methodsQuoted() {
  const items = A2A_METHOD_PHRASES.map(({ name, phrase }) => (phrase ? `"${name}" for ${phrase}` : `"${name}"`));
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

export function methodsPlain() {
  return joinAnd([...A2A_METHODS]);
}
