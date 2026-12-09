import { toLocalIsoDate } from './guestbook.mjs';

export const WEBMASTER_NOTES_STORAGE_KEY = 'mattpyle:webmaster-notes';

export const NOTE_MAX = 500;

/** @param {unknown} value */
export function clampNote(value) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, NOTE_MAX);
}

export function readNotes() {
  try {
    const parsed = JSON.parse(localStorage.getItem(WEBMASTER_NOTES_STORAGE_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((note) => note && typeof note.message === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * @param {unknown} message
 * @returns {{ ok: true, drawer: number, of: number } | { ok: false, error: 'empty' }}
 */
export function fileNote(message) {
  const text = clampNote(message);
  if (!text) return { ok: false, error: 'empty' };

  const notes = readNotes();
  notes.push({ message: text, iso: toLocalIsoDate(new Date()) });
  try {
    localStorage.setItem(WEBMASTER_NOTES_STORAGE_KEY, JSON.stringify(notes));
  } catch {
    // Storage unavailable. The note is filed for this page view only, which is a difference of
    // degree rather than of kind: it was never going anywhere.
  }

  return { ok: true, drawer: notes.length, of: notes.length };
}
