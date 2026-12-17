# Junior agent experience acceptance

The manager agent owns a bounded handoff and the worker agent delivers evidence within the contract. Their owner job is to deliver and recover independently checked work without duplicating side effects or bypassing authority.

| Job step | CLI surface | MCP equivalent / gap | Evidence |
|---|---|---|---|
| Discover capability and prerequisites | operations list, describe, validate; routes; doctor | junior.operations.list/describe/validate | ax/recovery.test.ts |
| Find contextual approved guidance | operations help | junior.help.search | ax/recovery.test.ts, local fallback and remote error handling |
| Plan an approved step | operations plan | junior.playbook.plan_step | ax/recovery.test.ts |
| Execute and verify a bounded operation | operations execute | junior.playbook.execute_step | ax/playbook-runner.test.ts includes authority refusal and independent Work read-back |
| Clarify and recover interrupted handoff | handoff, handoff --answers, status | junior.clarification.receipt for authorized assigned status; full handoff execution parity not established | clarify.test.ts durable journal, replay, conflict and cross-process locking |
| Record resistance and retry delivery | feedback record, feedback drain, feedback retry | configured scoped Journeeze MCP intake; local outbox CLI | ax/feedback.test.ts |
| Verify deliverable | status, independent checks, review/apply | direct hosted approved operation done checks; general review/apply parity not established | worker-continuation.test.ts, ax/playbook-runner.test.ts |

The existing implementation is from merged PR #345. The standalone CLI bridge fixture independently reads an observed Work item after execution; the scoped feedback tests verify the outbox, redaction, idempotency and refusal. The cross-process clarification and enforce-gate regressions extend that baseline. Approved Jevitate catalogs remain the source for executable guidance. The local tests demonstrate the interfaces and synthetic behavior. Full owner-job catalog approval, guided/unguided outcome and cost measurements, remain acceptance requirements for the epic. Prior live integration and fresh isolated service evidence are documented in [Journeeze test-tenant evidence](journeeze-acceptance.md).
