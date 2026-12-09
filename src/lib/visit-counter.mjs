export const VISITS_STORAGE_KEY = 'mattpyle:visits';

export const VISIT_DIGITS = 6;

/** @param {number} count */
export function formatVisits(count) {
  return String(Math.max(1, Math.min(count, 10 ** VISIT_DIGITS - 1))).padStart(VISIT_DIGITS, '0');
}

export function readVisits() {
  try {
    const parsed = Number.parseInt(localStorage.getItem(VISITS_STORAGE_KEY) ?? '', 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function recordVisit() {
  const next = readVisits() + 1;
  try {
    localStorage.setItem(VISITS_STORAGE_KEY, String(next));
  } catch {
    // Storage unavailable. Degrade to an honest 1, do not throw.
  }
  return next;
}
