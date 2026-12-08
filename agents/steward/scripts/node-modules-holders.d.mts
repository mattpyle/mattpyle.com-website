export interface ProcessRow {
  processId: number;
  name: string;
  executablePath: string | null;
  commandLine: string | null;
  /** The loaded modules under any `node_modules`. */
  modules: string[];
  /** True when the scan may not read this process's modules. */
  unreadable: boolean;
}

export interface Holder {
  processId: number;
  name: string;
  /** The path or command line that ties the process to `node_modules`. */
  detail: string;
}

export interface HolderScan {
  holders: Holder[];
  unreadable: number;
}

export function nodeModulesRoots(repoRoot: string, workspaces: string[]): string[];
export function holdersOf(processes: ProcessRow[], roots: string[], excludePids: ReadonlySet<number>): HolderScan;
export function scanNodeModulesHolders(repoRoot: string): Promise<HolderScan>;
