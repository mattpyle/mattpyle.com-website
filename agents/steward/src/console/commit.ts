import { git } from '../lib/git.js';

export interface ConsoleCommit {
  commit: string;
  behindMaster: boolean;
}

export async function readConsoleCommit(repoDir: string): Promise<ConsoleCommit> {
  const short = async (ref: string): Promise<string | null> => {
    try {
      return (await git(repoDir, ['rev-parse', '--short', ref])) || null;
    } catch {
      return null;
    }
  };
  const [head, master] = await Promise.all([short('HEAD'), short('master')]);
  return { commit: head ?? 'unknown', behindMaster: head !== null && master !== null && head !== master };
}
