import path from 'node:path';

// platform: Node will not spawn a .cmd or .bat without a shell, so npm and npx start through the CLI script Node ships.
/**
 * @param {'npm' | 'npx'} tool
 * @param {string[]} args
 * @param {{ platform?: NodeJS.Platform, execPath?: string }} [host]
 * @returns {{ binary: string, args: string[] }}
 */
export function npmCliCommand(tool, args, { platform = process.platform, execPath = process.execPath } = {}) {
  if (platform !== 'win32') return { binary: tool, args };
  const cli = path.win32.join(path.win32.dirname(execPath), 'node_modules', 'npm', 'bin', `${tool}-cli.js`);
  return { binary: execPath, args: [cli, ...args] };
}
