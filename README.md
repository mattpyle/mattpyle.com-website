# mattpyle.com

The source for [mattpyle.com](https://www.mattpyle.com) — a personal site that doubles as a live
testbed for emerging web standards: agentic browsing, `llms.txt`, `agents.md`, WebMCP, and whatever
comes next. It's a mix of a bio, a blog ("Writing"), and a portfolio of small side projects
("Projects"), with no product to sell and no stakeholders to answer to.

The premise: AI agents are becoming a first-class consumer of the web, and you can't have a
credible opinion about that from a slide deck. This site is where that opinion gets tested against
a real, deployed target — including publishing the results when an experiment turns out to be a
dead end.

## Stack

- **[Astro 7](https://astro.build)**, mostly static output, deployed on [Vercel](https://vercel.com).
  A handful of routes set `prerender = false` and run as Vercel functions on each request: `/mcp`,
  `/a2a`, `/audit`, `/scorecard`, `/activity`, and the `.md` negotiation routes for writing,
  changelog, audit and activity.
- Content lives in Astro content collections — `src/content/writing/`, `src/content/projects/`,
  `src/content/changelog/` — validated against a Zod schema (`src/content.config.ts`). No CMS.
- No framework components and no client-side state. Plain HTML/CSS plus a handful of build-time
  scripts. The only server code is the on-demand routes above.

## Notable parts

**A public scorecard.** [`/scorecard`](https://www.mattpyle.com/scorecard) publishes this site's
own accessibility (axe), performance (Lighthouse), SEO, and agentic-browsing audit results —
including the runs that didn't move anything. It's meant to be a reproducible, comparable
conformance check, not a highlight reel.

**Agent-facing surfaces.** Alongside the usual `robots.txt` and XML sitemap, the site ships
[`agents.md`](https://www.mattpyle.com/agents.md) (a plain-language brief for AI agents and
assistants), [`llms.txt` / `llms-full.txt`](https://www.mattpyle.com/llms.txt) (a machine-readable
index and full-text dump generated at build time from the same content that backs the HTML), and
a `.md` variant of every article and changelog entry served via content negotiation
(`Accept: text/markdown`). The site also registers six [WebMCP](https://github.com/webmachinelearning/webmcp)
tools behind Chrome's origin trial: four that read the site and two that write, including one that
signs the retro guest book with a visible agent-provenance badge. They are documented with runnable
examples at [`/webmcp`](https://www.mattpyle.com/webmcp), and remain genuinely experimental.

**An A2A participant.** The site publishes an Agent Card at
[`/.well-known/agent-card.json`](https://www.mattpyle.com/.well-known/agent-card.json) and answers
real A2A 1.0 `SendMessage` calls at `/a2a`. The agent is Steward. A message that names no skill
goes to a Claude model that runs as a Temporal workflow (`agents/consultant/`): it audits a site
you name and answers in a `Task` that completes with a plan. Two skills answer with no model when
a message names them in metadata: `ask-about-site` gives fixed answers from a digest compiled at
build time, and `audit-a-site` returns the raw audit of a site you name — the fast tier as a
direct `Message`, and the browser-rendered deep tier as a `Task` backed by a Temporal workflow,
polled with `GetTask` until the report arrives as its artifact. Calls arriving
with the 0.x `message/send` and `tasks/get` spellings are answered in the 0.x response shape, so
legacy clients can read the reply. `SendStreamingMessage` answers the same send as Server-Sent
Events, so a client with a short read timeout hears from the endpoint while a turn runs. Delete the card and the route, and the rest of the built site is
byte-identical.

**A curated [`/changelog`](https://www.mattpyle.com/changelog).** A public, edited-down log of what
shipped on the site — not raw commit history, not an engineering log.

**Steward** (`agents/steward/`) — an editorial agent built on [Temporal](https://temporal.io)
workflows that reviews a draft (spelling, prose linting, an LLM editorial pass, a real build+audit),
waits — durably, for as long as it takes — for a human `approve`/`reject`, then publishes and
verifies its own work against the live site. It's a sidecar: delete the directory and the site
builds and deploys exactly the same. See `agents/steward/README.md` for how it works.

## Local development

Requires Node 24+.

```bash
npm install
npm run dev      # http://localhost:4321, with hot reload
npm run build    # production build to ./dist/
```

> [!NOTE]
> `npm run preview` (plain `astro preview`) doesn't work with the Vercel adapter in this
> configuration. To check a production build locally, serve the output directly instead:
> `npm run build && npm run serve`.

Other scripts:

| Command | Purpose |
| --- | --- |
| `npm run a11y` | Builds only when the build is stale, serves `dist/client`, and runs the Playwright accessibility suite in `tests/a11y/`: keyboard order, focus visibility, ClientRouter focus, 320px reflow, reduced motion, the retro-mode checks, and a committed aria-tree golden per template. CI runs all of it on every PR that reaches the built site, and a red spec blocks the merge. It stays out of the `build` chain. |
| `npm run a11y:run` | The same suite against whatever is already in `dist/client`, with no staleness check. |
| `npm run a11y:golden -- <template>` | Builds only when the build is stale, then updates that template's aria golden, keeping every line that still matches the page. `--no-build` reuses `dist/client`. |
| `npm run a11y:axe` | Runs `axe` against a running build. |
| `npm run spellcheck` | `cspell` over all content markdown, including frontmatter. Advisory — doesn't block builds. |
| `npm run test` | Node's built-in test runner over `tests/*.test.mjs`. |
| `npm run validate:sitemap` | Checks the generated sitemap against the content collections. |

On a developer machine, each checkout serves the suite's build on its own port, from 10000 to 32767, derived from the checkout path, so two worktrees can run it at once. CI serves on 4321.

The a11y suite runs on Playwright's headless shell. It needs that browser once per machine:
`npx playwright install chromium`.

`npm run build` also runs a chain of guard scripts after `astro build`, covering drafts, the sitemap,
CSP hashes and the agent surfaces. The `build` script in `package.json` is the list.

How the project decides what to test: [`TESTING.md`](TESTING.md).

### Previewing drafts

Content with `draft: true` stays out of every index, feed, sitemap, and `.md` variant. The dev
server renders a draft at its direct URL (for example `/changelog/<slug>`); index pages never list
it, so navigate straight to the entry.

For a faithful pre-publish check, build with drafts enabled and serve the output:

```bash
# bash
SHOW_DRAFTS=true npm run build && npm run serve
```

```powershell
# PowerShell
$env:SHOW_DRAFTS = "true"; npm run build; Remove-Item Env:\SHOW_DRAFTS
npm run serve
```

A draft's generated share image is deliberately not built, so its OG meta points at a missing file
until publish. Expected, not a bug.

## Operations

One setting that protects the site lives outside this repository.

**Vercel Firewall rate-limit rule for the agent endpoints.** Kept by hand in the Vercel dashboard, under the project's Firewall rules. The repository does not create it, deploy it or check that it exists.

| Setting | Value |
|---|---|
| Matches | `POST` requests to `/mcp` and `/a2a` |
| Limit | About 200 requests per 60 seconds |
| Counted per | IP address |
| Action | 429 |

Why it exists: the site's own limiter (`src/lib/mcp-rate-limit.mjs`) can tell an audit from a read, but every request it refuses has already run a function. Only a rule at the edge stops a flood before that. A flood cannot spend the store commands the limiter needs, because `src/lib/store-budget.mjs` caps what everything else may send in a day. It cannot be set in `vercel.json`, whose `mitigate` action supports only challenge and deny. If the project is recreated or moved, add the rule again from this table.

## License

The code is released under the [MIT License](LICENSE). The writing under `src/content/` is not
covered by it and stays all rights reserved. Third-party files, such as the fonts in public/fonts/, keep their own licences.
