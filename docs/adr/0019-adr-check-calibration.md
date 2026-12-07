---
id: ADR-0019
title: ADR check calibration - canary examples, compiled checks, relevance before conformance, reverse selection
status: accepted
date: 2026-12-07
supersedes: []
applies_to:
  - adr-gate.ts
  - adr-gate-prepare.ts
  - adr-canary.ts
  - adr-compiled.ts
  - adr-relevance.ts
  - adr-pairs.ts
  - adr.ts
  - adr-foreign.ts
  - adr-config.ts
rules:
  - id: R1
    text: Before a rule with examples is judged against any subject, the judge sees its conforming and contradicting example. A rule is checked only when the conforming example is judged conforms (or not_applicable) and the contradicting example contradicts; otherwise it is reported as not checkable as written with both verdicts, it is not judged, it never blocks and it never makes the run inconclusive. A rule without examples is judged as before and adr lint warns about it.
    examples:
      conforms: A rule "Source code never imports from dist/" with examples "import {x} from './src/x.ts'" and "import {x} from '../dist/x.js'" that the judge scores conforms and contradicts.
      contradicts: A rule whose two examples both come back uncertain is still judged against every changed file and floods the run with uncertain findings.
  - id: R2
    text: A rule's deterministic checks (forbid_import, require_import, forbid_pattern, require_pattern, name_pattern, each with optional path globs) run before any model call. A violation is a contradicts finding with its file and lines at probability 1; when the rule is marked complete and every applying check passes, the pair conforms with no model call; anything else goes to the judge.
  - id: R3
    text: Before conformance, each remaining rule/subject pair is selected for relevance and only a confident no drops it; a pair whose ADR the subject cites is never dropped, while path-scoped pairs - the normal case - go through selection; subjects without files keep the ADR-level relevance filter of ADR-0018 R3. Above adr.reverseThreshold pairs (default 400) selection runs subject-major - one question per changed subject over its candidate rules - so a large change is judged on the decisions it touches. A failed selection call keeps its pairs.
  - id: R4
    text: The result reports calibration (calibrated, uncheckable with reasons, uncalibrated, errors), compiled (contradicts, conforms, undecided) and pairSelection (mode, considered, kept, dropped, failed); the discrimination ratio is computed over judged cells only. adr.calibrate, adr.compiled, adr.pairSelection (auto|relevance|reverse|off) and adr.reverseThreshold configure the stages; --no-relevance turns selection off.
---

# ADR-0019: ADR check calibration

## Context

ADR-0018 judges every accepted rule against every subject in scope. The 0.23 precision
work made that cheaper and more precise:
- full rule text;
- path and symbol scope;
- generated files excluded;
- a ratio over applicable cells.

One structural fault remained. When the judge cannot discriminate a rule, every cell comes
back `uncertain`. The run then reports NO_DISCRIMINATION or goes inconclusive, and nobody
can tell that apart from "the change is unrelated". It also costs one model cell per
rule × file, which reached about 18,000 cells on a large PR.

## Decision

Mistake-proof the check at its source, then spend the judge only where it is needed. The
stages run in order inside the gate's plan step:
1. canary calibration (R1);
2. compiled checks (R2);
3. relevance or reverse selection (R3);
4. conformance on what is left.

## Consequences

- An unjudgeable rule is named and its author is asked to rewrite it. It no longer
  invalidates the rest of the run.
- Rules that can be expressed mechanically (imports, names, patterns) cost nothing to
  check, and their findings are certain.
- `uncertain` means an ambiguous applicable case.
- Large changes cost tens of pairs, not thousands.
- Calibration costs two cells per rule with examples. Results are cached by rule hash, so
  that cost is paid once per rule version.
- Relevance adds one cheap cell per surviving pair. Reverse selection adds one cell per
  candidate rule per subject. Both are bounded by the same transport budget and retries.
