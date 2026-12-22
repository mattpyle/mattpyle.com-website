import { fileURLToPath } from 'node:url';

const STEWARD = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/');

export function setBy(sourceFile: string, stack = new Error().stack ?? ''): boolean {
  return stack
    .split('\n')
    .filter((line) => !/^\s*at async /.test(line))
    .some((line) => line.replaceAll('\\', '/').includes(`${STEWARD}${sourceFile}:`));
}
