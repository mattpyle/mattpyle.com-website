# Change kinds

What a common change to this site touches, and what holds each surface. A surface is either generated from one source, checked by a test or validator that fails with the surface named, or left to a person. Built so far: the first four kinds. The rest are listed so the next build starts from the same table, and marked "not yet".

`llms.txt` and `agents.md` stay hand-written. They are checked, never generated.

## A new page

Add the page under `src/pages/`, then:

| Surface | File | Held by |
|---|---|---|
| Section and page registry | `src/data/site-sections.mjs` | `tests/change-kinds-pages.test.mjs` fails and names the page |
| WebMCP index | `src/pages/webmcp/index.json.ts` | Generated from the registry |
| A2A digest | `scripts/generate-a2a-digest.mjs` | Generated from the registry |
| `llms.txt` pages list | `src/pages/llms.txt.ts` | `tests/change-kinds-pages.test.mjs` fails and names the page |
| `agents.md` content structure | `public/agents.md` | `tests/change-kinds-pages.test.mjs` fails and names the page |
| Hit-counter page paths | `scripts/generate-page-paths.mjs` | Generated from `src/pages` |
| Markdown negotiation | `middleware.ts` | `tests/markdown-negotiation.test.mjs` |
| Markdown alternate `Link` headers | `vercel.json` | `tests/change-kinds-pages-surfaces.test.mjs` fails and names the page, from the built pages: a pair per page, slash and no slash, the root once. `tests/markdown-negotiation.test.mjs` also checks the fixed entries of the negotiation matcher |
| Sitemap `lastmod` | `src/data/sitemap-lastmod.mjs` | `tests/change-kinds-pages-surfaces.test.mjs` fails and names the page. The build also fails: `astro.config.mjs` throws "has no lastmod policy" naming the URL |
| Retro and axe route lists | `scripts/lib/retro-routes.mjs` | The axe CLI job reads it through `scripts/print-axe-urls.mjs`, so no second list exists. `tests/change-kinds-pages-surfaces.test.mjs` names a built page that is on neither the list nor the exemption list. The lists sample templates, so a page that shares a template goes on the exemption list naming the listed page |
| Share cards | `scripts/generate-og-images.mjs` | `tests/change-kinds-pages-surfaces.test.mjs` fails and names the page: each built page has its own card in `EXPERIMENT_PAGES` or is on the fallback list. The generator makes no card for a page that has none |
| Header and footer | `src/components/SiteHeader.astro` | By hand, not checked |
| Surface probe sample | `scripts/agent-surface-parity.mjs` | By hand, a sample of three pages |

A page left out of a surface on purpose goes on the exemption list in `tests/change-kinds-pages.test.mjs` (registry, `llms.txt`, `agents.md`) or in `tests/change-kinds-pages-surfaces.test.mjs` (one list per surface), with a reason. The built-page list both tests read is `tests/helpers/built-pages.mjs`.

## An agent endpoint method

Add the method name and its phrase in `src/lib/a2a-methods.mjs`, then:

| Surface | File | Held by |
|---|---|---|
| Method list the responder dispatches on | `src/lib/a2a-responder.mjs` | `tests/change-kinds-a2a-methods.test.mjs` ties the list to the constants |
| Endpoint description in the A2A digest | `scripts/generate-a2a-digest.mjs` | Generated from the list |
| Unknown-method error sentence | `src/lib/a2a-responder.mjs` | Generated from the list |
| Census legend | `src/lib/activity-summary.mjs` | Generated from the list |
| Census method list | `src/lib/agent-hits.mjs` | `tests/a2a-census.test.mjs` |
| Method prose in `agents.md` | `public/agents.md` | `tests/change-kinds-a2a-methods.test.mjs` fails and names the method |
| A2A line in `llms.txt` | `src/pages/llms.txt.ts` | `tests/change-kinds-a2a-methods.test.mjs` fails and names the method |
| Method list in the GET answer | `src/pages/a2a.ts` | Generated from the list |
| Agent Card capability, for a method a capability announces | `public/.well-known/agent-card.json` | `scripts/validate-a2a-card.mjs` holds `streaming` true and the other capabilities false; `tests/a2a-card.test.mjs` |
| Method prose in the Agent Skill | `src/data/skills/using-mattpyle-com.md` | By hand, not checked |

## A new skill or tool

Four families, each with one source. Add the member there; the counts and lists that are data follow, and `tests/change-kinds-skills.test.mjs` fails with the family, the member or count, and the file for the prose that does not.

| Family | One source | Add it by |
|---|---|---|
| A2A skills | `SKILL_IDS` in `src/lib/a2a-audit-skill.mjs` | A new id and its skill module |
| Agent Skills | the files in `src/data/skills/`, read by `src/lib/agent-skills.mjs` | A new `.md` file named for the skill |
| MCP tools | `MCP_TOOL_NAMES` in `src/lib/mcp-audit-server.mjs` | A new `registerTool` call and its name in the list |
| WebMCP tools | `createTools()` in `src/lib/webmcp-tools.mjs` | A new tool object; `readOnlyHint` marks a read tool |

A2A skills:

| Surface | File | Held by |
|---|---|---|
| Agent Card skills | `public/.well-known/agent-card.json` | `tests/a2a-card.test.mjs` |
| Agent Card description count | `public/.well-known/agent-card.json` | `tests/change-kinds-skills.test.mjs` fails and names the count |
| Discovery catalogue entry | `public/.well-known/ard.json` | `scripts/validate-ard-manifest.mjs` ties its A2A capabilities to the Agent Card; `tests/change-kinds-skills.test.mjs` checks the description count |
| Census skill list | `src/lib/agent-hits.mjs` | `tests/a2a-census.test.mjs` |
| Skill prose in `llms.txt` | `src/pages/llms.txt.ts` | `tests/change-kinds-skills.test.mjs` fails and names the skill or count |
| Skill prose in `agents.md` | `public/agents.md` | `tests/change-kinds-skills.test.mjs` fails and names the skill or count |

Agent Skills:

| Surface | File | Held by |
|---|---|---|
| Skills index | `src/lib/agent-skills.mjs` | Generated; `scripts/validate-agent-skills-index.mjs` |
| Skill lines in `llms.txt` | `src/pages/llms.txt.ts` | Generated from the index |
| Skill count and URLs in the A2A digest | `scripts/generate-a2a-digest.mjs` | Generated from the skill files |
| Logged skill paths | `src/lib/agent-surfaces.mjs` | `tests/change-kinds-skills.test.mjs` fails when the list differs from the skill files. Hand-kept: the middleware bundle cannot read the disk |
| Count and names in `llms.txt` and `agents.md` | `src/pages/llms.txt.ts` | `tests/change-kinds-skills.test.mjs` fails and names the skill or count |

MCP tools:

| Surface | File | Held by |
|---|---|---|
| Tool names | `src/lib/mcp-audit-server.mjs` | `tests/change-kinds-skills.test.mjs` fails when `MCP_TOOL_NAMES` differs from the registered names |
| Tool list in the GET answer | `src/pages/mcp.ts` | Generated from `MCP_TOOL_NAMES` |
| Tool prose in `agents.md` and the Steward page | `public/agents.md` | `tests/change-kinds-skills.test.mjs` fails and names the tool |
| Tool count on the Steward page | `src/components/steward/StewardBody.astro` | `tests/change-kinds-skills.test.mjs` fails and names the count |
| Discovery document, Server Card and `llms.txt` | `public/.well-known/mcp-server` | Describe the fast tool only, on purpose: `scripts/validate-mcp-discovery.mjs`. The exemption list in the test names each |

WebMCP tools:

| Surface | File | Held by |
|---|---|---|
| Tool manifest | `src/pages/webmcp/tools.json.ts` | Generated from `createTools()` |
| Tool counts in the A2A digest | `scripts/generate-a2a-digest.mjs` | Generated from `createTools()` |
| Counts in `llms.txt` | `src/pages/llms.txt.ts` | `tests/change-kinds-skills.test.mjs` fails and names the count |
| Counts and names in `llms-full.txt` and `agents.md` | `src/pages/llms-full.txt.ts` | `tests/change-kinds-skills.test.mjs` fails and names the tool or count |
| Counts on the `/webmcp` page | `src/pages/webmcp/index.astro` | `tests/change-kinds-skills.test.mjs` fails and names the count |
| Editorial notes per tool | `src/data/webmcp-catalog.mjs` | `tests/webmcp-catalog.test.mjs` |
| The object the tools register on, and the API names Chrome removed | `resolveModelContext()` in `src/lib/webmcp-tools.mjs`, and `API_DOCUMENTS` in the test | `tests/webmcp-catalog.test.mjs` fails and names the file and the removed name. A name Chrome removes next is one line in `REMOVED_API_NAMES` |
| Each tool's result shape | `OUTPUT_SCHEMAS` in `src/lib/webmcp-output-schemas.mjs`, read by `createTools()` and the tool manifest | `tests/webmcp.test.mjs` fails and names the tool when a result its tests produce does not match the schema, and `tests/a11y/webmcp-output-schemas.spec.ts` fails and names the call when a read tool run over the built `/webmcp/index.json` does not. `tests/webmcp-catalog.test.mjs` fails when a tool or the manifest carries another schema, and when `src/` imports `ajv`, the test-only validator |

A surface left out of a family on purpose goes on the exemption list in `tests/change-kinds-skills.test.mjs`, with a reason. Not held: the "Four entries" count of catalogue entries in `llms.txt` and `agents.md`.

## Change a token

Edit the source in `tokens/primitives.tokens.json`, `tokens/semantic.tokens.json` or `tokens/retro.tokens.json` and run `npm run tokens:build`, then:

| Surface | File | Held by |
|---|---|---|
| Sitewide CSS custom properties (`@layer tokens`) | `src/styles/tokens.css` | Generated by `npm run tokens:build`; `tests/design-tokens.test.mjs` checks sync, WCAG AA contrast, modern `oklch()` and retro hex rules, and fails when `tokens.css` declares a property nothing outside the `/design-system` workbench reads |
| Workbench-only catalogue properties, swatches and spacing bars | `src/styles/workbench-swatches.css` | Generated by `npm run tokens:build` and imported only by `src/pages/design-system.astro`; held by `tests/design-tokens.test.mjs` |
| Brand sRGB hex constants (OG cards, favicons, manifest) | `scripts/lib/brand-tokens.mjs` | Generated by `npm run tokens:build`; `tests/design-tokens.test.mjs` verifies sync and agreement with `tokens/primitives.tokens.json` |
| Machine-readable catalogue and `<meta name="theme-color">` | `src/data/design-tokens.generated.json`, `src/layouts/Layout.astro` | Generated by `npm run tokens:build`; `tests/design-tokens.test.mjs` checks sync and contrast pairs |
| Web app manifest colours | `public/site.webmanifest` | `tests/design-tokens.test.mjs` fails when `background_color` or `theme_color` differs from `THEME_COLOR` |
| Raster favicons and share cards | `public/`, `public/og/` | Regenerate favicons with `npm run brand:assets` when a brand colour changes; `prebuild` regenerates OG cards |

First use of a catalogue token under `src/` (for example, `var(--space-4)`), and removal of the last use of a token under `src/`, also require `npm run tokens:build` because `src/styles/tokens.css` emits only properties read under `src/`. `tests/design-tokens.test.mjs` fails when a rebuild is missed.

## Other kinds

| Kind | Held by |
|---|---|
| A new on-demand route (`src/lib/on-demand-routes.mjs`, `middleware.ts`) | `tests/on-demand-routes.test.mjs` for the matcher; sitemap and sibling lists not yet |
| A script or style on a page that renders on demand (`/audit`, `/activity`) | `tests/a11y/csp-on-demand.spec.ts` fails on the pull request and names what the served policy refuses, in the `Playwright accessibility guard` check. It loads the shapes in its `SHAPES` list, in Modern and Retro. Not held: a shape that is not on the list, and a new on-demand page until its shapes are added |
| A changed fact about the site or its author | Not held by a test. A fact can be stated in several places; a change covers each that states it. Where facts hide, a list to start from and not the whole set, so search the whole tree for the old words too: `public/agents.md`; `src/pages/llms.txt.ts`; `src/pages/llms-full.txt.ts`; `src/data/site-sections.mjs`; the A2A digest, whose `surfaces` are written in `scripts/generate-a2a-digest.mjs`; `src/lib/a2a-responder.mjs`; the structured data (JSON-LD) in `src/layouts/Layout.astro`; the feed routes `src/pages/rss.xml.ts` and `src/pages/changelog/rss.xml.ts`; `public/site.webmanifest`; the about page, `src/pages/about.astro` with `src/components/about/AboutHero.astro` and `AboutBody.astro`; a project's `description:` in `src/content/projects/`; `updated:` on a post in `src/content/writing/` and on a changelog entry in `src/content/changelog/`; the examples in `src/data/skills/*.md`. The site description is `SITE_MAKER_LINE` and `SITE_ROLE_LINE` in `src/data/site-sections.mjs`, which the layout, `/rss.xml`, `/llms.txt`, `/llms-full.txt`, `/webmcp/index.json` and the A2A digest import; hand-kept copies of it, or of the role in other words, are `public/site.webmanifest`, `src/pages/index.astro`, `src/pages/about.astro`, `src/pages/writing/index.astro`, `src/components/SiteFooter.astro`, `src/components/about/AboutBody.astro`, `public/agents.md` and `src/data/skills/using-mattpyle-com.md` |
| A dependency change (`package.json`, `package-lock.json`) | `scripts/check-install.mjs` stops `npm test`, `npm run test:tooling`, `npm run build`, `npm run dev` and `npm run check` on a checkout whose install is behind the lockfile, and names `npm ci`; `tests/tooling/check-install.test.mjs` |
| Anything the site tests read | CI runs the site tests on Linux. A checkout on Windows runs the same suites locally. `.gitattributes` keeps text LF on both, and `scripts/check-install.mjs` stops an older checkout that still holds CRLF |
| A new content collection (`src/content.config.ts`) | `tests/frontmatter-readers.test.mjs` for the readers; the per-collection loops not yet |
| A new post or changelog entry, or an edit to one | Generated from the collections; `updated:` by hand. `scripts/check-updated-date.mjs`, run by `npm test` as `posttest`, warns and names the file when a body changed and `updated:` did not: an annotation on the pull request in CI, a plain line locally. It never fails: whether an edit is substantive is the author's call. A body image is a relative path into `src/assets/`: `tests/markdown-images.test.mjs` fails and names an entry whose image is not on disk, and the build fails when `llms-full.txt` carries an image address that is not in the output (`scripts/validate-markdown-siblings.mjs`). Its dates: `tests/a11y/date-parity.spec.ts` fails and names the entry and the surface when the page, its JSON-LD or meta tags, its markdown twin, its `llms-full.txt` block, its feed item, its sitemap `lastmod`, `/webmcp/index.json` or the A2A digest omits or contradicts a date the frontmatter states, or states a modified instant before the published one. Every modified instant goes through `modifiedInstant` in `src/lib/entry-dates.mjs`; the spec lists each surface that states no updated date, with its reason. The content schema refuses a published post or changelog entry whose `updated` day is before its `date` day (`refuseUpdatedBeforeDate`, `tests/entry-dates.test.mjs`); a draft passes, and Steward's frontmatter review blocks it |
| Prose in an `.astro` template | `tests/inline-tag-wrapping-tree.test.mjs` fails and names the file and line when a source line break sits against an inline tag (`a`, `code`, `strong`, `em`, `abbr`, `span`) and would join two words in the built HTML. The rule is in `scripts/check-inline-tag-wrapping.mjs`. Not held: the same seam beside a `{…}` expression; `npm run look -- <path> --find "<text>"` shows the built page at that text, at phone and desktop width, to read it by eye |
| A change to a page's accessibility tree (a heading, a landmark, a label, a list or a table row) | `tests/a11y/aria-snapshot.spec.ts` fails on the pull request and names the template, in the `axe-core Playwright audit and goldens` job. The golden in `tests/a11y/__snapshots__/` is updated in the same pull request: `npm run a11y:golden -- <template>`, which keeps every line that still matches the page and writes the rest without page copy, which stays a bare role (`- paragraph`); read its diff. `tests/tooling/merge-aria-golden.test.mjs` holds the merge. Not held: an added element, or a change to page copy such as an emptied or swapped paragraph. A golden matches as a subset, so an addition passes and stays out of the golden until the command next runs |
| A new hover style (a `:hover` rule in an `.astro` style block or a file under `src/styles/`) | `tests/hover-guard.test.mjs` fails and names the rule unless it is inside `@media (hover: hover)`; `tests/a11y/touch-hover.spec.ts` taps a row of each kind on an emulated phone, in both appearances |
| A cascade-layer or shared-component CSS refactor (moving rules into `@layer base`, `@layer components` or `@layer themes`, or replacing duplicated component styles) | `npm run compare:styles -- --before <url> --after <url>` (`scripts/compare-computed-styles.mjs`) visits every route in `scripts/lib/retro-routes.mjs`, in Modern and Retro, at 390px and 1280px. Default `--properties all` compares all ~475 computed CSS longhands on every element and painted `::before`/`::after`, plus `::selection`, `:focus-visible` and `:hover` (~136s); use it for component extractions and shared-style refactors. Pass `--hover-selector "<css>"` when a refactor targets elements outside the default hover selector (`a, h2, div:has(> h2), div:has(> h2) > *`). `--properties base` checks only the 34 base-rule longhands and `a:hover` (~73s); use it only when a change touches `@layer base` defaults alone. Resolved position and origin properties (`top`, `right`, `bottom`, `left`, `inset-*`, `transform-origin`, `perspective-origin`) are counted (and still fail the run when non-zero) but not listed by default; pass `--geometry` to list them. The output is a summary: `width`, `height`, `inline-size`, `block-size` and the grid tracks get one line per route, appearance, element kind and property, with a count and the range of the change, marked "grows and shrinks" when it goes both ways (`height` with `block-size`, and `width` with `inline-size`, share a line when identical); every other property gets one line per pair of exact values. Pass `--full` to print every difference and one grouped line per pair of values. Run against served builds of `master` and the branch (each served from its own checkout with `npm run serve -- --fixtures --port <n>`) before asking for review, and against two remote origins after merge when available |
| A new feed or data endpoint | Not yet |
| A new well-known document | `scripts/validate-a2a-card.mjs`, `scripts/validate-ard-manifest.mjs` and `scripts/validate-mcp-discovery.mjs` for the current ones; the path list not yet |
