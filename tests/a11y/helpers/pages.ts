import { fileURLToPath } from 'node:url';

import { readCollection } from '../../../scripts/lib/content-frontmatter.mjs';

export interface PageSpec {
  name: string;
  path: string;
  why: string;
  snapshotDrop?: string[];
  snapshotKeepFirst?: string[];
  snapshotRedact?: string[];
}

export const WRITING_ENTRY = 'accessibility-and-ai';
export const CHANGELOG_ENTRY = 'public-scorecard';
export const FIX_ENTRY = 'the-discovery-documents-said-nothing-is-stored-but-reports-were-kept';
export const FIX_ENTRY_MEASURES = 'on-a-phone-a-posts-first-sentence-sat-two-screens-down';
export const FIX_ENTRY_WORDS = 'agents-md-named-only-github-and-linkedin-as-ways-to-reach-matt';

export const PAGES: PageSpec[] = [
  {
    name: 'home',
    path: '/',
    why: 'Homepage template: hero, writing rows, project cards, the live scorecard panel, agent surfaces, changelog',
    snapshotKeepFirst: ['.writing .list-row', '.projects .card', '.changelog .row'],
    snapshotRedact: [
      '.writing .list-row',
      '.projects .card',
      '.changelog .row',
      '.headline-number',
      '.headline-caption',
      '.gate-score',
    ],
  },
  {
    name: 'about',
    path: '/about',
    why: 'About template: the reading column, reach grid and portrait rail, one tree styled by both appearances',
  },
  {
    name: 'writing-index',
    path: '/writing',
    why: 'Index template: the year-grouped archive, one tree styled by both appearances',
    snapshotKeepFirst: ['.archive .list-row'],
    snapshotRedact: ['.archive .list-row', '.archive .list-group-head'],
  },
  {
    name: 'projects-index',
    path: '/projects',
    why: 'Index template: the card grid both appearances read',
    snapshotKeepFirst: ['.board .card'],
    snapshotRedact: ['.board .card'],
  },
  {
    name: 'changelog-index',
    path: '/changelog',
    why: 'Index template: the year-grouped log, its type FilterPills and its pager, all read by both appearances',
    snapshotKeepFirst: [
      '[data-module="changelog-log"] .list-row',
      '[data-module="changelog-log"] .list-group',
    ],
    snapshotRedact: [
      '[data-module="changelog-log"] .list-row',
      '.filter-status',
    ],
  },
  {
    name: 'writing-entry',
    path: `/writing/${WRITING_ENTRY}`,
    why: 'Article template: the sticky rail (in-page contents plus the four actions), one tree styled by both appearances',
    snapshotDrop: ['.prose > *'],
    snapshotRedact: [
      '.entry-header-title',
      '.entry-header-lead',
      '.rail-contents',
      '.entry-step',
    ],
  },
  {
    name: 'changelog-entry',
    path: `/changelog/${CHANGELOG_ENTRY}`,
    why: 'Changelog entry template: the head, the rail, the prose and the prev/next steps, all read by both appearances',
    snapshotDrop: ['.prose > *'],
    snapshotRedact: [
      '.entry-nav',
      '.entry-header-title',
      '.entry-header-lead',
      '.changelog-rail dd',
      '.changelog-rail .rail-action',
    ],
  },
  {
    name: 'fix-log-index',
    path: '/fix-log',
    why: 'Index template: the year-grouped fix rows under the hero, read by both appearances',
    snapshotKeepFirst: [
      '[data-module="fixlog-log"] .list-row',
      '[data-module="fixlog-log"] .list-group',
    ],
    snapshotRedact: [
      '[data-module="fixlog-log"] .list-row',
      '[data-module="fixlog-log"] .list-group-year',
      '.hero-aside-label',
    ],
  },
  {
    name: 'fix-log-entry',
    path: `/fix-log/${FIX_ENTRY}`,
    why: 'Fix entry template, changed lines: the head, the rail, the story, two figures and the newer/older steps, all read by both appearances',
    snapshotDrop: ['.fix-main .prose > *'],
    snapshotRedact: [
      '.entry-nav',
      '.entry-header-title',
      '.entry-header-lead',
      '.fix-rail',
      '.fix-measures',
      '.specimens',
    ],
  },
  {
    name: 'fix-log-entry-measures',
    path: `/fix-log/${FIX_ENTRY_MEASURES}`,
    why: 'Fix entry template: the head, the facts, the story beside measures and the change links, and the newer/older steps, all read by both appearances',
    snapshotDrop: ['.fix-main .prose > *'],
    snapshotRedact: [
      '.entry-nav',
      '.entry-header-title',
      '.entry-header-lead',
      '.fix-rail',
      '.fix-measures',
      '.specimens',
    ],
  },
  {
    name: 'fix-log-entry-words',
    path: `/fix-log/${FIX_ENTRY_WORDS}`,
    why: 'Fix entry template: the head, the facts, the story and a pair of words in Before and after, and the newer/older steps, all read by both appearances',
    snapshotDrop: ['.fix-main .prose > *'],
    snapshotRedact: [
      '.entry-nav',
      '.entry-header-title',
      '.entry-header-lead',
      '.fix-rail',
      '.fix-measures',
      '.specimens',
    ],
  },
  {
    name: 'scorecard',
    path: '/scorecard',
    why: 'Scorecard template: the redesigned gate row and previous-runs list',
    snapshotDrop: ['.reading-budget'],
    snapshotKeepFirst: ['.run'],
    snapshotRedact: ['.provenance', '.findings', '.run-date', '.run-note'],
  },
  {
    name: 'activity',
    path: '/activity',
    why: 'Activity template: single-page view with chart, surface share trends, flow diagram, protocol panels, and disclosures',
    snapshotKeepFirst: [
      '.act-chart-table tbody tr',
      '.act-surface-table tbody tr',
      '.act-flow-table tbody tr',
      '.act-clients-table tbody tr',
      '.act-signers-table tbody tr',
      '.act-failed-table tbody tr',
    ],
    snapshotRedact: [
      '.hero-aside-label',
      '.stat-figure',
      '.stat-sub',
      '#act-btn-steward',
      '#act-bar-readout',
      '#act-bar-peak',
      '#act-steward-note',
      '#act-chart-svg',
      '#act-flow-svg',
      '.act-chart-table tbody tr',
      '.act-surface-table tbody tr',
      '.act-flow-table tbody tr',
      '.act-clients-table tbody tr',
      '.act-signers-table tbody tr',
      '.act-failed-table tbody tr',
      '#act-clients-count',
      '#act-signers-count',
      '#act-clients-more-btn',
      '#act-signers-more-btn',
      '#act-failed-more-btn',
      '#act-mcp-clients-more-btn',
      '#act-fail-total',
      '#act-mcp-methods',
      '#act-mcp-clients',
      '#act-a2a-methods',
      '#act-a2a-skills',
      '#act-a2a-tiers',
      '#act-hour-list',
      '#act-hour-detail',
    ],
  },
  {
    name: 'steward',
    path: '/steward',
    why: 'Steward template: the check list, the log-identity and limits tables, and the code panels',
    snapshotRedact: ['.check-detail'],
  },
  {
    name: 'argus',
    path: '/argus',
    why: 'Agent page without an audit: the log-identity table, the refusal panel and the prose bands',
  },
  {
    name: 'audit',
    path: '/audit',
    why: 'Audit template, empty: the only modern text input on the site, its submit button, its live region, and the check catalogue',
  },
  {
    name: 'audit-report',
    path: '/audit?url=https://example.com',
    why: 'Audit template, report: the counts grid, the ranked fix rows with their evidence disclosures, the per-group verdict rows and the agent block',
    snapshotRedact: ['.run-stamp', '.report-generated'],
  },
  {
    name: 'webmcp',
    path: '/webmcp',
    why: 'The most interactive page: aria-pressed choice buttons, inputs, run buttons, focusable scroll regions',
    snapshotKeepFirst: ['.tool-card'],
  },
  {
    name: 'not-found',
    path: '/404',
    why: 'The 404 template: the hero, the agent block and the three ways back, one tree styled by both appearances',
  },
];

export function publishedWritingPaths(): string[] {
  return readCollection(fileURLToPath(new URL('../../../src/content/writing/', import.meta.url)))
    .filter(({ data }) => data.draft !== true)
    .map(({ slug }) => `/writing/${slug}`)
    .sort();
}
