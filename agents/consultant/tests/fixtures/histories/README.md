# Recorded sessions

`tests/replay.test.ts` replays every `.json` file here on the current workflow code. A session can be open across a deploy, so a change that alters the commands it replays must fail there first.

| Fixture | What it is |
|---|---|
| `scripted-agent-kit-0-8.json` | Recorded on 2026-12-12 by `scripts/record-scripted.ts` on `@temporalio/agent-kit` 0.8.0 and Temporal SDK 1.28.0, with the scripted model and the stub site. The `identity` and the sticky queue names are replaced by `consultant-fixture`. |
| `scripted-model-unavailable.json` | Recorded on 2026-12-24 with `scripts/record-scripted.ts <file> --model-fails`, on `@temporalio/agent-kit` 0.9.0 and Temporal SDK 1.28.0. Claude's key is rejected in the last turn. |
| `scripted-caller-cancels.json` | Recorded on 2026-12-31 with `scripts/record-scripted.ts <file> --caller-cancels`, on `@temporalio/agent-kit` 0.9.0 and Temporal SDK 1.28.0. The first message travels with the start, and the workflow is cancelled during the last model call. |
| `scripted-tool-cap.json` | Recorded on 2026-12-31 with `scripts/record-scripted.ts <file> --tool-cap`, on the same versions and on the code before `report_audit`. One turn makes every model call it may, and the session ends as `cap:tool_calls`. |
| `scripted-reports-plan.json` | Recorded on 2026-12-31 with `scripts/record-scripted.ts <file> --reports-plan`, on the same versions. `report_audit` is refused once, then sent, and a turn with no tool follows. |
| `scripted-audit-cap.json` | Recorded on 2026-12-31 with `scripts/record-scripted.ts <file> --audit-cap`, on the same versions. The session may run one fast audit, and two more are refused. |
| `scripted-turn-cap.json` | Recorded on 2027-01-01 with `scripts/record-scripted.ts <file> --turn-cap`, on the same versions. The second turn is the last one allowed, and a third message gets the fixed reply with no model call. |
| `scripted-token-cap.json` | Recorded on 2027-01-01 with `scripts/record-scripted.ts <file> --token-cap`, on the same versions. The first answer uses more tokens than the session may. |
| `scripted-lifetime-cap.json` | Recorded on 2027-01-01 with `scripts/record-scripted.ts <file> --lifetime-cap`, on the same versions. The session runs out of time while it is idle. |
| `scripted-closed-mid-turn.json` | Recorded on 2027-01-01 with `scripts/record-scripted.ts <file> --closed-mid-turn`, on the same versions. The `close` signal arrives while the agent waits for an answer. |
| `scripted-output-limit.json` | Recorded on 2027-01-01 with `scripts/record-scripted.ts <file> --output-limit`, on the same versions. Two answers hit the output limit, and the tokens charged for them end the session. |

The first session has three turns, with `ask_user`, `audit_site`, `site_facts` and one answer with no tool. It holds the `agent_kit.title` memo that Agent Kit writes on the first message, and a test holds that it does.

The second session has the same first two turns. Its third model call is refused, so the turn is rolled back and the session ends as `model:unavailable`, and the close activity then completes the workflow.

The third session has the same first two turns, then an approved `deep_audit`, then the turn that is cancelled.

`scripted-tool-cap.json` fails when the number of model calls in a turn changes. `scripted-reports-plan.json` fails when a report that was accepted is refused, or the other way round: an accepted report ends the turn, and a refused one starts another model call. Put a change to either behind `patched()`. `/a2a` also queries closed sessions, so a session replays for as long as the namespace keeps it.

`scripted-audit-cap.json` fails when an audit over the cap is run. The sessions recorded before it have no such cap in their settings, so `fastAudits` stays optional for as long as the namespace keeps them.

## The move from 0.5.0 to 0.8.0

Measured on 2026-12-12. Four sessions recorded on `@temporalio/agent-harness` 0.5.0 all failed replay on 0.8.0 with `DeterminismViolationError`, each with this message:

```
[TMPRL1100] Nondeterminism error: ModifyWorkflowPropertiesMachine does not handle HistoryEvent(id: 12, WorkflowExecutionUpdateCompleted)
```

The cause is the title memo. Agent Kit 0.7.0 added it as a new command with no patch guard. The four sessions were removed, and a session open on 0.5.0 cannot continue on 0.8.0.

## A revert

The 0.8.0 session, replayed on the 0.5.0 code, fails with this message:

```
[TMPRL1100] Nondeterminism error: Update machine does not handle this event: HistoryEvent(id: 12, WorkflowPropertiesModified)
```

A red replay test on a downgrade of the kit is the intended alarm: a 0.5.0 worker cannot continue a session a 0.8.0 worker started. A `git revert` of the whole upgrade also removes this session and restores the four old ones, so the test stays green. Before any revert, end the open sessions.

Code from before `report_audit` cannot replay a session that used it, and code from before the cap on fast audits cannot replay a session that reached it. Once a live session has, fix a fault with a new change and do not revert.

## Probes that proved the fixture can fail

1. A `sleep('1 second')` at the top of the `ask` handler made the replay test fail with `TMPRL1100`.
2. A `sleep('1 second')` before the `consultantSiteFacts` call did the same.

Removing each made the test pass again.

A `sleep('1 second')` before `end('model:unavailable')` failed `scripted-model-unavailable.json` alone.

The five recordings of 2027-01-01 were each proved by breaking the path they hold, and each failed alone:

| Change to `src/agent.ts` | Recording that failed |
|---|---|
| The turn cap no longer ends the session | `scripted-turn-cap.json` |
| The token cap no longer ends the session | `scripted-token-cap.json` |
| The lifetime cap no longer ends the session | `scripted-lifetime-cap.json` |
| A turn that outlives the close starts a timer | `scripted-closed-mid-turn.json` |
| An answer over the output limit is not charged | `scripted-output-limit.json` |
