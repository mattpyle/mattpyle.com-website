# Replay fixtures

`tests/workflows/replay.test.ts` replays the histories in this folder on the current workflow code. Add one row for each new fixture.

| Fixture | Which history it is | `patched` marker it guards | Probe that proved it can fail |
|---|---|---|---|
| `recheck-findings-pre-heartbeat.bin` | A recheck of nine approved findings on a site that does not watch, from before the recheck asked for each run by ID: it lists the open runs once, and one finding is `has an open run`. 131 events. | `recheck-owner-by-id`: it lacks the marker and must replay the list. | With `wf.patched(RECHECK_OWNER_BY_ID_PATCH)` replaced by a constant `true`, it failed with `[TMPRL1100] Nondeterminism error: Activity type of scheduled event 'listOpenFindingWorkflows' does not match activity type of activity command 'readRecheckBlock'`. Restored and re-run green. |
| `recheck-findings-watch-pre.bin` | A recheck recorded before the `watch` field, so it lists the open runs and measures. 71 events. | `recheck-owner-by-id`: it lacks the marker and must replay the list. | The same probe failed it with the same `TMPRL1100` error. Restored and re-run green. |
| `recheck-findings-owner-by-id.bin` | A recheck of four approved findings with the marker: one resolved, one still present, one whose run was open when its block was read (`owned`), and one whose run opened while its checks ran, refused at the write with `FindingOwned`. No list call. 85 events. Recorded on the time-skipping server with mocked checks and a fake GitHub, by a one-off script that is not committed; every identity reads `steward-fixture` and every stack trace is empty. | `recheck-owner-by-id`: it holds the marker. | The same probe failed it with `[TMPRL1100] Nondeterminism error: Non-deprecated patch marker encountered for change recheck-owner-by-id, but there is no corresponding change command!`. `recheck-findings-watching.bin` stayed green. Restored and re-run green. |

A fixture with no row has these facts in its docblock in `tests/workflows/replay.test.ts`.
