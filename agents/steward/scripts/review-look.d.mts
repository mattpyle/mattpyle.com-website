export const BYPASS_HEADER: string;
export const BYPASS_ENV: string;
export const ORIGIN_ENV: { preview: string; base: string };
export const LOOK_DIR_ENV: string;
export const PROJECT_PREVIEW_HOST: RegExp;
export function sendsBypass(origin: string): boolean;
export function parseArgs(argv: string[]): {
  side: 'preview' | 'base' | null;
  aims: Array<{ path: string; find: string | null }>;
  probe: boolean;
  refusals: string[];
};
export function slugFor(path: string): string;
export function originFetch(origin: string, secret: string | undefined, base?: typeof fetch): typeof fetch;
