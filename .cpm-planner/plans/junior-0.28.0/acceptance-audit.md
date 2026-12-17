# Preliminary release baseline

Reviewed the 18 open issues at origin/dev `ace75058ace2d18187c16327041edab959f70487` (package 0.27.0). GitHub access, issue retrieval and CI history worked. The dev push test run on December 15 succeeded. This is a preliminary source-based triage; the acceptance-audit deliverable will turn it into criterion-by-criterion reproduction evidence.

| Issue | Baseline assessment | Evidence |
|---|---|---|
| #338 | Residual risk | Clarification replay exists; independent contract-clear behavior and hop contention still require original scenario proof. |
| #339 | Likely substantially fixed | PR #345, clarify.test.ts repeated start, accepted receipt and native journal cases. |
| #340 | Likely substantially fixed | PR #345 and durable replay, conflict, interrupted seeding, multi-round and journal tests; cross-process acceptance remains to be verified. |
| #341 | Partially implemented | PR #345, ax/operations.ts, approved playbooks, help, feedback host and tests. Full catalog, external tenant and guided/unguided metrics need evidence. |
| #342 | Needs reproduction | adr-gate.ts relevance and scope filters; CI-only script fixture required. |
| #343 | Likely still present | adr-gate.ts carriedForward and adr-ledger.ts cross-stage carry paths need subject-specific regression. |
| #344 | Needs reproduction | adr.ts parsing and amendment/status reporting, adr-gate.ts skip reporting. |
| #349 | Likely still present | adr-gate.ts forces retrieved ADRs into selection even when scope would drop them. |
| #352 | Likely fixed | PR #361, commit ace7505; plan-junior.test.ts tests missing/unrooted claims, copied edge description and active lines. Verify all vet categories. |
| #362 | Still present in code | worker-gates.ts throws BudgetViolation when budgetRequest cannot fit context. |
| #363 | Still present in code | clarify.ts retains generic No clarification session found error; exercise changed-contract and preflight refusal. |
| #364 | Likely still present | adr-gate.ts hashes judged units; adr-ledger.ts compares evidenceHash. |
| #365 | Still present in code | adr-ledger.ts activeDecision permits standing entries across stages without scope matching. |
| #366 | Still present in code | adr-cli-decide.ts reads latestPath only. |
| #367 | Needs reproduction | adr-cache.ts exists; ticket/design unchanged input repeated-check stability remains unproven. |
| #368 | Needs reproduction | adr-gate.ts unit evidence hashing and span construction; require original changed-header scenario fixture. |
| #369 | Still present in code | worker-outcome.ts uses accumulation-cap error for outputTruncated; budget stop report preservation needs regression. |
| #370 | Needs implementation/evidence | runtime-settings.ts has fixed REPORT_WORKFLOW_BUDGET; no verified per-item forecast/cohort assembly acceptance. |

## Executed tests

```sh
npm ci --cache /tmp/junior-npm-cache
node --env-file=test.env --test plan-junior.test.ts clarify.test.ts ax/recovery.test.ts ax/feedback.test.ts ax/playbook-runner.test.ts
```

195 passed, 0 failed. Install used a temporary cache because the default home cache is read-only. No original issue was closed on the strength of this preliminary audit. All 18 are tracked in the plan, with acceptance-only handling for already resolved issues.

## Planning assumptions

Three general agents, one frontier design/review agent, one CI resource, continuous calendar. Gate estimates include recent observed workflow elapsed times plus promotion overhead. Candidate version 0.28.0 is a proposed minor bump for report-planning capabilities. The external AX test tenant and approved Jevitate/Journeeze catalog are unverified dependencies. The three older release plan files are historical; project-wide lint detects their overlapping claims. The new plan lints clean in isolation.

## Expanded verification

781 tests passed on the unchanged baseline, including ADR ledger/CLI/gate/change/retrieval, runtime, worker gates/workflows/launch, clarification, plan validation and AX recovery/feedback/playbook suites. The refreshed GitHub issue list matches all 18 baseline issues. Exact criteria that remain unproven are retained in the targeted plan, and no issue has been closed. The external tenant, project and MCP bridge environment configuration are absent; live #341 acceptance requires an authorized environment.

All work will reuse existing modules. The initial issue-specific tests demonstrate #343, #344, #364, #365 and #366 remediation. Subsequent verification will cover the remaining gaps and release checks.
