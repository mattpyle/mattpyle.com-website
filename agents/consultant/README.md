# The audit consultant

The model behind Steward on `/a2a`. "The consultant" is its name in the code; a caller meets it as Steward.

A Claude-driven agent that audits a website for agent-readiness and says what matters, and answers questions about mattpyle.com from the site's published facts. It runs as a Temporal workflow on [Temporal Agent Kit](https://github.com/temporal-community/temporal-agent-kit), the packages `@temporalio/agent-kit` and `@temporalio/agent-kit-worker`, driven by Claude through the kit's Strands Agents integration.

The model decides the path: whether to audit, which tier, and when to ask the caller a question. The workflow sets the bounds.

## How it works

| Piece | File |
|---|---|
| The system prompt | `src/system-prompt.ts` |
| The agent, the tools and the caps logic (workflow code) | `src/agent.ts` |
| What a tool hands the model | `src/tools.ts`, `src/project.ts` |
| The plan: what a report may name, its text and its data | `src/plan.ts` |
| The activities: audits, the deep-audit start and wait, the close | `src/activities.ts` |
| The fast audit, started on the public audit worker | `src/direct-audit.ts` |
| The deep audit, started as a workflow on the same worker | `src/direct-deep-audit.ts` |
| The calls to the public MCP endpoint and the site's content index | `src/site.ts` |
| The cap values | `src/caps.ts` |
| Which model errors end a session | `src/failures.ts` |
| Which Claude model, and when it is looked up | `src/model.ts` |
| The environment the worker reads | `src/config.ts` |
| The worker | `src/worker.ts` |
| The workflow code as one file, which the image builds and the worker loads | `src/workflow-bundle.ts`, `src/build-workflow-bundle.ts` |

1. A fast audit runs on the public audit worker. The consultant starts it as a standalone activity in its own Temporal namespace, with the ID and options that the site's `/mcp` uses, so the two share one audit of a site an hour. If no worker takes it, the consultant logs an error and calls `audit_site` at `https://www.mattpyle.com/mcp`. That client names itself `audit-consultant`.
2. An audit tool hands the model check ids, statuses, severities, categories and counts. No string from the audited site reaches the model: `src/project.ts` copies by allow-list and drops the rest.
3. `site_facts` answers questions about mattpyle.com itself. It reads `https://www.mattpyle.com/webmcp/index.json`, the public content index the WebMCP tools read, with a plain GET and no credential, on the MCP endpoint's origin. It returns one topic: the overview, the newest writing, projects or changelog entries, or the ways an agent can use the site. The text is the site's own published copy; `src/project.ts` copies named fields and caps every length and list. `src/lib/agent-entry-points.mjs` in the site names those ways.
4. `deep_audit` needs the caller's approval. Agent Kit parks the call until the caller answers the `tool_approval` Update. `/a2a` charges the caller's deep-audit allowance and the day's total when the caller says yes, and declines the audit if either is used up. The consultant then starts the audit workflow itself and waits for its result. The workflow ID comes from a SHA-256 of the session's workflow ID, run ID and activity ID, so a retry finds the audit that is already running. A cancelled session leaves its audit to finish.
5. `consultant_session` also returns the latest answer as `lastReply` and every turn's answer as `replies`, so a client that does not stream reads them with a Query, not a stream poll. The A2A adapter on `/a2a` reads them this way: each turn is an A2A task, and an earlier turn's task still answers. The turn cap bounds `replies`. Agent Kit also writes the first 100 characters of a session's first message to the workflow memo, as `agent_kit.title`, so a workflow list in the Temporal UI shows them. The first message is part of the workflow's input (`initial_message`), so a session started while no worker runs still gets its answer.
6. The model answers about an audit by calling `report_audit` with a summary and its fixes. The tool runs in workflow code. It takes each fix's severity and category from an audit in the same turn, drops a check that did not fail, writes the numbered list, and ends the turn with no further model call. The plans stay on that turn's entry in `replies`, and `/a2a` sends them as the data part that `public/a2a/audit-plan.v1.json` describes. A report does not count as a tool call.
7. `CancelTask` on an open turn cancels the workflow, and a finished turn is refused. The open turn keeps no answer, no later model call starts, and the turn's task reads `canceled`. Earlier answers can still be read.
8. A cap ends the session. Later messages get a fixed reply, `consultant_session` reports the reason, and Agent Kit closes the agent after a grace period.
9. A model that cannot answer ends the session the same way, with the reason `model:unavailable`.

## When Claude cannot answer

| Fault | What happens |
|---|---|
| Claude rejects the request: bad key, no permission, no credit, bad request, unknown model, request too large | The first attempt fails. It is not retried. |
| Rate limit, server error, network fault, no model list | Temporal retries until the model activity's time limit. |
| The conversation overflows the model's context | The first attempt fails. It is not retried. |

In each case the turn is rolled back and answered "Steward can't answer right now. Please try again later." The answer names no key and no provider error. `/a2a` reports that turn as `failed`, and earlier turns stay `completed`. The session takes no more messages.

A model call has 5 minutes for one attempt and 10 minutes across attempts, with a 20-second heartbeat. A change to these limits reaches a conversation's next model call, and a call already retrying keeps its old limits.

A reply that hits the output limit is not this case: it is rolled back, the caller is asked for a narrower question, and the session goes on.

## The model

The worker starts and polls without asking Claude which models exist. Before the first model call, it looks up the newest active Sonnet and keeps it until it restarts. A failed lookup is logged at error level, is not kept, and follows the table above. `CONSULTANT_MODEL` names a model and skips the lookup.

## Limits a reader must know

1. `/a2a` holds the limits on deep audits, and they are on `/steward`. An approval sent straight to Temporal, as `converse --approve` does, is not counted. Fast audits have no shared quota: the cap on each session is their limit.
2. The caps bound one session. Nothing here bounds sessions per day or total spend. That bound belongs to whatever starts sessions.

## Caps

| Cap | Default | Variable |
|---|---|---|
| Turns in a session | 12 | `CONSULTANT_CAP_TURNS` |
| Tool calls in a turn | 5 | `CONSULTANT_CAP_TOOL_CALLS` |
| Fast audits in a session | 10 | `CONSULTANT_CAP_FAST_AUDITS` |
| Deep audits in a session | 1 | `CONSULTANT_CAP_DEEP_AUDITS` |
| Tokens in a session (provider total, cache included) | 150,000 | `CONSULTANT_CAP_TOKENS` |
| Output tokens in one model call | 16,000 | `CONSULTANT_CAP_OUTPUT_TOKENS` |
| Idle close | 30 minutes | fixed |
| Maximum lifetime | 2 hours | `CONSULTANT_CAP_LIFETIME_SECONDS` |

## Run it locally

The worker needs a Temporal server and a Claude key. With a required variable missing, it starts nothing and names what is missing.

1. Start a dev server: `temporal server start-dev --port 7300 --ui-port 8300`.
2. Start the worker with `TEMPORAL_ADDRESS=localhost:7300`, `TEMPORAL_NAMESPACE=default` and `ANTHROPIC_API_KEY` set: `npm start -w @mattpyle/consultant`.
3. Hold a conversation: `npm run converse -w @mattpyle/consultant -- --id demo-1 "Can you check my site?" "What should I fix first?"`. With no audit worker on that server, each audit waits eight seconds and then spends a slot of the public rate limit. With `TEMPORAL_API_KEY` set, the script connects over TLS with that key, so it reaches a Temporal Cloud namespace. Pass the key with `op run`, never on the command line. The script reads `TEMPORAL_ADDRESS` (default `localhost:7300`), `TEMPORAL_NAMESPACE` and `CONSULTANT_TASK_QUEUE`.

| Option of `converse` | What it does |
|---|---|
| `--id <workflowId>` | Names the session. The script starts it unless `--attach` is given. |
| `--attach` | Sends to a session that is already running. |
| `--answer <text>` | The reply to a question from the agent. The default is `www.mattpyle.com`. |
| `--approve` | Approves a deep audit. Without it, the script declines every deep audit. |
| `--send-only` | Sends the first message and exits, for a worker-kill test. |
| `--history <file>` | Writes the session's event history as JSON. |

## A deploy

A worker asked to stop has 60 seconds to finish the model call it is making. A longer call is cut off and made again by the next worker. Railway stops the container at once unless the service sets `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`, which must exceed the 75 seconds in `src/config.ts`; use 90.

## The log

The worker writes one line of JSON per entry to stdout, with its severity in `level`, which [Railway reads](https://docs.railway.com/observability/logs). The SDK's entries, the Strands SDK's warnings and an uncaught error all go through `src/logging.ts`, which replaces the two API key values with `[redacted]`. Node's own warnings and the Anthropic SDK's `console.warn` stay plain text on stderr, so Railway shows them as errors.

## Try an A2A client against it

`node --import tsx --import ./src/sdk-compat.ts scripts/a2a-test-server.ts` (from this directory) serves the site's `/a2a` and the Agent Card on `http://127.0.0.1:4317`, on a local dev server with the scripted model and the stub site. It makes no model call, no site call and no limiter call, so an off-the-shelf A2A client can be pointed at it freely.

| Flag | What it does |
|---|---|
| `--slow-ms=12000` | The scripted model's last call of each turn takes that long, so a turn outlasts a client's read timeout. |
| `--no-streaming` | The card says `streaming: false`. An official client then sends `SendMessage` and waits in silence, as it did before the streaming send. |

A streaming send is answered with the same Server-Sent Events body the site's route sends, comment lines included.

## Tests

`npm run typecheck -w @mattpyle/consultant` checks the types; `npm run check` leaves this package out. `npm test -w @mattpyle/consultant` runs two test files at a time, and runs the agent on a local Temporal dev server with a scripted model and a stub site. It makes no model call and no site call. `tests/replay.test.ts` replays recorded sessions against the current workflow code. It runs first, and a failure there stops the run, because a workflow that cannot load makes every later test retry until it times out. `tests/fixtures/histories/README.md` says what each one is. The dev-server binary is cached in `~/.cache/steward/temporal-dev-server`, shared with Steward's suites; CI restores that cache. `scripts/record-scripted.ts` records a new fixture with the scripted model: `node --import tsx --import ./src/sdk-compat.ts scripts/record-scripted.ts tests/fixtures/histories/<name>.json`.

## SDK compatibility

`src/sdk-compat.ts` works around one import in Agent Kit 0.9.0 that fails on Temporal SDK 1.28.0. The start script, the test script and the Dockerfile load it with `--import`. Delete it when an Agent Kit release fixes the import.
