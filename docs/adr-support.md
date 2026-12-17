# ADR support

Junior can check designs, tickets and code against your architecture decision records (ADRs) and make a
human decide whenever something looks like a violation. The rules are in ADR 0018
(`docs/adr/0018-adr-conformance-gate.md`).

## Setup

```bash
junior adr init            # no ADRs yet: scaffold docs/adr with a README index (asks before writing config)
```

Junior looks for an existing ADR folder: an `.adr-dir` file (adr-tools), then `docs/adr`, `docs/decisions`,
`doc/architecture/decisions`, `adr/`, `architecture/decisions`. It proposes what it finds and writes the
location to `delivery.config.json` only after you confirm:

```json
{ "adr": { "dir": "docs/adr", "format": "junior", "gate": "enforce" } }
```

| Field | Values | Meaning |
|---|---|---|
| `dir` | path | Where the ADRs live. Conventional folders are detected case-insensitively and reported in their real case (`Docs/adr`). |
| `format` | `junior`, `madr`, `nygard` | `junior` ADRs carry `applies_to` and `rules` front matter. MADR and Nygard ADRs are checked against their Decision section. |
| `filePattern` | regular expression (optional) | Selects which files are records and supplies the id from its `number` named group. The default is `^(?<number>\d{4})-(?<slug>.+)\.md$`; use `^ADR-(?<number>\d+[a-z]?)-(?<slug>.+)\.md$` for `ADR-001-title.md`. |
| `gate` | `enforce`, `advisory`, `off` | `enforce` blocks on findings. `advisory` only reports them. Defaults to `enforce` when accepted ADRs exist, and `off` otherwise. |
| `minConfidence` | 0..1 (optional) | Also flags any check whose confidence is below this |
| `flagUncertain` | `true` / `false` (default `false`) | Let low-confidence findings block under `enforce` too. By default only likely contradictions block; uncertain ones are listed as advisory. |
| `minDiscriminationCells` | number (optional, default `10`) | Minimum number of checked cells before a mostly-uncertain result can report `NO_DISCRIMINATION`. |
| `maxUncertainRatio` | number (optional, default `0.9`) | Uncertain-to-checked ratio at or above which a sufficiently large result reports `NO_DISCRIMINATION`. |
| `exclude` | array of globs (optional) | Extra paths an implementation check never judges, added to the default generated/vendored list (see [Large change sets](#large-change-sets)). Matching ignores case. |
| `excludeDefaults` | `true` / `false` (default `true`) | `false` drops the default generated/vendored list, so only `exclude` applies. |
| `prefilterCells` | number (optional, default `500`) | Above this many planned per-file cells, a path-scoped ADR/file pair is judged only when the file shares a word with the ADR. |

ADRs without Junior front matter work as they are. Junior can draft `applies_to` and `rules` for them, but
only as a proposal under `.delivery/adr-proposals/`. Your ADR files are never edited.

If your records use `ADR-001-title.md` instead of `0001-title.md`, `junior adr init` proposes:

```json
{ "adr": { "dir": "docs/adr", "format": "junior", "filePattern": "^ADR-(?<number>\\d+[a-z]?)-(?<slug>.+)\\.md$", "gate": "enforce" } }
```

A folder with Markdown files but no records matching `adr.filePattern` is reported as a `discovery`
object by `junior adr lint` and `junior adr check` (which exits 2, inconclusive) instead of silently
checking nothing.

## Scoping foreign ADRs

When MADR or Nygard ADRs have no `applies_to`, an implementation check cannot tell whether they apply to a
change. It reports the check as inconclusive (exit code 2) instead of clean, and points here. Run:

```bash
junior adr scope                          # every accepted foreign ADR
junior adr scope --adr ADR-0007           # only named ADRs
junior adr scope --max-candidates 50      # judge fewer candidate path globs
junior adr scope --samples 5              # majority vote over five judgments (default 3)
junior adr scope --fresh                  # ignore the judgment cache for this run
junior adr scope --json                   # proposals and skipped ADRs as JSON
```

Junior lists candidate globs (`<dir>/**` for tracked directories at depth 1 to 3) from `git ls-files`, then
judges them level by level: all depth-1 candidates first, then deeper candidates only when no kept ancestor
covers them. A depth-n+1 candidate is judged only when its depth-n parent did not reach a majority; children
of a majority parent are neither judged nor proposed. The final `applies_to` is the majority candidates, and
the nested-glob reduction stays as a safety net (`a/**` drops `a/b/**`). `--max-candidates` still caps the
total number of candidates judged per ADR (default 150).

For each candidate Junior asks Jev a yes/no judgment: does this decision govern files under that path? Jev has
no temperature or seed, so the gateway can answer differently between runs. Junior therefore asks each pair
`--samples <k>` times (an odd number from 1 to 7; default 3) and takes a majority vote. A candidate needs more
than `k/2` confident yeses to become `applies_to`. With `--samples 1` the result is the single-run judgment.
The rule stays the ADR's own Decision text as rule `D`; Jev never writes paths or rules itself.

Each sample answer is cached in `.delivery/adr-scope-cache.json` under the ADR text hash, candidate path,
criterion, sample index and classifier model. A later run with the same inputs reuses the cached answer and
makes no classifier call for it, so two runs write the same proposal even if the gateway would answer
differently the second time. An edited ADR has a new hash and is judged again. The file is one JSON object
with sorted keys, written atomically through a temp file and rename; it stores answers only, never ADR text or
credentials. `--fresh` ignores the cache for that run, overwrites the entries it re-judges and keeps other
entries. Both outputs report the run's `judged: <n>, cached: <m>` counts; `--json` adds top-level `judged` and
`cached` fields.

A path with at least one yes vote but no majority is **uncertain**. It never enters `applies_to`, but it is
reported instead of silently disappearing: `--json` adds `uncertain` and per-path vote counts to each
proposal, the text line appends `uncertain: <n>`, and the proposal file lists each marginal path as a YAML
comment directly after `applies_to`. An ADR with no majority path but some uncertain paths is skipped as
`only uncertain paths (<n>)`, with those paths in the skipped entry.

Junior writes one proposal per answered ADR under `.delivery/adr-proposals/`, for example
`.delivery/adr-proposals/0007-front-matter.md`. Review the proposals, copy the front matter you accept into
the ADR, then commit the ADR. An ADR with no yes vote, or one whose answers are all unknown, is skipped and
gets no file. Rerunning overwrites that ADR's proposal. Junior never edits, commits or applies the original
ADR itself.

## The checkpoints

Junior supplies the same gate for every repository. It evaluates compiled rules,
asks Jev about rules that require interpretation, reports coverage, and records
reviewer decisions. Each repository supplies its accepted ADRs, scopes, and examples.
Put dependency-graph checks and contract tests that require project-specific tooling
in the repository's CI alongside the Junior gate. Use representative known violations,
including ones that span multiple files, when testing that setup.

| When | Command |
|---|---|
| Before accepting a design, plan or brief | `junior adr check --stage design --input <file>` |
| Before filing a ticket | `junior adr check --stage ticket --draft <file>` |
| Before starting work on a ticket | `junior adr check --stage ticket --ticket <id>` |
| Before opening a pull request | `junior adr check --stage implementation [--base <ref>] [--result <result.json>] [--whole-change] [--no-exclude] [--no-prefilter] [--no-relevance] [--no-cache]` |
| Across open tickets (read-only report) | `junior adr check-tickets` |

Junior also runs the gate automatically in two places. A prepare brief gates every option, and an option
with uncleared findings cannot be chosen. A code handoff gates its changed files before it is ready for
review.

An implementation check judges the change, not the head of the file. Each changed path is sent to Jev as a
unified diff against the base (or against `HEAD` in a handoff worktree), with enough surrounding context to
read the change. Jev is asked to judge only the added or changed lines; unchanged context is reference
only. A new untracked file is sent whole with a `new file <path>` label so it is still checked. A diff too
large for one request is decomposed (see [Granularity](#granularity)), never cut. When git is unavailable,
or a recorded result worktree is gone, the check falls back to the file head as before.

`junior init` and `junior update` write these checkpoints into a managed `<junior>…</junior>` block in
`CLAUDE.md` (Claude Code) and `AGENTS.md` (Codex and Cursor), so the agents you use know to run them. Junior
owns only that block. Everything else in those files is left exactly as you wrote it.

### Judging the whole change

By default an implementation check judges each changed file on its own. Add `--whole-change` to send one
subject for the whole change instead:

```bash
junior adr check --stage implementation --base origin/main --whole-change
```

The subject is `change` (kind `diff`), carries every changed path, and sends the unified diff followed by a
`Relationships` section. A change too large for one request is judged per file, then per symbol. The relationships list
cross-tool relative imports, `$ref`s between different tools' OpenAPI or JSON Schema specs, and a module
imported from two or more tools. Each retrieved ADR is judged once over that subject. Without the flag,
implementation checks keep the per-file default. Oversized whole-change subjects retain every hunk for
budgeted decomposition. Units include direct relationships for their file when the combined evidence fits.

For a repository-wide check, run:

```bash
junior adr check --stage implementation --all-files --no-prefilter --no-relevance --json
```

This checks current tracked regular files, including files with no changes. Run it against a clean
checkout for a repeatable snapshot. The JSON `coverage` array lists the scoped, deterministically
decided, planned, and judged subject counts per rule. A scoped rule with zero compiled or judged
subjects received no verdict. Inspect the skip, calibration, and provider error details for the reason.

### Large change sets

Without filtering, a per-file check pairs every matching ADR rule with every changed file, so a change of a
thousand files against sixty ADRs means tens of thousands of questions. These things keep a large check
usable:

- **Progress on stderr.** When a check plans at least 100 cells it prints its size first, for example
  `ADR check: judging 30604 cells (64 ADRs x 942 subjects); 120 generated/vendored files skipped`. While it
  judges, it prints at most one line every 10 seconds, such as
  `ADR 12/64 (ADR-0012), cells 5400/30604 (17%), ~14m 2s left`. Progress goes to stderr only, so stdout
  and `--json` output are unchanged. A large or decomposed plan also prints its estimate before the first
  call, for example `ADR check plan: 212 calls to typesafe jev-latest (~2,950,000 input tokens, ~$0.12);
  paced at 4 in flight, 250ms apart; ETA ~3m 10s`.
- **Generated and vendored files are skipped.** A changed file is not judged when it matches one of these
  globs (case-insensitive): `**/node_modules/**`, `**/vendor/**`, `**/dist/**`, `**/generated/**`,
  `**/__generated__/**`, `**/generated.*`, `**/*.generated.*`, `**/*.g.cs`, `**/*.g.i.cs`,
  `**/*.designer.cs`, `**/*.min.js`, `**/*.min.css`, and the lock files `package-lock.json`,
  `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`, `Cargo.lock`, `Gemfile.lock`,
  `poetry.lock`, `Pipfile.lock`, `uv.lock`, `composer.lock`, `go.sum` and `packages.lock.json` at any depth.
  Add globs with `adr.exclude`, drop the defaults with `adr.excludeDefaults: false`, or judge everything
  for one run with `--no-exclude`. With `--whole-change`, excluded files are left out of the diff and the
  file list. The result lists the skipped subjects under `excluded`.
- **A lexical pre-filter on large plans.** When a plan has more than `adr.prefilterCells` (default 500)
  per-file cells, a pair matched only by `applies_to` is judged only when the file's path or diff shares at
  least one significant word with the ADR's title, decision or rules (identifiers such as
  `Console.WriteLine` are split into words). A cited ADR, a subject without files and a subject without
  text are always judged. The result reports `prefiltered: {pairs, cells, threshold}`, and the Markdown
  report names the count. Use `--no-prefilter` to judge every pair.
- **A language pre-filter.** A rule whose ADR names only one language family (TypeScript/React, .NET/C#,
  Python, Go, Rust or JVM) in its title, decision, rule text or `applies_to` extensions is not judged
  against a file whose extension belongs to another family, so a frontend-only rule is not asked about a
  `.cs` file. A file of unknown family (SQL, JSON, Markdown) and a rule that names several families are
  judged. A cited ADR is always judged. The result reports `prefiltered.language: {pairs, cells}`;
  `--no-prefilter` turns this off too.
- **A judgement cache.** Answers are kept in `.delivery/adr-check/judgements.json`, keyed by a hash of the
  provider, model, rule and the unit's text, so a re-run sends only changed units. `--no-cache` judges
  everything.
- **A compact `latest.json`.** When a run ends `NO_DISCRIMINATION`, `.delivery/adr-check/latest.json` keeps
  every finding under its original `F` id, but slims the unscored ones (no probability) to `id`, `adrId`,
  `ruleId`, `target`, `verdict`, `probability`, `confidence`, `adrHash`, `stage`, `deliverable` (when set)
  and `cleared`, dropping the rule text and the decision, lapsed and carried fields. Scored findings stay
  complete, so `junior adr decide` still works on any finding. The file carries `"compact": true` and a
  `summary` with the `checked`, `findings`, `scored` and `unscored` counts and `unscoredByAdr`. `--json`
  on stdout still prints every finding in full.

### Granularity

Every request is measured against the active provider's budget before it is built (see
[Provider limits](#provider-limits)); a request over the budget cannot be sent. A subject that does not fit
is decomposed down a ladder, and each pair is judged on the largest unit that fits:

1. **change** (`--whole-change`) or **file**: the whole diff or file.
2. **symbol**: each changed method, function, class or Markdown section, found by a heuristic locator (brace
   blocks for C-family languages, indentation for Python, headings for Markdown) over the current file. The
   whole symbol body is sent with its changed lines marked `+`/`-` and the rest as context.
3. **hunk**: changed lines with a few lines of context, for a symbol too large on its own or a file without a
   readable current version.
4. **fragment**: a single line longer than the budget, split into pieces.

The file's verdict is the worst of its units (contradicts, then error, then uncertain). It conforms only
when every unit conforms or is not applicable. A finding carries `location` (`level`, `file`, `startLine`,
`endLine`, `symbol`) and the report shows it as `path:start-end (symbol)`. The result's `units` reports
the unit count, the decomposed pairs and the count per level.

For design documents, Junior uses the heading hierarchy and roles such as
`Current state`, `Proposal`, `Rejected alternatives`, and `Test plan`.
A section can explicitly identify its text as descriptive by placing
`<!-- adr:descriptive -->` on the first nonblank line under its heading.
When splitting a design, Junior includes opening commitments from the enclosing
sections and budgeted excerpts from the proposal where relevant. The judge uses
that context to evaluate the design's intended behavior. Historical and rejected
sections supply context and cannot independently produce contradictions when the
document contains proposed behavior. Findings cite the source lines of the judged
excerpt.

### Provider limits

Each Jev gateway declares its limits in one place: input tokens per request (TypeSafe `jev-latest`
32,768; OpenRouter 262,144), the request budget (75% at 3 characters per token), requests in flight,
milliseconds between starts, request timeout, retry attempts and backoff, the `Retry-After` cap, price,
and an error taxonomy. `junior doctor` shows the active provider's values under `gateways.jev.limits`.
Tighten them per project with `jev.limits` in `delivery.config.json`:

```json
{ "jev": { "provider": "typesafe", "limits": { "maxConcurrency": 2, "minIntervalMs": 500 } } }
```

Rate limits and transient errors (HTTP 429, 408, 425, 5xx, network errors, timeouts) are retried with
exponential backoff and jitter, waiting at least `Retry-After`. A request the provider still refuses as too
large is split. Refused credentials stop the check (exit 1).

### Provider errors

A failed call is never a verdict. A cell whose call still fails after retries is counted as `error`, apart
from `uncertain`, and is left out of the NO_DISCRIMINATION ratio. The result is inconclusive (exit 2) with:

```json
"verdicts": { "conforms": 1890, "not_applicable": 60, "contradicts": 3, "uncertain": 21, "error": 18 },
"inconclusiveReason": "PROVIDER_ERROR: 18 of 1992 cells have no verdict because the call to typesafe jev-latest failed after retries (18 rate_limited); first error: ..."
```

The Markdown report lists them under **Errors**. Re-run the check: answered cells come from the cache.

### Which ADRs are retrieved

Before the relevance and `applies_to` filters can skip an ADR, Junior checks whether the ADR must be judged.
The reasons are tried in this order:

1. `cited`: the subject text names the ADR id as a token, such as `0007`, `ADR-0007`, `ADR 7`, the id form
   from `adr.filePattern`, or the ADR's file name. Matching uses word boundaries, so `0071` does not cite
   `0007`.
2. `scope`: one of the subject's files matches an ADR `applies_to` entry. `**` matches zero or more path
   segments (`tools/_shared/**` matches both `tools/_shared/a.ts` and `tools/_shared/x/y.ts`), a directory
   entry such as `tools/_shared/` matches everything below it, and `./` prefixes and backslashes are
   normalised.
3. `topic`: the subject has no files, and the ADR title shares at least two significant words with the
   subject text, or one significant multi-word phrase from the title appears in it. Stop words, words under
   four letters and simple plural `s` endings are ignored, so a design about “bulk import messaging”
   retrieves an ADR titled “Claim-check messaging for bulk jobs”.

When retrieval forces an ADR, the result lists it under `retrieved` with the reason:

```json
"retrieved": [
  { "adrId": "0007", "reason": "cited" },
  { "adrId": "0012", "reason": "topic" }
]
```

A retrieved ADR is judged even when the normal relevance filter or path scope would otherwise skip it, so a
cited or on-topic decision is not silently ignored.

## What a check does

For each accepted ADR rule whose `applies_to` matches the work, Jev (on the commodity default model) rates
the work as conforms, contradicts or not applicable. A **finding** is a contradiction, or any rating Jev is
not confident about (marked uncertain). Work with no file list, such as a design document or a ticket,
first goes through one relevance pass, so ADRs that clearly don't apply are skipped. Jev is rarely
confident about abstract text, so only likely contradictions block by default. Uncertain findings stay in
the report for you to review.

Jev never passes or fails anything by itself. With no findings the check passes. Under `enforce`, a likely
contradiction stops the stage until you decide; uncertain findings are listed for you to review but do not
block unless you set `flagUncertain: true`.

### Calibration, compiled checks and pair selection (ADR-0019)

Before model conformance questions, the gate runs compiled checks first, then calibrates and selects the remaining pairs.

1. **Canary examples.** A rule may carry one example that follows it and one that breaks it:

   ```yaml
   rules:
     - id: R1
       text: Source code never imports from dist/.
       examples:
         conforms: import {x} from './src/x.ts'
         contradicts: import {x} from '../dist/x.js'
       checks:
         - kind: forbid_import
           module: '../dist/*'
           paths: ['src/**']
       complete: true
   ```

   The judge sees both examples first. If it does not score the first `conforms` and the
   second `contradicts`, the rule is listed under **Not checkable as written**, with both
   verdicts, and is not judged. Rewrite the rule or its examples. Such a rule never blocks
   and never makes the run inconclusive. A MADR or Nygard ADR gives its examples in an
   `## Examples` section, with `### Conforms` and `### Contradicts` subsections. `adr lint`
   warns `ADR_RULE_NO_EXAMPLES` for an accepted rule without them, and `adr scope --draft`
   writes stubs.
2. **Compiled checks.** `checks` run with no model call. The kinds are:
   - `forbid_import`
   - `require_import`
   - `forbid_pattern`
   - `require_pattern`
   - `name_pattern` (target `file`, `function` or `class`)

   Each can take `paths` globs. A violation is a certain `contradicts` finding with its
   file and lines. With `complete: true`, a file that passes every check conforms without
   a judge call.
3. **Pair selection.** Each remaining rule/file pair first gets a cheap relevance question.
   Only a confident *no* drops it, and a pair whose ADR the change cites is always kept. Above
   `adr.reverseThreshold` pairs (default 400), selection runs per changed file instead,
   over its candidate rules.

All three stages are on by default:

| Key | Values | Default |
| --- | --- | --- |
| `adr.calibrate` | `true`, `false` | `true` |
| `adr.compiled` | `true`, `false` | `true` |
| `adr.pairSelection` | `auto`, `relevance`, `reverse`, `off` | `auto` |
| `adr.reverseThreshold` | a number | `400` |

`--no-relevance` turns selection off. The JSON result reports `calibration`, `compiled` and
`pairSelection`, and the report prints one line for each.

### NO_DISCRIMINATION

A check that asks enough questions but gets almost no decisive answers cannot support a PASS. When
`checked >= adr.minDiscriminationCells` (default `10`) and `uncertain / checked >=
adr.maxUncertainRatio` (default `0.9`), the result is inconclusive instead. It carries a `discrimination`
object and an `inconclusiveReason` beginning `NO_DISCRIMINATION:` that names the checked and uncertain counts:

```json
"discrimination": { "checked": 12, "uncertain": 11, "ratio": 0.9167, "noDiscrimination": true },
"inconclusive": true,
"inconclusiveReason": "NO_DISCRIMINATION: 11 of 12 checked cells were uncertain"
```

`junior adr check` exits 2 for an inconclusive result, the per-lane `adr-gate.md` shows a
`NO_DISCRIMINATION` banner, and an automatic run reports its ADR gate as inconclusive. Any contradiction, or
an uncertain ratio below the configured threshold, keeps the previous decisive behaviour.

## Deciding

```bash
junior adr decide <finding> --override --reason "<why this exception is acceptable>"
junior adr decide <finding> --amend --adr ADR-NNNN  # Clears once the amendment ADR is accepted
junior adr decide <finding> --revise     # the work goes back to be changed
```

Every decision is appended to `.junior/adr-decisions.jsonl`. Commit it so reviewers see each exception
and its reason. Copy the `F-…` ID from the finding row of the check you reviewed. These IDs bind to
the rule, target, and reported evidence. Rerun older reports that show positional IDs such as `F1`.
New finding-level overrides require reconfirmation when checked evidence or the ADR changes; the earlier applicable decision is shown. Finding IDs from earlier checks remain available in the local findings archive when they have not yet been decided. The ledger itself does
not change the implementation subject. An override covers one deliverable. A decision that is not standing clears only findings
that match it on three counts:
- the same stage;
- a verdict it covers (an override of an `uncertain` finding does not clear a later `contradicts`);
- the same check subject or deliverable.

A pre-0.24 decision recorded with neither subject nor deliverable no longer clears findings; record it
again.

To withdraw a decision, append a revocation. The ledger stays append-only:

```bash
junior adr decide --revoke adrd-0123456789ab --by "<who>" --reason "<why>"
```
 A standing override (`--standing --expires <date>` or
`--expires until-adr-change`) also applies to later runs for its recorded stage and subject or deliverable until it lapses, and the next run then flags the
finding again, citing the lapsed decision. A ticket-stage decision is shown again at design and
implementation for the same work, so you can confirm it in one step.

### Deciding for a whole rule or ADR

A large change can flag one rule on hundreds of files. To decide them together, name the ADR and rule
instead of a finding:

```bash
junior adr decide --adr ADR-0067 --rule D3 --override --reason "<why>"
junior adr decide --adr ADR-0067 --rule D3 --amend --amendment ADR-0070
junior adr decide --adr ADR-0067 --rule D3 --override --reason "<why>" --standing --expires until-adr-change
junior adr decide --adr ADR-0067 --revise     # without --rule: every rule of ADR-0067
```

In this form `--adr` names the ADR being decided, so an amendment names its proposed ADR with
`--amendment`. The ADR id and rule id must match the ADR files exactly. The decision is stored as one ledger
entry whose `target` is `*` (and whose `ruleId` is also `*` without `--rule`). It covers every finding of
that rule in the last check and any target a later check flags for the same rule. Like a per-finding
decision, it applies to the same deliverable, or, with `--standing --expires`, to later runs within that recorded stage and scope until it
lapses. An explicitly unscoped standing rule can govern future work within its selected stage. The latest matching entry wins, so a later per-finding decision still overrides it for its own
target. The command prints the decision id and how many findings of the last check it covers. If the last
check has no finding for that rule, it refuses unless the decision is standing; with no check to read the
stage from, pass `--stage design|implementation|ticket`.

Agents never record a decision. When a check reports findings, they stop and show them to you.

## Tickets

Ticket checks use GitHub Issues by default (through `gh`) or Jira (`tickets.provider: "jira"`, with
credentials from `JIRA_EMAIL` and `JIRA_API_TOKEN`). Ticket text is treated as untrusted data and never as
instructions. Set `tickets.redact` patterns to strip anything sensitive before it is sent. Junior posts or
labels tickets only with `--post` or `tickets.writeBack: true`.
