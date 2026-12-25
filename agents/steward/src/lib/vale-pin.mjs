import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VALE_VERSION = '3.15.1';

export const VALE_BIN_DIR = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), 'bin');

/**
 * @param {string} [binDir]
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function valeBinaryPath(binDir = VALE_BIN_DIR, platform = process.platform) {
  return path.join(binDir, platform === 'win32' ? 'vale.exe' : 'vale');
}
