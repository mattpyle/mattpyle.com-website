import { parseLlmsTxt } from './checks.js';

export interface LlmsTxtViolation {
  rule: string;
  detail: string;
  required: boolean;
}

export interface LlmsTxtConformance {
  ok: boolean;
  violations: LlmsTxtViolation[];
  parsed: ReturnType<typeof parseLlmsTxt>;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function checkLlmsTxtConformance(text: string): LlmsTxtConformance {
  const body = stripBom(text);
  const parsed = parseLlmsTxt(body);
  const violations: LlmsTxtViolation[] = [];

  const add = (rule: string, detail: string, required = false) =>
    violations.push({ rule, detail, required });

  if (!parsed.title) {
    add('h1', 'no H1 title line — the spec requires one, in the form "# Site name"', true);
  }

  const firstLine = body.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim();
  if (parsed.title && firstLine !== `# ${parsed.title}`) {
    add('h1-first', `the first non-empty line is "${firstLine?.slice(0, 60)}", not the H1`);
  }

  if (!parsed.summary) {
    add('summary', 'no blockquote summary under the H1 (a "> …" line)');
  }

  if (parsed.sections.length === 0) {
    add('sections', 'no "##" file-list sections');
  }

  if (parsed.links.length === 0) {
    add('links', 'no list items lead with a markdown link, so there is nothing to collect');
  }

  for (const item of parsed.offFormatItems) {
    add(
      'list-item-format',
      `list item does not lead with a markdown link: "${item.text.slice(0, 80)}"`,
    );
  }

  return { ok: violations.length === 0, violations, parsed };
}
