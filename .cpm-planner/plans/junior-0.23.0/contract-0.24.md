# 0.24.0 contract: ADR check calibration (ADR 0019)

Base: `integration/0.23.0`, with every 0.23 lane merged (`a943667` and later). Shared rules from
`contract.md` §0 still apply:
- functions ≤100 lines, ≤7 params, nesting ≤6;
- no new dependency;
- tests use `node:test` and are registered by CAND;
- no network in tests.

## 0. Problem and decision

The 0.23 precision fixes (full rule text, path and symbol scope, generated files excluded,
ratio over applicable cells) reduce noise, but the gate keeps one structural fault. A rule the
judge cannot discriminate makes every cell `uncertain`, and the run then reports
NO_DISCRIMINATION or inconclusive. That outcome cannot be told apart from "the change is
unrelated".

ADR 0019 decides four mechanisms, applied in this order inside `planGate`:

1. **Canary calibration (mistake-proofing).** A rule may carry two examples, `conforms` and
   `contradicts`. Before any subject is judged, the judge sees both examples.
   - The rule is **calibrated** when the conforming example is judged `conforms` (or
     `not_applicable`) and the contradicting example is judged `contradicts`.
   - Otherwise it is **uncheckable**, with a reason. Its cells are not judged, it is reported
     as "not checkable as written: rewrite the rule", and it never blocks and never makes the
     run inconclusive.
   - A rule without examples is **uncalibrated** and judged as before. `adr lint` warns about it.
2. **Compiled checks.** A rule may carry deterministic `checks`. They run with no model.
   - A violation is a `contradicts` finding with evidence lines and probability 1.
   - When `complete: true` and every check passes, the rule conforms without a model call.
   - Anything else goes on to the judge.
3. **Relevance, then conformance.** Below the reverse threshold, each remaining (rule,
   subject) pair first gets a cheap relevance question. Only a confident `no` drops the pair.
   Pairs whose ADR the subject cites are never dropped; path-scoped pairs are the normal case and go through selection (subjects without files keep the ADR-level relevance filter). `uncertain` now
   means an ambiguous applicable case.
4. **Reverse selection for big changes.** When the remaining pairs exceed `reverseThreshold`
   (default 400), there is one choice question per subject instead: "which of these candidate
   decisions does this change make or touch?", over the candidate rules for that subject.
   Only the chosen pairs and the forced pairs are judged.

Configuration lives in `adr` inside `delivery.config.json`:
- `calibrate` (default `true`);
- `compiled` (default `true`);
- `pairSelection`: `"auto"` (default), `"relevance"`, `"reverse"` or `"off"`;
- `reverseThreshold` (default 400).

`--no-relevance` keeps its meaning and maps to `pairSelection: "off"`.

## 1. Seams landed by C2 (manager; lanes do not edit these files except as owned below)

### adr.ts (types only; parsing is L-SCHEMA)

```ts
export interface AdrRuleExamples { conforms: string; contradicts: string }
export type CompiledCheck =
  | {kind: 'forbid_import'; module: string; paths?: string[]}
  | {kind: 'require_import'; module: string; paths?: string[]}
  | {kind: 'forbid_pattern'; pattern: string; flags?: string; paths?: string[]}
  | {kind: 'require_pattern'; pattern: string; flags?: string; paths?: string[]}
  | {kind: 'name_pattern'; target: 'file' | 'function' | 'class'; pattern: string; paths?: string[]};
export interface AdrRule {
  id: string; text: string;
  examples?: AdrRuleExamples;
  checks?: CompiledCheck[];
  /** The checks fully express the rule: all passing means conforms. */
  complete?: boolean;
}
```

### adr-pairs.ts (new, C2; shared types and the pair key)

```ts
export interface GatePair { adr: Adr; rule: AdrRule; subject: GateSubject; forced: boolean }
export function pairKey(adrId: string, ruleId: string, target: string): string; // `${adrId}/${ruleId}@${target}`
export type ExampleVerdict = 'conforms' | 'contradicts' | 'not_applicable' | 'uncertain' | 'error';
/** Judge one rule against one example text; the gate supplies it (same scale as conformance). */
export type ExampleJudge = (adr: Adr, rule: AdrRule, example: string) => Promise<{verdict: ExampleVerdict; probability: number | null}>;
/** One relevance bool per pair; a missing key means unknown (kept). */
export type RelevanceJudge = (pairs: readonly GatePair[]) => Promise<Map<string, 'yes' | 'no' | 'unknown'>>;
/** One choice per subject among candidate rules; null means the call failed (keep all). */
export type ReverseJudge = (subject: GateSubject, candidates: readonly GatePair[]) => Promise<Set<string> | null>;
```

### adr-canary.ts (L-CANARY implements; C2 lands an identity stub)

```ts
export type CalibrationState = 'calibrated' | 'uncheckable' | 'uncalibrated' | 'error';
export interface RuleCalibration { adrId: string; ruleId: string; state: CalibrationState; reason?: string }
export interface CalibrationCache { get(key: string): RuleCalibration | undefined; set(key: string, value: RuleCalibration): void }
export async function calibrateRules(
  rules: readonly {adr: Adr; rule: AdrRule; adrHash: string}[],
  judge: ExampleJudge,
  options?: {cache?: CalibrationCache},
): Promise<RuleCalibration[]>;
```

Contract:
- One entry per input rule, in input order.
- No examples: `uncalibrated`, and the judge is not called.
- Conforming example judged `conforms` or `not_applicable`, and contradicting example judged
  `contradicts`: `calibrated`.
- Either judge call returns `error`: `error`. The rule is judged as uncalibrated, and the error
  is never cached.
- Otherwise: `uncheckable`, with
  `reason = "conforming example judged <v1>, contradicting example judged <v2>"`.
- The cache key is `sha256(adrHash + ruleId + conforms + contradicts)`. A hit makes no judge call.
- Example judge calls run concurrently, bounded by 4.
- Stub: every rule `uncalibrated`.

### adr-compiled.ts (L-COMPILED implements; stub returns undecided)

```ts
export type CompiledOutcome =
  | {verdict: 'contradicts'; file: string; startLine: number; endLine: number; check: CompiledCheck; message: string}
  | {verdict: 'conforms'}
  | null; // undecided: judge it
export function runCompiledChecks(
  rule: AdrRule,
  subject: GateSubject,
  readSource: (path: string) => string | null,
): CompiledOutcome;
```

Contract:
- Only `subject.files` are inspected. A subject with no files is undecided.
- `paths` globs limit which files a check applies to. Use `adr-config.ts` glob semantics
  (`excludeMatcher` style).
- Imports: ES `import ... from 'm'`, `export ... from 'm'`, `require('m')`, `import('m')`, C#
  `using m;`, and Python `import m` / `from m import`.
  - A `module` ending in `/*` matches by prefix.
- Patterns are JS regex source with `flags`; `g` is ignored. A match is reported at its first
  line.
- `name_pattern`: `file` tests the basename. `function` and `class` test declared names found
  by the existing symbol extraction (`adr-units.ts`).
- The first violation, in check order then file order, is the outcome.
- No violation, `complete: true` and at least one check applied to a file: `conforms`.
  Otherwise `null`.
- An invalid regex never throws. The check is skipped and the outcome is `null`.

### adr-relevance.ts (L-RELEVANCE implements; stub keeps everything)

```ts
export interface PairSelection {
  kept: GatePair[];
  mode: 'off' | 'relevance' | 'reverse';
  dropped: {irrelevant: number; reverse: number};
  /** Judge calls that failed; their pairs were kept. */
  failed: number;
}
export async function selectPairs(
  pairs: readonly GatePair[],
  judges: {relevance: RelevanceJudge; reverse: ReverseJudge},
  options: {mode: 'auto' | 'relevance' | 'reverse' | 'off'; reverseThreshold: number},
): Promise<PairSelection>;
```

Contract:
- `auto` resolves to `reverse` when `pairs.length > reverseThreshold`, otherwise to
  `relevance`.
- Forced pairs are always kept and never sent to a judge.
- `relevance`: drop a pair only on `no`; keep `unknown` and missing keys.
- `reverse`: group pairs by subject target. One ReverseJudge call per subject with that
  subject's unforced pairs. Keep the chosen pair keys; on `null`, keep all of that subject's
  pairs.
- `kept` preserves input order.
- Stub: `{kept: [...pairs], mode: 'off', dropped: {irrelevant: 0, reverse: 0}, failed: 0}`.

### adr-gate.ts wiring (C2)

`planGate`, after `languageScoped` per rule:
1. Build `GatePair[]`.
2. `calibrateRules` over the distinct rules (when `adr.calibrate !== false` and a classifier
   exists). Drop the pairs of `uncheckable` rules.
3. `runCompiledChecks` per pair (when `adr.compiled !== false`).
   - `contradicts` → a finding through `cellFinding` with probability 1, confidence `high`,
     evidence and location `{level: 'file', file}`.
   - `conforms` → tally conforms.
   - Either one drops the pair from judging.
4. `selectPairs` over the remaining pairs. The old file-less `irrelevanceMap` stays for
   subjects without files.
5. `planRule` only for the kept subjects of each rule.

The judges are built in `adr-gate.ts` from `analyze`, with the existing scales and transport:
- the example judge reuses `subjectQuestion` with the example as text;
- the relevance judge asks one `yes/no` criterion per pair, batched per rule;
- the reverse judge asks one choice criterion per subject. Its items are the candidate rules,
  plus `none`.

New result fields:

```ts
calibration?: {calibrated: number; uncheckable: {adrId: string; ruleId: string; reason: string}[]; uncalibrated: number; errors: number};
compiled?: {contradicts: number; conforms: number; undecided: number};
pairSelection?: {mode: 'off' | 'relevance' | 'reverse'; considered: number; kept: number; irrelevant: number; reverse: number; failed: number};
```

`renderGateMarkdown` and the CLI summary print:
- uncheckable rules under "Not checkable as written";
- the compiled counts;
- the pair-selection line.

Discrimination is computed only over judged cells; uncheckable rules are excluded.

## 2. Lanes

| Lane | Owns | Verify |
|---|---|---|
| L-CANARY | adr-canary.ts, adr-canary.test.ts | `node --env-file=test.env --test adr-canary.test.ts` |
| L-COMPILED | adr-compiled.ts, adr-compiled.test.ts | `node --env-file=test.env --test adr-compiled.test.ts` |
| L-RELEVANCE | adr-relevance.ts, adr-relevance.test.ts | `node --env-file=test.env --test adr-relevance.test.ts` |
| L-SCHEMA | adr.ts (parsing), adr.test.ts, adr-foreign.ts, adr-foreign.test.ts, adr-cli-scope.ts | `node --env-file=test.env --test adr.test.ts adr-foreign.test.ts adr-cli.test.ts` |

L-SCHEMA details:
- Junior front matter `rules:` entries accept `examples: {conforms, contradicts}`, `checks:
  [...]` and `complete: true`. Invalid shapes are dropped from the rule, with an `adr lint`
  error, and are never fatal to loading.
- A MADR or Nygard ADR may have an `## Examples` section with `### Conforms` and
  `### Contradicts` (fenced or plain text). This attaches to rule D.
- `adr lint` warns `ADR_RULE_NO_EXAMPLES` for each rule of an accepted ADR without examples.
- `adr scope --draft` writes an `examples:` stub (two TODO strings) and a `checks: []` stub for
  each rule it drafts.

## 3. Integration and gate

CAND:
- merges the lanes in the order SCHEMA, COMPILED, CANARY, RELEVANCE;
- publishes `docs/adr/0019-adr-check-calibration.md` from §0 and §1;
- documents examples and checks in docs/adr-support.md;
- writes one CHANGELOG entry, 0.24.0, that covers the 0.23 work and the redesign.

GATE: the live check on a real change must show:
- calibration counts, with at least one uncheckable rule named if any exist;
- compiled counts;
- the pair-selection line;
- spend reported under the $20 cap.
