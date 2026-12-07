# Junior 0.23.0 lane contract

Branch: `integration/0.23.0` from `origin/dev` 8e608bd. Plan `junior-0.23.0` (plan_5a77f16a2f134323af2920278f045b0a).
Issues: #305 #306 #307 #308 #310 #311 #312 #313, plus the StructureOS gate failures.

## 0. Rules for every lane

- Edit only your lane's owned files. `package.json` (test list), `CHANGELOG.md`, `README.md`, `docs/**`,
  `skills/**` and `junior.ts` belong to the integration step: name anything they need in your final message.
- A new test file is fine; say so in your final message so it is added to the `package.json` test list.
- Behaviour the contract does not change stays the same. No new dependencies; no network in tests;
  time comes from the injected clock (`clock.ts`), never `Date.now()`/`new Date()` in production code.
- Tests: one behaviour per test, declarative name, asserting a public outcome.
- StructureOS limits apply to every function you write or touch: at most 100 lines, 7 parameters,
  nesting 6; split orchestration from operations.
- Landed seam: `project-config.ts` exports `readProjectConfig(root)`, `projectConfigValue(root, key)`,
  `configWritePath(root, key)`, `PERSONAL_CONFIG_KEYS`, `PROJECT_CONFIG_FILE`, `LOCAL_CONFIG_FILE`.
  Use it; do not re-create it.

## 1. L-DEC: decision scoping and revoke (#312) — adr-ledger.ts, adr-ledger.test.ts, adr-cli-decide.ts, adr-cli.test.ts

Today a non-standing decision whose `deliverable` is unset matches every later check (`activeDecision`
compares `undefined === undefined`), at any stage and for any verdict.

1. `AdrDecision` and `AdrDecisionInput` gain an optional `subject?: string` (the check subject, §2.6).
   `AdrDecisionKey` gains `stage: AdrDecisionStage` (now required), `verdict: AdrDecisionVerdict` and
   `subject?: string`.
2. A **non-standing** entry matches a key only when all hold:
   - `entry.stage === key.stage`;
   - verdict coverage: an entry recorded for `uncertain` covers only `uncertain`; one recorded for
     `contradicts` covers `contradicts` and `uncertain`; `conforms`/`not_applicable` cover only themselves;
   - scope: if `entry.deliverable` is set it equals `key.deliverable`; otherwise if `entry.subject` is
     set it equals `key.subject`; an entry with neither (every ledger line written before 0.23.0)
     matches nothing as a non-standing decision.
   Standing entries keep today's rules (key match + lapse), plus the same verdict coverage rule.
3. Revoke: `AdrDecisionKind` gains `'revoke'`. A revoke entry carries `supersedes: <adrd-id>`,
   `by`, `rationale`, and copies `adrId`, `ruleId`, `target`, `stage`, `verdict` from the entry it
   revokes. `validate` requires `supersedes` for a revoke and refuses a revoke without it.
   `activeDecision`, `lapsedStanding` and `carriedForward` never return a revoke entry; the revoked
   entry is already skipped by `isSuperseded`. `toObservation` throws for a revoke entry; callers
   that map ledger entries must filter revokes first (`isRevoke(entry)` exported for them).
4. CLI (in `adr-cli-decide.ts`, no change to `adr-cli.ts` dispatch):
   `junior adr decide --revoke <adrd-id> --by <who> --reason <text>` appends the revoke. It refuses
   an unknown id, an id that is already revoked or superseded, and a missing `--by`/`--reason`.
   Prints `revoked <adrd-id> (<adrId>/<ruleId> <target>) as <new-id>`.
5. `adr decide` (per-finding and rule-level) records `subject` from the finding (§2.6) and the
   finding's `verdict`; a rule-level decision records the worst verdict it covers (today's rule).
6. Acceptance: the #312 repro — an implementation-stage, uncertain, non-standing wildcard override —
   no longer clears (a) a later design-stage finding, (b) a `contradicts` finding, (c) a finding from
   a check with another subject; it still clears the same check re-run. A revoked decision clears nothing.

## 2. L-GATE: gate results (#313, #310.2/.4/.5/.6) — adr-gate.ts, adr-gate.test.ts

1. **Non-accepted ADRs (#313).** `runAdrGate` already filters `allAdrs` to accepted (line ~786). Add
   `skippedReasons: {id: string; reason: string}[]` to `AdrGateResult`: one entry per ADR not judged,
   with `status: proposed|superseded|deprecated` for a status skip and `no applies_to matched` for a
   scope skip. `skipped` (string[]) keeps its meaning for scope skips only and no longer lists an ADR
   that produced findings (#310.6). When a non-accepted ADR's `applies_to` (paths or symbols) matches a
   subject, add `notes: string[]` entries: `Proposed ADR-052 may govern this change; not enforced`.
   The markdown report prints one line `N ADRs not checked: status not Accepted (ADR-…, …)`.
2. **Rationale and evidence (#310.2).** `AdrGateFinding` gains `rationale?: string` (one sentence)
   and `evidence?: {startLine: number; endLine: number}`. No extra Jev questions: `evidence` is the
   line span of the unit that produced the file's verdict (the worst unit; for a file judged whole,
   the span of its marked changed lines; a symbol unit's span otherwise). `rationale` is a fixed
   per-verdict template with the rule id, unit label and span, e.g. `contradicts R2 in
   UserAccountsHandler.Create (lines 40-52), p 0.81`. Never put model prose in `rationale`.
   `location` is always set when `evidence` is set (fixes `location: null` on 91/92 findings).
   The markdown table gains a `lines` column.
3. **Ratio over applicable cells (#310.5).** `discrimination.checked` counts only cells with verdict
   `conforms|contradicts|uncertain`; `NO_DISCRIMINATION` uses that. Add
   `discrimination.notApplicable`. The report lists uncertain cells only for probability 0.4–0.6 and
   rolls the rest up per (ADR, file) as a count.
4. **Symbol scope (#310.4).** An ADR whose `appliesTo.symbols` (§3) is non-empty is judged against a
   file only when one of the file's changed units names a matching symbol (glob on the symbol name);
   this pre-filter runs whatever the plan size, and the planned-but-filtered count is reported as
   `prefiltered` as today.
5. **Decomposition.** `runAdrGate` becomes an orchestrator under 100 lines calling named phases;
   `cellFinding` takes one options object (≤ 7 parameters). No exported signature changes besides
   the additions above.
6. **Subject.** `RunAdrGateOptions` gains `subject?: string`. When absent, the gate derives it:
   `design:<input target>`, `ticket:<draft target>`, `implementation:<sha256 of sorted subject
   targets, 16 hex>`. Every finding carries `subject`, and the decision lookup passes `stage`,
   `verdict` and `subject` in the key (§1.1).

## 3. L-RULE: rule text and units (#310.1, #310.6) — adr.ts, adr.test.ts, adr-foreign.ts, adr-foreign.test.ts, adr-units.ts, adr-units.test.ts

1. **No fixed-prefix rule (#310.1).** `adr-foreign.ts` builds rules from the Decision section with
   `collapse(text, MAX_RULE_CHARS=600)`. Replace with: a rule's text is the whole sentence, bullet or
   table that states it; a table rule keeps its header row and its own row; when the Decision section
   is one rule, the whole section up to 4,000 characters, cut only at a sentence or row boundary. The
   transport's request budget (`budgetRequest`) still decides what fits; never cut mid-sentence.
2. **`applies_to.symbols` (#310.4).** `Adr.appliesTo` keeps its path globs; add `appliesToSymbols:
   string[]` parsed from Junior front matter `applies_to: { paths: [...], symbols: [...] }` (the
   existing list form stays valid and means paths) and from a MADR/Nygard `Applies to:` line with a
   `symbols:` part. Validation refuses a non-string entry.
3. **C# units (#310.6).** `adr-units.ts` recognises C# namespaces, classes, records, interfaces,
   methods and properties (attributes and modifiers before the name, expression bodies, brace bodies),
   so a changed `.cs` file decomposes to symbol units instead of hunks.
4. **Labels.** Unit labels are cut at a word boundary with `…`, never mid-token.

## 4. L-CFG and L-CFG-READERS: layered config (#311) and generated excludes (#310.3)

Seam semantics (landed): local over project, key by key; plain objects merge, everything else
replaces. Personal keys: `provider`, `model`, `pi`, `jev`, `machine`. Writers of a personal key use
`configWritePath` (local file only when it exists, so projects without one are unchanged).

**L-CFG** — project-config.ts, project-config.test.ts, adr-config.ts, adr-config.test.ts,
adr-change.ts, adr-change.test.ts, setup-init.ts, setup-init.test.ts, setup-doctor.ts, doctor.test.ts:
1. Tests for the seam (merge, sources, errors, write path).
2. `readAdrConfig` and `writeAdrConfig` read/write through the seam (`adr` is a team key: writes
   go to `delivery.config.json`). Decompose `readAdrConfig` into per-field validators so adr-config.ts
   has no function above cyclomatic 15.
3. `junior init`: new projects get team keys in `delivery.config.json` and personal keys in
   `delivery.local.json`; the git exclude list gains `/delivery.local.json` and, for new projects, no
   longer lists `/delivery.config.json`. An existing project's files are never moved or rewritten.
4. `junior doctor`: a `config` section with both paths, which exist, every error, and the source of
   each `adr.*` value; a warning `git worktree has no delivery.config.json; adr.exclude and gate
   settings from the main checkout do not apply here` when the cwd is a linked worktree
   (`git rev-parse --git-dir` differs from `--git-common-dir`) and the project file is absent.
5. #310.3: `DEFAULT_ADR_EXCLUDE` gains `**/wwwroot/openapi*.json` and openapi-generator layouts;
   a file whose first 20 lines contain `Generated by: https://openapi-generator.tech`, `<auto-generated`
   or `@generated` is excluded as generated (reported in `excluded` like a glob match; `--no-exclude`
   still judges it). Exclude globs support `{a,b}` braces.

**L-CFG-READERS** — roster.ts, data-policy.ts, matrix-defaults.ts, model-cli.ts, land.ts,
plan-junior.ts, setup-env.ts, admission.ts, codemap.ts, compact-prs.ts, review-queue.ts, tickets.ts,
worker-contract.ts, worker-outcome.ts, config-readers.test.ts: every `delivery.config.json` read goes through the seam; each
keeps its current error behaviour (a reader that refused malformed JSON still refuses, using
`errors`). `model-cli` writers use `configWritePath`. A test per module in config-readers.test.ts proves a value set only in
`delivery.local.json` takes effect.

Other lanes migrate the readers in their own files: L-HOP `configuredHop`, L-JEV
`readProjectJevProvider`/`readProjectJevLimits`, L-STRUCT `routing-config.ts`.

## 5. L-LOCK: concurrent isolation-none handoffs (#306) — isolation.ts, isolation.test.ts, lock-holder.ts, worker-preflight.ts

1. With `isolation: "none"`, `acquireRunLocks` takes one lock per owned file
   (`file:<executionCwd>:<normalised path>`) instead of `checkout:<executionCwd>`, acquired in sorted
   order; any failure releases every lock taken. A contract with no owned files keeps the checkout
   lock. A run that holds the checkout lock blocks every file lock in that checkout and vice versa
   (check for the other kind before taking yours). Worktree isolation is unchanged.
2. A refusal names the overlapping file and its holder.
3. A lock whose holder pid is not alive on this host (`process.kill(pid, 0)` fails with ESRCH) is
   reclaimed with a stderr line `reclaimed stale lock <path> (pid N not running)`.
4. A run that fails before its worker starts removes its locks and its partial `.delivery/runs/<id>`
   directory.

## 6. L-JEV: specific blocking assumptions (#307) — worker-gates.ts, worker-gates.test.ts, clarify.ts, clarify.test.ts

1. Add, in the same readiness call, a `choice` question `assumption_part`: which contract element
   the blocking assumption concerns. Options are the contract's acceptance items, constraints and the
   deliverable text, by id (same construction as `contract_part`), plus `none`.
2. Under `jev.mode: "enforce"`, a `blocking_assumptions` clarify blocks only when `assumption_part`
   names an element with confidence ≥ 0.6; the clarify question quotes that element's text:
   `What must "<element text>" assume that the contract leaves unstated?`. Otherwise the attention is
   recorded as advisory (`decision: "advisory"`, reason `generic blocking assumption; no contract
   element named`) and the run proceeds.
3. `readProjectJevProvider` and `readProjectJevLimits` read through the seam.

## 7. L-HOP: hop selection (#305) — hop-context.ts, hop-context.test.ts, tools/tools-call.ts, tools/tools-cli.ts, tools/tools-call.test.ts

1. `junior tools call` accepts `--hop <path>` anywhere before the tool name, and honours
   `JUNIOR_HOP` when no flag is given (flag wins).
2. `discoverHops` ignores `.delivery/recovery/**`.
3. The ambiguity message names the selector valid for the command that raised it: `resolveHop`
   takes an optional `command` string (default `junior compact --hop <path>`); `tools call` passes
   `junior tools call --hop <path> <tool> ...`. `configuredHop` reads through the seam.

## 8. L-STRUCT: structural failures — adr-cli.ts, adr-cli-check.ts, adr-cli-scope.ts, jev-transport.ts, matrix-analyze.ts, routing-config.ts, pi-guard.ts

Behaviour-preserving only: identical exports, CLI output and exit codes.
1. Move the `adr check` implementation (subjects, run, report, compact latest.json) to
   `adr-cli-check.ts` and `adr scope` to `adr-cli-scope.ts`; `adr-cli.ts` keeps dispatch and help,
   and its existing exports re-export from the new modules. Target: adr-cli.ts not a god file.
2. `createJevTransport` (jev-transport.ts), `analyze` (matrix-analyze.ts) under 100 lines each;
   `parseArgs` (routing-config.ts) nesting ≤ 6; pi-guard.ts's most complex function split so the
   file's complexity risk clears. `routing-config.ts` reads through the seam (its setter writes with
   `configWritePath`).
3. Since `adr-cli.ts` moves, `adr check` must pass `subject` only if §2.6 needs it from the CLI: it
   does not (the gate derives it), so no new flag.

## 9. Integration (CAND, manager)

Merge lanes in this order: L-STRUCT, L-CFG, L-CFG-READERS, L-RULE, L-GATE, L-DEC, L-HOP, L-LOCK,
L-JEV. Add new test files to `package.json`, version 0.23.0, CHANGELOG (note: pre-0.23.0 non-standing
decisions without a deliverable stop clearing findings; record new ones or revoke), docs
(`docs/adr-support.md` decisions/revoke/subject/excludes; `docs/getting-started.md` config layering;
`docs/runtime.md` isolation none; `docs/tools.md` `--hop`), help text for `adr decide --revoke`.
