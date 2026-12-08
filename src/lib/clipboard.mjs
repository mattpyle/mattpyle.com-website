/**
 * @param {string} text
 * @param {{ writeText?: (value: string) => Promise<void> } | null | undefined} [clipboard]
 * @returns {Promise<boolean>}
 */
export async function writeClipboardText(
  text,
  clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
) {
  if (!clipboard?.writeText) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * @typedef {object} WireCopyOptions
 * @property {() => string | Promise<string>} getText
 * @property {{ textContent: string | null } | null} [statusElement]
 * @property {{ textContent: string | null } | null} [labelElement]
 * @property {string} [idleLabel]
 * @property {string} [copiedLabel]
 * @property {string} [failedLabel]
 * @property {string} [copiedStatus]
 * @property {string} [failedStatus]
 * @property {number} [resetMs]
 * @property {boolean} [clearStatusOnReset]
 * @property {string} [readyKey]
 * @property {{ writeText?: (value: string) => Promise<void> } | null} [clipboard]
 * @property {{ setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }} [timers]
 */

/**
 * @param {HTMLButtonElement} button
 * @param {WireCopyOptions} options
 * @returns {boolean}
 */
export function wireCopyButton(button, options) {
  const readyKey = options.readyKey ?? 'copyWired';
  if (button.dataset[readyKey] === 'true') return false;
  button.dataset[readyKey] = 'true';
  button.disabled = false;

  const labelElement = options.labelElement ?? button;
  const idleLabel = options.idleLabel ?? labelElement.textContent ?? 'Copy';
  const copiedLabel = options.copiedLabel ?? 'Copied';
  const failedLabel = options.failedLabel ?? 'Copy failed';
  const copiedStatus = options.copiedStatus ?? 'Copied to clipboard.';
  const failedStatus = options.failedStatus ?? 'Could not copy. Select the text and copy it manually.';
  const resetMs = options.resetMs ?? 2000;
  const clearStatusOnReset = options.clearStatusOnReset ?? true;
  const timers = options.timers ?? globalThis;

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let resetTimer;

  button.addEventListener('click', async () => {
    if (options.statusElement) options.statusElement.textContent = '';

    let copied;
    try {
      const text = await options.getText();
      copied = await writeClipboardText(text, options.clipboard);
    } catch {
      copied = false;
    }

    if (resetTimer !== undefined) timers.clearTimeout(resetTimer);
    button.dataset.state = copied ? 'copied' : 'failed';
    labelElement.textContent = copied ? copiedLabel : failedLabel;
    if (options.statusElement) {
      options.statusElement.textContent = copied ? copiedStatus : failedStatus;
    }

    resetTimer = timers.setTimeout(() => {
      labelElement.textContent = idleLabel;
      delete button.dataset.state;
      if (clearStatusOnReset && options.statusElement) {
        options.statusElement.textContent = '';
      }
      resetTimer = undefined;
    }, resetMs);
  });

  return true;
}
