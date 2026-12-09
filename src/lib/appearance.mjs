export const APPEARANCES = ['modern', 'retro'];
export const DEFAULT_APPEARANCE = 'modern';
export const STORAGE_KEY = 'mattpyle:appearance';
export const APPEARANCE_CHANGE_EVENT = 'appearance:change';

/** @param {string} [value] */
function resolve(value) {
  return APPEARANCES.includes(value) ? value : DEFAULT_APPEARANCE;
}

export function getAppearance() {
  try {
    return resolve(localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

/** @param {string} mode */
function applyAttribute(mode) {
  if (mode === DEFAULT_APPEARANCE) {
    delete document.documentElement.dataset.appearance;
  } else {
    document.documentElement.dataset.appearance = mode;
  }
}

/**
 * @param {string} mode
 * @returns {string}
 */
export function setAppearance(mode) {
  const resolved = resolve(mode);
  applyAttribute(resolved);
  try {
    localStorage.setItem(STORAGE_KEY, resolved);
  } catch {
    // Storage unavailable (private mode, quota, etc.) — the attribute is still
    // applied for this page view; it just won't persist. Degrade, don't throw.
  }
  document.dispatchEvent(new CustomEvent(APPEARANCE_CHANGE_EVENT, { detail: { mode: resolved } }));
  return resolved;
}

if (typeof document !== 'undefined') {
  document.addEventListener('astro:page-load', () => {
    applyAttribute(getAppearance());
  });
}
