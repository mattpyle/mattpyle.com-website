export const BYPASS_HEADER: string;
export const BYPASS_ENV: string;
export const ORIGIN_ENV: { preview: string; base: string };
export const LOOK_DIR_ENV: string;
export const PROJECT_PREVIEW_HOST: RegExp;
export const WIDTHS: number[];
export const TEXT_WIDTH: number;
export const REPORT_LINES_MAX: number;
export const HIT_MIN: number;
export const CROPS_MAX: number;
export const STYLE_PROPS: string[];

export interface MeasuredNode {
  tag: string;
  id: string;
  classes: string[];
  hint: string;
  href: string;
  text: string;
  box: [number, number, number, number];
  style: string[];
  lines: string[] | null;
  target: boolean;
  children: MeasuredNode[];
}

export interface DiffRecord {
  kind: 'size' | 'shift' | 'lines' | 'style' | 'target' | 'moved' | 'added' | 'removed';
  path: string;
  [field: string]: unknown;
}

export function sendsBypass(origin: string): boolean;
export function parseArgs(argv: string[]): { paths: string[]; probe: boolean; refusals: string[] };
export function slugFor(path: string): string;
export function reportFileFor(path: string): string;
export function originFetch(origin: string, secret: string | undefined, base?: typeof fetch): typeof fetch;
export function diffTrees(before: MeasuredNode, after: MeasuredNode): DiffRecord[];
export function recordKey(record: DiffRecord): string;
export function stableRecords(real: DiffRecord[], noise: DiffRecord[][]): { kept: DiffRecord[]; dropped: number };
export function lineDiff(before: string[], after: string[]): string[];
export function withoutOrigin(text: string, origin: string): string;
export function stableLineDiff(before: string, after: string, noise: Array<[string, string]>): string[];
export function formatRecords(records: DiffRecord[]): string[];
export function capLines(lines: string[], max?: number): string[];
export function formatPixels(
  pixels: { changedShare: number; bands: Array<[number, number]>; heights: [number, number] } | null,
  noiseShare: number,
  explained: boolean,
): string[];
export function bandsOf(rows: number[], gap?: number, max?: number): Array<[number, number]>;
export function cropsFor(records: DiffRecord[], before: MeasuredNode, after: MeasuredNode, width: number): Array<{ path: string; before: number[]; after: number[] }>;
