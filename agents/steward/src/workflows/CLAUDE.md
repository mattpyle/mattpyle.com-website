# Changing a workflow

Code here replays against the history of every run that is already open, and some have been open for weeks. The Temporal developer skill teaches determinism and patching. These are the rules Steward adds.

## Writing the change

1. **Read a setting when the run uses it, through an activity**, as `readFindingSettings` does. A copy taken at the start is out of date by the time a waiting run uses it. It still replays cleanly, so nothing reports it.
2. **Read a new optional field as `=== true`**, in an input or an activity result. A run recorded before the field existed does not have it, and must take the old path.
3. **Treat a limit as a command when it sets how many commands run**, as `RECUT_BEFORE_PR_LIMIT` and `FIX_REVIEW_LIMIT` do. Changing one needs a patch, and the replay tests can pass without it.
4. **Check the timeouts around a longer retry.** The workflow's execution timeout ends the run, however much of the retry is left. A Schedule keeps the timeout and input it was created with, so a change in code reaches it only when the Schedule is deleted and created again.

## Patches

A patch, `wf.patched()`, keeps open runs on the old code. Every patch is temporary.

1. **Before you add one, run the replay check below and retire the patches it says are ready.** "Patch markers" in `tests/fixtures/histories/README.md` has the three steps.
2. **Call `patched()` after the wait, right before the new command.** Called before it, every run that is already waiting stays on the old code for good.

## Before you push

1. Record a history from the old code for each path an open run can take, and prove that it can fail. In the same README, "Recording rules" has the steps and "Coverage gaps" lists the paths that no test replays.
2. From `agents/steward`, run `npx tsx src/cli.ts replay-check`. It replays every run open now on your code. Its first line must say Temporal Cloud, or it checked nothing real. Exit 2 means it could not check, which is not a pass.
