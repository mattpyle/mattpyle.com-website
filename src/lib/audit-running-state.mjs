import { FORM } from '../data/audit-copy.mjs';

/**
 * @param {any} form
 */
export function runningState(form) {
  const button = form.querySelector('[data-audit-submit]');
  const status = form.querySelector('[data-audit-status]');
  if (!button || !status) return null;

  const idle = button.textContent ?? '';

  return {
    start() {
      if (button.style && button.getBoundingClientRect) button.style.width = `${button.getBoundingClientRect().width}px`;
      button.disabled = true;
      if (button.dataset) button.dataset.running = 'true';
      button.textContent = FORM.running;
      status.textContent = FORM.runningStatus;
    },
    reset() {
      if (button.style) button.style.width = '';
      button.disabled = false;
      if (button.dataset) delete button.dataset.running;
      button.textContent = idle;
      status.textContent = '';
    },
  };
}

/**
 * @param {any} form
 * @param {any} scope
 */
export function wireRunningState(form, scope = globalThis) {
  const state = runningState(form);
  if (!state) return null;

  form.addEventListener('submit', () => state.start());
  scope.addEventListener?.('pageshow', (event) => {
    if (event?.persisted) state.reset();
  });
  return state;
}
