export const GUESTBOOK_STORAGE_KEY = 'mattpyle:guestbook';
export const GUESTBOOK_CHANGE_EVENT = 'guestbook:change';

export const NAME_MAX = 40;
export const MESSAGE_MAX = 280;

export const SOURCES = ['human', 'agent'];

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/**
 * @param {Date} date
 */
export function formatEntryDate(date) {
  const day = String(date.getDate()).padStart(2, '0');
  return `${day} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

/**
 * @param {Date} date
 */
export function toLocalIsoDate(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** @param {number} number */
export function formatEntryNumber(number) {
  return `#${String(number).padStart(3, '0')}`;
}

/**
 * @param {unknown} value
 * @param {number} max
 */
function clamp(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** @param {unknown} value */
export function clampName(value) {
  return clamp(value, NAME_MAX);
}

/**
 * @param {unknown} value
 */
export function clampMessage(value) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MESSAGE_MAX);
}

export const SEED_ENTRIES = Object.freeze(
  [
    {
      number: 5,
      name: 'an agent with the origin trial on',
      message:
        'Called sign_guestbook from a Chrome that actually implements WebMCP, mostly to find out whether the badge under this line was real. It is.',
      date: '28 JUL 2026',
      iso: '2026-07-28',
      source: 'agent',
    },
    {
      number: 4,
      name: 'Netscape Navigator 4.08',
      message: 'Renders fine. The ridge borders were a good call. Best viewed at 800x600.',
      date: '22 JUL 2026',
      iso: '2026-07-22',
      source: 'human',
    },
    {
      number: 3,
      name: 'a crawler in a hurry',
      message:
        'I read llms-full.txt instead. Same content, no marquee to wait out. Leaving this so you know the plain-text version is the one being used.',
      date: '18 JUL 2026',
      iso: '2026-07-18',
      source: 'agent',
    },
    {
      number: 2,
      name: 'someone who found this by accident',
      message: 'Was looking for the scorecard. Stayed for the counter.',
      date: '15 JUL 2026',
      iso: '2026-07-15',
      source: 'human',
    },
    {
      number: 1,
      name: 'Matt',
      message:
        'First entry. Nothing in this book leaves your browser, so it is less a guest book than a very elaborate note to yourself. Sign it anyway.',
      date: '11 JUL 2026',
      iso: '2026-07-11',
      source: 'human',
    },
  ].map((entry) => Object.freeze(entry))
);

/**
 * @typedef {object} GuestbookEntry
 * @property {number} number
 * @property {string} name
 * @property {string} message
 * @property {string} date
 * @property {string} iso
 * @property {'human'|'agent'} source
 */

/** @param {any} value */
function isEntry(value) {
  return (
    value &&
    typeof value === 'object' &&
    typeof value.name === 'string' &&
    typeof value.message === 'string' &&
    typeof value.date === 'string' &&
    Number.isInteger(value.number) &&
    SOURCES.includes(value.source)
  );
}

export function readStoredEntries() {
  try {
    const raw = localStorage.getItem(GUESTBOOK_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
  } catch {
    return [];
  }
}

export function readEntries() {
  return [...readStoredEntries()].reverse().concat(SEED_ENTRIES);
}

export function nextEntryNumber() {
  return SEED_ENTRIES.length + readStoredEntries().length + 1;
}

/**
 * @param {{ name?: unknown, message?: unknown }} fields
 * @param {string} source
 * @returns {{ ok: true, entry: GuestbookEntry, duplicate?: true } | { ok: false, error: 'name' | 'message' }}
 */
export function addEntry(fields, source) {
  const name = clampName(fields?.name);
  const message = clampMessage(fields?.message);

  if (!name) return { ok: false, error: 'name' };
  if (!message) return { ok: false, error: 'message' };

  const resolvedSource = source === 'agent' ? 'agent' : 'human';

  const existing = readStoredEntries();
  const latest = existing[existing.length - 1];
  if (latest && latest.name === name && latest.message === message && latest.source === resolvedSource) {
    return { ok: true, entry: latest, duplicate: true };
  }

  const now = new Date();
  const entry = {
    number: nextEntryNumber(),
    name,
    message,
    date: formatEntryDate(now),
    iso: toLocalIsoDate(now),
    source: resolvedSource,
  };

  existing.push(entry);
  try {
    localStorage.setItem(GUESTBOOK_STORAGE_KEY, JSON.stringify(existing));
  } catch {
    // Storage unavailable (private mode, quota). The entry is still returned and still rendered
    // for this page view; it just will not survive a reload. Degrade, do not throw.
  }

  try {
    document.dispatchEvent(new CustomEvent(GUESTBOOK_CHANGE_EVENT, { detail: { entry } }));
  } catch {
    // No document (build-time import, or a test without the DOM stub). Nothing to announce to.
  }

  return { ok: true, entry };
}
