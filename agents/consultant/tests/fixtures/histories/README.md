# Recorded sessions

`tests/replay.test.ts` replays every `.json` file here on the current workflow code. A session can be open across a deploy, so a change that alters the commands it replays must fail there first.

| Fixture | What it is |
|---|---|
| `proof-conversation.json` | A local proof on 2026-11-12: a real Claude model through the public MCP endpoint. Exported with `temporal workflow show -o json`. |
| `proof-final.json` | The same path on the code as merged, written by `scripts/converse.ts`. |
| `scripted-site-facts.json` | Recorded on 2026-11-15 by `scripts/record-scripted.ts`, with the scripted model and the stub site. |
| `scripted-sdk-1-28.json` | The same script, recorded on 2026-12-10 on Temporal SDK 1.28.0, with the machine name in `identity` and the sticky queue names replaced by `consultant-fixture`. The other fixtures were written by 1.25.0 or earlier. Replayed on a 1.27.0 install, it holds that a revert to 1.27.0 strands no session a 1.28.0 worker wrote. |

The two `proof-` sessions have two turns. Turn 1 asks the caller which site (`ask_user`), audits it (`audit_site`) and answers. Turn 2 answers with no tool. The two scripted sessions have three turns each, with `ask_user`, `audit_site` and `site_facts`.

## Changes the fixtures replay clean across

These changes issue no new command on an old history.

1. `proof-conversation.json` predates two of them. The token count moved to the provider's total. A turn that hits the output limit is caught and rolled back.
2. Both `proof-` fixtures predate `lastReply` on `consultant_session`, which records state only.
3. Both also predate `replies` on `consultant_session` and the `site_facts` tool. The tool schedules an activity only when the model calls it.

## Probes that proved a fixture can fail

1. A `sleep('1 second')` at the top of the `ask` handler made the replay test fail with a nondeterminism error.
2. A `sleep('1 second')` before the `consultantSiteFacts` call made `scripted-site-facts.json` alone fail with `TMPRL1100`. On 2026-12-10 the same probe failed `scripted-site-facts.json` and `scripted-sdk-1-28.json`, and no other.

Removing each made the test pass again.
