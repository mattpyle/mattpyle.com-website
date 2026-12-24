# mattpyle.com

This is Matt Pyle's personal site, and where he tries out new web standards. People and AI agents both use it, so think about both when you change it. A failed experiment still counts if we learn from it.

This file is for agents changing the site. `public/agents.md` is for agents visiting it.

## Shipping a change

- Work on a branch and open a pull request. The repository owner merges, and a merge to `master` goes live.
- Commit messages and pull request bodies are public. Say what changed, why, and what you checked. Leave out private files, accounts and machines.

## Checking it

| To | Run |
|---|---|
| Test, type-check and lint the site | `npm test`, `npm run check` |
| Run one test file | `node --test tests/<name>.test.mjs`. In a new checkout, run `npm run generate` first |
| Check a change in `agents/`, which `npm run check` skips | `npm run check:steward` and `npm run lint:steward`, or `npm run typecheck -w @mattpyle/consultant` and `npm run lint:consultant` |
| See a page as it ships | `npm run look -- /path` |
| Open the routes that render on demand, such as `/activity` and `/mcp` | `npm run build`, then `npm run serve` |

Run only what your change needs. CI runs the rest on the pull request.

## Easy to get wrong

- When a page visibly changes, move its date: `updated:` in an entry, or `src/data/sitemap-lastmod.mjs` for a fixed page.
- `default-src` stays out of the policy in `vercel.json`. That header has no `script-src`, so `default-src` there blocks every inline script in production. A local server does not show it.

## Conventions

- Names, types and tests carry the reasons. The lint refuses most comments and lists the few kinds it allows.
- Every page has two appearances, Modern and Retro. `npm run look` shows only Modern.
- Posts are Matt's own writing. Leave the wording, structure and opinions alone unless he asks.
- On every other page, add words only where a visitor would be stuck without them. Skip notes on how something is counted or what it doesn't prove, because nobody reads them and they bury the page.
- Put data in a table as well as any image, because agents often read a page as text.
- Build pages from the shared components in `src/components/`, which `/design-system` shows. Fix the shared component, not one page.

## Read first

| Before you change | Read |
|---|---|
| A page, route, feed, token, agent-facing document or a fact about the site | `CHANGE-KINDS.md` |
| A test | `TESTING.md` |
| Steward, in `agents/steward/` | `agents/steward/CLAUDE.md` |
| The audit consultant, in `agents/consultant/` | `agents/consultant/README.md` |
| The benchmark, in `agents/benchmark/` | `agents/benchmark/README.md` |

## Adding to this file

A line belongs here when an agent would get it wrong, could not find it quickly, and no test would say so in time. Put anything else in a test, a script's help or the page it concerns.
