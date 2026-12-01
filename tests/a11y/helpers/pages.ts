import { fileURLToPath } from 'node:url';

import { readCollection } from '../../../scripts/lib/content-frontmatter.mjs';

/**
 * The page matrix for the a11y suite: every page template, plus every page with
 * interactive behaviour of its own. Pages that share a template still get their
 * own row when their interactive furniture differs (e.g. /projects and /changelog
 * both list rows but carry different FilterPills groups).
 */

export interface PageSpec {
  /** Slug used in test titles and aria-snapshot filenames. */
  name: string;
  path: string;
  /** One-line note on why this row exists, for whoever reads a failure. */
  why: string;
  /**
   * Selectors whose matches are deleted before an aria snapshot is taken.
   * Content-variable regions only — prose bodies, data tables that a scorecard
   * run rewrites. See tests/a11y/aria-snapshot.spec.ts for the rationale.
   */
  snapshotDrop?: string[];
  /**
   * Selectors where every match after the first is deleted before an aria
   * snapshot. Keeps one representative list item so the snapshot still guards
   * the shape of a row, without churning every time a post ships.
   */
  snapshotKeepFirst?: string[];
  /**
   * Selectors whose subtree TEXT (and aria-label) is replaced with a constant
   * before an aria snapshot. Structure survives, copy does not — so the golden
   * still says "this row is a link containing a level-2 heading and a paragraph"
   * without saying which post it is. This is the difference between a snapshot
   * that guards a template and one that fails the day a post ships.
   */
  snapshotRedact?: string[];
}

export const WRITING_ENTRY = 'accessibility-and-ai';
export const CHANGELOG_ENTRY = 'public-scorecard';
// A fix's slug is written once and never changes, so the entry template's golden can name one.
export const FIX_ENTRY = 'the-discovery-documents-said-nothing-is-stored-but-reports-were-kept';
// The same template with measures in the rail and no changed text (MP-48, two changes).
export const FIX_ENTRY_MEASURES = 'on-a-phone-a-posts-first-sentence-sat-two-screens-down';
// The same template with a pair of words in Before and after (MP-73).
export const FIX_ENTRY_WORDS = 'agents-md-named-only-github-and-linkedin-as-ways-to-reach-matt';

export const PAGES: PageSpec[] = [
  {
    name: 'home',
    path: '/',
    why: 'Homepage template: hero, writing rows, project cards, the live scorecard panel, agent surfaces, changelog',
    // The homepage ships ONE tree as of 2026-08-28 (one-dom phase 2): both
    // appearances style the same five sections, so these selectors are the whole
    // page in either appearance and the legacy hero/activity-log/recent-writing
    // rows they used to also list are gone with their components. What is still
    // appearance-specific is retro-only FURNITURE — the marquee, the counter and
    // the guest book block — which is display: none in modern and so absent from
    // the tree these rows capture.
    snapshotKeepFirst: ['.writing .list-row', '.projects .card', '.changelog .row'],
    snapshotRedact: [
      '.writing .list-row',
      '.projects .card',
      '.changelog .row',
      // Every scorecard run rewrites these three, and /scorecard's own golden
      // already guards the numbers' shape. The four GATE NAMES are not
      // content-variable and are deliberately left readable — they are the part
      // of this panel worth a golden.
      '.headline-number',
      '.headline-caption',
      '.gate-score',
    ],
  },
  {
    name: 'about',
    path: '/about',
    why: 'About template: the reading column, reach grid and portrait rail, one tree styled by both appearances',
    // ONE TREE as of 2026-08-29 (one-dom phase 5): the legacy PageHeader and
    // AboutGrid bio grid are deleted, so the hero and body below are the whole
    // page in either appearance. The h1 reads "About" in both now; it was
    // "Matt Pyle" in retro while the legacy tree shipped.
    //
    // Nothing on this page is content-variable: the copy is authored in the
    // template, not rendered from a collection, so there is nothing to redact and
    // no count to protect.
  },
  {
    name: 'writing-index',
    path: '/writing',
    why: 'Index template: the year-grouped archive, one tree styled by both appearances',
    // ONE TREE as of 2026-08-29 (one-dom phase 3): the legacy ArticleList and its
    // tag FilterPills radiogroup are deleted, so these selectors are the whole
    // page body in either appearance.
    snapshotKeepFirst: ['.archive .list-row'],
    // The year header carries a post COUNT, which every published post changes.
    snapshotRedact: ['.archive .list-row', '.archive .list-group-head'],
  },
  {
    name: 'projects-index',
    path: '/projects',
    why: 'Index template: the card grid both appearances read',
    // One tree since 2026-08-29, so this golden is the same in either
    // appearance. The legacy grid, its status FilterPills and its tag pills are
    // deleted, and their prune rules with them.
    snapshotKeepFirst: ['.board .card'],
    snapshotRedact: ['.board .card'],
  },
  {
    name: 'changelog-index',
    path: '/changelog',
    why: 'Index template: the year-grouped log, its type FilterPills and its pager, all read by both appearances',
    // One tree since 2026-08-29, so this golden is the same in either
    // appearance. The legacy ledger, its significance legend, its own
    // FilterPills instance and its tag pills are deleted, and their prune rules
    // with them — including a stale `.year-rule` entry the ledger never
    // rendered under that name.
    snapshotKeepFirst: [
      '[data-module="changelog-log"] .list-row',
      '[data-module="changelog-log"] .list-group',
    ],
    // ONLY THE ROWS ARE REDACTED. Three regions on this page carry a COUNT that
    // every published entry changes — the hero's "N entries, latest …" line,
    // the year head, and the pager's "showing X of Y" — and redacting a count
    // is the one thing that must not happen to it: `·` asserts nothing, so a
    // pager that rendered empty, or a hero that lost its number, would pass.
    // They are hand-written regexes in the golden instead, the way
    // steward.aria.yml holds its own counts. See the note in that golden's
    // sibling spec about what a forced regeneration does to them.
    snapshotRedact: [
      '[data-module="changelog-log"] .list-row',
      '.filter-status',
    ],
  },
  {
    name: 'writing-entry',
    path: `/writing/${WRITING_ENTRY}`,
    why: 'Article template: the sticky rail (in-page contents plus the four actions), one tree styled by both appearances',
    // ONE TREE as of 2026-08-29 (one-dom phase 3): the legacy header, its tag
    // list and the ArticleActions section are deleted, and the rail is shown in
    // both appearances because it is the only copy of the four actions now.
    snapshotDrop: ['.prose > *'],
    // The content-variable regions. The rail's contents list is built from the
    // post's h2s, so it is the article by another name; its SHAPE — a nav named
    // "On this page", one link per section — is what this golden is guarding,
    // and that survives redaction.
    //
    // The fixture post is the oldest one, so it has a newer step and no older
    // one. `.entry-step` (src/components/EntryNav.astro) redacts the step and
    // leaves the landmark's own name in the golden: the neighbour moves when a
    // post ships, the name "Writing entry navigation" does not.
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
    // One tree since 2026-08-29. The legacy header and footer are deleted, and
    // with them the sig-chip, the type pill and the tag pills; their prune rules
    // go too.
    snapshotDrop: ['.prose > *'],
    snapshotRedact: [
      // Prev/next links are recomputed every time an entry ships either side.
      '.entry-nav',
      // The head's own content-variable regions.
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
    // Rows, year heads and the hero's "N fixes, latest ..." line change every time a fix ships.
    // The golden guards the template's shape (a link per row holding a date, a title and a
    // lead), not the log's contents.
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
    // Entry text is edited by hand and the neighbours move when a fix ships either side.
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
    // Entry text is edited by hand and the neighbours move when a fix ships either side.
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
    // Entry text is edited by hand and the neighbours move when a fix ships either side.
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
    // ONE TREE as of 2026-08-29 (one-dom phase 6): the inline `.scorecard-shell` is deleted, so the
    // hero and the three bands below it are the whole page in either appearance. The legacy run
    // history was a stack of `<details>`, and nothing on this page expands now; `.history-run`,
    // `.status`, `.score-value` and the rest of that tree's selectors went with it.
    //
    // Every scorecard run rewrites src/data/scorecard-runs.json, so every number,
    // date and commentary line on this page is content-variable by construction.
    // The four GATE NAMES are not, and they are the part worth guarding.
    //
    // THE GATE SCORES ARE NOT REDACTED and must not be: `100` and `4/4` are the
    // denominator rule this page shares with the homepage panel, and `·` would
    // assert nothing about either. They are hand-written regexes in the golden,
    // the way steward.aria.yml holds its counts.
    //
    // The Agent traffic tables are gone from this page entirely — they moved to
    // /activity on 2026-08-22, which has its own row below.
    //
    // The reading-budget sentence renders only when the latest run measured one, so a golden that
    // held it would fail on a run without a budget, with no change to the template.
    snapshotDrop: ['.reading-budget'],
    snapshotKeepFirst: ['.run'],
    // `.run-date` and `.run-note`, never `.run` itself: the middle cell of a previous-run row is
    // its gates-passing COUNT, and `·` would assert nothing about it. It stays in the golden as a
    // hand-written regex, the way the changelog pager's count does.
    snapshotRedact: ['.provenance', '.findings', '.run-date', '.run-note'],
  },
  {
    name: 'activity',
    path: '/activity',
    why: 'Activity template: the 24-column hour chart, the last-hour table and the count tables, MCP census included',
    // ONE TREE as of 2026-08-29 (one-dom phase 6): the inline `.activity-shell` and its
    // `#agent-traffic` section are deleted, so the hero and the six bands below it are the whole
    // page in either appearance.
    //
    // This page reads a live store per request, so every figure on it is
    // content-variable. The suite serves it with AGENT_TRAFFIC_FIXTURE set (see
    // playwright.config.ts), which makes the row COUNTS deterministic and the
    // shape of a row worth guarding — one row per table, cells redacted.
    //
    // THE CHART IS PRUNED TO ONE COLUMN, not redacted away: 24 columns of
    // fixture counts would churn the golden on every run (each column's
    // accessible name carries its own UTC hour, and the hour moves with the
    // clock), while one column still records that a column is an hour label
    // followed by a count.
    //
    // ONE SELECTOR PER TABLE, never a shared class. `keepFirst` thins a selector's matches to the
    // first one in the document, so two tables sharing a class would lose the second table's rows
    // from the golden entirely rather than keeping one of each.
    snapshotKeepFirst: [
      '.chart-col',
      '.hour-table tbody tr',
      '.surface-table tbody tr',
      '.bot-page-table tbody tr',
      '.client-table tbody tr',
      '.markdown-table tbody tr',
      '.signer-table tbody tr',
      '.mcp-client-table tbody tr',
      '.mcp-method-table tbody tr',
      '.a2a-method-table tbody tr',
      '.a2a-skill-table tbody tr',
    ],
    snapshotRedact: [
      '.hero-aside-label',
      '.count-number',
      '.chart-col',
      '.hour-table tbody tr',
      '.surface-table tbody tr',
      '.bot-page-table tbody tr',
      '.client-table tbody tr',
      '.markdown-table tbody tr',
      '.signer-table tbody tr',
      '.mcp-client-table tbody tr',
      '.mcp-method-table tbody tr',
      '.a2a-method-table tbody tr',
      '.a2a-skill-table tbody tr',
    ],
  },
  {
    name: 'steward',
    path: '/steward',
    why: 'Steward template: the check list, the log-identity and limits tables, and two focusable code blocks that must not wrap mid-token',
    // ONE TREE as of 2026-08-29 (one-dom phase 5): the legacy PageHeader and the inline
    // `.steward-shell` are deleted, so the hero and the five bands below are the whole page in
    // either appearance. `.check-plain` was the legacy tree's gloss and went with it; the
    // surviving gloss is `.check-detail`.
    //
    // The one-sentence gloss on each check is editorial copy; the check titles beside it are
    // Steward's own words, and agents/steward/tests/lib/agent-audit-checks.test.ts already fails if
    // the list drifts from the audit. Redacting the gloss keeps this golden a guard on the
    // template's shape rather than a second, weaker copy of that assertion.
    //
    // THE COUNTS ARE NOT REDACTED and must not be: the check count, the per-category counts and the
    // four rate-limit caps are the whole point of the tables that carry them. They are hand-written
    // regexes in the golden, so the shape is pinned and the value is free.
    snapshotRedact: ['.check-detail'],
  },
  {
    name: 'audit',
    path: '/audit',
    why: 'Audit template, empty: the only modern text input on the site, its submit button, its live region, and the check catalogue',
    // The form shape. Nothing on it is content-variable: the label, the button, the note line and
    // the thirteen check rows are all authored, and the check titles come from
    // src/data/steward-audit-checks.mjs, which a test on the Steward side already holds equal to
    // the audit. So there is nothing to redact and no count to protect.
  },
  {
    name: 'audit-report',
    path: '/audit?url=https://example.com',
    why: 'Audit template, report: the counts grid, the ranked fix rows with their evidence disclosures, the per-group verdict rows and the agent block',
    // A SECOND ROW FOR THE SAME TEMPLATE, because the two shapes share almost no markup: every
    // structure worth a golden on this page — the status marks, the counts grid, the fix rows,
    // the <details> disclosures — exists only once a run is behind it. The suite serves it with
    // AUDIT_REPORT_FIXTURE=1 (see playwright.config.ts), which is what makes the counts, the
    // verdicts and the fix ranking deterministic and therefore worth pinning.
    //
    // THE COUNTS AND VERDICTS ARE NOT REDACTED and must not be: `5 of 15 checks passed`, the four
    // rows of each count column and the Pass/Fail/N/A word on every row are the whole point of
    // this page, and `·` would assert nothing about any of them.
    //
    // The run stamp and the generated line are the two that move: both carry a clock reading
    // taken relative to the moment the fixture was built, so they would churn the golden on every
    // run.
    snapshotRedact: ['.run-stamp', '.report-generated'],
  },
  {
    name: 'webmcp',
    path: '/webmcp',
    why: 'The most interactive page: aria-pressed choice buttons, inputs, run buttons, focusable scroll regions',
    // ONE CARD, not six. Six would be six copies of one template, and the
    // catalog is generated, so a seventh tool is a data change rather than a
    // template one. The kept card is `describe_site`, the first — which is the
    // no-inputs shape, so the schema table is deliberately outside this golden,
    // and so is the `aria-pressed` choice control, which only `set_appearance`
    // has. Neither absence is a defect.
    //
    // ONE TREE as of 2026-08-30 (one-dom phase 7): the legacy PageHeader and the
    // inline `.webmcp-shell` are deleted, so the hero and the five bands below
    // are the whole page in either appearance. This golden already recorded the
    // redesigned tree — the hidden one was absent from the accessibility tree —
    // so the conversion must not move it.
    snapshotKeepFirst: ['.tool-card'],
  },
  {
    name: 'not-found',
    path: '/404',
    why: 'The 404 template: the hero, the agent block and the three ways back, one tree styled by both appearances',
    // Read at /404, where the built page answers 200, so the suite's settle helpers see an
    // ordinary navigation. A missed URL serves this same file with a 404 status.
    //
    // Nothing on it is content-variable: the copy and the three links are authored in the
    // template, so there is nothing to redact and no count to protect.
  },
];

/**
 * Every published writing post, as a site path.
 *
 * Read from the content tree rather than listed here, so a post is covered the
 * day it publishes rather than the day somebody remembers to add a row. Drafts
 * are dropped for the same reason `getStaticPaths` drops them: the build does
 * not emit them, so there is nothing to fetch.
 *
 * Reflow is the only check that runs the whole set. It is content-dependent —
 * one wide table in one post is a WCAG 1.4.10 failure the other posts cannot
 * see — while the goldens and the interaction checks guard a TEMPLATE, and one
 * post is the whole template. `WRITING_ENTRY` above stays the golden's fixture.
 */
export function publishedWritingPaths(): string[] {
  return readCollection(fileURLToPath(new URL('../../../src/content/writing/', import.meta.url)))
    .filter(({ data }) => data.draft !== true)
    .map(({ slug }) => `/writing/${slug}`)
    .sort();
}
