# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.28.1] - 2026-12-30

### Fixed

- Persist complete worker receipts before publishing terminal status so completed runs remain recoverable after a restart (#382).

## [0.28.0] - 2026-12-17

### Added

- Forecast multi-item report execution against approved budgets, generate independently scoped cohort contracts for manager authorization, and assemble completed cohort reports using `junior report assemble` (#370).
- Preserve report item evidence and outstanding work in a resumable checkpoint, with the real exceeded budget field and projected remaining budget in the runtime receipt (#369).

### Fixed

- Preserve Journeeze batch-level consent refusals and allow explicit retry of scoped blocked feedback after consent is restored (#341).
- Keep ADR decisions scoped to their stage and subject, and require explicit reconfirmation when evidence changes; earlier undecided findings remain available after subsequent checks (#343, #364, #365, #366).
- Preserve explicit amendment identities and front matter statuses, select design rules by named paths, identify build/test tooling to ADR judges, cache repeated checks and stabilize evidence hashes across shifted diff hunks (#342, #344, #349, #367, #368).
- Bound optional Jev preflight context, reuse complete judgments for unchanged contracts within the protected repository store, report specific unresolved contract elements, and clarify missing session diagnostics (#338, #362, #363).
- Verify durable clarification replay, conflict handling and cross-process serialization, and ensure settled clarification cannot bypass the independent clarity gate (#339, #340). Verify existing plan lane checks (#352).

## [0.27.0] - 2026-12-15

### Added

- Configure US and EU OpenRouter endpoints with `OPENROUTER_BASE_URL`. Routing inspection and external-context consent show the selected endpoint (#357).

### Fixed

- Read piped tool requests asynchronously so nonblocking stdin can deliver JSON after the CLI starts (#350, #355).
- Allow a bounded CLI override for manifest lock waits and report the holder on timeout. New manifests wait up to 60 seconds by default (#354, #356).

### Changed

- The Junior skill's planning route starts from cpm-planner's contracts-first batch template, routes work to Junior only when its levelled free float (not total float) covers the added time plus the worker pool's queue delay and never on a near-critical path, requires rooted file claims and `consumes` that name a producer's artifact, keeps the graph a DAG, and gives hot registration rows to the contract or append claims instead of ordering edges (#352).

## [0.26.0] - 2026-12-12

### Added

- Add approved agent help, executable playbooks, independently verified Work outcomes, and scoped Journeeze resistance reporting (#341).

### Fixed

- Resume clarification handoffs from durable session state and reconcile lost evidence acknowledgements without duplicating the recorded answer (#339, #340).

## [0.25.0] - 2026-12-10

### Added

- `adr check --stage implementation --all-files` checks tracked files even
  when they have no changes. The check reports per-rule scope and verdict
  coverage for CI.
- The ADR checks for this repository now include deterministic checks for
  worker imports and the required entry blocks in two CLI facades.

### Fixed

- Split design checks carry section roles, enclosing commitments, and relevant
  proposal excerpts. Historical problems and rejected alternatives are reviewed
  in the context of the proposed design, and findings point to the actual
  excerpt range (#325).
- Whole-change ADR checks retain the full diff for request-budgeted
  decomposition. Direct cross-file relationships accompany the relevant
  diff units when they fit. A partially answered Jev batch retries only
  its unanswered questions (#322, #323).
- Cited design ADRs go directly to conformance checking. Unanswered
  questions produce explicit provider errors, and a regression covers
  cited rules beyond position 43 (#318).
- Finding IDs bind to the reviewed rule, target, and evidence. Rerun an
  old report to replace positional IDs such as `F1`. Changes to the ledger
  and generated ADR reports leave the decision scope intact, while new
  evidence requires a new finding-level override (#324).
- Compiled rules run before Jev calibration and are retained by lexical
  selection. Long diffs cannot be ruled irrelevant from a truncated excerpt.


## [0.24.1] - 2026-12-07

### Fixed

- `adr check` no longer reports unscored cells as uncertain (#318). The classifier call can succeed but leave a question unanswered: no answer, an unknown option, or no confidence. That question is now a `malformed` error cell, so the run is inconclusive and names the provider error. Before, it was an uncertain cell with an empty probability, and a design check full of those stopped with NO_DISCRIMINATION.
- An ADR the design-stage relevance pre-filter judged unrelated is now listed with the reason `relevance pre-filter: judged unrelated to the work item`, not `no applies_to matched` (#318).

## [0.24.0] - 2026-12-07

0.24.0 includes everything planned for 0.23.0, which was never released on its own,
together with the ADR check redesign in ADR 0019.

### Added

- ADR check calibration (ADR 0019). A rule can carry `examples` (`conforms`
  and `contradicts`). Before any subject is judged, the judge sees both
  examples. A rule whose examples it cannot tell apart is reported under "Not
  checkable as written" and is not judged. It never blocks and never makes the
  run inconclusive, while every other rule still gets a verdict. `adr lint`
  warns about accepted rules without examples (`ADR_RULE_NO_EXAMPLES`), and
  `adr scope --draft` writes example stubs.
- Compiled rule checks (ADR 0019). A rule can carry deterministic `checks`
  that run with no model call:
  - `forbid_import`
  - `require_import`
  - `forbid_pattern`
  - `require_pattern`
  - `name_pattern`

  Each check can be limited with `paths` globs. A violation is a certain
  `contradicts` finding with its lines. With `complete: true`, passing checks
  conform without a judge call.
- Relevance before conformance (ADR 0019). Each remaining rule/file pair first
  gets a cheap relevance question, so `uncertain` means an ambiguous case, not
  an unrelated file. Above `adr.reverseThreshold` pairs (default 400),
  selection runs per change instead ("which of these decisions does this
  change touch?"), so a large PR is judged on tens of pairs instead of
  thousands. The new config keys are `adr.calibrate`, `adr.compiled`,
  `adr.pairSelection` (`auto|relevance|reverse|off`) and
  `adr.reverseThreshold`. The report adds `calibration`, `compiled` and
  `pairSelection`.
- Layered project config (#311). `delivery.local.json` is a personal,
  gitignored overlay merged key by key over the committed
  `delivery.config.json`. Every config reader honours it. `junior doctor`
  shows which file supplied each value. A fresh `junior init` writes only
  `delivery.local.json`, so the checkout stays clean for worktree handoffs.
- `junior adr decide --revoke <id> --by <who> --reason <text>` appends a
  revocation of a recorded decision (#312).
- `junior tools call --hop <file>` and `JUNIOR_HOP` select the hop a companion
  tool reads. Recovery hops are ignored (#305).
- Concurrent `isolation: none` handoffs with disjoint owned files run
  together:
  - the lock covers the owned files;
  - an overlap refuses and names the file and its holder;
  - a dead holder's lock is reclaimed;
  - a refused start leaves no lock or partial run directory (#306).
- The ADR gate reports why each ADR was skipped (`skippedReasons`), and notes
  non-accepted ADRs whose scope matches (#313). Each finding carries its
  check `subject`, line `evidence` and a fixed `rationale` (#310).
- `applies_to.symbols` scopes an ADR to named symbols, and C# files are split
  into symbol units (#310).

### Changed

- The ADR rule is the full Decision text of a MADR or Nygard ADR, kept as one
  rule `D` and capped at 4,000 characters at a sentence boundary. It is no
  longer the first sentence (#310).
- Files whose head carries a generator marker are excluded from every ADR
  check (#310).
- The NO_DISCRIMINATION ratio counts only applicable cells. `not_applicable`
  cells no longer dilute it (#310).
- A generic blocking assumption from the Jev preflight is advisory under
  `enforce`. Only an assumption that names a contract element (at confidence
  0.6 or higher) blocks, and the block quotes that element (#307).
- `adr-cli.ts` is split by subcommand, and functions over the StructureOS limits are shortened.

### Migration

- Non-standing ADR decisions now clear only findings of the same stage, a
  covered verdict (an `uncertain` override does not clear `contradicts`) and
  the same check subject or deliverable (#312). A decision recorded before
  0.24.0 with neither subject nor deliverable no longer clears findings.
  Re-record it with `junior adr decide`, or make it standing.
- Personal keys (`provider`, `model`, `pi`, `jev`, `machine`) belong in
  `delivery.local.json`. Existing `delivery.config.json` files keep working
  unchanged.

### Provider transport (#308)

#### Added

- Provider capabilities are first-class (#308). Each Jev gateway (`typesafe`,
  `openrouter`) declares its input-token limit, request budget (75% at 3
  characters per token), concurrency, pacing, timeout, retry policy, price and
  error taxonomy (`too_large`, `rate_limited`, `auth`, `transient`) in one
  place in `gateway.ts`. A project can tighten them with `jev.limits` in
  `delivery.config.json` (an unknown field is rejected). `junior doctor`
  reports the active provider's limits under `gateways.jev.limits`, and
  `junior config routing` prints a one-line summary. ADR check, handoff
  readiness, `matrix analyze` and `plan --jev` all go through the same
  transport, so switching provider keeps them working.
- Requests are budgeted by type. A classifier request is a `BudgetedRequest`
  that only `budgetRequest` builds, after measuring it against the provider's
  budget; the transport asserts the budget again before the network call, and
  a project classifier throws `BudgetViolation` for an oversized request
  instead of sending it.
- Retries and pacing. Rate limits (HTTP 429, TypeSafe `api_usage_error`) and
  transient errors (408/425/5xx, network errors, timeouts) are retried with
  bounded exponential backoff and jitter, honouring `Retry-After` up to a cap.
  Requests run at most `maxConcurrency` in flight and `minIntervalMs` apart, and
  a rate limit pauses every request of that provider.
- ADR subjects are decomposed by a granularity ladder instead of trimmed:
  change set, then file, then changed symbol (method, class or function, found
  by a brace/indent/heading heuristic), then hunk, then line fragment. The
  largest unit that fits the budget is judged whole with its changed lines
  marked. A file takes the worst verdict of its units (contradicts > error >
  uncertain), conforms only when every unit conforms or is not applicable, and
  its finding cites `file:start-end (symbol)`. The result reports `units`
  (counts per level and decomposed pairs).
- A judgement cache. `.delivery/adr-check/judgements.json` keeps each answered
  question keyed by a hash of provider, model, rule and unit text, so unchanged
  units are not judged again. `--no-cache` judges everything.
- A language pre-filter. A rule whose ADR names only one language family
  (TypeScript/React, .NET/C#, Python, Go, Rust, JVM), by text or `applies_to`
  extension, is not judged against a file of another known family. Ambiguous
  pairs are judged; the result reports `prefiltered.language`.
- A plan estimate. Before judging, a large or decomposed check prints the call
  count, input tokens, cost and ETA at the provider's pacing, replacing the
  advice to narrow the check.

#### Fixed

- A failed Jev call is never a verdict (#308). `matrix analyze` records a cell
  whose call failed after retries as an `error` cell with the provider message
  and kind (it is not unknown, not reviewed and not cached), and exits 2
  naming the error counts. `junior adr check` counts `error` separately from
  `uncertain`, leaves error cells out of the NO_DISCRIMINATION ratio, and ends
  INCONCLUSIVE (exit 2) with `PROVIDER_ERROR: N of M cells have no verdict ...`
  naming the provider, model, counts per kind and the first message. Refused
  credentials still stop the check with `ClassifierUnavailableError` (exit 1).
- ADR and matrix batches fit the model's input limit. The classifier state
  carries only the current batch's items and criteria. Batches are sized by
  measured characters against the provider budget; a batch the gateway still
  refuses as too large is split and retried, and a single cell too large to
  send becomes a `too_large` error cell instead of being dropped. (#291, #308)
- The `trimmed` excerpt marker and the 60,000-character diff cap are gone: a
  large diff is decomposed instead, so no hunk is dropped.

## [0.22.0] - 2026-11-29

### Added

- Repository-scoped (per-project) approvals. One human grant now covers a git
  repository and every one of its worktrees, including Junior's own isolation
  worktrees, instead of one grant per worktree directory.
  `junior auth consent grant <provider> --scope repo` records external-context
  consent in `<git common dir>/junior/external-context-consent.json`, and
  `junior model approve <key> --scope repo` records a model approval in
  `<git common dir>/junior/model-approvals.json`. Git never commits, pushes or
  clones that directory, so a separate clone or fork inherits nothing. Each
  record's token binds the realpath of the common directory and is checked on
  every read, so a copied (`cp -r`) or moved repository fails closed with
  `consent recorded for a different repository path; grant again`. The common
  directory is resolved from the filesystem only (never `git`, never
  `GIT_DIR`/`GIT_COMMON_DIR`). Both repository grants require a human at a
  terminal with the typed-back code (`E_HUMAN_APPROVAL_REQUIRED` in an agent
  shell without one, nothing recorded on refusal), and the prompt names the
  repository it covers. A project record still wins over a repository record;
  per-directory grants and project-only behaviour are unchanged. The ADR 0017
  R6 widening check runs against each worktree's own policy, so a branch that
  widens `models.dataPolicy` loses the repository grant only in that worktree.
  `junior auth consent remove --scope project|repo|all` removes at either or
  both scopes and reports `stillGranted` when the other scope still applies;
  `junior auth consent status` shows both scopes and its per-provider output
  adds `sources`. Consent `source` and `modelRouting.approval.source` gain
  `repo` (precedence run > plan > project > repo), `junior model status` adds
  `repoApproved` and `repoApprovalPath`, and consent and model approval
  requests add a `repo` command.
- The Pi guard blocks worker `write`/`edit` anywhere in a repository approval
  store and bash that names `model-approvals.json`, a `.git/junior` path or the
  absolute store directory, from the main checkout or any linked worktree.
  Store paths are compared after resolving symlinks, and worker `write`/`edit`
  of any `.git` entry (a planted `sub/.git`, a rewritten worktree `.git` file,
  `.git/config`) is blocked.
- Repository grants use a strict human check: they refuse an agent marker even
  on a terminal (so a pseudo-terminal that echoes the code back is refused),
  refuse when an ancestor process is an agent (Linux `/proc`: agent markers or
  the `claude`, `codex`, `pi`, `cursor-agent` executables), and refuse a shell
  with no terminal even without agent markers. Project-scoped grants keep the
  0.21.0 check.
- A `.git` file is trusted only when git's back-pointers agree: a linked
  worktree's admin dir must be under `<common>/worktrees/` with a `gitdir` file
  naming this checkout, and a submodule's `core.worktree` must name this
  checkout. A planted, rewritten or symlinked `.git` entry resolves to no
  repository, so it cannot borrow another repository's grant.
  Claude Code deny rules add `Edit(./.git/junior/**)`,
  `Edit(//**/junior/external-context-consent.json)` and
  `Edit(//**/junior/model-approvals.json)`; `junior doctor` reports existing
  deny lists as outdated until `junior setup --yes` runs again.

- `junior config routing` shows coding and Jev call destinations separately,
  explains the tradeoffs between provider control and one-key convenience, and
  recommends a configuration for `--priority provider-control|one-key`.
  `--jev-provider typesafe|openrouter|auto` updates only the project's Jev route;
  `--dry-run` previews it and `--json` exposes the same information to tools.
  Doctor includes a separate call-routing summary. Account-wide OpenRouter
  settings are reported as unverified and are never changed automatically.

### Fixed

- Every Jev entry point honors `jev.provider`, including ADR checks and scope,
  plan checks, matrix analysis, link QC and spec edge suggestions. A pinned
  direct Typesafe route fails if its key is missing and never falls back to
  OpenRouter. Both `TYPESAFE_JEV_API_KEY` and `TYPESAFE_API_KEY` are accepted and
  forwarded to companions. Invalid project configuration fails closed. (#300)
- Repository approval stores reject empty or incomplete `.git` directories
  rather than mistaking an ancestor directory for an approved repository.
  Project and repository stores remain protected from worker writes. (#289)
- Large ADR checks report progress between classifier batches within a rule,
  extending the existing relevance filtering, compact results and rule-level
  decisions. (#291)
- ADR decision handlers and shared CLI helpers are separate modules, removing
  the remaining oversized-file failure from the structural gate. (#295)

## [0.21.0] - 2026-11-23

### Added

- `junior adr decide --adr <ADR-id> [--rule <rule-id>]` records one decision for
  every finding of an ADR rule, or of every rule of the ADR without `--rule`,
  instead of picking one finding id out of thousands. It takes the same kinds
  as the per-finding form (`--override --reason`, `--revise`, `--amend`, where
  the amendment ADR is named with `--amendment` because `--adr` names the ADR
  being decided) and the same `--standing --expires <date|until-adr-change>`.
  The ledger stores it as one entry with `target` `*` (and `ruleId` `*` at ADR
  level), so it also covers targets a later check flags; the latest matching
  entry still wins. It prints how many findings of the last check it covers,
  refuses an unknown ADR or rule, and refuses when nothing matches unless the
  decision is standing. The per-finding form is unchanged (#291).

### Fixed

- `junior adr check` holds up on large change sets. It prints its plan size
  and then progress lines with an ETA on stderr (`ADR 12/64 (ADR-0012), cells
  5400/30604 (17%), ~14m 2s left`), so a long run no longer looks hung; stdout
  and `--json` are unchanged. Generated, vendored, build-output and lock files
  (`**/generated/**`, `*.Generated.cs`, `Generated.cs`, `vendor/`,
  `node_modules/`, `dist/`, `package-lock.json` and other lock files) are
  skipped by default; `adr.exclude` adds globs, `adr.excludeDefaults: false`
  drops the defaults and `--no-exclude` judges everything for one run. Above
  `adr.prefilterCells` (default 500) planned per-file cells, a path-scoped
  ADR/file pair is judged only when the file shares a word with the ADR
  (`--no-prefilter` turns this off), and a plan of 2,000 cells or more says to
  narrow it with `junior adr scope --adr <ADR-id>`. A `NO_DISCRIMINATION` run
  writes a compact `.delivery/adr-check/latest.json` with a summary, the
  scored findings in full and the unscored ones slimmed to the fields
  `junior adr decide` needs (no rule text or ledger lookups), all under their
  original ids (#291).

- An agent can no longer fake a human budget or consent approval by writing the
  approval file directly. The Pi worker guard blocks a `write` or `edit` of
  `.junior/budget-approvals.json` or `.delivery/external-context-consent.json`
  (in the execution checkout or the source root) and any worker bash command
  that names either file, and `junior setup --yes` adds matching Claude Code
  `Edit(...)` deny rules. Reading the files stays allowed. Existing projects
  show the deny rules as outdated in `junior doctor` until `junior setup` runs
  (#289).

## [0.20.0] - 2026-11-21

### Added

- Machine-wide admission control across concurrent Junior runs. A worker or a
  check takes a slot from a semaphore shared by every Junior process on the
  machine (`~/.junior/admission`, or `$JUNIOR_STATE_DIR`) before it starts, and
  nothing starts while available memory is below `machine.minAvailableMb`
  (default 2,048) or swap-out is above `machine.maxSwapOutPerSec` (default
  500 pages/s). `machine.pools` (for example `{"dotnet": {"match": ["dotnet"],
  "limit": 2}}`) caps checks whose command matches. Configure `machine` in
  `delivery.config.json` or on a contract; `JUNIOR_ADMISSION=off` or
  `machine.enabled: false` turns it off. A waiting run shows phase `admission`
  and the reason in `junior status --live`, its receipt lists the waits, and a
  run not admitted within `machine.admissionTimeoutMs` (default 30 minutes,
  bounded by the run deadline) ends `admission_timeout` (#277). The swap-out rate
  reuses a reading from the last 1–60 seconds, so only the first admission in
  a while waits one second to sample it.
- `isolationSetup.warmFrom` copies build caches (`**/obj/` by default, more by
  glob) from a pre-built tree into each new worktree before checks, with
  reflink where the filesystem supports it. It never symlinks, never writes
  through a symlink into the source tree, and never fails the run: a missing
  source or a deadline leaves the run cold or partly warm with a reason.
  Copied caches are not change evidence. Receipts report `warmStart` (#278).
- Each check result carries its phase (`build`, `test` or `other`), its
  duration and a governed evidence identity: the working-tree hash of the
  touched projects, the command and its test filter, the lockfile hash and the
  toolchain. Receipts report `timing` (build vs test time, warm or cold)
  (#278, #280).
- `junior land <result.json|id>... --into <dir> [--compile <argv> --]` applies
  reviewed lanes to an integration checkout, recomputes each lane check's
  identity on the final tree and reports it `reused` or `stale` with the
  fields that changed, then runs one compile check for the batch
  (`land.compile`, bounded by `land.compileTimeoutMs`, default 10 minutes).
  It writes `land-report.json` and exits 1 unless every lane applied and the
  compile passed (#280).
- `junior status` with no file lists `ready_for_review` runs older than
  `reviewQueue.agingMinutes` (default 30) with the command to apply each, and
  runs the optional `reviewQueue.notify` hook once per aged run (#280).
- `junior doctor` shows admission slots, pools and memory/swap pressure, and
  warns when recent worktree runs built cold for a minute or more with no
  `warmFrom` set (#277, #278).

- `junior adr check --stage implementation --whole-change` judges each ADR
  once over the whole change: the unified diff plus a `Relationships` section
  listing cross-tool imports, cross-tool spec `$ref`s and modules imported by
  two or more tools (#276).
- Default command guards, on even without a `commandPolicy`: a test check with
  `--no-build` after a failed build, or with no build in the run, is refused
  (`noBuild: refuse`, or `stale` to run it with `E_STALE_EVIDENCE`), and git
  hook bypasses (`--no-verify`, `core.hooksPath` overrides, `HUSKY=0` and
  similar) are refused in checks and in the worker's bash. Configure with
  `commandPolicy.guards` (#281).
- Typed policy events: every guard decision is recorded as a `PolicyEvent` on
  `result.policyEvents`, and the compact receipt carries `policyEvents` counts
  (#281).
- A contract budget above the workflow default, or above the parent run's on a
  resume, stops at `needs_budget_approval` until a human runs
  `junior auth budget approve <id> --tokens <n>`. That command and
  `junior auth consent grant` refuse with `E_HUMAN_APPROVAL_REQUIRED` in an
  agent shell without a terminal, and on a terminal ask for a six-character
  code typed back (#281).
- `junior validate`, handoff preflight and `junior plan check` report
  `CHECK_UNFILTERED` (a whole test project or suite with no filter while the
  contract names a few test files, with the filtered command) and
  `CONTRACT_OVER_BUDGET` (estimated changed lines times tokens per line from
  past receipts exceed the budget, with a code/test split). Both are warnings,
  and errors that refuse the contract under `jev.mode: enforce` (#279).
- A run stopped by `output_truncated` or `budget_exceeded` carries
  `result.continuation`: the changed and remaining owned files, a code/test
  split and a ready contract skeleton with `resumeFrom` set. A budget stop now
  ends with status `budget_exceeded` instead of `output_truncated` (#279).

### Changed

- `junior status` takes an optional result file.
- `npm test` runs with `JUNIOR_ADMISSION=off` (from `test.env`); the admission
  tests set their own state directory and `/proc`.

### Fixed

- The ADR gate always judges the ADRs a change or design is about. An ADR is
  judged when the design input cites its id (`ADR-0007`, `ADR 7`, `0007` or its
  file name), when its `applies_to` covers a changed path, or, for a design with
  no files, when its title shares the design's topic. The relevance filter and
  scope can no longer drop it, and the result lists each in `retrieved` with
  its reason. `**/` in `applies_to` now matches zero or more whole path
  segments, and `./` prefixes and backslashes are normalized (#276).
- A gate that answers `uncertain` for nearly every row reports
  `NO_DISCRIMINATION` instead of passing: when at least
  `adr.minDiscriminationCells` (default 10) were checked, at least
  `adr.maxUncertainRatio` (default 0.9) of them are uncertain and none
  contradicts, the result is inconclusive. `junior adr check` exits 2, and the
  lane `adr-gate.md` shows the counts (#276).

## [0.18.7] - 2026-11-17

### Fixed

- `junior init` with `JUNIOR_NO_INSTALL` writes the project's `.delivery/setup/hop.json` from the managed tools already installed, with no download. Before, it wrote no hop, so every `junior tools call` failed with `HOP_NOT_FOUND`. A recorded tool whose binary is gone is listed under `tools.hop.missing`. `junior doctor` now reports a project with usable tools but no hop as not ready (`tool:hop`), and `junior setup` repairs it with `junior init --install` (#271).

### Changed

- Managed tools are verified at their current releases: cpm 0.8.0, fmeca 0.2.2, crossmatrix 0.3.4, elicitation 0.1.3, scientific-process 0.3.1 and triz 0.4.1. None has a newer published version.

- Every module with timing logic reads the time and schedules timers through
  an injectable clock (`clock.ts`: `Clock`, `systemClock`, `createManualClock`).
  Each one takes an optional `clock` (for a run, `deps.clock`) that defaults
  to the system clock, so behaviour is unchanged. The existing `now` hooks keep
  working and still take precedence. A guard test keeps `Date.now()`,
  `new Date()`, `performance.now()` and the global timers out of every other
  production module (#265).
- Timing tests are deterministic. They advance a manual clock and assert one
  millisecond before and at each bound, so they no longer sleep or race real
  deadlines. Tests that drive a real child process wait on its events. This
  removes the load-dependent failures in `worker-checks` and `worker-runtime`
  and shortens the kill-escalation, deadline and retry tests from seconds to
  milliseconds (#265).
- The build uses TypeScript 7.0.2, the native compiler, in place of 5.9.3.
  `scripts/build.mjs` now runs the native `tsc` once over every production
  module (transpile only, `--noCheck`), because TypeScript 7 no longer ships
  the `transpileModule` API. The emitted `dist/` is byte-for-byte the same.
  The `build` script no longer re-transpiles five modules after the main
  build, and `scripts/build.mjs` no longer exports `transpile` (#264).

## [0.18.6] - 2026-11-17

### Changed

- Junior verifies elicitation 0.1.3: its recorded fixtures are byte-identical to
  0.1.2, so `junior doctor` reports the shape as verified. Elicitation 0.1.3
  lists every missing `append` field in one error and documents complete
  payloads and the `qualify` scope (#250).
- Junior verifies cpm-planner 0.8.0, the current release (it verified up to
  0.4.3, so `junior doctor` reported the installed 0.8.0 as unverified). The 0.8.0
  responses only add fields: a `durable_state` block on every call and
  `schedule` on baselines. Every reader accepts them unchanged.
- Every managed tool Junior verifies is now at its current published version:
  cpm 0.8.0, fmeca 0.2.2, elicitation 0.1.3 and scientific-process 0.3.1. Pi is
  1.5.2.
- `scripts/capture-companion-fixtures.mjs` replaces the capture's temp project
  directory with `<project>`, so the `durable_state.location` paths cpm reports
  stay identical from run to run.

- Code and other non-report workflows run with an enforced default budget of
  16,000,000 total tokens (cache reads count). Before, they were unbounded
  unless the contract set `budget`, so a runaway lane could spend 18M–22M
  tokens. A contract `budget` overrides the default field by field; ADR 0015 R5
  is amended (#251).

### Fixed

- A remote Pi run whose transport returns an artifact manifest without a
  source commit is now stamped with the requested commit. Before, that run
  threw `ReferenceError: manifestRoot is not defined`, because the restamp path
  called a helper that was never imported (#261).

### Documentation

- The Junior skill documents the optional `<hop.json>` first argument to
  `junior tools call`, used when a checkout has no
  `.delivery/setup/hop.json` (`HOP_NOT_FOUND`) or has several nested hops, and
  points to each companion skill for its `append` payloads (#250).

## [0.18.5] - 2026-11-16

### Fixed

- A provider HTTP 402 (out of credit or over the key limit) is now classified as
  `workerFailure.category: provider_credit_exhausted`: it is not retryable, and
  its summary names the remedy. Before, it ended as a generic `receipt_failed`
  ("Pi assistant message did not complete cleanly"), because Pi exits 0 after
  the errored assistant message (#251).
- `junior adr <command> --help` (or `-h`) prints that command's usage and exits
  0 without running it. Before, `adr new --help` wrote an ADR titled `--help`
  (#252).
- `junior adr check --stage implementation` with no `--base` diffs against the
  remote's default branch (`origin/HEAD`), falling back to `origin/main` and
  then `origin/master`. Before, it was hard-coded to `origin/main`, which failed
  on dev-only repositories. When none of the three exists, the error names
  `--base <ref>` (#249).

## [0.18.4] - 2026-11-15

### Fixed

- ADR folders that mix Junior-format records (YAML front matter with an `id`)
  and Nygard/MADR records load every record instead of failing on the first
  file without front matter (#245). `adr check`, `adr lint`, `adr init`,
  `adr scope`, `adr sync` and ticket checks now parse each record by its own
  format, `defaultGate` sees accepted decisions in either format, and a parse
  error names the record path. `adr lint` also resolves its configuration the
  same way `adr check` does, so an `ADR-NNN-slug.md` collection is read through
  the detected file pattern without an `adr` config block.

## [0.18.3] - 2026-11-15

### Fixed

- `junior adr scope` proposals are stable from run to run (#235). Each candidate
  path is judged `--samples <k>` times (an odd number from 1 to 7, default 3),
  and `applies_to` keeps only paths with a majority of confident yes votes.
  Paths with at least one yes but no majority are reported as uncertain instead
  of silently appearing and disappearing: `--json` includes `uncertain` and
  per-path `votes`, the review line appends `uncertain: <n>`, and proposal files
  list marginal paths as YAML comments after `applies_to`. An ADR with only
  uncertain paths is skipped with `only uncertain paths (<n>)`. `--samples 1`
  preserves the previous single-run behavior.
- `junior adr scope` now judges candidate paths hierarchically and caches each
  sample answer (#235). All depth-1 candidates are judged first; a deeper
  candidate is judged only when no level-n parent reached a majority, so a kept
  parent covers its children instead of the coverage flipping shape between
  runs. Answers are stored per ADR text hash, candidate, criterion, sample and
  model in `.delivery/adr-scope-cache.json` (sorted keys, atomic temp-file
  rename), and a rerun reuses them instead of re-sampling. An edited ADR is
  re-judged; `--fresh` ignores the cache for one run while keeping other
  entries. Text and `--json` output report the run's `judged` and `cached`
  counts.

## [0.18.2] - 2026-11-15

### Fixed

- Implementation-stage ADR checks now judge the change instead of the first 6,000
  characters of each changed file. Each path is sent as a unified diff (with 15
  lines of context) against the merge base, or against `HEAD` in a handoff
  worktree; Jev is told to judge only added or changed lines. Untracked new files
  are sent whole with a `new file <path>` label, and oversized diffs keep whole
  hunks up to the limit with a `[truncated: <n> more hunks]` marker. When git is
  unavailable, or a result worktree no longer exists, the check falls back to the
  file head as before. `junior adr check --stage implementation` now accepts
  `--base` and `--result` for this lookup.
- Foreign MADR/Nygard ADRs parse real-world headings and dates: a `## Decision`
  heading with a trailing annotation still yields rule `D`, `**Date:**` emphasis
  is stripped from dates, and a missing Date line falls back to the first ISO
  date in the status line or Status section.

## [0.18.1] - 2026-11-15

### Fixed

- `junior adr scope` writes every proposal front-matter string as a YAML
  double-quoted scalar, so standard YAML parsers can read the proposal. Junior's
  front-matter parser now unescapes quoted values, so titles and rule text
  survive the write/read round trip exactly.

## [0.18.0] - 2026-11-15

### Added

- **Configurable ADR file names (#229).** `adr.filePattern` in
  `delivery.config.json` selects ADR records and takes the id from its `number`
  named group, so collections named `ADR-001-title.md` work with `junior adr`.
  Every loader and scanner uses the pattern, `junior adr init` proposes the
  pattern and the folder's real case, and `adr lint`/`adr check` report a
  `discovery` object (with `adr check` exiting 2) when Markdown files match no
  records instead of checking nothing.
- **ADR scope proposals (ADR 0018 R9, #229).** `junior adr scope [--adr <ADR-id>]...
  [--max-candidates <n>] [--json]` drafts `applies_to` for accepted MADR/Nygard
  ADRs without Junior front matter. Junior lists candidate path globs from
  tracked directories and asks Jev a yes/no judgment for each; confident yeses
  become `applies_to`, and the ADR's own Decision text stays as rule `D`.
  Proposals are written under `.delivery/adr-proposals/` for review. The
  original ADR is never edited or committed.
- **Foreign ADR lint (#229).** `junior adr lint` loads MADR/Nygard records through
  the configured `adr.dir` and `adr.filePattern`, so `ADR-001-title.md`
  collections lint without Junior front-matter errors while still reporting
  duplicate ids and missing Decision rules.
- **Inconclusive ADR checks.** An implementation check that judged nothing while
  accepted ADRs were skipped now reports `inconclusive` and exits 2 instead of
  looking clean; the message points to `junior adr scope`. A blocking
  contradiction still exits 3, and an inconclusive worker gate does not block an
  unattended run.

## [0.17.0] - 2026-11-14

### Added

- **ADR compliance (#220, ADR 0018).** `junior adr init|check|decide|check-tickets`.
  - Designs, tickets and code are checked against each accepted ADR rule with
    Jev on the commodity model, at the design, ticket and implementation stages.
  - Under `adr.gate: "enforce"`, a likely contradiction blocks until a human
    records a decision: `junior adr decide F1 --override --reason …`,
    `--amend --adr ADR-NNNN` or `--revise`.
  - Decisions are appended to a committed ledger, `.junior/adr-decisions.jsonl`.
    Standing exceptions expire by date or when the ADR changes.
  - Low-confidence findings are advisory unless `adr.flagUncertain` is true.
  - Work without files (designs, tickets) goes through a relevance pass first,
    so unrelated ADRs are skipped.
  - The gate also runs inside Junior: prepare briefs are gated per option, a
    code handoff's changed files are gated before review, and the run ends at
    `needs_adr_decision` (`needs_operator` when unattended).
  - The gate runs advisory until confirmed with `junior adr init --yes`, so
    upgrading never starts blocking work unannounced.
  - MADR and Nygard ADRs are checked against their Decision text. Junior can
    draft front matter for them as a proposal only.
- **Ticket checks (#221).** GitHub (through `gh`) and Jira Cloud (credentials
  from `JIRA_EMAIL`/`JIRA_API_TOKEN`) adapters, and `junior adr check-tickets`.
  - A contract with a `ticket` field is checked before any worker starts.
  - Ticket text is treated as untrusted data, and `tickets.redact` patterns are
    applied before it is sent.
  - Results are cached per ticket revision, gate mode and ledger.
  - Write-back happens only with `--post`.
- **Agent instruction blocks (#223).** `junior init` and `junior update` keep one
  managed `<junior>` block in `CLAUDE.md` (Claude Code) and `AGENTS.md` (Codex,
  Cursor) that routes agents through the ADR checkpoints.
  - Every byte outside the block is preserved, and a rerun is byte-identical.
  - `update` never creates a file.
  - Duplicated or unbalanced tags are reported and not written.
  - `--no-agent-instructions` skips the step.
- **Data-destination policy (#218, ADR 0017).** `models.dataPolicy` sets
  `dataCollection`, `zdr`, provider `only`/`ignore`, `regions` and
  `allowFallbacks` (off by default under a policy). Junior sends it on every
  OpenRouter path (Pi worker and Jev).
  - A region list is resolved to an explicit provider list.
  - A policy no provider can satisfy stops with `data_policy_unsatisfied` before
    any model call.
  - Served providers are verified after the run (`data_policy_violated`), or the
    run is marked unverified, never silently passed.
  - Consent records the posture, and widening the policy asks for consent again.
  - `junior doctor` warns when no policy is set, and `doctor --online` shows the
    candidate providers and what the policy keeps.
  - The TypeSafe direct Jev path is refused under a policy unless listed in
    `allowUncovered`.
  - See `docs/data-destination.md`.

### Fixed

- The compact receipt now carries notes the run recorded itself, such as
  data-policy verification and ADR-gate notes. Before, such a limitation could
  read as a clean pass.
- `junior doctor` warns when the ADR gate is unconfirmed, when a `<junior>`
  block is outdated or in conflict, and when no data policy is set.

## [0.16.1] - 2026-11-14

### Fixed

- The Claude Code `.crossmatrix/` deny rules Junior writes are now all valid.
  Three of the six 0.16.0 rules drew startup warnings and did nothing:
  `Write(./.crossmatrix/**)` (Claude Code checks writes against `Edit` rules)
  and `Bash(grep * .crossmatrix:*)` / `Bash(jq * .crossmatrix:*)` (the middle
  `*` of a `:*` prefix rule is literal). A fourth, `Bash(cat .crossmatrix:*)`,
  is a word-prefix rule that never matched `cat .crossmatrix/<file>`. The rules
  are now `Read(./.crossmatrix/**)`, `Edit(./.crossmatrix/**)`,
  `Bash(cat .crossmatrix*)`, `Bash(grep * .crossmatrix*)` and
  `Bash(jq * .crossmatrix*)`. In Claude Code 2.1.325 the `Read` rule already
  covered paths inside Bash commands, so store reads were blocked, but the
  dead rules were noise and relied on that (#214).
- Upgrading migrates the rules: `junior init` removes the spellings Junior
  wrote earlier, adds the current ones and never touches rules you wrote; a
  second run changes nothing. `junior doctor` reports the lockdown as current,
  outdated (retired spellings, run `junior init`) or missing, and a hand-fixed
  settings file now passes (#217).
- A contract with both a top-level runtime field (for example `deadlineMs`)
  and an `execution` object no longer drops the top-level value: top-level
  fields are read first and `execution` overrides per key. `junior validate`
  warns when both set the same field differently, and the compact receipt's
  `runtime` shows the resolved `deadlineMs` and `checkTimeoutMs` (#219).

### Added

- `harness-rule-grammar.ts` and its test lint every Claude Code permission
  rule Junior writes against the rule grammar and check, row by row, which
  commands and paths the rules block (#215).
- `scripts/claude-smoke.mjs` and the model-free `Claude smoke` workflow: CI
  runs the grammar test and an offline self-test of the smoke verdict. The
  real Claude Code run (`--live`) reads rule warnings from Claude Code's debug
  log and is never run in CI (#216).

## [0.16.0] - 2026-11-11

### Fixed

- `junior update` installs binary tools again. Extracting the binary from its
  release archive (`tar -xOf`) went through `runSync`, which decoded the capture
  as UTF-8; invalid byte sequences became U+FFFD, so the binary came out garbled
  and larger than the original (`Exec format error`). `runSync` now returns the
  raw bytes as `stdoutBytes`, and extraction uses them, byte for byte (#210).
- A tool that exits or closes stdin during the MCP health probe is a failed
  probe (`SPAWN_ERROR`), not a crash. The asynchronous `EPIPE` on the child's
  stdin was an unhandled `'error'` event and aborted Node (#210).
- A crashed install no longer strands `installed.json.lock`. The install lock
  now records its holder's pid and hostname, like the HOP manifest lock, and a
  lock whose same-host holder is gone is reaped. Leftover `.tmp-<tool>-*`
  staging directories are removed at the start of the next install (#210).

## [0.15.1] - 2026-11-10

### Fixed

- A handoff whose contract names a `feature` or `plan.deliverable` no longer
  creates a Crossmatrix model in the source checkout. The read-only matrix
  context lookup opened the model, and opening a model the store did not hold
  created it (config, dimensions, state, audit), so every following worktree
  handoff refused the now-dirty checkout. The lookup now skips with a note when
  the store has no model.

## [0.15.0] - 2026-11-10

### Fixed

- Junior works inside a Codex `workspace-write` sandbox. There, `spawnSync`
  reports `EPERM` for every child even when it ran, and a Node child (Pi, npm,
  jevitate) loses all output written to a pipe. Synchronous children now go
  through `runSync`, which captures output through private temp files and
  ignores an `EPERM` that comes with an exit status. The streaming Pi worker and
  contract checks write to file descriptors that Junior tails. Worktree
  preflight, Pi capability probes, `doctor` and handoffs run in the sandbox, and
  isolation flags are applied there (#201, #203). The sandbox keeps `.git`
  read-only, so `isolation: "worktree"` cannot create its worktree there; the
  refusal now says so and points at `isolation: "none"` (#201).
- Pi credential-store failures are typed: an `EROFS`/`EACCES`/`EPERM` on
  `auth.json.lock`, or `Credential store read failed`, in Pi's stderr or in its
  event errors is `credential_lock`, naming the path and the remedy. A
  `PI_CODING_AGENT_DIR` starting with `~` is expanded the way Pi expands it, so
  the run-local credential copy is no longer empty (#203).
- `junior compact` restores the active plan when the planner database is
  readable but not writable. It reads a private snapshot of the database through
  a temporary Hop and never writes to the original (#200).
- `commandPolicy.manifest` accepts the devbox placement schema
  (`schemaVersion: 1`, `commands[]`). `local-control-plane` entries are refused
  through a remote wrapper, with the entry's `localCommand`. `remote-heavy`
  entries use the new `commandPolicy.remoteWrapper`. An unsupported version
  names the supported schemas (#202).
- A plan-leased handoff that stops before its run releases its own lease after
  handing the deliverable back to Ready. Before, the lease stayed held until its
  TTL, because cpm releases locks only on complete or failed.
- `doctor` reports a probe as blocked only when the spawn was refused with
  `EPERM` or Pi exited non-zero with `EPERM`, not when a sandbox adds a
  spurious `EPERM` to a successful probe.

### Changed

- Pi 1.5.2 is the tested Pi (was 1.4.0).
- `junior update` (and `init --install`) installs the tested Pi when the
  installed Pi is missing or older, leaves a newer Pi in place with a note, and
  reports `install.pi {from, to, action}`. It also raises an older
  `pi.testedVersion` in the project's `delivery.config.json` to the tested
  version (a newer pin is left alone) and reports `piPin`.
- Jevitate 0.30.0 is the managed companion version. In 0.30.0 a Journey or goal
  run that passes without a job done check exits `2` (inconclusive); add a
  `done` check to the job or set `"doneCheckPolicy": "advisory"` in
  `.jevitate/project.json`.

### Verified

- #168 (plan-leased handoff invalidating itself), #169 (`resumeFrom` after a
  completed delivery) and #183 (0.13.2 package missing `dist/isolation.js`) are
  fixed in the published 0.14.0. A new package test checks that every relative
  import in the packed `dist/` resolves (#183).

## [0.14.0] - 2026-10-31

### Changed

- `junior matrix` flags are overrides: `--hop`, `--model`, `--source`, `--plan`,
  `--result` and `--feature` default from the project (active/sole Hop, the
  Crossmatrix store or project name, detected sources, the sole unfinished plan,
  the newest run and its plan deliverable), pinnable in a `matrix` block of
  `delivery.config.json`. A bare deliverable id is accepted as a feature (#188).

### Added

- `junior matrix refresh`: sync, bootstrap, confirm high-confidence proposals,
  autolink and a stale summary in one idempotent pass; `junior apply` links the
  applied files to the run's feature (`--no-link` to skip) (#189).
- `junior matrix features <path>`: reverse lookup of the jobs, journeys, outcomes
  and deliverables a file or directory serves; a contract naming `feature` or
  `plan.deliverable` gets that feature's code-map files as context, recorded as
  `matrixContext` (`matrixContextMax` caps it) (#190).
- Git-anchored staleness: links record the commit and blob they were confirmed
  against; `matrix stale` reports changed, moved, deleted, entity-changed and
  unanchored links from git metadata alone, and `junior compact` shows the count
  (#191).
- An advisory `unwired` list on the result and compact receipt: newly exported
  symbols with no production reference (#186).
- The `.crossmatrix/` store is read only through `junior matrix` / the
  crossmatrix MCP: the Pi guard refuses worker reads and shell commands that
  touch it, `init`/`update` add Claude Code deny rules when a store exists, and
  `doctor` warns when they are missing (#194).

### Performance

- Each `junior matrix` command (`files`, `context`, `features`, `stale`,
  `refresh`) and handoff matrix context uses one crossmatrix server session
  instead of starting a server per call (#193).

### Fixed

- Concurrent plan-leased handoffs on one plan no longer fail with "HOP revision
  changed outside this handoff"; a dead same-host holder's `hop.json.lock` is
  reaped (#184).
- `junior update` refreshes existing user-scope Junior skills (a manifest-less
  copy is backed up first), matching `doctor` (#185).
- `update` authenticates GitHub API calls (`GH_TOKEN`, `GITHUB_TOKEN`, `gh auth
  token`) and reports a rate-limited tool as skipped; `maxToolOutputBytes` is
  documented as a cumulative per-run budget with a validator warning;
  `report-issue` lists junior once (#187).

## [0.13.2] - 2026-10-30

### Fixed

- `junior update` (and any install without an explicit install root) no longer
  fails with `ReferenceError: DEFAULT_INSTALL_ROOT is not defined`; the 0.13.1
  installer split dropped the import (#178).

## [0.13.1] - 2026-10-29

### Changed

- No source file is over 1,000 lines any more. `compute.ts`,
  `tools/tools.ts`, `installer.ts`, `runtime.ts`, `compute-hetzner.ts`,
  `setup.ts`, `compute-pi.ts` and `matrix.ts` are split into cohesive modules.
  Each original file stays as a facade that re-exports its previous API, so
  imports do not change, and `facade-exports.test.ts` pins every facade's
  exports (ADR 0016). No behaviour changes.
- `worker.test.ts`, `tools/tools.test.ts` and `dependencies.test.ts` are split
  into feature test files with shared helper modules; every test moved
  unchanged.
- `npm test` now also runs the compute, compute-hetzner, compute-pi, gateway
  and doctor-gateways tests.

## [0.13.0] - 2026-10-29

### Added

- `commandPolicy` makes repository command placement binding. The Pi bash
  guard, the contract check runner and `isolationSetup.commands` refuse an
  unmatched, opaque or unwrapped remote command with `E_COMMAND_PLACEMENT`
  before it runs. They see through `sh -c`, package scripts, `npx` and
  command chains. A refused check is never spawned and fails. Rules can come
  from a `command-placement.json` manifest (#164).
- Report workflows (`evaluate`, `qa`, `recon`, `investigate`) have an
  enforced default budget of 25 tool calls and 400,000 tokens, with cache reads
  counted. A contract `budget` overrides it field by field, and report
  workflows keep a partial report when stopped (#161).
- `junior compact --hop <hop.json>` selects one HOP when several nested HOPs
  exist, and the remediation text names it (#163).
- The compact receipt gives a typed line for `consent_required` (with the
  `junior auth consent grant` command), `check_timeout` (the check and its
  limit), `budget_exceeded`, `resume_session_unavailable` and Pi failures.
  Results carry `checkTimeoutMs`, and each check records its `timeoutMs`
  (#158, #162).

### Fixed

- Pi now runs with a run-local agent directory whose credentials are copied
  at mode 0600 and deleted when Pi exits, so a read-only source `auth.json`
  no longer fails a sandboxed run. The Jev classifier reads the key file
  without taking `auth.json.lock` (#155, #165, #167).
- Pi failures are classified (DNS, TLS, HTTP, fetch, credential lock, missing
  auth, missing session, no messages) into `workerFailure` with redacted
  detail, instead of an empty receipt. A transport failure with no assistant
  message is retried once (#153, #155, #167).
- `resumeFrom` imports the parent session into the new run's overlay. A
  missing or expired session stops code workflows with
  `resume_session_unavailable` before any paid call. Report workflows start a
  fresh session seeded with the prior report and record `resumeFallback`
  (#156, #160, #166).
- Plan-backed handoffs no longer send `expectedRevision`, no longer refuse
  their own HOP revision after `plan.ev`, and release the lease when the run
  never started or the plan call fails (#154, #157).
- `isolationSetup` errors name the expected fields, and the docs show the
  `links` `{from, to}` shape (#159).
- `auth consent` is listed in `--help` with its `grant`, `remove` and `status`
  forms (#158).

### Changed

- `worker.ts` is split into contract, receipt, workflow, resume, prompt, Pi,
  approval, gate, preflight, launch, checks and outcome modules. `worker.ts`
  is now a 145-line orchestrator that re-exports the previous API.

## [0.12.4] - 2026-10-27

### Fixed

- Clarification answers now have a documented, copy-pasteable JSON schema and
  malformed or unknown answers fail before artifacts or evidence are written
  (#147).
- CPM HOP startup now parses `state_mode` separately from the reported project
  database path, preventing a false database-path rejection (#148).

### Changed

- Junior's tested Pi runtime pin is 1.4.0. Existing Pi 1.4.0 installations
  are recognized without a version-mismatch warning.

## [0.12.3] - 2026-10-26

### Fixed

- Sandboxed Pi handoffs now keep credential locks and transient agent state in
  the ignored run artifact directory while linking, rather than copying, the
  configured credential file. This allows read-only home directories without
  weakening credential-at-rest handling (#129).

## [0.12.2] - 2026-10-26

### Fixed

- `junior doctor` now reports a degraded result, rather than a hard failure,
  when the Pi version probe exits with an `EPERM` error on stderr while the
  execution harness is otherwise ready (#126).

## [0.12.1] - 2026-10-25

### Added

- Bounded local and Hetzner remote-compute control, including authenticated
  Pi transport, safe pool provisioning/scaling, reconciliation, and worker
  runtime budget enforcement (#101, #102, #103, #117, #121-#128).
- Explicit disclosure and consent before source context can be sent to an
  external model provider; clarification remains available before consent is
  required for execution.

### Fixed

- Clarification now takes precedence over external-context consent so unclear
  contracts return actionable questions instead of prematurely blocking.

## [0.12.0] - 2026-10-23

### Added

- Acceptance entries in a contract may be objects `{id, text, when, checks,
  mitigates}` as well as strings (#81, ADR 0011): `id` matches
  `^[A-Za-z0-9:._/-]{1,128}$` and is unique within the contract; `checks` are
  0-based indexes into the contract's `checks` array; `mitigates` are
  `<session_id>/<mitigation_id>` links; an entry without an id is reported as
  `AC<n>`. `validate` rejects an invalid or duplicate id and a check index
  outside the array.
- `junior matrix plan-from-spec` / `spec-bridge` assign each drafted criterion
  the id `<requirement id>/ac<n>` (for example `req:c1/ac2`), assigned once when
  the draft plan is written; ids are never recomputed from position afterwards
  (#81, ADR 0011 R2).
- `result.json` criterion records carry `tier`
  (`check_passed|deterministic|judged|none`) and, when set, `mitigates`; a
  criterion is `check_passed` only when every check it names ran in this run and
  exited 0 (#81, ADR 0011 R4).
- `junior plan contracts` copies acceptance objects as they are, ids, `when`,
  `checks` and `mitigates` included, and `junior plan check` reports
  `DUPLICATE_ACCEPTANCE_ID` (warning) when one acceptance id appears twice
  (#81, ADR 0011).
- `junior fmeca propose-verified <result.json|run id>` prints one ready
  `set_mitigation_status` request per (criterion, mitigation) pair whose verdict
  is `met` at tier `check_passed`; it never calls fmeca and changes nothing
  (#81, ADR 0011 R5).
- Personas are a graph node kind: `jevitate-personas:<id>` seeds normalise to
  `persona:<id>` nodes, and the contract context built from a `matrix graph`
  slice collects persona members in `evidence.personas` (#81).

### Fixed

- Dimension-qualified seeds that already carry the member prefix (for example
  `jevitate-jobs:job:x`) now resolve to the prefixed member id instead of
  staying an unclassified member (#81).

## [0.11.1] - 2026-10-23

Junior's crossmatrix adapter now works against a real crossmatrix model
(ADR 0012). Crossmatrix itself is unchanged: every dimension, scale and
relation Junior uses is declared by Junior, and crossmatrix stays a standalone
tool.

### Fixed

- `junior matrix codemap init` no longer fails on a model without Jevitate
  dimensions: a default feature dimension the model lacks is skipped with a
  note; a missing dimension named with `--feature-dimension` is still an error
  (#108).
- `junior matrix sync --source state` writes only to relations it declares
  between dimensions the model has, so its writes land on a real model. Before,
  the first write failed with `unknown_member` and aborted the sync. Failure
  modes now link to the deliverables and files their `refs` name
  (`junior-fmeca-cpm`, `junior-fmeca-code`, relation type `undermines`), and a
  plan criterion's `mitigates` links its deliverable to the failure mode with
  the mitigation's status (`junior-cpm-fmeca`). A failed write is reported in
  `failures` (exit code 1) and the sync continues; a stale reference is a note
  (#109).
- `junior matrix autolink` finds a complete deliverable's run by evidence path,
  run id (`<id>/<stamp>`) or the latest `.delivery/<id>/<stamp>/result.json`,
  and lists each one it could not link in `skipped` instead of skipping
  silently (#110).

### Changed

- Deliverable status is a `status` attribute on the cpm roster (read from
  `plan.status` when syncing through the hop) instead of self-edge
  observations; fmeca members carry `criticality`, `residual_criticality`,
  `standing` and `disposition` instead of the always-empty severity, occurrence
  and detection numbers (#109).
- `--source state` no longer mirrors elicitation claims, scientific-process
  verdicts or jevitate results: no dimension holds those members, so each flag
  reports one "not mirrored" note (ADR 0012 R5). None of these writes had ever
  reached a real model.
- The crossmatrix test double has a strict mode (`FAKE_CROSSMATRIX_STATE`) that
  rejects unknown dimensions, scales, relations, members and relation types as
  the server does, and `matrix-live.test.ts` runs the setup against an
  installed `crossmatrix-mcp` (skipped when none is installed) (#111).

## [0.11.0] - 2026-10-23

### Added

- `junior note add|list|done|promote|dismiss` (#93): local session notes in
  `.delivery/notes.jsonl`, one append-only event per line (`add`, `done`,
  `promote`, `dismiss`). The file is locally excluded and never committed. A
  manager note stays open until done; a capture proposal stays pending until
  promoted or dismissed.
- `junior compact --capture` (#93): reads the PreCompact hook input from stdin,
  asks the pinned default commodity model (today DeepSeek V4.1 Flash, via
  OpenRouter) once for open decisions, questions, risks, hypotheses and todos,
  and writes them only as proposals. The budget is a 48000-character transcript
  tail, 1500 output tokens with model reasoning off, one request with a
  30-second timeout and at most 12 proposals. It always exits 0 and writes one
  record per attempt to `.delivery/capture/<timestamp>.json`; it never writes FMECA, plan or
  scientific-process state.
- Four new `junior compact` block sections (#93): Pending decisions
  (`needs_answers`, `needs_choice` and `needs_model_approval` runs with the file
  to read), Open notes, Open PRs (`gh` for this repo plus `compact.repos` from
  `delivery.config.json`, with a 3-second timeout and unavailable when `gh` is
  missing) and Capture proposals.
- `junior compact --cursor` (#93) prints `{additional_context}` for Cursor.

### Changed

- `junior setup --context-hooks` (#93) also installs a Claude Code `PreCompact`
  hook running `junior compact --capture`. With `--harness codex|cursor` it
  writes `.codex/hooks.json` or `.cursor/hooks.json` with `SessionStart` and
  `PreCompact` hooks, locally excluded when created (Codex needs the hooks
  trusted in `/hooks`), instead of printing instructions.
- Junior is tested with Pi 1.4.0 (was 1.0.4): every Pi option Junior passes is
  unchanged, a live DeepSeek handoff reports the same receipt fields, and Pi
  1.4.0 fixes sessions that broke after an output-limit cut-off, which
  continuation segments can hit. `junior init` installs 1.4.0 and `doctor`
  compares against it.
- Junior verifies cpm-planner 0.4.3, elicitation 0.1.2 and scientific-process
  0.3.1; their recorded responses are unchanged.

## [0.10.1] - 2026-10-23

### Changed

- `junior model list` and `junior model upgrade` plan from the online OpenRouter
  catalog by default, as `junior update` does, so both report the same newer
  same-lineage model. `--offline` uses Pi's local catalog; `--online` is still
  accepted. `model approve` and `model revoke` now reject unknown flags (#74).
- `junior plan contracts` and `junior plan check --jev` honour a deliverable's
  `metadata.repo` through `delivery.config.json` `plan.repos` (repo name to
  checkout): the contract's `cwd` is that checkout and the `<repo>:` prefix is
  stripped before the scope and registration-file rules, so a deliverable that
  owns `triz:README.md` is no longer told not to edit README.md. A repo missing
  from `plan.repos` keeps the plan's checkout. Contracts carry
  `metadata.junior.context` and `metadata.junior.constraints`, and plan-time
  scoring passes the resolved context to Jev, as the run-time gate does (#94).

### Fixed

- `junior compact` no longer lists finished work as in flight: a run whose
  deliverable is complete in any cpm plan line (archived or complete lines
  included) and synthetic `live-check-*` runs are left out (#92).
- The crossmatrix code roster never includes `.crossmatrix/` and skips
  `codemap.exclude` globs from `delivery.config.json` (default: `.changeset/`,
  lockfiles and snapshots); members dropped from the roster are deprecated by
  the server, not deleted (#90).
- FMECA: the f12 Pi-drift detection mitigation now says the isolation check
  reports after the run rather than aborting before spend (#91).
- `junior setup --context-hooks` records its settings backup
  (`.claude/settings.local.json.<stamp>.bak`) in `.git/info/exclude`, so the
  backup no longer makes the checkout dirty and blocks worktree handoffs (#95).
- A plan-leased handoff refused before any worker starts (for example, worktree
  isolation refused on a dirty checkout) keeps its lease and leaves the
  deliverable's status alone instead of marking it failed, so re-running the
  same contract picks it up again (#96).

## [0.10.0] - 2026-10-23

### Added

- Run isolation (#75): every non-mock run probes `pi --help` and passes the
  isolation flags Pi supports (`--no-extensions`, `--no-skills`,
  `--no-context-files`, `--no-prompt-templates`, `--no-approve`, `--no-mcp`)
  and `--tools read,bash,edit,write`. The contract can set `piContext`
  (`ambient`, `tools`, `skills`, `contextFiles`, `extensions`), and the result
  and compact handoff record `piIsolation` (`applied`, `missing`, `ambient`,
  `probed`, and `honored` from a post-run check of Pi's own system message).
  `junior doctor` names any missing isolation flag. Tested Pi is 1.0.4. All 114 recorded worker runs had received 18 unrelated ambient skills.
- Scope check (#76): the contract field `scope` takes `owned` and optional
  `incidental` entries, and `junior plan contracts` fills `scope.owned` from
  the plan. `delivery.config.json` `scope.incidental` overrides the default
  lockfile and snapshot globs. The result and handoff report `scope`
  (`checked`, `inScope`, `incidental`, `outOfScope`), and an out-of-scope path
  appears in the handoff's `unresolved` list as `out of scope: ...`. The run
  status does not change.
- Contract clarity before delegation (ADR 0009, #85): an explicit-workflow
  contract that Jev judges unclear (`contract_clear` below 0.6) stops at
  `needs_answers` before a worker starts. A `blocking_assumptions` clarify
  alone does not stop it: it fires on 94% of runs that came back clean.
  `junior handoff <task.json> --answers <file>` returns outcome `contract`
  with `clarified-contract.json`: the original workflow, every round's answers
  as constraints, and `clarifiedFrom`. `checkBack: "off"` opts out, and a
  contract already prepared or clarified never re-enters the gate. `junior
  plan check <plan> --jev` adds an opt-in, paid `quality` report from the same
  readiness check.
- Plan-check lessons (#79): `junior plan check` reports
  `REGISTRATION_OUTSIDE_SCOPE` when a deliverable owns a test file that
  `package.json` does not register. Plan contracts accept `owned_files` as
  paths or `{ path, mode }` entries and default to `modelProfile: general`, a
  25-minute deadline, a cargo `checkTimeoutMs` when a check runs cargo, and a
  constraint against editing unowned registration files.
- `junior compact [--json] [--max-chars N]` (#78) prints a session-start block
  rebuilt from live stores with no model call: the active plan, FMECA state,
  open scientific-process hypotheses and unresolved runs from the last 48
  hours. `junior setup --context-hooks [--scope local|project] [--remove]
  [--harness claude|codex|cursor]` installs a Claude Code SessionStart hook
  (`compact|resume`) or prints setup instructions for Codex and Cursor.
- `restore-context` in `routes.ts`: `junior compact`, then `junior setup
  --context-hooks`, for rebuilding a session after compaction or resume.

### Changed

- The build collects every production module, so a new module is included in
  the published package without a separate list.
- The Junior skill keeps the new route in its route table and explains the
  clarity gate, `junior compact` and how to derive sharper hypotheses from a
  refuted one.

### Fixed

- Worker runs no longer inherit ambient Pi skills, extensions, context files,
  prompt templates, project trust or MCP servers (#75).
- A plan-backed run now reports files changed outside its owned scope instead
  of leaving them implicit (#76).
- Explicit-workflow plan contracts no longer bypass the clarification gate
  when Jev judges the contract unclear (#85).
- Clarification questions quote at most 160 characters of their context
  instead of repeating the whole deliverable in every question.

## [0.9.0] - 2026-10-22

### Added

- Jev gateways (ADR 0006, #69): `gateway.ts` holds one table of gateways
  (`openrouter`, `typesafe`) with key order (environment variable, then Pi
  `auth.json`) and model ids. `jev.provider` (`auto`, `openrouter` or
  `typesafe`) in the contract or `delivery.config.json` chooses where Jev
  calls go; `auto` uses TypeSafe when `TYPESAFE_JEV_API_KEY` resolves and
  OpenRouter otherwise. An OpenRouter key alone is still a complete setup. A
  provider pinned without its key fails with `jev_provider_key_missing`
  instead of switching paid paths. Direct TypeSafe calls go to
  `api.typesafe.ai` with the System One wire format and `jev-latest`;
  TypeSafe's Data Processing Agreement is at
  https://typesafe.ai/legal/data-processing. The run record names the Jev
  gateway, and key values never appear in errors, receipts or doctor output.
- Companion tools spawned through `junior tools call` get
  `OPENROUTER_API_KEY` and, when configured, `TYPESAFE_JEV_API_KEY` from the
  same resolver; values in the hop env or the process env still win.
- `junior doctor` has a `gateways` section: each gateway's status and key
  source, the resolved Jev provider, and the `litellm` provider in Pi's
  `models.json` (defined, how its key is configured, model count). A
  `!command` key is reported, never run.
- LiteLLM (ADR 0007, #70): point Pi at a LiteLLM proxy with a `litellm`
  provider in its `models.json` and pin `provider: "litellm"` with a
  vendor-prefixed model. The commodity-only policy treats `litellm` like
  OpenRouter: the vendor prefix decides, frontier vendors are refused, and an
  unprefixed id is refused as unknown. Jev stays on OpenRouter or TypeSafe.

### Changed

- A clarify names what to fix (ADR 0005, #68): the readiness call also asks
  which contract part is least clear, and a `contract_clear` or
  `blocking_assumptions` clarify carries `part`, a quoted `excerpt` and at
  least one question. The compact receipt now shows the clarification batch.
- `junior tools call cpm` passes the project's model as `CPM_LLM_MODEL` and
  refuses a frontier or unknown model before cpm-planner starts (#67).
  cpm-planner 0.4.2 also defaults to a commodity model on its own.
- A non-OpenRouter run's billing records why there is no authoritative bill,
  and a Pi-reported `0` for real token use on such a provider is shown as
  unpriced rather than free.
- Recorded responses for cpm 0.4.2 and fmeca 0.2.2 (unchanged shapes); the
  companion releases adopted are cpm-planner 0.4.2, crossmatrix 0.3.4,
  fmeca 0.2.2 and triz 0.4.0.

## [0.8.1] - 2026-10-20

### Added

- `junior apply` records the applied patch hash in `applied.json`, and
  `junior prune` removes a worktree whose changes were applied and are
  unchanged since, instead of skipping it as "unreviewed changes".
- Recorded responses for cpm 0.4.1, fmeca 0.2.1, elicitation 0.1.1 and
  scientific-process 0.3.0: `junior doctor` reports them as verified. Their
  response shapes are unchanged from the previous versions. The fixture index
  lists every verified version per tool.

### Changed

- The companion releases this adopts document `junior tools call` in their
  own skills (praxec/cpm-planner#82, scientific-process#11, elicitation#12,
  fmeca#88, crossmatrix#31), and scientific-process 0.3.0 accepts a per-call
  `session_id` (scientific-process#12); Junior's same-process session opening
  stays for older servers.

## [0.8.0] - 2026-10-20

### Added

- `junior routes [--json] [<query>]` and `routes.ts`: one machine-readable map
  of manager jobs to Junior routes (delegate, CPM planning, plan shaping,
  running and tracking plans, FMECA risk, crossmatrix traceability, discover,
  investigate, TRIZ, browser testing, issue reports, setup, models). A query
  ranks the routes by trigger match, so an agent can recover the right command
  after a compaction.
- `companion-shapes.ts`: the single reader for cpm, fmeca, elicitation and
  scientific-process responses. It accepts every known shape (including cpm
  0.4.0 `graph.deliverables`) and raises `ShapeError` for an unrecognized
  response instead of reading it as empty. Recorded responses of the installed
  companion versions live in `tools/test-fixtures/companions/`, regenerated by
  `node scripts/capture-companion-fixtures.mjs`.
- `junior doctor` reports an advisory `shape:<tool>` item per installed
  companion: `verified` when this release has recorded that version's
  responses, `unverified` otherwise. It never changes readiness.
- `junior matrix export|sync --source cpm --plan-file <plan.json>` and
  `junior matrix bootstrap --plan-file <plan.json>` read a plan file offline,
  with no hop or server.

### Changed

- The Junior skill leads with a "Choose a route" table and a "Planning with
  Junior" quick path, and its description names every route's triggers, so
  planning, risk and traceability requests load it, not only delegation.
  `skill-routing.test.ts` keeps the table in sync with `routes.ts`.
- `junior init` creates the project Crossmatrix store when it is missing
  (`--no-matrix` opts out). `junior update` no longer creates project state
  unless `--with-matrix` is passed, reports `"command": "update"`, and stops
  repeating the `junior matrix init` reminder.
- `matrix`, `matrix-autopilot`, `state-sync`, `plan-handoff` and `clarify`
  read companion responses only through `companion-shapes.ts`.
- `matrix bootstrap` expands an owned directory to the tracked files under it
  and skips owned paths that are not tracked yet, so `matrix confirm` no longer
  fails on them.

### Fixed

- `matrix export|sync --source cpm` read 0 deliverables from cpm-planner 0.4.0
  `plan.get`, so `matrix confirm` failed with `unknown_member` (#58).
- The Junior skill did not trigger on CPM/FMECA planning requests and buried
  the planning loop (#59). (`tools call` stdin and inline forms already
  shipped in 0.7.0; the skill now shows them up front.)
- `junior tools call` with scientific-process failed with `no session open`
  for every method but `session.open`, because each call starts a new server.
  The session is now opened in the same process first.
- A handoff that stopped at `needs_model_approval` marked its plan deliverable
  `failed`; it now keeps the lease like `needs_answers` and `needs_choice`.

## [0.7.0] - 2026-10-19

### Added

- `junior apply <id|result.json> [--dry-run] [--force]` applies a reviewed
  handoff's worktree diff, including new files, to the source checkout with a
  three-way merge. It refuses a run that is not `ready_for_review` or whose base
  is no longer an ancestor of `HEAD`, and leaves the tree unchanged on conflict.
- Plan-aware handoff: a contract with `plan: {id, deliverable, callerId?}` and
  `hopFrom` leases that cpm deliverable before the worker starts (refusing with
  `plan_lease_refused`), then records wall hours and evidence with
  `plan.mark_status` (`in_progress` on success, `failed` otherwise). A lease the
  same caller already holds is re-entered for repairs and clarify re-runs, and
  `needs_answers`/`needs_choice` keep the lease without marking. The receipt
  gains a `plan` block; the manager still reviews and completes.
- `junior tools call` takes an optional hop (default
  `.delivery/setup/hop.json`) and an inline form,
  `junior tools call cpm plan.status plan_id=...`, whose values are JSON when
  they parse.

### Changed

- `junior tools call` prints only the tool result by default, writes the
  revision and snapshot id to stderr and exits 1 on a tool or RPC failure;
  `--full` prints the previous envelope.
- `junior init` refreshes an unmodified outdated Junior skill copy without
  `--upgrade` (a customized copy is still preserved unless `--force`) (#55).

### Fixed

- `junior doctor` names an outdated, customized or missing Junior skill and the
  affected managers in `warnings` and `remediation` instead of only reporting
  `readiness.summary`, and the startup update notice includes an outdated
  Junior skill (#55).

- Companion skill installs build their argv per companion: scientific-process
  and elicitation now receive `--target claude|codex|both` (never `all`) and
  `--dir <cwd>` for project scope, so `junior update` installs their skills
  (#52, #53).

## [0.6.0] - 2026-10-19

### Added

- Commodity-only executor policy (`model-policy.ts`): Junior executes only on a
  recognized commodity/open-weight vendor (DeepSeek, Moonshot, Z.ai, Qwen,
  MiniMax, Meta Llama), treats `openai/gpt-oss*` as commodity, and refuses a
  frontier vendor (Anthropic, OpenAI, Google, xAI and their floating aliases) or
  an unrecognized vendor or direct host before any spend. A refusal carries
  `workerError` `frontier_model_refused` or `unknown_model_refused` with a
  `modelPolicy` record; Jev (typesafe) is a classifier only.
- Commodity model roster and routing (`roster.ts`, `worker.ts`): built-in
  profiles `general` (default, DeepSeek V4.1 Flash), `deep-reasoning`,
  `long-horizon`, `agentic-tools` and `fast-mechanical`; `delivery.config.json`
  `models.routing` (`off|shadow|auto`, default `auto`), `models.roster`
  overrides/additions/disabled and `models.autoUpgrade`.
- Model visibility: a `junior doctor` model section (pin, policy, roster
  availability, newer releases, warnings); the cached startup update check lists
  `model:<id>` entries and suggests `junior model upgrade`.
- `junior model status|list|upgrade` (`model-cli.ts`) with `--online`,
  `--vendor`, `--profile`, `--to`, `--dry-run`, `--yes` and TTY confirmation.
- Junior-ready planning (`plan-junior.ts`): `junior plan check <plan.json>
  [--max-hours N]` and `junior plan contracts <plan.json> --out <dir>`;
  `plan-from-spec` emits `metadata.junior`.
- Human consent before any non-default model: a run stops with
  `needs_model_approval` and a `model-approval.json` rationale, granted per run
  (`--approve-model`), per plan (`approvedProfiles`) or per project
  (`models.approved` via `junior model approve|revoke`); `models.unapproved`
  (`ask|default`) controls whether an unapproved target asks or falls back.
- Model pricing in catalogs and plans (USD per million `inputPerM`/
  `outputPerM`/`cacheReadPerM`, and a `priceDelta` on every planned change) and
  price-gated adoption: `models.priceTolerance` (default 1.25x on input and
  output), measured on the cheapest tool-capable OpenRouter endpoint, so
  `models.autoUpgrade` adopts only price-comparable versions and pricier ones
  are listed as waiting for price parity in `doctor`, the startup notice and
  `junior model upgrade`.
- Prompt-cache hit rate and upstream provider visibility on the compact receipt
  (`model.cache.hitRate` and `model.upstream` from authoritative billing
  capture).
- Sticky per-deliverable model routing via `.delivery/<id>/route.json` and the
  contract `modelProfile`; a per-deliverable OpenRouter affinity key and
  per-profile `openrouter` provider routing keep a deliverable on one upstream
  provider and its warm prompt cache.
- Plan-level model approval: `junior plan check` flags `NEEDS_MODEL_APPROVAL`
  for a non-default `metadata.junior.profile`, and `junior plan contracts`
  carries `modelProfile` and plan-level `approvedProfiles`.

### Changed

- Jev asks one `model_profile` choice in the readiness call when the contract
  names no model and is not a resume; `auto` applies a non-default profile at
  confidence >= 0.6. Receipts record `requested.source` and
  `result.modelRouting`, and the compact handoff exposes `model.routing` and
  `model.policy`.
- Model precedence is task model > routed profile > project pin > built-in.
- `junior update` adopts newer same-lineage commodity models at price parity
  when `models.autoUpgrade` is true; price-comparable ones are applied and the
  rest are reported (with `waiting`) as `result.models`.

### Fixed

- OpenRouter billing capture matches a generation recorded under the model's
  dated canonical slug (for example `deepseek/deepseek-v4.1-flash-20260910`),
  so `billedUsd` is captured again instead of failing with a model mismatch.
- Billing capture retries a generation OpenRouter has not recorded yet (HTTP 404
  for about five seconds after it finishes), within the billing budget.
- The model-approval request names how to decline: pin
  `"modelProfile": "general"` to run on the default model.

- Output cap retains whole lines and reports an `outputBreakdown` in the compact
  `output` (#44).
- A final per-message output-limit stop (`stopReason: length`) continues in a
  fresh segment and is named in the receipt, and a recovered transient error no
  longer fails a run (#46).
- Analysis workflows judge acceptance with a report outline and excerpt and
  settle no-other-file-changed criteria deterministically (#49).

## [0.5.1] - 2026-10-16

### Fixed

- `junior update` refreshes the cached update summary once the newer releases
  are adopted, so the startup notice and `junior doctor` readiness stop
  reporting the components that were just installed.
- `junior setup` records the companion skill files its installers create in the
  repository-local `.git/info/exclude`, matching `junior init`; outside a Git
  repository it stays silent.

## [0.5.0] - 2026-10-16

### Added

- Harness detection for Claude Code, Cursor and Codex (`junior doctor
  --harness`), listing each harness's skill roots and MCP config locations.
- `junior doctor` reports a per-harness `readiness` object covering skills, MCP
  registration, managed tools and cached updates, with one `junior setup` fix
  command; `inspectMcpRegistration` reads Claude (project/user/local), Cursor
  and Codex MCP configs read-only.
- `junior setup` previews the ordered repair plan and confirms before applying
  it; `--dry-run` previews only, `--yes` applies non-interactively, and a
  non-TTY run refuses to change anything without `--yes`.
- Startup update notice: a cached 24-hour check over Junior, the managed tools
  and the companions prints one stderr line on `init`, `doctor`, `status` and
  `validate`; `JUNIOR_NO_UPDATE_CHECK=1` disables it.
- Jev tool routing: the readiness call returns one probability per task trait,
  selects deterministic playbooks and attaches a `toolPlan` (worker directions
  plus `managerSetup`) to the receipt; in `jev.mode: enforce` a required tool
  with unmet setup returns a `tool_setup` clarify before the worker starts.
- Multi-tool playbooks and a deterministic capability map (`playbooks/`),
  with the routing evaluation set in `tasks/routing-eval`; `junior matrix sync
  --source playbooks` publishes the map into Crossmatrix.
- Cross-tool state mirror: `junior matrix sync --source state` records cpm
  status, fmeca failure modes, elicitation claim standing, scientific-process
  verdicts and jevitate journey results as idempotent Crossmatrix observations.
- Crossmatrix autopilot: `junior matrix bootstrap` proposes
  feature/journey/job/test -> code links with evidence and confidence, `junior
  matrix confirm` records a reviewed selection, and `junior matrix autolink`
  links completed cpm deliverables' results.
- Context graph and impact analysis: `junior matrix graph` walks the store to a
  bounded, deterministic slice with a contract `context` array, and `--impact`
  turns changed files into focused test and jevitate checks.
- `junior matrix qc` audits Crossmatrix links (stale, contradictory, coverage
  gaps, Jev plausibility) into an advisory review queue and never writes.
- `junior matrix analyze` scores items x criteria x scales with batched Jev
  cells and weighted ranking, coverage, orphans and sensitivity, with
  `decision-matrix`, `house-of-quality`, `traceability` and `risk-matrix`
  presets and optional `--record`.
- `junior matrix adr new|lint|sync|check`: MADR records with checkable rules,
  published as an `adr` dimension and scored for conformance; Junior's first
  four ADRs live in `docs/adr/`.
- `junior matrix jtbd seed|evidence|draft`: jevitate jobs seed elicitation
  coverage, journey results become evidence, and a ready spec becomes unapproved
  job drafts.
- `junior matrix plan-from-spec`: turns an elicitation spec (or `--session`)
  into a lint-clean draft cpm plan with deliverables per requirement and
  evidence-only edges; `--suggest-edges`, `--codemap`, `--allow-unready` and
  `--force` are supported.
- Prepare workflow and check-back: `junior handoff --choose <option> --correct
  <id>=<text>` consumes a `needs_choice` brief (numbered U/A items, scored
  options, recommendation), gated by `checkBack: auto|always|off`.
- Clarification loop: an unclear contract (or a vague-feature routing) opens an
  elicitation session and returns a `needs_answers` batch of ranked questions
  with the reason and any suggested answer; `junior handoff <task.json>
  --answers <file>` records assent, refutation or amendments until the
  readiness gate passes, then drafts a cpm plan (plan-sized work) or a
  prepare brief. Same gating as the check-back: an explicit workflow is never
  replaced.
- `discover` and `investigate` analysis workflows: an elicitation-backed
  requirements interview and one scientific-process experiment per handoff.
- Managed tools `scientific-process` and `elicitation`: installer, npm
  companions, agent skills, hop native state (`SCIENTIFIC_PROCESS_STATE_DIR`,
  `ELICITATION_STATE_DIR`), read classification and MCP names. Their releases
  are reported as `unavailable` until published.

### Fixed

- A playbook activates only when its primary trait reaches 0.5, so a vague
  request no longer selects `vague-feature` at a 0.10 primary-trait score.

## [0.4.0] - 2026-10-16

### Added

- `junior doctor` reports companion agent-skill readiness as `companionSkills`:
  each skill is `present`, `missing`, `modified`, `unknown` or `not_installed`,
  and an unready one carries a complete `junior init --target ...` remediation
  command. Skill readiness is reported separately and never gates `ok` (#39).
- The Pi guard extension (`pi-guard.ts`) makes every bash tool call read stdin
  from `/dev/null` and caps its timeout ten seconds under
  `execution.toolTimeoutMs` (half the budget below 20s), so a slow command fails
  only that call before Junior's watchdog; a timed-out tool is named in the
  receipt as `timedOutTool` (#42).
- `execution.maxOutputBytes` (1-32 MiB, default 8 MiB) bounds the retained
  worker output; the retained Pi event stream is compacted and oversized tool
  text is written once to `tool-output/<toolCallId>.txt` behind a head/tail
  marker (#41).
- `execution.continuations` (0-3, default 1) starts an automatic fresh-session
  continuation segment after an output-capped segment, writing
  `checkpoint-<n>.md` and `events-<n>.jsonl` (#41).
- `junior validate` adds non-blocking split warnings for a contract naming more
  than six distinct context paths or more than ten acceptance criteria (#41).
- The cpm tool's `plan.review` sees Junior's managed OpenRouter key when no
  explicit key is set, and `junior tools inspect` reports review-key visibility
  as `cpmReview` without its value (praxec/cpm-planner#72).

### Changed

- A tool command that is not Junior's managed binary records the version it
  reports through `--version` (`unknown` when none) and an empty source SHA,
  instead of a built-in last-known release table that went stale with every
  upstream release.

### Fixed

- Local git excludes are verified with `git check-ignore`; a pattern Git does
  not apply is reported in `unapplied` and named in an error instead of being
  recorded as added (#40).
- `isolationSetup` provisioning is idempotent in a resumed worktree: an
  existing link that already points at the source is satisfied instead of
  failing with EEXIST, while a link to a different target still fails (resumed
  worktree link fix).

## [0.3.2] - 2026-10-12

### Fixed

- `junior tools init` no longer records stale tool provenance when no managed
  install exists: the fallback is now the current releases (fmeca 0.2.0,
  cpm-planner 0.2.2, Crossmatrix 0.3.0), and a managed install's version is only
  recorded when the tool's command is that managed binary (#36).
- FMECA `vet` is classified as a read, like cpm `plan.review`: it is an advisory
  model call that never changes state, so it is snapshotted and no longer
  invalidates manager acceptance (#35).
- `tools/README.md` documents the current read/command table, provenance, and
  the Crossmatrix 0.3.0 query and command request shapes (#35, #36, #37).

## [0.3.1] - 2026-10-12

### Added

- `junior update` updates Junior itself from npm first, then re-runs as the
  new version to update every managed binary, companion and skill;
  `--no-self` skips it and source checkouts are never touched.
- `junior doctor --check-updates` reports Junior's own version.
- `junior update` refreshes an installed managed TRIZ without `--with-triz`.

### Fixed

- The managed TRIZ install keeps the release's package name and version, which
  TRIZ 0.3+ needs at import time (`update --with-triz` failed on v0.3.0).
- npm and npm-installed companion CLIs (`.cmd` shims) are spawned correctly on
  Windows.

## [0.3.0] - 2026-10-12

The Crossmatrix hub: Junior ties CPM, FMECA, jevitate, tests and code
together in a committed `.crossmatrix/` store (requires Crossmatrix 0.3.0).

### Added

- `junior matrix export` and `junior matrix sync`: turn code, tests, jevitate
  jobs/personas/journeys, CPM deliverables and FMECA failure modes into
  Crossmatrix dimensions with content hashes; an unchanged re-sync is a no-op.
- `junior matrix init`: create the project's committed `.crossmatrix/` store.
- The code map: `junior matrix codemap init`, `junior matrix link` (record
  the files a handoff changed against its feature), `junior matrix files`,
  `junior matrix context` (a contract `context` array) and
  `junior matrix stale` (links to re-confirm after changes).
- Crossmatrix as an npm companion with its agent skills.
- `junior tools call` uses the project's `.crossmatrix/` store with
  Crossmatrix 0.3.0+ instead of replaying the model on every call.
- The Crossmatrix hub section in the manager skill.
- A slim README with reference documentation under `docs/`, and this changelog.

## [0.2.1] - 2026-10-12

### Fixed

- Stop the worker as soon as its output reaches the accumulation cap (#26).
- Skip re-downloading a companion or managed release that is already current (#27).
- Guard installs in tests with `JUNIOR_NO_INSTALL` (#28).

## [0.2.0] - 2026-10-12

### Added

- Companion tools FMECA, CPM Planner, jevitate and TRIZ, installed with their
  agent skills.
- `junior update` and `junior doctor --check-updates`.
- `junior auth set` and `junior auth remove` for provider keys.
- `junior mcp register` for agent hosts.
- `junior report-issue` for reporting bugs upstream.
- `junior doctor --online` credential and credit verification.
- Streaming handoff progress and `junior status --live`.
- Contract code context, conditional acceptance criteria and the
  `checkReserveMs` execution setting.
- `isolationSetup` worktree provisioning.
- Frontier-attention fields in the compact handoff.

### Fixed

- Fixes #6–#24.

## [0.1.0]

### Added

- Initial release: bounded deliverable handoffs to a commodity model, independent
  checks, Git change evidence, optional Jev gates and the compact manager
  handoff.

[Unreleased]: https://github.com/matt-cochran/junior/compare/v0.22.0...HEAD
[0.22.0]: https://github.com/matt-cochran/junior/compare/v0.21.0...v0.22.0
[0.12.2]: https://github.com/matt-cochran/junior/compare/v0.12.1...v0.12.2
[0.9.0]: https://github.com/matt-cochran/junior/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/matt-cochran/junior/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/matt-cochran/junior/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/matt-cochran/junior/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/matt-cochran/junior/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/matt-cochran/junior/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/matt-cochran/junior/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/matt-cochran/junior/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/matt-cochran/junior/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/matt-cochran/junior/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/matt-cochran/junior/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/matt-cochran/junior/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/matt-cochran/junior/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/matt-cochran/junior/releases/tag/v0.1.0
