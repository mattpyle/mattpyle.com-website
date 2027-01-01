export function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(value, type) {
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number';
  return typeOf(value) === type || (type === 'number' && typeOf(value) === 'integer');
}

const STOP = true;

const at = (path) => path || '/';

const isObject = (value) => typeOf(value) === 'object';

const codePointCount = (value) => [...value].length;

const annotation = () => {};

export const KEYWORDS = {
  $schema: annotation,
  $comment: annotation,
  $defs: annotation,
  $id: annotation,
  title: annotation,
  description: annotation,
  examples: annotation,

  $ref(value, ref, { root, path, errors }) {
    const name = ref.replace('#/$defs/', '');
    const target = root.$defs?.[name];
    if (!target) throw new Error(`${at(path)}: unresolvable $ref ${ref}`);
    validate(value, target, root, path, errors);
    return STOP;
  },

  anyOf(value, branches, { root, path, errors }) {
    const matched = branches.some((branch) => validate(value, branch, root, path, []).length === 0);
    if (!matched) errors.push(`${at(path)}: matches none of the allowed forms`);
    return STOP;
  },

  type(value, type, { path, errors }) {
    if (matchesType(value, type)) return;
    errors.push(`${at(path)}: expected ${type}, got ${typeOf(value)}`);
    return STOP;
  },

  enum(value, allowed, { path, errors }) {
    if (!allowed.includes(value)) errors.push(`${at(path)}: ${JSON.stringify(value)} is not one of ${allowed.join(', ')}`);
  },

  const(value, only, { path, errors }) {
    if (value !== only) errors.push(`${at(path)}: must be ${JSON.stringify(only)}`);
  },

  minItems(value, minimum, { path, errors }) {
    if (Array.isArray(value) && value.length < minimum) errors.push(`${at(path)}: fewer than ${minimum} items`);
  },

  maxItems(value, maximum, { path, errors }) {
    if (Array.isArray(value) && value.length > maximum) errors.push(`${at(path)}: more than ${maximum} items`);
  },

  pattern(value, pattern, { path, errors }) {
    if (typeof value === 'string' && !new RegExp(pattern).test(value)) errors.push(`${at(path)}: does not match ${pattern}`);
  },

  minLength(value, minimum, { path, errors }) {
    if (typeof value !== 'string') return;
    const characters = codePointCount(value);
    if (characters < minimum) errors.push(`${at(path)}: ${characters} characters, under the minimum of ${minimum}`);
  },

  maxLength(value, maximum, { path, errors }) {
    if (typeof value !== 'string') return;
    const characters = codePointCount(value);
    if (characters > maximum) errors.push(`${at(path)}: ${characters} characters, over the maximum of ${maximum}`);
  },

  minimum(value, minimum, { path, errors }) {
    if (typeof value === 'number' && value < minimum) errors.push(`${at(path)}: ${value} is under the minimum of ${minimum}`);
  },

  maximum(value, maximum, { path, errors }) {
    if (typeof value === 'number' && value > maximum) errors.push(`${at(path)}: ${value} is over the maximum of ${maximum}`);
  },

  items(value, items, { root, path, errors }) {
    if (!Array.isArray(value)) return;
    value.forEach((item, index) => validate(item, items, root, `${path}[${index}]`, errors));
  },

  required(value, names, { schema, path, errors }) {
    if (!isObject(value)) return;
    for (const name of names) {
      if (!(name in value)) {
        errors.push(`${at(path)}: missing required property "${name}"`);
        continue;
      }
      const mayBeEmpty = schema.properties?.[name]?.minItems === 0;
      if (Array.isArray(value[name]) && value[name].length === 0 && !mayBeEmpty) errors.push(`${path}/${name}: required array is empty`);
    }
  },

  properties(value, properties, { root, path, errors }) {
    if (!isObject(value)) return;
    for (const [name, child] of Object.entries(value)) {
      if (properties[name]) validate(child, properties[name], root, `${path}/${name}`, errors);
    }
  },

  additionalProperties(value, additional, { schema, root, path, errors }) {
    if (!isObject(value)) return;
    for (const [name, child] of Object.entries(value)) {
      if (schema.properties?.[name]) continue;
      if (additional === false) errors.push(`${path}/${name}: property is not allowed by this schema`);
      else if (additional && typeof additional === 'object') validate(child, additional, root, `${path}/${name}`, errors);
    }
  },

  propertyNames(value, names, { root, path, errors }) {
    if (!isObject(value)) return;
    for (const name of Object.keys(value)) validate(name, names, root, `${path}/${name}`, errors);
  },
};

/**
 * @param {unknown} value
 * @param {object} schema
 * @param {object} root
 * @param {string} path
 * @param {string[]} errors
 */
export function validate(value, schema, root, path = '', errors = []) {
  if (schema.$comment && !schema.$ref && !schema.type && !schema.properties) return errors;

  for (const keyword of Object.keys(schema)) {
    if (!Object.hasOwn(KEYWORDS, keyword)) {
      throw new Error(`${at(path)}: schema uses unimplemented keyword "${keyword}"`);
    }
  }

  const context = { schema, root, path, errors };
  for (const [keyword, handler] of Object.entries(KEYWORDS)) {
    if (!Object.hasOwn(schema, keyword)) continue;
    if (handler(value, schema[keyword], context) === STOP) break;
  }
  return errors;
}
