# Steward

An editorial agent for [mattpyle.com](https://www.mattpyle.com), built on [Temporal](https://temporal.io)
workflows. It reviews a draft, waits — durably, for as long as it takes — for a human decision, then
publishes and checks its own work against the live site.

## Why Temporal

Editorial review has a shape that suits durable execution unusually well: a handful of checks that
can run in parallel, a wait for a human verdict that might take minutes or weeks, and a publish step
that has to survive a crashed worker, a flaky network call, or a human who merges the PR three days
later. A workflow that's been parked on a signal for three weeks resumes exactly where it left off —
that's the property being dogfooded here, on a low-stakes, real target.

## How it works

**Independent workflows**, all orchestrated by one Temporal worker:

- **`reviewPost`** — reviews one piece of content: mechanical checks (spelling, frontmatter), prose
  linting ([Vale](https://vale.sh)), an LLM editorial pass, and — for unpublished drafts — a real
  `astro build` audited with axe and Lighthouse. All of it fans out in parallel, gets synthesized into
  one report, and archives to disk. In **gate** mode (an unpublished draft) it then parks durably on a
  human verdict: `approve`, `reject`, `apply` or `rereview`, each sent by the CLI as an Update that
  answers with its outcome. In **audit** mode (already-published content) it stops there —
  advisory only, no verdict, no publish leg.
- **`scorecardAuditWorkflow`** — a separate, scheduled-or-manual sweep of the *live* site (not a
  draft) against a fixed set of public conformance metrics (axe violations, Lighthouse categories,
  agentic-browsing checks). A daily Temporal Schedule fires it at 03:30 local, in Temporal Cloud, on
  the hosted worker, so a firing produces a run with this PC off. A scheduled run publishes every
  night, changed or not: one PR holds the run-log entry and that night's per-page record, and Steward
  merges it once the checks pass. A manual run opens a PR only when the result changed or the last
  run is stale. A run with a failed page opens its PR marked as held and Steward leaves it for Matt.
  A run that opens no PR (a manual run with nothing to publish, a night where every page failed, a
  night measured by two Lighthouse versions) writes its record to the `steward/scorecard-archive`
  branch and its PR, which Matt merges or closes.
  Lighthouse runs on one page of each template (the first path under a prefix such as `/fix-log/`,
  in sort order; a page at the top level is its own) and on every page whose sitemap `lastmod` is
  not the one its last pass recorded. axe and the reading budget run on every page. The plan comes
  from `resolveAuditUrls`, which reads the archive file of the newest published run; a page
  Lighthouse did not run on is marked `lighthouseSkipped` in the archive and the pull request, and
  an archived page that passed carries `lighthouseLastmod`. The Lighthouse minimums are over the
  pages it measured. An explicit `--urls` list measures every page.
- **`auditSiteWorkflow`** — one agent-readiness audit of *any* site, run durably: the fetch-based
  checks, and on the deep tier one browser-rendered page per activity, then assembly. Started by the
  local MCP server (`steward mcp-serve`) and by the site's public `/mcp` endpoint's `deep_audit` tool;
  both hand back a workflow ID immediately and serve the report by polling. The public tool's
  optional `idempotencyKey` derives the ID from the caller, the target and the key, and starts it
  with reuse policy `REJECT_DUPLICATE`; a repeat returns the first run. With no key, the public tool
  and the site's A2A audit skill derive the ID from the caller, the target and the UTC day, and start
  it with reuse policy `ALLOW_DUPLICATE_FAILED_ONLY`, so a same-day repeat returns the open or
  completed run and only a failed one is run again. Only a caller's first five repeats in a UTC day
  are refunded to the cap. The workflow is the same either way. `steward audit-url` runs
  the same engine in-process with no worker and no Temporal.
- **`recheckFindingsWorkflow`** — a site's approved findings, measured again on production. A
  daily Schedule per site (`steward finding recheck-schedule create --site <site>`) starts it on
  `steward-findings`, and `steward finding recheck --site <site>` runs it once. A check may name
  any host the site declares in `site.hosts` of its `config.yaml`, over https. Each approved finding
  with no open finding workflow, asked for by ID before its block is read and again before its write, gets one outcome: no checks, could not measure, still present (its
  `live_on` is set to the America/Vancouver day and `live_by` to `check`) or resolved (its Verification section is written
  and its index line reads `resolved`, in one commit). It opens no fix. On a site whose `config.yaml` says `after_verdict: watch`, each finding's own run measures it, so the recheck measures and writes nothing: it reads each approved finding's run by ID and reports `watching`, `watch stale`, `watch broken`, `not watching` or `no run`. Every run pings the site's `steward-findings-recheck-<site>` check at healthchecks.io; a completed run with a `write failed`, `could not measure`, `watch stale`, `watch broken`, `not watching` or `no run` row, or a run that throws, pings `/fail`.
- **`publicCheckWorkflow`** — once a day at 07:20 America/Vancouver, the live `/a2a` and `/mcp` are used
  as a visitor uses them. It asks the consultant one short question, once, and polls `GetTask` for 15
  minutes; it passes on a completed task with an answer and no `metadata.ended`. It calls `audit_site`
  with `fresh: true`, and passes unless the audit is refused or still ran in the website's function
  (`tool.path` is `function`) after three tries, five minutes apart. Both checks run to the end, and the
  run then fails with an `ApplicationFailure` that names each broken one, so the failed-workflow alert
  fires. A consultant session refused by a rate limit fails at once and says the consultant was not
  tested. The hosted worker creates the Schedule `steward-public-check` at start when it is missing and
  never changes an existing one: pause it to stop the check, because a deleted one comes back at the
  next start, and a new time or origin in the code does not reach it. Each run logs one line with both
  results. A hand start takes the origin as its input.
- **`findingWorkflow`** — the gate for findings filed into a separate findings repository by an
  inspector agent, Argus. One `findingWorkflow` per finding (`finding/<site>/<key>`) waits for a
  verdict. Argus starts it when it files the finding, and starts a missing one at its next run or
  when a verdict sent through it finds none; it starts nothing when the finding's last run
  completed, and `steward finding fix` starts one for an approved finding, with `signalWithStart`, so the start and the
  file's verdict are one call. When the
  verdict's source is `cli` (`steward finding approve|reject` and the console) or `discord` (a sender outside Steward) it writes the verdict
  fields and the index line back through the GitHub Contents API, guarded by the blob sha, and the
  file's `verdict_source` is the source sent. A `file` verdict is already in the file, and the
  workflow writes nothing. Where it ends is read when the verdict is approved, by
  `readFindingSettings`: a site whose `config.yaml` says `stop_after: verdict`, or one the worker
  knows no production origin for, completes with the verdict, unless its config also says
  `after_verdict: watch` and it has no fixer: then the run stays open at step `watching` and
  `watchFinding`, on `steward-findings-watch`, measures the finding on production once a day at
  13:20 UTC plus a per-finding offset, writing `live_on` while it is still present and resolving it
  when every check passes; `steward finding measure-now <key>` measures at once, and a `rejected`
  verdict ends it. Argus's `record-look` Update, or the `looked_fixed` field it commits with its
  `## Re-check` section, resolves the finding through `writeFindingLook` on `steward-findings`. The input's `stopAfter` decides only
  for a run approved before that read existed. Any other site carries an approved finding the rest
  of the way in the same execution: it waits for a `fix` signal, runs `fixFindingWorkflow` as a child, polls the PR until
  it merges or closes (every 5 minutes for the first hour, then every 30 minutes, up to 30 days), polls GitHub's `Production` deployments until
  production serves a commit containing the merge (every 2 minutes for the first hour, then every 30 minutes, up to 24 hours), then runs
  `verifyFindingWorkflow` as a child and completes with `resolved` or `confirmed`. A PR
  closed unmerged writes `status: approved` back with a note, and the run waits for the next `fix`.
  After its fix PR a run does not end with the finding undecided (STW-653). A merge or deploy wait
  that runs out its bound says so once on the PR and keeps waiting, polling once an hour.
  A write that cannot reach GitHub retries with backoff up to every 15 minutes for up to 7 days
  (STW-680), and so does the verdict measurement's read; at 7 days the run issues it again
  (STW-689). A verdict write or settings read that fails in a way no retry mends parks the run at
  `verdict` or `settings` instead of failing it, and `steward finding resume <key>` tries again; a
  new verdict replaces one parked at `verdict`. A verify retries every 15 minutes once its
  fast retries are used up. None posts a comment; the Grafana rule on the last-failure gauge below reports one that goes on. A check that fails on production (the file says
  `reopened`), a broken check, or any other failure a retry does not mend parks the run at step
  `parked`, releases its slot and comments once on the PR; `steward finding resume <key>` runs the
  stage again, and `steward finding fix <key>` starts a new attempt in the same run, recorded under
  the file's `## Fix attempts`. Nothing runs on a clock while parked. Steward starts no finding's
  run by scanning an index: an `approved` finding with no run gets one from `steward finding fix`. A verdict edited
  into a file by hand is not carried to a run. A finding whose fix failed its verification keeps its
  own run, parked after the fix PR; a `reopened` line with no open run gets one from Argus unless its
  last run completed, and nothing in Steward returns a finding to the verdict gate. At its approved
  verdict a run reads the site's `auto_fix` and the fixer's gate on the finding file as it stands:
  with both in favour it attempts the fix, and otherwise it parks at `waiting-fix` with the reason
  in `lastFixError`. Parked with no issue, it reads them again once a day, attempts when both are in
  favour, and ends `closed` when the file says `resolved` or `rejected`. A run that has opened an
  issue waits for `steward finding fix` and never attempts on its own; it reads the file once a
  day all the same, and ends `closed` when the file is decided, leaving the issue as it is.
  Right after an approved verdict, at step `measuring`, the run runs the finding's checks on
  production once and writes the values into the finding file as a `## Measured at the verdict`
  section: the before. When every check passes, the same commit resolves the finding and the run
  ends `resolved` with no fix. A finding with no checks, or one that could not be measured, records
  the reason and goes on to its fix. `steward finding status` prints the result as `measured at verdict:`.
  Each new fix attempt starts `fixAttemptWorkflow` as a child (STW-762), in place of the Action issue; an
  attempt an older history recorded on the issue replays as it ran. A run that still holds an open Action
  issue closes it with a comment before its first child; an Action job already running on it can still open a PR, which the run does not take. A child that ends with no pull request parks the
  run at stage `fix`, with one notice issue on the site's repository (none for a cancel by a person); the
  park takes `steward finding fix` or a rejection, reads the finding once a day, and ends `closed` when the
  file is decided. Nothing starts a new attempt by itself. A child's PR closed unmerged waits for
  `steward finding fix`; a conflicting one is closed and re-cut, the new child given the closed PR, at most twice for each person's word. The third conflict closes the PR with a comment, writes the finding back to approved and parks at `fix` with the kind `fix-recut-cap` and one notice; `steward finding fix` then starts a new attempt and the count again.
  A child's PR that is red on a required check takes the same path. `awaitFixPrMerge` reports `red` for a PR whose head branch starts `steward/fix-attempt/`, after its `pushed` test, when GitHub says `blocked` and every required check on the head has finished with at least one `failure` or `timed_out` (`skipped` and `neutral` pass). One GraphQL `statusCheckRollup` read with `isRequired` says which checks are required, statuses included. The close reads the head and the checks again: it closes, with a comment naming the failed checks, only while the head is still the red sha and a check is still red, and answers `moved` otherwise. The new child gets `recutCause`, and Work puts the failed checks' annotations at that sha in its prompt, off `.github` and bounded. Conflicts and reds share the cap of two, and each note and the cap's park name their own cause. A wait after a red close failed passes `skipRed` with that sha, so the run does not close again in a loop; a PR with no child is treated as still open. The test runs in the activity, so a run already waiting reads red at its next poll. A run has recorded `red`, so this code rolls forward only: code from before `red` reads it as merged.
  `steward finding status` names the child, which a person cancels to stop a fix. Once the fix PR is open, the run
  reads the block and, at step `testing-preview`, waits up to 30 minutes for the PR head's Vercel
  `Preview` deployment, runs the checks against it with the bypass secret, and posts the expected
  and measured values as one PR comment. A failed check also makes the PR a draft, and the comment
  names a person's three routes: revise the PR with an `@claude` comment, test it again, or mark it
  ready and merge. A finding with no checks skips the step. When Vercel skipped the build, because the
  change cannot reach the site, the wait ends at the first read that shows it: `awaitPrPreview` finds no
  deployment, reads the head's `Vercel` status through GraphQL, and answers a null origin for exactly
  `Canceled by Ignored Build Step`. The checks are then not measured, on the preview or on production, the comment
  says why, and the fix log entry and the review go on at once. A status
  that cannot be read keeps the wait. This rolls forward only, once a finding with checks has recorded a
  null origin: code from before it schedules a check run there. A preview that never comes, a build that failed, or a worker without `VERCEL_AUTOMATION_BYPASS_SECRET` is recorded as
  unmeasured, and the merge wait goes on. `steward finding status` prints the result on a `preview:`
  line.
  The preview's own origin is read as the production origin in every measured value before it is compared; the expectations stay as the finding wrote them. The test runs when the PR opens, and again on the same PR each time its head commit changes, or when `steward finding retest <key>` asks; a run whose merge wait started before retests shipped is tested again by the verb only. A later test rewrites the one comment and keeps a line per earlier result, a pass clears a draft that Steward set (with the review on, `settleReview` does), and a PR merged while its last test failed is recorded in the finding's Verification section.
  When the site's `config.yaml` says `review_fixes: true`, each fix attempt also runs the second reader: `fixReview` on `steward-fix`, once for each commit that the preview test measured or whose preview Vercel skipped, at most three for an attempt. For a skipped preview the reviewer works from the tree alone. `readFindingSettings` carries the setting, and the attempt reads it once, right before its preview test, behind the `fix-review-sequential` marker; a re-cut reads no settings and keeps the run's last value, so an attempt that began before the setting or the deploy does not review. A finding with no checks then has its preview read too, with no preview comment, and accepts `steward finding retest`. Each round is one step after another, and the PR is a draft for all of it, so GitHub will not merge it: `holdFixPr` makes it a draft and says in the PR comment what is still to come, the preview test runs, `fixReview` runs (step `reviewing-fix`), the fix log entry is written, `settleReview` marks the PR ready (step `marking-ready`), and `writeFixPrComment` puts the review into the same comment. The merge wait starts after that. A review that fails or times out becomes "Not reviewed", and its verdict decides nothing: the PR is marked ready in every case but a check that failed on the preview. `fixReview` shares `steward-fix` with the fixes, one at a time, so it can wait behind another fix, up to its 60 minutes. `settleReview` marks ready only a PR that Steward's bot made a draft, and only while the head is the tested commit or the entry commit on top of it. For any other head it answers `moved`, the PR stays a draft, and the new head gets a round of its own at once. With no commit, because the preview wait timed out, the build failed or the checks could not be read, it does not compare the head. It is tried again for up to 7 days. If it gives up, the comment says to mark the PR ready by hand, and the merge wait starts. If `holdFixPr` fails, the run goes on and the PR can merge before its review. `steward finding status` prints both on a `draft:` line. A cancelled run marks the PR ready before it ends, within 5 minutes, unless a check failed. A terminated run cannot, and a person must mark its PR ready. `steward finding retest` is refused until the merge wait. With the setting off, the run has no hold, no review and no marker.
  After the first test that passes, or at once for a finding with no checks or a head whose preview Vercel skipped, the run writes the fix log entry into the PR: `draftFixLogEntry` drafts it with the model under `briefs/fix-log.md` as `master` holds it. A draft must pass the entry rules and the site's spell check, run with `cspell.json` and `cspell.shared.yaml` as `master` holds them. Then `commitFixLogEntry` commits `src/content/fixes/<key>.md` to the PR's branch, once per PR. The merge wait takes that commit as tested, so it starts no second test. The step needs `ANTHROPIC_API_KEY` on the hosted worker; whatever stops it is caught, and the merge wait goes on. `steward finding status` prints the result on a `fix log entry:` line.
  A later attempt on a reopened finding finds the entry on its branch, cut from `master`: the draft makes no model call and adds the attempt's PR to `changes`, and the commit lands that change only, in the same PR. After the verify the run opens no second pull request: the entry dates the fix by its PR's opening time, and the facts true only after the merge stay in the finding and the run's history. A run that recorded the old confirmation (`openFixLogConfirmation`, `readFixLogConfirmationChecks`, `mergeFixLogConfirmation`) replays it, and `steward finding status` prints its `fix log confirmation:` line.
- **`fixDispatchWorkflow`**: one execution per site (`dispatch/<site>`) on `steward-findings`,
  started by the first slot request. Before each fix attempt opens its issue, the
  `findingWorkflow` sends it the repository paths its finding's cause names and parks at
  `waiting-slot`. A fix that names a path an in-flight fix names waits until that fix is live, so
  its PR is cut from the new `master`; fixes that share no path run side by side. Every exit from
  the fix loop releases the slot. When a fix child returns a pull request, the run sends the dispatcher one
  `slot-widen` with the files the fix changed, before it records the fix, so a later fix that names one of those
  files waits until this one is live (`fix-slot-widen`; a run that sees only files its slot already holds sends
  nothing). A re-cut after a conflict asks for its slot with the closed pull request's files beside its cause
  paths (`extraPaths`); a finding whose cause names no path stays undispatched. A `slot-widen` signal adds paths to a held slot, matched on the run and its
  ticket; a widen for no held slot is ignored and never makes an entry. A widen issues no command and frees no
  waiter, and a widen onto a path another holder holds is kept and recorded on both entries as `sharedWith`,
  because revoking a grant would stop an agent run. Nothing recovers a lost widen: the slot keeps its cause paths,
  and a conflict falls back to the re-cut below. A dispatcher that has recorded a widen does not replay on code
  from before the handler, so the handler cannot be rolled back once a widen is recorded. A dispatched PR that GitHub computes as conflicting is closed with
  a comment naming the sibling PR and re-cut under a new issue (a child's PR is re-cut as a new fix attempt, capped as above). `steward finding status` names the
  path and the fix a waiting run is behind, and `steward finding list` tags it.
- **`fixFindingWorkflow`**: the fixer, one execution per approved finding (`fix/<site>/<key>`),
  started as a child of a `'resolved'` `findingWorkflow`, or alone by `steward finding fix <key>` for
  a finding whose workflow stops at the verdict. Five activities: read the finding, generate a handoff from
  it with one `claude -p` run that reads the checkout through read-only tools, run Claude Code
  headless on that handoff in its own worktree and then run the handoff's Verify commands, open one
  PR whose body is written from the finding and those results, and write `status: fixing` and the PR
  link back. It takes a finding that is approved, `kind: defect`, with a cause and a measure, and
  refuses any other. It never merges. A generated handoff carries a `verify` list in its frontmatter:
  the finding's measure as checks against production.
- **`verifyFindingWorkflow`**: the verifier, one execution per run (`verify/<site>/<key>/<stamp>`),
  started as the lifecycle's last child once production serves the merge, or by `steward finding
  verify <key>` by hand, on `steward-findings`. It reads the finding, confirms the fixer's PR is
  merged, reads the finding's own `verify` list and nothing else, measures each check against
  production with Steward's own fetch and the hosted worker's Chromium, and writes `resolved` or
  `reopened` with the measured values. A finding with no `verify` key, or an empty list, ends
  `unverifiable` and writes nothing. No command from a list is ever spawned.
- **`fixAttemptWorkflow`**: one fix attempt for one finding (`fix-attempt/<site>/<key>/<stamp>`, on
  `steward-findings`), started as a child of `findingWorkflow` for each fix attempt (STW-762). Three activities. First the base check (`fixBaseCheck`, on `steward-findings`, STW-763) runs
  Work's gate, then asks GitHub whether two jobs of `ci.yml` passed on `master`: "Site tests & astro check"
  and "Steward typecheck & lint". The site job reports two others, "Site typecheck & lint" and "Site & tooling tests",
  and its log names the one that failed. It is read on the head. A push that cannot change the Steward
  job's answer skips it, so a skipped head takes the result of the last commit on `master`'s first-parent
  chain that ran the job, up to 100 commits back (`BASE_WALK_LIMIT`); past that there is no result. A skip counts
  only when `Route by changed paths` succeeded on that commit; otherwise there is no result. A commit below the
  head with no run of either job had no CI push run of its own and is passed over. Either job
  red holds every fix, since the check runs before Work knows what a fix changes. Temporal retries the check
  every ten minutes for up to three days while `master` is red or has no
  result, and at that bound the attempt ends `base-red`. Then Work (`fixWork`, on `steward-fix`) clones the
  commit the base check found green, writes its commit on that commit, and runs Claude Code on the
  finding (with `npm run look` before and after its edit), runs `npm test`, `npm run check` and the aria
  goldens (`npm run a11y -- --grep @golden`, in the image's Chromium), and `npm run check:steward` when a file under
  `agents/steward/` changed, refuses what a
  fix never commits, and writes the commit and its branch through the API as the App. Before it commits, Work
  compares its base with the head of `master`. When `master` moved without touching a file the agent changed,
  the commit holds the same texts on the new head, with no second agent run. When `master` changed one of them,
  Work commits nothing and answers `base-moved`, and the attempt runs the base check and Work once more before
  any pull request exists (`RECUT_BEFORE_PR_LIMIT`, 1; it is part of the command sequence, so changing it needs
  a new marker). The second Work commits on its own base whatever `master` did since, and GitHub's merge check
  decides from there. A compare that fails, or gives no complete file list, commits on the base as before. Publish (`fixPublish`, on
  `steward-findings`) opens the pull request, retrying fast and then slowly with no limit. The pull
  request body holds Steward's lines, then the agent's final message in a fenced block between two comment
  markers, which the fix log's sources cut out. The result names its outcome: `pull-request`,
  `checks-failed`, `refused`, `no-change`, `agent-failed`, `publish-refused` or `base-red`, and its `base`
  says what the base check read, and `recuts` how many times it cut again. A fault fails the workflow; a cancel waits for Work's cleanup. Work's result gives each
  part's time and peak memory, process memory apart from page cache, shared memory (part of the cache, which
  the kernel cannot drop) apart again, and each `look` the agent ran.

  Work also records each command the agent ran, with its start, time taken and exit code, and says when one
  timed out, moved to the background or did not finish. The worker log has every command as it starts and
  ends, with the workflow ID and attempt. Work's result holds the first 10 and the most recent, 60 at most,
  160 characters each, 16 KB in all, with a count of those dropped. The heartbeat holds the current step and
  the last few commands. `steward finding status` prints them while Work runs, and the list, the exact model
  and the Claude Code version once the child completes. A child that failed or was cancelled has no result, so
  only the worker log has its commands. The agent cannot send a command to the background, and each command
  stops at 8 minutes (`AGENT_COMMAND_TIMEOUT_MS`), below the 10 minutes of silence that stops the agent. An
  agent stopped for time or silence gets SIGINT and up to 15 seconds (`INTERRUPT_GRACE_MS`) before it is
  killed, so its cost is kept; every other stop kills at once. `fixReview` is stopped the same way and logs
  its cost before it fails. The fixer's prompt tells the agent to run only the Steward test files its change
  affects and to leave the full suite to CI.

  Work's gate is the one `openFixIssue` has (an approved defect or opportunity, or a finding an earlier merged
  fix did not mend, when the input's `afterPr` names that fix's pull request), the pull request is ready for
  review with the finding's title, and where an earlier attempt wrote the branch the body lists the files from
  the commit and says the checks are not known. The proof mode and its `fix-proof` verb are gone (STW-762); a
  closed proof run's `proof` flag is read past, and the run replays the same commands.

  The park stage `fix` has nine kinds (`fix-checks-failed`, `fix-refused`, `fix-no-change`,
  `fix-agent-failed`, `fix-publish-refused`, `fix-failed`, `fix-cancelled`, `fix-base-red`, `fix-recut-cap`). `openFixNotice`
  (on `steward-findings`) opens one GitHub issue on the site's repository for each attempt that parked, found
  again on a retry by its own marker; for `fix-base-red` it opens one for the site, however many findings wait.
  `closeFixNotice` closes the finding's open notices as `completed`, with one comment that says why, when the run
  leaves the park: a new attempt was asked for, the finding was rejected or decided in its file, or the run was
  cancelled. It finds them by the finding's marker, so it also takes one that an earlier close left open. A run
  that ends sets its step to `done` first, so it refuses a request that it could not act on. The close has 2 minutes, retries
  included, and a failure never holds the run up: `steward finding status` prints the result on a `park notice:`
  line. A terminated run closes nothing. The site's notice is closed by the next `fixBaseCheck` that finds `master` green,
  within 15 seconds and without failing the check; each finding parked for it still needs its own `steward finding fix`.
  The notice holds the finding's key and title, the kind and one line of reason, a link to the finding file
  and the verbs that move the run. It breaks every `@handle`, so it cannot start the Action. A fix record that
  cannot be written parks the run at stage `record`, where `steward finding resume` writes it again.

### Task queues and workers

Eight queues, split by **locality** — which worker is allowed to do the work, not how heavy it is:

| Queue | Carries | Why it is where it is |
|---|---|---|
| `steward-light` | `reviewPost`'s passes | Reads the working copy and applies patches to local files |
| `steward-heavy` | `buildAndAuditDraft`, and the frozen custom fixer: `fixFindingWorkflow` with its activities, which only a lifecycle run that started that child before the issue path replays, and a `verifyFindingWorkflow` child started before the verifier moved to `steward-findings` | Same working copy, plus a browser; the fixer also needs this machine's Claude Code login and git credentials |
| `steward-audit` | `auditSiteWorkflow` and `scorecardAuditWorkflow`, with all of their activities | Depends on nothing local: it reaches the site over HTTP and the repository over the GitHub API |
| `steward-audit-fast` | `auditSiteFast` alone, started as a standalone activity by the public audit tool | Nothing local, and its own dispatch budget so a caller never waits behind a page render |
| `steward-findings` | `findingWorkflow`, `verifyFindingWorkflow`, `recheckFindingsWorkflow`, `fixDispatchWorkflow` and `publicCheckWorkflow`, with their activities, including the lifecycle's merge and deploy waits and the fix log entry's model draft, and a fix attempt's base check and Publish. No browser. Hosted only | Nothing local: the findings repository, the fixer's PR and the site's deployments over the GitHub API, the model's API, and Temporal through the worker's client |
| `steward-findings-watch` | `watchFinding` alone, the daily measurement of a watching finding run, one at a time. Hosted only | Nothing local, as `steward-findings`; its own cap of one so a burst of watchers never holds the slots a verdict write needs |
| `steward-findings-checks` | `runFindingChecks` alone: the preview test, the measurement at the verdict, the verify and the daily recheck, two at a time. Hosted only | Nothing local: production or a preview over HTTP and the image's Chromium; its own cap of two so a browser check never holds a slot a verdict write needs. `steward-findings` still registers `runFindingChecks` for a check scheduled there before the move |
| `steward-fix` | `fixWork` and `fixReview`, one at a time: a fix attempt's Work, which `fixAttemptWorkflow` on `steward-findings` schedules, and the second reader's review of one fix commit, which `steward finding review` starts as a Standalone Activity. Hosted only | The one hosted queue that checks out the site: it clones it, runs Claude Code on Steward's model key (`ANTHROPIC_API_KEY`) and the model `STEWARD_FIX_MODEL` names (`opus`, the newest Opus, by default), `npm test`, `npm run check`, the aria goldens and, for a change under `agents/steward/`, `npm run check:steward` as the image's `fixer` user, and writes the commit and branch through the GitHub API as the App. Its cap of one is what makes its cleanup, which stops every `fixer` process, safe; the worker runs the same cleanup before the queue polls. The review runs Claude Code as `fixer` too, on the model `STEWARD_FIX_REVIEW_MODEL` names (`opus` by default), in its own folder `/tmp/steward-review`: a two-commit shallow fetch of the commit and its merge base, never installed, built or run. The session may read and search, use four read-only `git` verbs and `diff`, `ls`, `cat`, `head`, `wc` and `grep`, and run `scripts/review-look.mjs`, a measuring tool. For each page it loads the base and the preview at 390 and 1280 px, twice each, and prints what differs as text: element boxes, computed style on elements whose box, lines or place changed, the words on each line of text, hit targets, elements moved into new wrappers (matched with the method of `scripts/lib/style-diff.mjs`, of which Steward keeps a byte-identical copy), the visible text, the aria snapshot, the markdown twin and a pixel count, which names an unexplained visual change. A difference that shows between two loads of one side is left out, and a page's report is capped at 400 lines. Pictures are saved, and the session reads only crops of flagged elements. The brief asks three questions, `fixed`, `worse` and `stale`, and each concern quotes a line of a page's report or a `file:line` of the clone; the activity checks every quote and drops, and counts, a concern whose quote is not there. The session holds the model key and `VERCEL_AUTOMATION_BYPASS_SECRET` and no GitHub token; the tool sends the bypass header only to the project's own `*.vercel.app` previews and aborts every other origin. The review answers `superseded` when the pull request is closed or its head moved past the commit by more than the fix log, or `clear` or a list of concerns, its text passed through `redactFixSecrets` and capped at 16 KB. It writes nothing to GitHub |

Two workers claim them, and never compete. The **local worker** (`steward up`, `src/worker.ts`)
polls `steward-light` and `steward-heavy` on Temporal Cloud, and the two audit queues as well only against the local dev server, where no hosted worker exists. It never polls a findings queue. The **hosted worker** (`src/worker-hosted.ts`, the Railway container) registers
the five queues that depend on nothing local, and the fix queue, each with a hand-written activity map: a worker that
claimed `snapshotDraft` would fail it, because the container has no drafts, and a failed task is
worse than an unclaimed one. The three findings queues have the hosted worker alone: with a second poller on
a local machine, an old-code local worker could take a hosted run's workflow task after a merge and fail it
as non-deterministic. The `steward finding` commands reach Temporal through the client and need no
local worker.

Both workers log through pino. A Temporal Runtime logger passes the SDK's workflow, activity and worker entries to pino, one JSON line each. Core logs at WARN.

### The hosted worker's workflow bundle

The image builds the workflow code once. After the source `COPY`, the Dockerfile runs `scripts/build-workflow-bundles.ts`, which writes `.workflow-bundles/default.js` (from `src/workflows/index.ts`) and `.workflow-bundles/public.js` (from `src/workflows/public-audit.ts`), then `scripts/check-workflow-bundles.ts`, which replays one committed fixture against each file with no network. A bundle that does not build or replay fails the image build, and the deployment before it keeps serving. `src/lib/workflow-bundle-files.ts` is the one place that names the folder, the files and the fixtures.

At start, the hosted worker loads its role's file through `workflowBundle: { codePath }`, and the replay gate replays the same file, so a start and a recycle run no webpack. The ready line's `workflowBundle` field and the `replay gate` line's `bundle` field name the file and its SHA-256, which is also the suffix of the worker's default build ID. The image sets `STEWARD_WORKFLOW_BUNDLES=prebuilt`. If the file is missing or unreadable there, the worker logs an error, sends the `run-shape` fail ping with a body that starts `workflow bundle:`, bundles the workflows at start, and serves; the ready line says `built at start` with the reason. In `enforce` mode it refuses instead, as the next section says. Outside the image the variable is unset, and the worker always bundles at start from the checkout's source and reads no file.

### The hosted worker's replay gate and readiness listener

Before any Worker polls, the hosted worker replays every running workflow on its workflow queues against the bundle it will serve (`src/lib/replay-gate.ts`). `STEWARD_REPLAY_GATE` sets what it does with the result:

| Value | What the worker does |
|---|---|
| `report` (the default, and any unknown value) | Logs and alerts as below, and always serves |
| `enforce` | Refuses to serve on a new replay failure or a missing bundle file; serves on every other result |
| `off` | Skips the check and serves, even on a missing bundle file |

With `PORT` set, `src/lib/readiness.ts` answers every HTTP request on that port, on host `::`. It answers 200 only when the decision is to serve and every Worker's state is `RUNNING`, and 503 otherwise, with a JSON body of the state, the mode, the reason (the rule and a fixed text), the gate's counts and the bundle's SHA-256. Run IDs, paths and errors stay in the log. With `PORT` unset there is no listener. The `readiness listener` line at start names the bound port, or says `none` and why, and the ready line repeats it in its `readiness` field with the mode and the rule that decided. A Railway healthcheck path on this listener keeps the deployment before it serving until the new one answers 200.

The decision, first match wins (`decideStart`):

| Gate result | `report` | `enforce` |
|---|---|---|
| `STEWARD_READINESS_HOLD` equals the full SHA in `RAILWAY_GIT_COMMIT_SHA` | Refuse | Refuse |
| The image's bundle file was unreadable | Serve | Refuse |
| A run that replayed clean before now fails | Serve | Refuse |
| The check threw, or could not verify | Serve | Serve, with a `run-shape` fail ping |
| A run still failing, or a run unverified | Serve | Serve, with a warning line |
| Verified, or fixed by this bundle | Serve | Serve |

A refusing worker creates no Worker, so nothing polls, and it never exits, so the restart policy does not loop it. It sends a `run-shape` fail ping that starts `replay gate: refusing to serve:`. A stop signal during a refusal, or before the Workers start, exits 0 at once and creates no Worker. The refusal reads its own queue's pollers (`steward-findings` in the default role, `steward-audit` in the public one) for both task-queue types once when it refuses, and logs the counts as `readiness: poller check`. After 10 minutes it reads them again each minute. A listed poller means another deployment serves, and a failed read proves nothing; either keeps it refused. Only two empty reads in a row, a minute apart, let it serve the refused code, with an error line and a second ping. That covers a restart of the only deployment, which no healthcheck sees. `STEWARD_READINESS_HOLD` exists to prove the refusal on a live deploy; a value that names another commit, or a missing `RAILWAY_GIT_COMMIT_SHA`, does nothing but log a warning.

### The last-failure gauge

In its default role the hosted worker records the time of each activity type's last counted failure in the gauge `steward_activity_last_failure_timestamp_seconds` (labels `activity_type` and `kind`), when SDK metrics are configured. A Grafana rule on that series is the alarm for an activity that keeps failing. A success, a requested cancel, a closed workflow, a worker shutdown, a benign failure and a polling wait's "not yet" write nothing. An attempt the worker times out counts, whether the activity throws on the cancel or finishes late; one that the server times out first reaches the activity as "not found" and does not count. The public role carries no interceptor, so an activity it runs never counts. `src/lib/long-retry.ts` holds the rules; the ready line's `longRetryAlarm` field names the queues that carry the interceptor.

### The public-audit role

The same image starts as a second worker when `STEWARD_WORKER_ROLE=public`. It serves the public audits and nothing else, and holds no credential that writes to GitHub. A deep audit renders a page that a stranger chose, so this role keeps that browser away from the findings loop's secrets. Unset, empty or `default` gives the worker described above; any other value stops the start.

| | Public role |
|---|---|
| Queues | `steward-audit` and `steward-audit-fast` |
| Activities | `auditSiteFast`, `auditSiteFetchChecks`, `auditRenderedPage` and `assembleDeepAudit` |
| Workflows | `auditSiteWorkflow` alone (`src/workflows/public-audit.ts`) |
| Ready line | `role: "public"`, two queues, no `findingsActivities`, no `alerting`, no `actionUsage`, `github: "none (public role)"` |
| Metrics | The SDK `worker` tag and the `worker_kind` series label read `public`; the credentialed worker reads `hosted` |

The namespace is whatever `TEMPORAL_NAMESPACE` says. Nothing in the audit path names a namespace, and none assumes the findings or scorecard workflows live beside it. The scorecard keeps its own `steward-audit` queue on the credentialed worker in its own namespace.

A public-role deployment needs:

1. `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE` and `TEMPORAL_API_KEY`, for a namespace that holds only the public audits.
2. `STEWARD_WORKER_ROLE=public`.
3. Optionally `STEWARD_WEB_BOT_AUTH_KEY` (signs the auditor's requests) and the three `STEWARD_METRICS_OTLP_*` variables (SDK metrics).

It must not have any of these, and refuses to start if one is set (the error names the variable, never the value): `STEWARD_GITHUB_APP_ID`, `STEWARD_GITHUB_APP_PRIVATE_KEY`, `STEWARD_GITHUB_APP_INSTALLATION_ID`, `GITHUB_TOKEN`, `GH_TOKEN`, `ANTHROPIC_API_KEY`, `TEMPORAL_METRICS_API_KEY`, `TEMPORAL_READ_ONLY_API_KEY` and `VERCEL_AUTOMATION_BYPASS_SECRET`. `PUBLIC_ROLE_REFUSED_CREDENTIALS` in `src/worker-role.ts` is the list, and a test fails when the code reads a new credential variable that the allowed and refused sets do not name. `STEWARD_HEALTHCHECK_BASE` is a URL, not a credential: the role neither requires it nor warns when it is missing.

**The namespace must allow standalone activities.** The fast tier starts `auditSiteFast` as a standalone activity on `steward-audit-fast` (`src/lib/mcp-fast-standalone.mjs`). If the namespace does not support them, the start fails, the site's function logs `fast-audit-fallback` with the reason, and it runs the fast audit inside the function itself with what is left of the request's time budget. The caller still gets a report, but the audit then runs on the function instead of the worker. The deep tier uses an ordinary workflow start and has no such fallback: it needs a worker polling `steward-audit` in that namespace.

**A cancel or a timeout stops the fast audit's requests.** `auditSiteFast` and `auditSiteFetchChecks` pass the activity's cancellation signal to the fetcher. Once it fires, the audit sends no further request, and the activity ends as cancelled, not as a report of checks it could not judge. The signal fires when a heartbeat answer carries the cancel, or about 5 s after a start-to-close or heartbeat timeout, which the worker times itself. The worker sends a heartbeat at most every 0.8 times the heartbeat timeout. The standalone start sets 15 s (`AUDIT_FAST_HEARTBEAT_TIMEOUT_MS`), so a cancel arrives within about 12 s; the workflow path sets 30 s, so within about 24 s. The activity beats every 5 s (`HEARTBEAT_MS`). Nothing in the site sends a cancel: it comes from an operator, a cancelled workflow or a timeout. The site answers a cancelled standalone audit with the `cancelled` failure: a 503 with `Retry-After` on `/audit`, and a tool error on `/mcp`.

### The publish leg

Approving a gate review doesn't publish anything by itself. It opens a pull request, waits for a person to merge it, then checks production:

```
approve → publishing (branch, commit, push, open PR); the approve answers with the PR's URL
        → waiting_for_merge (awaitPublishPrMerge polls the PR: every 5 min for the first hour, then every 30 min, for up to 30 days)
        → verifying deploy (checks the live origin, retries for ~15 min)
        → published, once the checks against production pass
```

Steward opens the pull request. **A human merges it.** That's the only thing that triggers the Vercel deploy, and it's deliberately never automated. Steward notices the merge on its own: nobody re-sends `approve`. Closing the pull request without merging rejects the review. While the run waits for the merge it refuses another `approve`, a `reject`, an `apply` and a `rereview`.

The run parks at `publishing` when the pull request has not merged in 30 days, when GitHub cannot be read, or when production does not pass after the merge. Sending `approve` again resumes it: it waits for the merge again, then verifies. It never re-runs the publish.

The four verdicts are Updates (`approveReview`, `rejectReview`, `applyReviewPatches`, `rereviewReview`). Each validator refuses by state, without touching the run, and each answer carries the outcome: a refusal with its reason, the pull request's URL, or the new state. The CLI sends each verdict to the run its query read, with the ID `<verb>-<runId>-<decisions>`, so a retry of one send attaches to the same verdict. When no worker answers in 60 s, it tells you to run `steward up`, check `steward status`, and send again. It never falls back to a signal. The `approve`, `reject`, `applyPatches` and `rereview` signals still work, for runs that hold them and for an older CLI.

A failed publish retries without a person. Temporal retries `publishPost` from 5 seconds, doubling to every 10 minutes, for up to 24 hours; a GitHub 5xx, a dropped push or a stopped worker heals on its own. A retry writes the same bytes: the post's `date` is the day the publish was first scheduled, in `STEWARD_TIMEZONE`. A retry after the pull request has merged answers with that pull request. A timed-out attempt stops its git, and removes the `index.lock` and branch locks it left, before the next attempt runs. A failure no retry can heal parks the review at `awaiting_verdict` at once: a changed post, a missing reference, a refused credential, a refused push (`PushRejected`), a push the local pre-push hook refuses (`PrePushHookFailed`, which quotes the hook's own lines), or a pull request GitHub will not open. So does a failure that lasts 24 hours. Fix the cause and send `approve` again.

Steward never touches your working directory to do any of this: the branch, the commit, and the
push all happen in its own git worktree. The commit carries the post's whole payload, not only its
markdown: everything under `src/assets/<collection>/<slug>/`, any `src/assets/` file the post
references relatively, every `public/` file the body or frontmatter names by root-relative path, and
`cspell.shared.yaml` when a `dict-add` changed it. `lib/post-payload.ts` names that set, and the
build audit's worktree overlay reads the same resolver, so what gets audited and what gets committed
cannot drift apart.

The three files under `src/data/` that `npm run prebuild` generates — `page-paths.mjs`,
`a2a-digest.json`, `agent-skills-index.json` — are gitignored, so the commit carries none of them
and the publish leg runs no generator. `npm test` and `npm run check` generate them first, and the
`Site typecheck & lint` job summary shows their diff against the base branch.

The cost is that a draft you never committed is still sitting in your checkout afterwards, along
with untracked twins of its assets, and `git pull` refuses to move past the first one it would
overwrite. `steward cleanup <slug>` is the reconciliation step for that. It removes the post and
every companion the publish carried, guarded so it deletes only a file that is provably recoverable
from `origin` and refuses rather than guesses.

The review archive is split by the same publication line. `reviews/` is the committed dataset, but a
review file quotes the post line by line and carries its critique, so while the post says
`draft: true` its review is archived to `.reviews-drafts/`, which is gitignored — an unpublished
draft and its criticism must not reach public history, which cannot be recalled any more than a
cached RSS entry can.

"Published" means verified against the live origin — not "the PR merged," not "the build succeeded."
The workflow checks the real page (HTML, negotiated and direct markdown variants, `llms.txt`, the
sitemap, the OG image) on `www.mattpyle.com` itself before it calls anything done.

## Quickstart

**Prerequisites:** Node 24, the [Temporal CLI](https://docs.temporal.io/cli) on PATH, Chrome, the
Vale binary (`npm run setup:vale`), and an `.env` with `ANTHROPIC_API_KEY` (for the editorial pass)
and `STEWARD_GITHUB_APP_ID` plus `STEWARD_GITHUB_APP_PRIVATE_KEY` (for the publish leg — the
credential of a GitHub App installed on the repositories, with the PEM as one line of base64; a
`gh auth token` won't do, since the worker reads `process.env` directly).

```bash
npm install                  # from the repo root — this is an npm workspace
cd agents/steward
npm link                     # optional: makes `steward` a real command on PATH

steward up                   # starts the worker, and the dev server if that's the target
```

**Secrets from 1Password.** A secret line in `.env` can hold a reference (`op://Steward/<ITEM>/<field>`)
instead of a value; `.env.example` lists which variables are secrets. For each such line whose variable
the shell has not set, `steward` passes the reference to the CLI under `op run --`, which resolves
references in environment variables and needs the 1Password CLI on PATH. A variable already set in
the shell wins over the file, as for plain values. A reference that reaches Steward unresolved (a run through `npx tsx` or `node --env-file`) stops
the process with a message naming the variable. `steward credential rotate` leaves a reference line
alone: the 1Password item is the local copy. The hosted worker has no `op` and holds real values.

Then, in another terminal:

```bash
steward review my-draft-slug     # runs the checks, parks on your verdict
steward status my-draft-slug     # see where it's at
steward approve my-draft-slug    # opens the publish PR and answers with it; Steward waits for your merge, then verifies
steward cleanup my-draft-slug    # after the merge: drop the local draft twin and fast-forward
steward inbox                    # every review waiting on you, across every slug
steward audit-url example.com    # agent-readiness checks against any site
steward mcp-serve                # serve the audit over MCP, backed by local Temporal
steward finding list             # open finding workflows, one per line; a run waiting for a fix slot is tagged, and a parked run says what it waits for
steward finding status <key>     # opens with `run: open`, or how and when a closed run ended (and its outcome); a closed run's step, gate and verdict follow under `last state:`
steward finding approve <key>    # send the verdict as an Update; the workflow writes it into the file and answers
steward finding reject <key> --reason "why"
steward finding fix <key>        # ask the finding's lifecycle for a fix attempt: a `request-fix` Update, sent first, with no describe or query; a run still at its verdict, its settings read or its measurement accepts it and takes the fix when it reaches `waiting-fix`; refused with the reason. A run with no verdict, none at all, or one that ends at the verdict is started or replaced with `signalWithStart` and the file's verdict, then asked again
steward finding resume <key>     # a parked run runs its stage again: the verdict write, the settings read, the verify, the merge or deploy wait, or the returned write
steward finding retest <key>     # test the open fix PR's head on its preview again (a Workflow Update; refused with the reason when there is no open fix PR)
steward finding review <key> --pr <n> --sha <sha> [--preview <origin>] [--base <origin>] [--past]
                                 # run the second reader on one fix commit on steward-fix and print its review; --past skips the superseded check
steward finding verify <key>     # fixing or reopened finding to resolved or reopened, measured on production; a parked run is resumed instead, so it verifies inside itself
steward finding report           # one row per run with a verdict: minutes per step, PR comments, the fix's cost (a child's from Work's result, an Action's from its job log)
steward finding recheck --site temporal-io                  # recheck a site's approved findings now and print each outcome
steward finding recheck-schedule create --site temporal-io  # create | describe | pause | unpause | trigger its daily recheck
steward console                  # findings page on 127.0.0.1: a static page over GET /api/findings that filters and sorts every finding, opens one beside the list, and approves or rejects through POST /api/verdict (JSON only; the page has no form). A header menu shows the running commit and restarts the console onto the checkout's current code (POST /api/restart); `GET /api/commit` answers the commit and token without loading the model; the restart does not pull, `steward update` does. The panel's Fix and Verify post to `POST /api/run/fix` and `/api/run/verify`, the functions the `finding fix|verify` verbs call (`src/lib/finding-actions.ts`)
steward fix-log backfill --dry-run   # the merged fixes with no fix log entry; without --dry-run, drafts each with the model, commits it to one branch and opens one pull request, never merging; --only MP-1,MP-2
steward keys generate            # print a new Web Bot Auth key pair as JWK; writes nothing
steward credential rotate temporal-metrics   # issue, store in 1Password, set on Railway, rewrite its .env line, wait for the redeploy, verify, then delete the old key after you confirm; also healthcheck-base; --dry-run prints the plan, --duration sets the lifetime (90d)
steward update                   # after a merge: pull master in the main checkout, restart the worker, then replay the running workflows against the pulled workflow code and print the result
steward replay-check [--public]   # replay every running workflow on steward-audit and steward-findings (--public: steward-audit, public-audit workflows) against this checkout's workflow code; prints the target and the key variable first; exit 0 verified, 1 a run would fail, 2 could not verify
```

A command's `<key>` takes either form of a finding's key: the short one (`MP-187`, any case) or the full one (`ux-more-menu-never-closes--sitewide`). So does `fix-log backfill --only`. A short key is looked up in the `--site` findings folder, which one GraphQL query reads; a full key needs no lookup.

`steward <verb> --help` prints the real options for each. `agents/steward/console.cmd` starts the console if it is not running and opens the findings page; when a console is running on an older commit than `master`, it replaces that console first. A desktop shortcut to it gives one click.

### Updating the local worker

After a Steward merge the local worker holds old code until it restarts, and a restart kills the
activity it is running. `steward update` does the whole sequence from the main checkout:

1. Stops if the checkout is not on `master` or has tracked local changes. A line-ending-only diff of
   `scripts/steward.mjs`, which `npm ci` leaves behind, counts as clean.
2. Refuses, naming the workflow, while any running workflow has a pending activity on `steward-heavy`
   (`runFixer` has one attempt, so a restart fails the fix). `--force` restarts anyway. The check
   runs before the pull, so a refusal changes nothing.
3. Runs `git pull --ff-only`, stops the running worker, and runs `npm ci` only when
   `package-lock.json` changed or the install differs from it.
4. Checks the vale binary in `bin/`. When it is missing or not the version `scripts/vale-pin.mjs`
   pins, it runs `npm run setup:vale`. When that fails, it prints the script's error and the check's
   line, and stops without a worker.
5. Prints the commit it now runs and starts the stack as `steward up` does.

Before `npm ci`, for `steward update` and `steward up` alike, the shim looks for processes that
still run from the checkout's `node_modules`: an executable or a loaded addon there, or a `node.exe`
whose command line names a path there. Worktrees do not count. When it finds one, it leaves
`node_modules` as it is and prints each process with its `taskkill` command. When `npm ci` fails
anyway, the message gives the whole repair: `taskkill`, `npm ci`, `steward up`.

`steward up` and `steward update` both refuse to start when `TEMPORAL_API_KEY` in the shell equals
`TEMPORAL_READ_ONLY_API_KEY`: the worker would connect with the read-only key and die on its first
poll.

The local worker checks the vale binary before it polls, under `steward up` and a bare start alike.
When the binary is missing or not the pinned version, it prints one line that names the file, both
versions when they differ, and `npm run setup:vale -w @mattpyle/steward`, and exits 1. It never downloads vale itself.
The hosted worker runs no vale pass and has no check.

> [!TIP]
> Run any command with `npx tsx src/cli.ts <args>` instead of the `steward` shim if something fails
> silently — the shim's process wrapping can swallow the CLI's own error output.

### Which Temporal service it talks to

Three environment variables decide, read from `agents/steward/.env`:

```bash
TEMPORAL_ADDRESS=<namespace>.<account>.tmprl.cloud:7233
TEMPORAL_NAMESPACE=<namespace>.<account>
TEMPORAL_API_KEY=<key>
```

**The API key is the switch.** Set, and the client and the worker both connect to Temporal Cloud over
TLS. Absent or empty, and both fall back to the local dev server at `localhost:7233` in the `default`
namespace, which is how this ran before and how it still runs with no `.env` at all. Task queues,
workflow IDs and every workflow are identical either way; only the connection changes.

The address and the namespace cannot be the switch, because both have local defaults that a Cloud
setup must also override — keying off either would read a half-configured environment as a complete
one. A non-loopback address with no key is refused at connect time rather than left to fail later as
a transport error that names neither cause.

`resolveTemporalConnection` in `config.ts` is the single place this is decided, and both
`Connection.connect` (the CLI) and `NativeConnection.connect` (the worker) build from it, so the two
halves of the stack cannot end up on different services.

**Which key a CLI verb uses.** A verb that only reads connects with `TEMPORAL_READ_ONLY_API_KEY` when
it is set, and prints `temporal key: <variable name>` on stderr (`replay-check` puts it on its first
line). Unset, it uses `TEMPORAL_API_KEY` and says so. A read-only key that is set but refused fails
the verb: there is no fallback. The reading verbs are `status`, `inbox`, `replay-check`,
`scorecard-schedule status` and `finding list|status|report|recheck-schedule describe`. The worker
and every other verb use `TEMPORAL_API_KEY`, `console`, `mcp-serve` and `update` included.

One thing Cloud does not change: a workflow only advances while *some* worker polls its queue. For
`steward-audit` that is the hosted container; for `reviewPost` it is still `steward up` on this
machine.

## What the site imports from here

Steward was a pure sidecar until 2026-08-12 and is no longer: the site's public `/mcp` endpoint
imports from this workspace through two entries its exports map publishes. Nothing else in the
site's `src/` may import from here.

| Entry | What it publishes | What guards it |
|---|---|---|
| `@mattpyle/steward/agent-audit/fast` | The fast-tier audit, run inside the Vercel function | `tests/steward-fast-audit-packaging.test.mjs`: the graph may reach `undici` and `node:` and nothing else, and never `@temporalio/*`, `chrome-launcher`, `lighthouse` or the axe CLI |
| `@mattpyle/steward/agent-audit/deep-contract` | The deep tier's names and types: workflow type, task queue, query name, ID scheme, budgets, the fast audit's heartbeat interval and timeout, state shape | `tests/steward-deep-contract-packaging.test.mjs`: **no value imports at all**, so the bundle inherits nothing |

That constraint is why `runAudit` takes the deep tier as an injected `loadDeep` thunk rather than
importing it: a dynamic import is lazy for Node and eager for every bundler. A third entry has to
clear the same bar, with its own argument in the pull request and a packaging test.

## The auditor's identity

The fetcher, Lighthouse's Chrome and axe's Chrome all send `AUDIT_USER_AGENT`,
`steward-audit/0.2.0 (+https://www.mattpyle.com/steward)`, so an audit is one visitor in the target's
access log and the one robots.txt token, `steward-audit`, refuses all of it. The token has to stay
the User-Agent's first product token, and a test holds the two together, because a robots.txt rule
naming a token the auditor does not send is a refusal that silently does nothing. The string must
also stay free of commas and semicolons: `@axe-core/cli` splits its `--chrome-options` value on both.

The finding checks (`runChecks`) read each origin's robots.txt once per run, before any page. When it
disallows a check's URL to `steward-audit`, no page is requested and the run fails as
`ChecksDisallowed`, which names the checks that were refused; the daily watch tries again the next
day. A fetch's redirect is checked against the rules before it is followed. A robots.txt that answers
5xx, or not at all, leaves the run unavailable, so it is retried.

The URL points at `/steward`, the public page explaining what the audit checks, what one costs a
site, and how to refuse it.

### The signature

When `STEWARD_WEB_BOT_AUTH_KEY` is set, every request the fetcher makes carries a Web Bot Auth
signature (RFC 9421, draft-ietf-webbotauth-httpsig-protocol-01), redirect hops included. The value is
one line of Ed25519 private JWK JSON. Unset, or unparseable, the request goes unsigned exactly as it
did before, and an unparseable value logs one warning.

| Environment | Where the key lives |
|---|---|
| Local worker and CLI | `agents/steward/.env` |
| Hosted worker | the Railway service's `STEWARD_WEB_BOT_AUTH_KEY` variable |
| The site's `/mcp` and `/audit` fast tier | unset, so those audits go unsigned |

`steward keys generate` prints a new pair and writes nothing. The public half goes into
`src/data/steward-signing-keys.json`, which the site serves at
`/.well-known/http-message-signatures-directory`. Each signature names that URL in `Signature-Agent`,
with no parameter: `sig1="https://www.mattpyle.com/.well-known/http-message-signatures-directory"`.
`/.well-known/signature-agent-card` stays published as the Signature Agent Card and the OAuth Client
ID Metadata Document, and its `jwks_uri` is the directory.

Each caller that sends Steward's user agent, and whether it signs when the worker holds the key:

| Caller | Signed | How, or why not |
|---|---|---|
| `SafeFetcher`, the agent audit's fetches | Yes | Each request and redirect hop, over `@method`, `@authority` and `@path` |
| The scorecard's sitemap fetches (`resolveAuditUrls`) | Yes | `stewardFetch`: each request and hop, over `@method`, `@authority` and `@path` |
| The scorecard's two reading-budget fetches (`auditLiveUrl`) | Yes | `stewardFetch`, as above |
| The finding checks' fetches (`runFindingChecks`) | Yes | `stewardFetch`, as above, on production and on a preview |
| The finding checks' Chrome probe (`openChromeProbe`) | Yes | Each request to the checked origin, through `Fetch.requestPaused`, as above; no other origin |
| Lighthouse's page-load requests in the scorecard (`auditLiveUrl`) | Yes | A second DevTools connection to Lighthouse's Chrome attaches to each new page and signs each request to the audited origin through `Fetch.requestPaused`, over `@method`, `@authority` and `@path`, with its own nonce. No other origin is paused or signed |
| Lighthouse's own fetches of `/robots.txt`, `/llms.txt` and `/.well-known/ard.json` in the scorecard | Yes | Lighthouse reads them through `Network.loadNetworkResource`, which `Fetch.requestPaused` never sees. For a scorecard run only, `lighthouse-signed-fetch.ts` replaces `Fetcher.fetchResource` so that a URL on the audited origin goes through `stewardFetch` with a signature per request, and any other URL, or any call outside the run, uses Lighthouse's own method. A test fails when the installed Lighthouse changes that method's shape. The deep tier never gets it |
| axe in the scorecard (`runAxeInChrome`) | Yes | axe-core is injected into a Chrome that Steward starts, with a handler that signs each request to the audited origin, as above. A page that holds an iframe fails the step, because the single-frame run cannot see inside frames; it never falls back to the unsigned CLI |
| The deep tier's Lighthouse and axe | No | They audit other people's sites. Extra headers go to every origin a page loads, so any third party the page loads could replay an authority-only signature against the audited site for its lifetime. Their requests also leave through the vetting proxy as `CONNECT` tunnels, and a proxy cannot add a header inside TLS it does not terminate |
| The site's `/mcp` and `/audit` fast tier | No | The Vercel functions hold no signing key, by design |

Each axe Chrome has a fresh profile and shares one disk cache, `.cache/axe-cache-<workflow run id>`, with the other pages of the same scorecard run, so a static asset loads once a run. A later run deletes the cache of an earlier one. A lost cache costs requests and never a different result. One lock in the worker process lets a single axe Chrome use the cache at a time; the hosted `steward-audit` queue runs one activity at once. A second worker process on the same checkout is not guarded. Lighthouse's Chrome never uses this cache.

`tests/lib/audit-user-agent-signing-path.test.ts` fails when a file sends `AUDIT_USER_AGENT` through a plain `fetch` or sets it as a header by hand, outside `safe-fetch.ts`, `request-signing.ts` and `signed-fetch.ts`.

## Design principles

- **It flags; it doesn't rewrite.** Every pass — mechanical or LLM — reports findings with citations
  back to the specific line. None of them patch the author's prose on their own judgment. A small,
  tightly-scoped patch application exists for unambiguous mechanical fixes (a misspelling with one
  clear correction); anything that looks like a judgment call is left for the human.
- **The live origin is the only source of truth for "published."** A merged PR or a green build is
  not the finish line — the workflow doesn't call a piece published until it's verified the actual
  checks against `www.mattpyle.com`.
- **The one PR it merges is a Scorecard run's own, under four conditions.** The review workflow
  leaves its pull request for a person to merge, on purpose. After a Scorecard run is published,
  `scorecardAuditWorkflow` waits for the checks and merges the run's PR when it is the one this run
  opened, its diff is `src/data/scorecard-runs.json` plus at most the run's own added record under
  `agents/steward/reviews/_scorecard/`, its head is the run's own commit, and the checks are
  complete with none failed. Any miss leaves the PR open and the run unhealthy. A run that reports
  itself unhealthy (a failed page) is not merged either: its PR opens marked as held, the health
  report fails and names the PR, and the next healthy night publishes separately. Steward does not
  merge a dry run's PR or the `steward/scorecard-archive` PR.
- **It's a sidecar.** Delete `agents/steward/` and the site builds, deploys and serves identically,
  with the one exception above: the `/mcp` route's build depends on those two exports entries.

## Operator documentation

Task-shaped units — run a review, approve, audit a site, rotate a credential, troubleshoot a stuck
workflow — live in `steward/docs/`, one file per question, indexed by `steward/docs/README.md`.
That directory is private to this machine and not part of the repository, along with the design spec
and the build log. This README is the public account of what Steward is; the units are how it is
operated day to day.
