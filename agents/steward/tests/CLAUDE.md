# Writing Steward tests

Read `TESTING.md` at the repository root first. It says what deserves a test, and where. This file adds what the setup here needs.

## Rules

1. **Put a rule about how code is written in the lint**, beside the others in `lint/steward-rules.mjs`. A test that reads the source as text fails on a rename and can pass on a real fault.
2. **Wait for the thing you assert**, not for the run's state or a length of time. The state changes before the activity after it has run, so the test fails only now and then.
3. **Make a slow test faster before you tag it `@slow`.** Pass a retry or heartbeat interval in as a parameter, and assert the production value separately.
4. **Build anything that looks like a secret at run time**, as `fakeSecret` does in `tests/lib/fixer.test.ts`. The secret scan can't tell a fake from a real key. It reads every commit, so deleting the fake later doesn't clear the failure.

## What to use

These are in `tests/helpers/`.

| To | Use |
|---|---|
| Run a workflow | `createLocalEnv` in `test-env.ts`, a real server. Always use it when the test restarts a worker |
| Run a workflow that waits on a long timer | `useTestEnv` in `test-env.ts`, a server that can skip time, and `skipResult` to await the run |
| Wait for something in a run, or prove that nothing happened | `untilEvent` and `quietRun` in `run-events.ts` |
| Hold a mock until the test lets it go | `gate` in `until.ts`. A promise of your own hangs the file when the test fails first |
| Stand in for GitHub | `fake-github.ts` |
| Test what a command prints or refuses | `runInProcess` in `cli.ts` |
| Read the site's real content | `real-site.ts`. Every other test uses fixtures |

The real-Chrome tests skip unless `STEWARD_CHROME_TESTS=1`. Set it when you change how Steward drives a browser, because tests with a fake one have passed while the real one hung.
