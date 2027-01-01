import {
  FORM,
  MARKDOWN_NO_REPORT,
  PAGE_DESCRIPTION,
  PAGE_SEO_TITLE,
  PAGE_STATEMENT,
  PAGE_TITLE,
  SECTIONS,
} from '../data/audit-copy.mjs';
import { STEWARD_CHECK_CATEGORIES, STEWARD_FAST_CHECKS } from '../data/steward-audit-checks.mjs';
import { SITE_ORIGIN } from '../data/site-origin.mjs';
import { secondsLeftInHour } from './audit-report.mjs';

export const CANONICAL = `${SITE_ORIGIN}/audit/`;

export const EMPTY_MAX_AGE = 3600;

function cell(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function table(headers, rows) {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
  ].join('\n');
}

export function emptyPageMarkdown() {
  const groups = STEWARD_CHECK_CATEGORIES.map((group) => {
    const checks = STEWARD_FAST_CHECKS.filter((check) => check.category === group.id);
    return [
      `### ${group.label}`,
      group.summary,
      table(
        ['Check', 'What it asks', 'Weight'],
        checks.map((check) => [check.title, check.plain, check.severity]),
      ),
    ].join('\n\n');
  });

  return [
    `# ${PAGE_TITLE}`,
    PAGE_STATEMENT,
    `**${FORM.label}.** ${FORM.note} ${FORM.noteLink}: ${SITE_ORIGIN}/steward/`,
    `A report for an address that has already been audited is at ${SITE_ORIGIN}/audit.md?url=<address>. ` +
      `Running a new audit is a form post, so it happens at ${CANONICAL} in a browser, or through ` +
      'the MCP and A2A surfaces this site publishes.',
    `## ${SECTIONS.checks}`,
    ...groups,
  ].join('\n\n');
}

/**
 * @param {{ asked: string | null, origin?: string, audit?: any, failed?: boolean, renderSummary?: (audit: any) => string, now?: Date, }} input
 * @returns {{ markdown: string, maxAge: number }}
 */
export function auditMarkdownBody({ asked, origin, audit, failed = false, renderSummary, now = new Date() }) {
  if (!asked) return { markdown: emptyPageMarkdown(), maxAge: EMPTY_MAX_AGE };

  if (!audit || failed) {
    return {
      markdown: `${emptyPageMarkdown()}\n\n${MARKDOWN_NO_REPORT(origin || asked)}`,
      maxAge: EMPTY_MAX_AGE,
    };
  }

  return { markdown: renderSummary(audit), maxAge: secondsLeftInHour(now) };
}

export function auditMarkdownFrontmatter(renderedAt) {
  return [
    '---',
    `title: "${PAGE_SEO_TITLE}"`,
    `description: "${PAGE_DESCRIPTION}"`,
    `canonical: ${CANONICAL}`,
    `source: ${CANONICAL}`,
    `rendered: ${renderedAt.toISOString()}`,
    '---',
  ].join('\n');
}

export function auditMarkdownDocument(input) {
  const { markdown, maxAge } = auditMarkdownBody(input);
  return { body: `${auditMarkdownFrontmatter(input.now ?? new Date())}\n\n${markdown}\n`, maxAge };
}
