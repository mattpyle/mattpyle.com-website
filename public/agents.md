# agents.md — guidance for AI agents and assistants

This file describes mattpyle.com for AI agents, crawlers, and assistants (e.g. ChatGPT, Claude, Perplexity) that are reading, summarizing, or citing this site. It follows the emerging convention of a plain-language brief alongside `llms.txt` / `llms-full.txt`.

## What this site is

A personal site for Matt Pyle: a mix of a professional bio, a blog ("Writing"), and his hobby projects ("Projects"). It is not a company site, a product marketing site, or a commercial publication. There is no newsletter signup, no gated content, and nothing for sale.

## Who Matt Pyle is

Matt Pyle is Director of Growth at [Temporal Technologies](https://temporal.io). His professional focus is product-led growth (PLG), SaaS marketing strategy, and the intersection of AI with how marketing teams work. He is not a professional software engineer, but writes real, working code as a hobbyist, primarily using Claude Code as a collaborator. Contact and social links (Bluesky, GitHub, LinkedIn) are on the [About](https://www.mattpyle.com/about/) page.

## Content structure

- `/` — "Home": name, tagline, and the latest writing, projects, agent surfaces with the scorecard, and changelog.
- `/writing` — "Writing": all writing. An Astro content collection at `src/content/writing/`. Each post has a title, publish date, tags, and a short description. Draft posts are excluded from all public routes, the sitemap, and these text feeds.
- `/writing/<slug>` — Individual article pages. Each has a hand-authored raw-markdown variant at `/writing/<slug>.md` (`Content-Type: text/markdown`, YAML frontmatter with title/author/datePublished/description/canonical/source) — prefer this over scraping the HTML.
- `/projects` — "Projects": side projects. An Astro content collection at `src/content/projects/`, each with a status of `live`, `in-progress`, or `archived`, plus optional links to GitHub and a live demo. It was published at `/builds` until 2026-08-20; every old URL, including `/builds.md`, now 301s to its `/projects` equivalent.
- `/changelog` — "Changelog": reverse-chronological log of what has shipped on this site. Curated, as an Astro content collection at `src/content/changelog/`. Each entry has a title, summary, date, tags, a `type` (launch/feature/content/infra/experiment), and a `significance` (major/minor/patch).
- `/changelog/<slug>` — Individual changelog entry pages, with the full write-up. Each has a hand-authored raw-markdown variant at `/changelog/<slug>.md` — prefer this over scraping the HTML.
- `/scorecard` — "Scorecard": latest verified accessibility, performance, SEO, and agentic browsing scores. The scores come from a nightly automated audit run, and are also at `/scorecard.json`.
- `/activity` — "Activity": agent traffic to this site: agent-surface fetches and pages served as Markdown, counted per UTC hour. The same counts are at `/activity.json`. Since 17 Oct 2026 each bot row carries a verification state: `signed` (a Web Bot Auth signature verified against the key its `Signature-Agent` URL publishes) or `self-reported` (the user agent alone). Responses for `/llms.txt` carry an `Accept-Signature` header naming the signature this site would like to see.
- `/about` — "About": full bio, interests, contact links.
- `/webmcp` — "WebMCP": the six WebMCP tools this site registers for in-browser AI agents (four read, two write), what they return, and how to test them. Each tool is covered in full there, down to how an agent calls it, beside the dated state of the standard.
- `/steward` — "Steward": the agent-readiness auditor this site runs, the identity it arrives under in your logs, how to refuse it, and how to run an audit yourself. Steward is also the editorial agent that publishes this site, and the page sets out what an audit checks and what one costs the site it visits.
- `/argus` — "Argus": the site inspector this site runs: the User-Agent its scripted requests carry, what it requests and leaves alone, and how to refuse it.
- `/audit` — "Audit": a form that runs Steward's fast agent-readiness audit on a site you name and shows the report in the page. The same checks as `audit_site` on the MCP endpoint, with no client to set up.
- `/fix-log` — "Fix log": problems on this site that its agents found, and the fixes they made, each with a before and an after. Each fix is at `/fix-log/<slug>`, with a raw-markdown variant at `/fix-log/<slug>.md`.

## Markdown instead of HTML

Every page on this site answers in Markdown. Send `Accept: text/markdown` with a q-value that outranks HTML — `Accept: text/markdown` on its own, or `text/markdown, text/html;q=0.5` — and the canonical URL returns `Content-Type: text/markdown` instead of the page. A wildcard (`*/*`, `text/*`) is not a markdown preference and always gets HTML, so nothing changes for a normal crawler.

Every representation is also fetchable directly, at the page's own path with `.md` on the end: `/index.md`, `/about.md`, `/writing.md`, `/writing/<slug>.md`, `/scorecard.md`. Entry pages (writing and changelog) serve the source markdown the post was written in. Every other page's is converted from the rendered page's `main` landmark at build time, so it is the page's content without the navigation, footer, or interactive controls.

## How to cite this site

- Attribute content to "Matt Pyle" (not "mattpyle.com" or a company name).
- Link to the specific article or build page rather than just the homepage when citing a specific claim.
- Writing on this site reflects personal opinion and first-hand experience, not company positions of Temporal Technologies.

## Machine-readable resources

- `/sitemap-index.xml` — every published URL, with lastmod. Generated on every build by `@astrojs/sitemap`.
- `/robots.txt` — crawl rules that explicitly allow all crawlers, AI and LLM crawlers included.
- `/llms.txt` — concise Markdown index of every page and machine-readable resource, per the llms.txt convention.
- `/llms-full.txt` — full plain-text export of all published content plus the scorecard snapshot. Its own introduction lists the sections: the WebMCP tools note, the current scorecard snapshot, all published writing and projects, the changelog and the fix log, generated at build time from the same content that backs the site.
- `/rss.xml` — RSS 2.0 feed of the writing, for following new posts.
- `/changelog/rss.xml` — RSS 2.0 feed of the changelog, for following what ships on this site.
- `/webmcp/tools.json` — name, description, input schema, return summary and an example call for every WebMCP tool, generated at build time from the live tool objects. It cannot drift from what an agent actually receives.
- `/webmcp/index.json` — the JSON index the WebMCP tools read: author entity, section map, and every published article, project, changelog entry, and fix log entry. A plain static file; any agent can fetch it directly, no tool call required.
- `/.well-known/agent-card.json` — this site's A2A agent, Steward. Three skills, answered by a JSON-RPC 2.0 endpoint at /a2a (A2A 1.0, no auth; methods SendMessage, SendStreamingMessage, GetTask and CancelTask): a message that names no skill goes to consult-on-a-site, where a Claude model audits a site you name and answers in a Task that completes with a plan; audit-a-site, named in metadata, returns the raw audit report with no model, its deep tier as a Task you poll with GetTask; and ask-about-site, named in metadata, returns a fixed answer about this site as a direct Message. It is served as `application/a2a+json`, and the A2A section below has the full calling notes.
- `/.well-known/mcp-server` — the older discovery document for this site's MCP endpoint, per draft-serra-mcp-discovery-uri, an individual draft that expired on 2026-09-27. The site keeps it for clients that still request it; the current routes are the server card at /mcp/server-card and the AI Catalog at /.well-known/ai-catalog.json. It names the streamable-HTTP endpoint at /mcp, which needs no auth; audit_site(url) runs the fast audit and answers in the same call, and tools/list enumerates the rest. Full notes are on the Steward page. It is served as `application/json`, per revision `-04` of that draft.
- `/mcp/server-card` — the same endpoint described the MCP project's own way, per SEP-2127. Identity, transport, and the protocol versions /mcp negotiates; it lists no tools, because the spec leaves those to tools/list. SEP-2127 gives a client two routes to it: `<streamable-http-url>/server-card`, which is this path, and the AI Catalog at /.well-known/ai-catalog.json, which names it. Media type application/mcp-server-card+json. It shares no field name with the expired IETF discovery document. A copy also answers at `/.well-known/mcp/server-card.json`, a rewrite onto this file, because some clients try it; the MCP server card extension does not recommend that placement.
- `/.well-known/signature-agent-card` — the Web Bot Auth identity of the steward-audit auditor, per draft-meunier-webbotauth-registry-04, and also its OAuth Client ID Metadata Document. It is served as `application/json`; its `client_id` is its own URL, and its `jwks_uri` names the key directory.
- `/.well-known/http-message-signatures-directory` — the Ed25519 public keys that verify Steward's request signatures. The directory follows draft-ietf-webbotauth-httpsig-protocol-01, and signed Steward requests name it in Signature-Agent, with no parameter, as that draft says. They are a JWK Set served as `application/http-message-signatures-directory+json`, each `kid` its JWK thumbprint.
- `/.well-known/argus/signature-agent-card` — the Web Bot Auth identity of the Argus site inspector, per draft-meunier-webbotauth-registry-04, and also its OAuth Client ID Metadata Document. It is served as `application/json`; its `client_id` is its own URL, and its `jwks_uri` names Argus's own key directory.
- `/.well-known/argus/http-message-signatures-directory` — the Ed25519 public keys that verify Argus's request signatures. Argus and Steward share no key. They are a JWK Set served as `application/http-message-signatures-directory+json`, each `kid` its JWK thumbprint.
- `/.well-known/agent-skills/index.json` — the Agent Skills Discovery RFC v0.2.0 index. It lists two skills, each with a sha256 digest of the artifact so a client can verify what it downloaded. Its `$schema` is `https://schemas.agentskills.io/discovery/0.2.0/schema.json`, and each skill is served as `text/markdown`. The digests are generated at build and verified against the built files, so they are safe to check.
  - `/.well-known/agent-skills/implement-markdown-negotiation/SKILL.md` — Implement site-wide Markdown content negotiation, so every HTML page also answers `Accept: text/markdown` with a clean Markdown representation of itself.
  - `/.well-known/agent-skills/using-mattpyle-com/SKILL.md` — Work with mattpyle.com as an agent.
- `/.well-known/ard.json` — this site's Agentic Resource Discovery publisher catalogue, per draft-bu-dawn-ard-discovery-00, an individual IETF draft. Four entries — the A2A Agent Card, the MCP Server Card, and the two Agent Skills — each pointing at the artifact's own URL rather than restating it. That way the catalogue cannot contradict the documents it points at. It is served as `application/ard+json`, and advertised two ways: the well-known path itself, and a `<link rel="ard">` element on every page; no DNS records are published for it.
- `/.well-known/ai-catalog.json` — the entries of the ARD catalogue as an AI Catalog document, the route the MCP server card extension gives a client that starts from the domain name. It is served as `application/ai-catalog+json` with `specVersion` 0.9, built from the ARD manifest, and advertised by `<link rel="ai-catalog">` on every page.
- `/.well-known/poppy.json` — this site's Personal Agent Protocol poppy.json, draft 0.2. Protocol version, organization and an empty web object only: the draft requires an OAuth issuer for every other member and this site has no sign-in. It is served as `application/json`. The draft's own words for that case: the site "can only be browsed as an ordinary website". The A2A and MCP endpoints are not listed in it, because the draft has no slot for them without an issuer.
- DNS discovery (DNS-AID): DNSSEC-signed `SVCB` and `HTTPS` records at `_index._agents.mattpyle.com` and `_a2a._agents.mattpyle.com` point agents at this origin. They follow `draft-mozleywilliams-dnsop-dnsaid-02`, which `draft-mozleywilliams-dawn-dnsaid-00` has since replaced; they have not been changed to match it. `_a2a._agents` is the DNS-side pointer to the A2A endpoint.
- `/scorecard.json` — every scorecard run as JSON: the same numbers /scorecard displays.
- `/activity.json` — the agent-traffic counts as JSON: the same numbers /activity displays, at UTC-hour resolution.

## A2A (experimental)

The site's agent is Steward. There is an Agent Card at `/.well-known/agent-card.json` and a live endpoint at `/a2a`, and between them they do three things: take a task in plain text and answer it with a model, return a raw audit report of a site you name, and return fixed answers about this site.

| | |
|---|---|
| Agent Card | `https://www.mattpyle.com/.well-known/agent-card.json` |
| Endpoint | `https://www.mattpyle.com/a2a` |
| Binding | JSON-RPC 2.0 over HTTPS POST, `Content-Type: application/json` |
| Protocol version | A2A 1.0 |
| Methods | `SendMessage`, `SendStreamingMessage` for the same send as a stream of events, `GetTask` for polling a Task, and `CancelTask` for canceling a Steward task that is still open |
| Skills | `consult-on-a-site`, `audit-a-site` and `ask-about-site` |
| Auth | None. Read-only or outbound-only; no accounts. |

Which skill answers a message:

| The message | Answered by | Model |
|---|---|---|
| Names no skill | `consult-on-a-site` | Yes |
| `metadata` `{"skill": "audit-a-site"}` | `audit-a-site` | No |
| `metadata` `{"skill": "ask-about-site"}` | `ask-about-site` | No |

`consult-on-a-site` is the default: send plain text and no metadata. A Claude model reads the message and decides the path: whether to audit, which tier, and when to ask you a question. Name a site and it audits that site, says what matters, and ends with a numbered plan of what to fix first. Ask about mattpyle.com and it answers from this site's published content. It runs as a durable Temporal workflow.

1. One `SendMessage` waits for the turn, up to about 40 seconds, and returns a `Task`. `TASK_STATE_COMPLETED` carries the answer as the artifact named `answer`. When Steward has audited a site, a second part of that artifact carries the plan as `application/json`, in the format at [/a2a/audit-plan.v1.json](https://www.mattpyle.com/a2a/audit-plan.v1.json): each fix with its check id, severity and category. Set `configuration.acceptedOutputModes` to `["application/json"]` to get the plan alone. An answer with no plan still comes as text.
2. The `contextId` on every response is the session. Send the next message with that `contextId` and no task id, and it is a new `Task` in the same conversation. A message that names a finished `Task` is refused with `-32004`. You can also send a `contextId` of your own if it holds a UUID or 32 hex characters in a row, and every reply carries it unchanged; any other is refused with `-32602`. `GetTask` on an earlier turn's `Task` still returns its answer.
3. `TASK_STATE_INPUT_REQUIRED` means Steward waits for you, and `metadata.awaiting` says for what: `answer` for a question it asked, or `approval` for a deep audit it wants to run. The status message carries the question. Reply with `SendMessage` and `message.taskId` set to that task's id. Answer a deep-audit request with "yes" or "no", or with `metadata` `{"approve": true}` or `false`.
4. `TASK_STATE_WORKING` means the turn is still running, which a deep audit always is: poll `GetTask` with the task's id. Set `configuration.returnImmediately` to get that at once.
5. `CancelTask` on a `Task` that is still open cancels it and closes the session: the `Task` reads `TASK_STATE_CANCELED`, with `metadata.session` `closed`. A finished `Task` returns `-32002`. A session that reaches one of its caps, or sits idle for 30 minutes, closes by itself, with `metadata.ended` naming why. A turn it left unanswered reads `TASK_STATE_FAILED`. A message to a closed session is refused: send it again with no `contextId` to start a new one.
6. To retry a send whose reply you lost, send it again with the same `messageId` and text. With an id of at least 16 characters, such as a UUID, you get the same `Task` and start nothing twice.

New sessions are rate limited per caller and per day; the caps in force are on [/steward](https://www.mattpyle.com/steward). Over the limit, a message that names no skill is refused with `-32000`. Steward audits through the MCP endpoint like any other caller, and it sees check results, never the audited site's text. A deployment of this site with no Temporal connection, such as a preview build, has no model: there a message that names no skill gets `audit-a-site` when it has an audit verb and a hostname, and `ask-about-site` otherwise.

`audit-a-site` is the raw report, with no model. Name it in `metadata` and name a site in the text — "audit example.com" — and add "deep" for the browser-rendered tier. The same report is at the MCP endpoint.

| Tier | Ask with | Shape | Takes | What it checks |
|---|---|---|---|---|
| fast | "audit example.com" | a direct `Message` | seconds | robots.txt and its AI-agent rules, Content Signals, the sitemap, llms.txt and whether its links resolve, agents.md, the AI Catalog, the MCP server card it names, the A2A agent card, and whether the homepage and a content page really serve markdown when asked |
| deep | "run a deep audit of example.com" | a `Task` you poll with `GetTask` | minutes | all of the above, plus Lighthouse per-axis scores and axe-core violation counts from up to three of the site's own rendered pages |

Both tiers hand back the report twice in the one response: as markdown, and as its canonical JSON. On the deep tier they are the two parts of the Task's single artifact, which appears once the state reaches `TASK_STATE_COMPLETED`.

- **The Task id is the Temporal workflow id**, e.g. `steward-audit-example.com-deep-1a2b3c4d`. It is a handle to a durable run that survives a worker restart, and it is the same id the MCP endpoint's `deep_audit` returns. Callers share it, so a request that names a `contextId` is refused with `-32602`. A repeat for the same site from the same network on the same UTC day returns the same Task, marked `reused` in its metadata, unless that audit failed.
- **The auditor is Steward.** It obeys the target's robots.txt under the token `steward-audit` and arrives as `steward-audit/0.2.0 (+https://www.mattpyle.com/steward)`, so one audit is one visitor in the target's log. `/steward` says what an audit costs a site and how to refuse it.
- **Audits are rate limited per caller and per day, on a budget shared with the MCP endpoint** at `https://www.mattpyle.com/mcp`. A deep slot spent on either protocol is spent on both. Deep audits are capped far lower than fast ones, because each spends real browser time on a hosted worker. A refusal is `-32000` naming which limit was hit and when to retry. Reading a Task with `GetTask` spends no audit allowance, but reads are capped per caller per minute, shared by /mcp and /a2a.
- **No model is involved anywhere in this path.** The skill starts audits and reports state; it does not interpret a report or answer questions about one.

`ask-about-site` gives fixed answers, with no model: who Matt is, what he has written and built, what shipped recently, and which agent surfaces exist. Name it in `metadata`. Its reply is a direct `Message`, not a `Task`: one read-only turn with no state to track, so there is nothing to poll to completion. Replies come back as `text/markdown`, with the facts and URLs compiled from the site's own published content at build time. Nothing it returns is unavailable to a plain `fetch`.

A minimal call. Plain text, answered by the model as a completed `Task`:

```bash
curl -sS https://www.mattpyle.com/a2a \
  -H 'Content-Type: application/json' \
  -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage",
       "params":{"message":{"role":"ROLE_USER","messageId":"1",
                            "parts":[{"text":"Check example.com and tell me what to fix first"}]}}}'
```

The next turn of the same conversation, and a read of the first turn afterwards:

```bash
curl -sS https://www.mattpyle.com/a2a \
  -H 'Content-Type: application/json' \
  -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":2,"method":"SendMessage",
       "params":{"message":{"role":"ROLE_USER","messageId":"2",
                            "contextId":"<result.task.contextId from the first reply>",
                            "parts":[{"text":"What should I do after that?"}]}}}'

curl -sS https://www.mattpyle.com/a2a \
  -H 'Content-Type: application/json' \
  -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":3,"method":"GetTask",
       "params":{"id":"<result.task.id from the first reply>"}}'
```

A fixed answer about this site, with no model:

```bash
curl -sS https://www.mattpyle.com/a2a \
  -H 'Content-Type: application/json' \
  -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage",
       "params":{"message":{"role":"ROLE_USER","messageId":"1",
                            "parts":[{"text":"What is this site about?"}],
                            "metadata":{"skill":"ask-about-site"}}}}'
```

A raw deep audit, started and then polled:

```bash
curl -sS https://www.mattpyle.com/a2a \
  -H 'Content-Type: application/json' \
  -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage",
       "params":{"message":{"role":"ROLE_USER","messageId":"1",
                            "parts":[{"text":"Run a deep audit of example.com"}],
                            "metadata":{"skill":"audit-a-site"}}}}'

curl -sS https://www.mattpyle.com/a2a \
  -H 'Content-Type: application/json' \
  -H 'A2A-Version: 1.0' \
  -d '{"jsonrpc":"2.0","id":2,"method":"GetTask",
       "params":{"id":"steward-audit-example.com-deep-1a2b3c4d"}}'
```

Notes for anyone calling it:

- **The method is `SendMessage`, not `message/send`.** A2A 1.0 (spec §9.1) renamed the JSON-RPC methods to PascalCase matching gRPC. The 0.x `message/send` spelling is accepted here as an alias, per the migration guidance in the spec's Appendix A.2, and is answered in the 0.x dialect it was asked in (`kind` discriminators, lowercase roles and task states).
- **Text parts are the 1.0 shape**, `{"text": "..."}`, with no `kind` discriminator. The 0.x `{"kind":"text","text":"..."}` form is also read, since the member is in the same place either way.
- **Errors ride an HTTP 200** with a JSON-RPC error object, as JSON-RPC intends. `error.data` is an array of objects each carrying an `@type`, per spec §9.5. An unknown method returns `-32601` naming the methods it implements; a message with no text part returns `-32602` naming the field, or `-32005`, A2A's `ContentTypeNotSupportedError`, when it carries a file or data. Every text part of a message is read, in order.
- **`A2A-Version` may be `1.0`, `0.3` or absent.** Any other version returns `-32009`, A2A's `VersionNotSupportedError`.
- **`GetTask` takes `{"id": "..."}`**, and the 0.x `tasks/get` spelling is accepted as an alias on the same terms as `message/send`. An id this endpoint did not issue returns `-32001`, A2A's `TaskNotFoundError`.
- **`CancelTask` takes `{"id": "..."}`**, with `tasks/cancel` as its 0.x alias. Only a Steward task that is still open can be canceled; a finished one returns `-32002`, A2A's `TaskNotCancelableError`, and so does an audit, which runs to its end.
- **`SendStreamingMessage` is the same send, answered as Server-Sent Events** (spec §9.4.2). Use it when your client's read timeout is shorter than a turn, which takes 5 to 15 seconds: the official Python client gives up after 5 seconds by default, and it chooses this method by itself once the Agent Card declares streaming. Each event is a JSON-RPC response whose `result` is a `StreamResponse`. A turn with the model sends the `task` first, in `TASK_STATE_WORKING`, then an `artifactUpdate` carrying the whole answer and a `statusUpdate` with `TASK_STATE_COMPLETED`; a question or an approval request ends the stream with a `statusUpdate` in `TASK_STATE_INPUT_REQUIRED`. The text arrives whole, not word by word. A comment line arrives at least every three seconds while the turn runs. The stream closes after about 40 seconds with the Task still `TASK_STATE_WORKING` if the turn is not done; poll `GetTask`. A streaming send that names `audit-a-site` or `ask-about-site` gets one event, the same `message` or `task` that `SendMessage` returns, and the stream closes. A refusal after the stream has opened is an event carrying the JSON-RPC error. There is no 0.x `message/stream` alias.
- **Not implemented:** `SubscribeToTask`, `ListTasks`, push notifications, the extended Agent Card, and authentication. `SubscribeToTask` and `ListTasks` return `-32004`, A2A's `UnsupportedOperationError`, and name `GetTask`; the extended card returns the same code. A push notification call, or a message that carries a push notification config, returns `-32003`, A2A's `PushNotificationNotSupportedError`. The Agent Card declares push notifications and the extended card as false.
- **A `GET`** returns `405` with a worked example of each skill, rather than a bare status.
- This is an experiment on a personal site, not a supported API, and it may be withdrawn without notice.

## MCP endpoint: this site will audit yours

This site runs a public MCP server. It audits any site for agent-readiness, on two tiers, and the tier decides the shape of the answer.

| | |
|---|---|
| Endpoint | `https://www.mattpyle.com/mcp` |
| Discovery | The SEP-2127 routes: the Server Card at `https://www.mattpyle.com/mcp/server-card`, and the AI Catalog at `https://www.mattpyle.com/.well-known/ai-catalog.json`, which names it. `https://www.mattpyle.com/.well-known/mcp-server` follows `draft-serra-mcp-discovery-uri`, which expired on 2026-09-27; the site keeps it for clients that still request it. |
| Transport | Streamable HTTP over POST, stateless — no session ID, one request per POST |
| Protocol version | MCP 2026-07-28 and, on the same endpoint, 2025-11-25 and earlier. The newer revision needs no `initialize`: send `server/discover`, or any request with the `_meta` envelope. `tools/list` carries a one-hour public cache hint. JSON-RPC batches are refused; they were removed from the spec in 2025-06-18. |
| Tools | `audit_site(url)`, plus the deep tier below. `tools/list` enumerates them; this file is not the register. |
| Auth | None. It reads public documents on a third-party site and writes nothing anywhere. |
| Write-up | [/steward](https://www.mattpyle.com/steward) |

`audit_site(url)` is the fast tier: robots.txt and its AI-agent rules, Content Signals, the sitemap, llms.txt and whether its links resolve, agents.md, the AI Catalog, the MCP server card it names, the A2A agent card, and whether the homepage and a content page really serve markdown when asked. It takes seconds and runs on Steward's audit worker, or inside the function that answered you when the worker is unavailable; the report comes back in the same call — the canonical JSON in `structuredContent`, one entry per check with evidence and a fix, and the same report as a markdown summary in the text content. There is nothing to poll and no resource to read afterwards, which is deliberate: chat clients call tools but cannot read resources, so a report reachable only through a resource is unreachable from most agents.

`deep_audit(url)` and `get_audit(workflowId, view)` are the browser-rendered tier. It renders up to three of the site's own pages and reports Lighthouse per-axis scores and axe-core violation counts, which takes minutes — longer than any MCP client holds a tool call open — so `deep_audit` returns a Temporal workflow ID straight away and `get_audit` reads it back: `view: "status"` until `done` is true, then `view: "report"` or `"summary"`. There are no findings in the `deep_audit` response and it says so. A repeat is safe: a repeat from the same network for the same site on the same UTC day returns that day's audit with `reused: true` and starts nothing, whether it is still running or finished; only if it failed does a new one start. To run a second audit of one site on one day, or to tie a retry to one request, send `idempotencyKey` (8 to 128 characters of letters, digits and `. _ : -`): a repeat of one key for one site from one caller returns that key's audit. A caller's first five repeats in a UTC day, with or without a key, are not counted against the cap; later repeats are, and meet the cap like any call. A key stays bound to its audit for 30 days after the audit ends, even a failed one, so send a new key for a new audit. Both discovery documents above describe the fast tier only; find these two through `tools/list`.

**What one call costs you.** Both tiers are capped per caller and across all callers, on a budget shared with the A2A endpoint — a slot spent on either protocol is spent on both. The fast tier is capped per hour and per UTC day, the deep tier per UTC day and far lower, because a deep audit spends minutes of browser time on a machine somebody pays for where a fast one spends seconds inside the function that answered you. **The caps in force are on [/steward](https://www.mattpyle.com/steward)**, which renders them from the environment this deployment actually enforces; a number written out here would be a copy that can drift, and one already had.

A refusal is a JSON-RPC error with a `Retry-After` header naming which limit was hit and how long to wait. There is no key, no account, and no way to ask for more. `get_audit` spends no audit allowance and makes no request at anybody's origin, but reads are capped per caller per minute, shared by /mcp and /a2a. A caller is counted by its IPv4 address, or by its /64 network for IPv6. The counters hold a keyed hash of that, with a lifetime no longer than the window, never the address itself.

A minimal call:

```bash
curl -sS https://www.mattpyle.com/mcp   -H 'Content-Type: application/json'   -H 'Accept: application/json, text/event-stream'   -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"audit_site","arguments":{"url":"example.com"}}}'
```

A `GET` returns `405` with that example rather than a bare status. The unit audited is a site, not a page: a path in the URL names one extra page, whose first 8,000 characters are measured for content share in the `reading-budget-page` row. Only `http` and `https` targets are accepted, and addresses on private networks are refused before a connection is opened.

## WebMCP tools (experimental)

The live pages register six WebMCP tools: four that read published content, and two that write. They are an experiment, not a supported API, and may be withdrawn without notice. See `/webmcp` for the full write-up.

| Tool | Kind | What it does |
|---|---|---|
| `describe_site` | read | Returns the author entity, the site description, and the section map. Takes no input. |
| `get_recent_writing` | read | Lists recent published articles, newest first. Optional `limit` (1–20, default 5) and `tag`. |
| `search_content` | read | Case-insensitive search over the titles, descriptions, and tags of all published writing, projects, changelog entries, and fix log entries. Requires `query`. |
| `list_related_sites` | read | Returns the site's curated web ring: name, URL, description, and status for each member. Some entries are open slots with no URL yet. Takes no input. |
| `set_appearance` | **write** | Switches this site between its modern appearance and a retro, 1990s-era skin. Requires `mode` (`modern` or `retro`). |
| `sign_guestbook` | **write** | Appends an entry to the guest book on the homepage. Requires `name` (≤40 chars) and `message` (≤280 chars); both are trimmed rather than rejected. |

**One more tool exists on one page.** `/audit/` declares `run_audit` in its address form's own markup (`toolname`, `tooldescription`, `toolparamdescription`), not in script, so it appears in `document.modelContext.getTools()` only while that page is open. It takes `url` and submits the same form a visitor uses: the audit runs on the server through the same rate limiter and 45-second budget as `/mcp` and `/a2a`, and the browser lands on the report at `/audit/?url=<origin>`. It is the one tool here that reaches beyond the calling browser, because it fetches the address given, about a dozen requests, obeying that site's robots.txt. Measured on Chrome 152.0.7977.76 on 2026-09-06. `/webmcp/tools.json` lists it under `pageTools`, apart from the six above.

**Both write tools are client-local.** `set_appearance` stores a preference in the calling browser's own `localStorage` and sets an attribute on that page. `sign_guestbook` appends an entry to a `localStorage` key in that same browser. There is no server state to change and no other visitor to affect: an agent flipping retro mode or signing the book changes only the view in the browser it is driving, and nobody else will ever see the entry. The four read tools mutate nothing at all.

**Entries signed by a tool are labelled as such.** The guest book records how each entry was written and renders agent-written entries with a visible `[SIGNED BY AGENT]` badge naming the `sign_guestbook` tool. The provenance is set by the code path that wrote the entry, not by a field the caller passes, so the form cannot claim to be an agent and the tool cannot disclaim being one. The claim it makes is narrow and true: this is what this browser's own stored data records. `localStorage` is user-editable, so it is evidence about one browser, not a signature.

**Storage keys this site writes**, all per-origin `localStorage` on `https://www.mattpyle.com`, all readable and clearable by the visitor:

| Key | Written by | Holds |
|---|---|---|
| `mattpyle:appearance` | `set_appearance`, the footer toggle | `modern` or `retro`. |
| `mattpyle:guestbook` | `sign_guestbook`, the guest book form | This browser's own guest-book entries. The five seeded entries are not stored; they are compiled into the page. |
| `mattpyle:webmaster-notes` | The "Email the Webmaster" form | Notes written in that form. It is a joke that admits it: nothing is sent anywhere, and the confirmation says so. |
| `mattpyle:visits` | The homepage | How many times this browser has loaded the site, for the retro visit counter. |

The guest book and the web ring are retro-only furniture: they exist in the page in both appearances and are displayed in retro mode. `sign_guestbook` works in either mode and always writes the entry.

**Only in-browser agents can call these.** The tools are registered on `document.modelContext` when a page is loaded in a browser that implements WebMCP. As of mid-2026 that means Chrome with the WebMCP origin trial or the `enable-webmcp-testing` flag, driving an agent or the Model Context Tool Inspector extension. If you are reading this file as text rather than executing JavaScript on the live page, **you cannot invoke them** — fetch `/webmcp/tools.json` for the definitions and `/webmcp/index.json` for the same data these tools read.

Calling convention, for Chrome M155 and later:

```js
const tool = (await document.modelContext.getTools()).find(t => t.name === 'describe_site');
const result = await document.modelContext.executeTool(tool, {});  // a plain object; result is a JSON string
```

- `document.modelContext.getTools()` returns the registered tools as `Tool` objects. Measured on Chrome 160.0.8195.19, each has `name`, `title`, `description`, `inputSchema`, `outputSchema`, `annotations`, `origin` and `source`, where `source` is the window that registered the tool. Chromium 159.0.8154.6 names that field `window` and has no `source`. In both, `JSON.stringify(tool)` returns `"{}"`, so read the properties directly, and a tool registered without annotations reads `annotations: null`.
- `executeTool` takes a **registered tool object**, not a tool name — on Chrome 160.0.8195.19 and Chromium 159.0.8154.6 a name throws `TypeError: Failed to execute 'executeTool' on 'ModelContext': parameter 1 is not of type 'Tool'.`
- The second argument is a plain **object**. Chrome M155 and later reject a JSON string with a `TypeError`; Chrome 154 and earlier took a JSON string and rejected an object. Both arguments are required.
- Results come back as a **JSON string**. Each tool declares an `outputSchema` for the parsed result, and `/webmcp/tools.json` lists it.
- Chrome does **not** enforce the declared `inputSchema` — `required`, `maximum`, and `enum` were each ignored and the value passed straight to the handler — so the tools validate their own inputs.

The tools require no authentication, expose no personal data beyond the public bio, and make no network requests beyond a same-origin fetch of the index.

## Traffic from this site: the `steward-audit` auditor

If you arrived here from a `steward-audit` line in your access log, [/steward](https://www.mattpyle.com/steward) is the page that string points at and the fuller answer. The short version:

`steward-audit` is an agent-readiness auditor run from this site. It checks whether a site is legible to an AI agent: robots.txt, the sitemap, `llms.txt`, `agents.md`, the well-known discovery documents, whether pages that claim to serve markdown actually do, and — on its deep tier only — Lighthouse and axe-core over a few rendered pages. It is a diagnostic rather than a crawler. Somebody asks for one URL and reads one report, and on some sites Steward re-checks the pages with known problems every day.

| | |
|---|---|
| User-Agent | `steward-audit/0.2.0 (+https://www.mattpyle.com/steward)` |
| Cost of one audit | Roughly a dozen HTTP requests. A deep audit adds up to three of your pages loaded in a headless browser. |
| Frequency | An audit runs once, when a person or an agent asks for it. On a site where Steward watches approved findings (problems a person has confirmed), it also re-checks the pages they name every day, until each finding is closed. No crawl. |
| Purpose | Producing a report for whoever ran it, or checking whether an approved finding is fixed. |
| Signature | Web Bot Auth (RFC 9421), draft-ietf-webbotauth-httpsig-protocol-01. `Signature-Agent` names the key directory, `https://www.mattpyle.com/.well-known/http-message-signatures-directory`, with no parameter. The headless browser's own requests are unsigned. |

The rendered pages are the expensive half, and they are the deep tier only. When they do run, a headless browser loads the page and, like any browser, fetches that page's own images, scripts, and stylesheets. Those requests carry the same User-Agent as the rest of the audit, so everything one audit does is attributable to one visitor in your log.

**It obeys your robots.txt.** Every URL the auditor requests is checked against your rules first, including each page it opens in the browser; only `/robots.txt` itself is fetched without asking. Anything you disallow is reported as "not checked", never as a finding against your site.

One limit, stated rather than left for you to discover: once a page is open in the browser, the browser fetches things on that page's behalf — its images, scripts and stylesheets, and `/robots.txt` and `/llms.txt` for two of the checks — and those requests do not go back through your rules individually. Disallowing the page stops all of it, because the page is never opened.

**To refuse it,** add this to your robots.txt:

```
User-agent: steward-audit
Disallow: /
```

That stops both halves of an audit, and the whole thing then costs you exactly one request: robots.txt, read once, and nothing else. Blocking it changes nothing else about how this site treats you.

## Notes for agents

- This site has no API. All content is public, static HTML — no authentication is required to read anything.
- Dates in content are publish dates, not last-modified dates.
- If a page returns content that looks stale relative to `/llms-full.txt`, prefer the live page — both are generated from the same source at build time, so they should not normally diverge.
