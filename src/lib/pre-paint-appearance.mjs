import { APPEARANCES, DEFAULT_APPEARANCE, STORAGE_KEY } from './appearance.mjs';

const NON_DEFAULT_APPEARANCES = APPEARANCES.filter((mode) => mode !== DEFAULT_APPEARANCE);

export const PRE_PAINT_APPEARANCE_SCRIPT = `(function () {
  try {
    var mode = localStorage.getItem(${JSON.stringify(STORAGE_KEY)});
    if (${JSON.stringify(NON_DEFAULT_APPEARANCES)}.indexOf(mode) !== -1) {
      document.documentElement.dataset.appearance = mode;
    }
  } catch (e) {}
})();`;
