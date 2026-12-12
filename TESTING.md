# Testing

How this project decides what to test.

## 1. Purpose

A test lets a change merge with confidence. Its value is the defect it catches.

## 2. What we protect

In order of risk:

1. **Agent-facing contracts.** Every endpoint, tool and document that an agent reads. Their callers are unknown, so every observable behaviour is a promise.
2. **Pages.** What a visitor can do: behaviour, accessibility, layout.
3. **Workflow code.** Determinism, and replay of recorded runs.
4. **Security and privacy.** Headers, secrets, dependencies, and what a request may leave in a store or a history.
5. **The build and CI.** The checks themselves.
6. **Performance.**

## 3. A test worth keeping

1. It tests behaviour at a boundary that a visitor, an agent or another module uses.
2. It changes only when a requirement changes. A refactor leaves it alone.
3. It is deterministic.
4. Its name says the behaviour it holds.
5. It has been seen to fail on the defect it guards.

When a defect escapes, the fix arrives with the test that reproduces it. A test that restates the code is rewritten or deleted.

## 4. Where each behaviour is tested

Put each behaviour at the lowest level that can prove it, and keep broad, slow tests few. Use real collaborators. A double belongs at a slow, remote or non-deterministic boundary.

| Level | Belongs here |
|---|---|
| Types and lint | What the compiler or a mechanical rule can prove |
| Node tests | Logic, data to output, route handlers, contracts |
| Browser tests | What only a browser shows: keyboard, focus, reflow, the rendered accessibility tree |
| Replay | Workflow code against recorded histories |
| Production | Scheduled audits of the live site |

## 5. Text, snapshots and goldens

1. A test finds an element as a user does: by its role and accessible name. A test id is for an element with no role, or with a name that changes at run time.
2. A test asserts on text when a change to that text should fail the test.
3. A snapshot or golden records what the system does. It is small and deterministic, it prefers structure and patterns to exact text, and its diff is reviewed with the change that caused it.

## 6. Contracts and stated facts

1. Each agent-facing surface is checked against its schema, or against its protocol's conformance suite.
2. A document that states a fact about the system is generated from the system, run as an example, or compared with the system in CI.

## 7. Guards

A lint rule, a ratchet or a counter earns its place when its rule is mechanical, every failure is actionable and cheap to fix, and it is almost never wrong. What can be fixed automatically is fixed automatically.

## 8. Blocking and reporting checks

1. The checks that every push waits on are fast and reliable. Together they answer in under about ten minutes, so the answer arrives while the change is still in mind.
2. A slower or noisier check runs after the merge or on a schedule, and reports.
3. A flaky test is a defect. It is fixed, or quarantined with a limit.

## 9. Tests written with the code they test

A test written by the author of the code, human or agent, is weak evidence on its own. It counts once it has been seen to fail, and once something that did not write it has checked that it holds the requirement and not the implementation.

## 10. Not automated

Some things are judged, not automated: wording and voice, visual design, the accessibility barriers that tools cannot find, and new kinds of security flaw. A passing automated check is evidence, not proof.
