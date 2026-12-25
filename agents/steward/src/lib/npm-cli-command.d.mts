export function npmCliCommand(
  tool: 'npm' | 'npx',
  args: string[],
  host?: { platform?: NodeJS.Platform; execPath?: string },
): { binary: string; args: string[] };
