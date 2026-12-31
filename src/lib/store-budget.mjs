export const DAILY_COMMAND_CAPS = Object.freeze({ visits: 10_000, 'saved-audits': 1_000 });

const KEY_TTL_SECONDS = 2 * 24 * 60 * 60;

/** @typedef {keyof typeof DAILY_COMMAND_CAPS} BudgetName */

/**
 * @param {BudgetName} name
 * @param {string} day
 * @returns {string}
 */
export function budgetKeyFor(name, day) {
  return `budget:v1:${name}:${day}`;
}

/**
 * @template T
 * @param {() => T} create
 * @returns {(fetchImpl: typeof fetch) => T}
 */
export function onePerFetch(create) {
  /** @type {WeakMap<typeof fetch, T>} */
  const held = new WeakMap();
  return (fetchImpl) => {
    const existing = held.get(fetchImpl);
    if (existing !== undefined) return existing;
    const made = create();
    held.set(fetchImpl, made);
    return made;
  };
}

/** @param {BudgetName} name */
function createStoreBudget(name) {
  const cap = DAILY_COMMAND_CAPS[name];
  let owed = 0;
  /** @type {string | null} */
  let chargedDay = null;
  /** @type {string | null} */
  let spentDay = null;

  return {
    /** @param {string} day */
    isSpent: (day) => spentDay === day,
    /** @param {string} day */
    hasCharged: (day) => chargedDay === day,
    /** @param {number} commandCount */
    owe: (commandCount) => {
      owed += commandCount;
    },
    /** @param {string} day */
    bill: (day) => {
      const key = budgetKeyFor(name, day);
      const expiry = chargedDay === day ? [] : [['EXPIRE', key, String(KEY_TTL_SECONDS)]];
      const amount = owed + 1 + expiry.length;
      owed = 0;
      return {
        commands: [['INCRBY', key, String(amount)], ...expiry],
        /** @param {unknown} incrementResult */
        settle: (incrementResult) => {
          const spent = Number(incrementResult);
          if (!Number.isInteger(spent) || spent < amount) {
            owed += amount;
            return;
          }
          chargedDay = day;
          if (spent < cap || spentDay === day) return;
          spentDay = day;
          console.warn(`[store-budget] name="${name}" outcome="daily-cap" spent=${spent} cap=${cap} day="${day}"`);
        },
      };
    },
  };
}

export const visitsBudgetFor = onePerFetch(() => createStoreBudget('visits'));

export const savedAuditsBudgetFor = onePerFetch(() => createStoreBudget('saved-audits'));
