# CLAUDE.md: repo context for mattpyle.com

Context for agents working on this repo. `public/agents.md` is the site-facing brief for agents visiting mattpyle.com, a different thing.

## What this project is

mattpyle.com is a personal site and a testbed for emerging web standards (WebMCP, llms.txt, agents.md, MCP, A2A, agentic-browsing audits). The thesis: AI agents are a first-class user of the web. A change succeeds when it produces a working experiment or a learning. Traffic is a bonus on a low-traffic site.

## Rules

- No new comment of a kind the comment rule does not allow, in any code file, tests included. The allowed kinds are a `platform:` line, a link to an issue or spec, a tool directive, and a `hazard:` line listed in `lint/comment-allow-list.mjs`. A `.js` or `.mjs` file may also hold a type-only JSDoc block: one type tag per line and no prose. `agents/steward/src/workflows` may also hold a one-line `determinism:` line. Put any other reason in a name, a type or a test.
- No prerendered page imports from the Steward workspace. `tests/steward-importers.test.mjs` holds that and names the on-demand pages that do; a new one needs its own argument in the pull request. A third exports entry needs its own argument and a packaging test.
- The CSP lives in `vercel.json` and `astro.config.mjs` together. `default-src` belongs only in the Astro policy, because the `vercel.json` header declares no `script-src`, so `default-src` there would become the fallback for scripts and block every inline script.
- A new private path goes into `.gitignore` and the `private-paths` job of `.github/workflows/security-scan.yml` in one change.
- PR bodies and commit messages are public and short: what changed, why in the code's own terms, the check evidence. No references to private files, no process narrative.
- A session that needs to build another commit gets its own git worktree with its own `npm ci`. Never junction or symlink `node_modules` from one checkout into another, and never `git worktree remove --force` a tree that holds one: the removal follows the link and deletes the other checkout's files, gitignored ones included.
- Temporal code: use the Temporal skills and the temporal-docs MCP. `agents/steward/CLAUDE.md` holds Steward's own determinism rules; where it disagrees with the docs, say so and check which is current.

## Repo map

| Path | Purpose |
|---|---|
| `src/content/writing/`, `src/content/builds/`, `src/content/changelog/` | Posts, builds and public changelog entries. Frontmatter is Zod-enforced in `src/content.config.ts`. |
| `src/data/scorecard-runs.json` | Live conformance data written by Steward scorecard runs. |
| `agents/steward/` | Steward, the editorial agent and audit runner. Read `agents/steward/CLAUDE.md` and `README.md` before changing it. |
| `agents/benchmark/` | The agent-task benchmark rig, uv-managed Python. Read its README first. |

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Dev server. Iterate layout here; fonts, images and CSS inlining differ from prod, layout does not. |
| `SHOW_DRAFTS=true npm run build`, then `npm run serve` | Production build and a server that renders the on-demand pages (`/activity` and `/audit`, with their `.md` siblings and `/activity.json`) per request. A static server 404s them. `/scorecard` is prerendered. `npm run serve -- --fixtures --port <n>` also fills `/activity` and the `/audit` report with canned data. |
| `npm run generate` | Writes the gitignored `src/data/a2a-digest.json`, `agent-skills-index.json` and `page-paths.mjs`. `pretest`, `precheck`, `predev` and `prebuild` run it. On a pull request, the CI job summary shows their diff against the base. |
| `npm run tokens:build` | Compiles `tokens/*.tokens.json` into `src/styles/tokens.css`, `src/styles/workbench-swatches.css`, `scripts/lib/brand-tokens.mjs` and `src/data/design-tokens.generated.json`. |
| `npm run tokens:check` | Exits non-zero when any generated token file differs from `tokens/*.tokens.json`. `tests/design-tokens.test.mjs` runs the same check in `npm test`. |
| `npm run agents:build` | Rewrites the "Content structure" and "Machine-readable resources" sections of `public/agents.md` from `src/data/site-sections.mjs` and `src/data/site-resources.mjs`. Both sections are generated whole; other prose goes elsewhere in the file. Commit the result. `npm run agents:check`, and `tests/agent-lists.test.mjs` in `npm test`, fail when the committed file differs. |
| `node scripts/check-install.mjs` | The door check, first in `pretest`, `prebuild`, `predev` and `precheck`. It stops when the install does not match `package-lock.json` (fix: `npm ci`) or the checkout still has CRLF line endings (fix: `node scripts/convert-checkout-to-lf.mjs`). Outside CI it also warns, without failing, when the `.githooks/pre-push` lint hook is off (fix: `git config core.hooksPath .githooks`). That hook runs `npm run lint` only when the pushed commits change a file the lint covers, and stops in a worktree with no install; any other push passes without an install. |
| `npm test` | The site test suite: `tests/*.test.mjs`, eight files at a time. CI runs it on Linux, in the `Site tests & astro check` job, on every PR that reaches the site, and the fix Action runs it before it pushes. Afterwards it warns, without failing, when a post or changelog body changed and its `updated:` did not. |
| `npm run test:tooling` | The tooling test suite: `tests/tooling/*.test.mjs`, four files at a time. It covers the CI routing, the lint rule's reach, the install and build checks, the developer commands and every test that starts a child process. CI runs it on Linux, in the same job, when a PR changes a file outside `src/` and `public/`, and the fix Action runs it before it pushes. `tests/test-suites.test.mjs` fails when a test file is in neither suite, when a site test starts a child process, or when a cap is lifted. |
| `npm run check` | The Astro and TypeScript check, then `npm run lint`. CI runs it on every PR that reaches the site, and the fix Action runs it before it pushes. |
| `npm run lint` | ESLint (`eslint.config.mjs`) over `src/`, `scripts/`, `lint/`, `tests/` and the root code files, and Stylelint (`stylelint.config.mjs`) over `src/`. CI runs it on Linux, inside `npm run check`. `npm run lint:steward` and `npm run lint:consultant` lint the whole of each workspace, stylesheets included, each with its own config. Together the three hold the comment rule under "Rules", and disable comments are ignored. Only the two stylesheets `scripts/build-tokens.mjs` writes are out (`lint/scope.mjs`). `tests/tooling/comment-rule-coverage.test.mjs` fails when any other code or style file is outside. Existing ESLint violations are counted in `eslint-suppressions.json` and `agents/steward/eslint-suppressions.json`. After you fix one, run `npx eslint src scripts lint tests "*.{astro,ts,mts,cts,tsx,mjs,js,cjs,jsx}" --prune-suppressions`, or `npm run lint -w @mattpyle/steward -- --prune-suppressions` for Steward. The two Stylelint suppression files are empty, so a CSS comment the rule reports fails. A suppression count may only fall: the `Fail when a suppression count rises` step in `ci.yml` fails a pull request that raises any rule's total in any of the four files above its base (`scripts/check-suppression-counts.mjs`). The consultant has no baseline. Other Stylelint rules with existing violations are off by name. The `.githooks/pre-push` hook runs it when a push changes a file in its reach, listed in `.githooks/lint-scope.sh`; `tests/tooling/pre-push.test.mjs` holds that list to what ESLint and Stylelint lint. A push that changes only `agents/steward/` skips it, as the root lint never covered Steward: lint Steward with `npm run lint:steward`. |
| `npm run look -- [--label <name>] <path> [--find "<text>"]...` | Builds without drafts, serves the build locally and leaves, per path, a phone (390 px) and a desktop (1280 px) picture scrolled to the `--find` text or the `#fragment`, the visible text and rendered HTML at desktop width, and the markdown twin, in a gitignored `.look/` folder named on its last line. `--find` text or a fragment that is not on the page fails the command. `--label before` and `--label after` tell two looks apart. Paths start with `/`; the browser reaches no other origin. It does not show the edge middleware or the retro appearance. The fix Action runs it before its first edit and before it pushes, and keeps `.look/` as a run artefact. |
| `npm run new-post -- "Title"` | Scaffold a draft with correct frontmatter; a build fails if a published post still holds one of its `REPLACE:` placeholders. |
| `npm run a11y` | Playwright suite for the manual WCAG checks. It runs six workers on a developer machine and Playwright's default in CI. On a developer machine it needs an existing spec file, `--grep` or `--list`: `npm run a11y -- tests/a11y/keyboard.spec.ts --workers=2` runs one spec, and a bare run, a directory, a word that is no file, `--shard` or `--grep-invert` alone stops. `--all` runs the whole suite and is right only for a change that reaches every page, such as a global style or a layout; one `--all` run goes at a time on the machine, and CI runs the whole suite on the pull request. It builds only when the build is stale: no build in `dist/`, or a changed build input, uncommitted edits included (`scripts/lib/build-inputs.mjs` lists what is not an input). `npm run a11y:run` never builds. On a developer machine each checkout serves its build on its own port, from 10000 to 32767, derived from the checkout path (`scripts/lib/a11y-port.mjs`), so two worktrees can run the suite at once; CI serves on 4321. CI runs all of it on every pull request that reaches the built site, and a red spec blocks the merge. A change that moves an aria golden (`--grep @golden`) updates it in the same pull request. Update one golden with `npm run a11y:golden -- <template>`, never `--update-snapshots`, which replaces hand-written patterns, then read its diff. |
| `npm run sweep:retro` | Reports modern colour tokens or fonts leaking into the retro appearance. Serve the build first with `npm run serve -- --fixtures`. Advisory. |
| `npm run compare:styles -- --before <url> --after <url> [--properties all\|base] [--hover-selector "<css>"] [--geometry] [--full]` | Compares computed styles across `scripts/lib/retro-routes.mjs` in Modern and Retro at 390px and 1280px (`::before`/`::after`, `::selection`, `:focus-visible`, `:hover`), between two served builds or remote origins. Serve each local build from its own checkout with `npm run serve -- --fixtures --port <n>`. Default `--properties all` checks all ~475 computed longhands (~136s, for component refactors) and hovers `a, h2, div:has(> h2), div:has(> h2) > *` unless `--hover-selector` overrides it; `--properties base` checks only the 34 base-rule longhands and `a:hover` (~73s, for `@layer base`-only changes). Resolved position and origin properties (`top`, `right`, `bottom`, `left`, `inset-*`, `transform-origin`, `perspective-origin`) are counted (and still fail the run when non-zero) but not listed by default; pass `--geometry` to list them. It prints a summary: `width`, `height`, `inline-size`, `block-size` and the grid tracks get one line per route, appearance, element kind and property, with a count and the range of the change (`height` with `block-size`, and `width` with `inline-size`, share a line when identical); every other property gets one line per pair of exact values. `--full` prints every difference and one grouped line per pair of values. The pairing, diff and summary code is `scripts/lib/style-diff.mjs`, tested by `tests/tooling/compare-styles-diff.test.mjs`. Advisory. |
| `npm run validate:html`, `npm run validate:llms-txt`, `npm run spellcheck` | Validators. In CI the first two block the merge, as steps of the axe CLI job; spellcheck is a local command that CI does not run. The Steward test `cspell-published.test.ts` is the spelling gate for published writing and changelog entries. Add jargon with `npm run steward -w @mattpyle/steward -- dict-add <word>`. |
| `steward up` | Local Temporal dev server and worker. |

CI runs the build, axe, the a11y guard and the validators on every PR. Vercel builds a preview per PR, behind Vercel Authentication: read it through the Vercel connector, not a plain fetch.

Kinds of change and the surfaces each one touches, with the test that holds each: `CHANGE-KINDS.md`.

Line endings are the repository's: `.gitattributes` makes text LF on every system, and `*.cmd` and `*.bat` CRLF.

## Content

- `draft: true` keeps a post out of every index, feed and generated file in every environment. Set `updated:` on substantive edits.
- Images go in `src/assets/` with relative references. `public/` images get no processing and cause layout shift.
- Data goes in markdown tables, not screenshots; agents cannot read numbers out of a PNG.
- Prose styling is the `.prose` block in `src/styles/global.css`, shared by writing and changelog. Body headings start at `h2`.
- House style for pages: lead with the answer, one concept per section, tables and lists over long paragraphs.

## Stack

Astro 7, TypeScript, content collections, Node 24. Node 24 is pinned by `.nvmrc`, `.node-version` and `engines`. No framework components or client-side state unless an experiment needs them. Vercel hosts; merging to `master` deploys. `middleware.ts` and `vercel.json` handle markdown content negotiation at the edge; keep their registrations in sync. GitHub: work on a branch and open a PR; the repository owner merges.

`allowScripts` in `package.json` names the packages whose install scripts may run. A new package with an install script is added there deliberately. npm 11.20 and later list any unapproved one.

`.npmrc` sets `detect_chromedriver_version` for the chromedriver package. npm 11 warns that it is not an npm setting, and the warning is expected.
