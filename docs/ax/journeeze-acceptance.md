# Journeeze test-tenant evidence

On December 17 the user authorized Journeeze as its own test tenant. A dedicated local Docker project ran the actual Journeeze service at source commit `080fa4a197d5789dfd3dd1e035100d7cf0674b5b`, with a fresh PostgreSQL database, synthetic tenant and project, scoped MCP service grant, and separately provisioned test consent. The service readiness check returned HTTP 200. The bridge used loopback and a test-only service key.

Observed results from Junior against the service:

- Published help returned the Record a verdict guide and the Work job catalog returned 20 imported jobs.
- Existing approved synthetic catalog fixture `record-verdict` / `verdict-fast` imported successfully. The scoped feedback intake accepted an observation anchored to those identifiers.
- Sending the same observation through separate outboxes acknowledged both submissions and produced one database event.
- Revoked test consent produced a structured `consent_required` rejection and Junior retained the event as blocked. Restoring consent and running `junior feedback retry <outbox> <tenant> <project> <event-id>` followed by `junior feedback drain` delivered the same event successfully.

- Two synthetic collector reports were classified via the existing local Jev test fake and clustered by the actual service. Junior read the resulting Work item through a content-hash-bound synthetic playbook fixture. CLI and MCP execution independently verified state 1. Changing the expected state to 10 produced `executed-unverified` and CLI exit 1.

Prior cross-product live acceptance is recorded in [Junior PR #345](https://github.com/matt-cochran/junior/pull/345), [Jevitate PR #899](https://github.com/matt-cochran/jevitate/pull/899), and [Journeeze PR #925](https://github.com/matt-cochran-products/journeeze-saas/pull/925). These document actual tenant OAuth/service-key checks, approved published help, replay and mismatch outcomes. The reviewer-operated pilot remained pending. The local staging sandbox's approved human catalog could be exported, but it had no approved playbooks to export. Full agent catalog approval and human reviewer pilot measurements remain outstanding for #341.

Regression evidence is in `ax/feedback.test.ts`, `ax/playbook-runner.test.ts` and `ax/recovery.test.ts`.
