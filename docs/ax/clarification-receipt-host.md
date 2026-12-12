# Hosted clarification receipt lookup

A local operator can assign one existing continuation to an owner for read-only MCP access. An unassigned receipt remains local. The MCP session can read the assigned continuation's historical status. It cannot submit answers, resume work, assign ownership, or verify the current task outcome.

Start `junior operations serve` with `JUNIOR_CLARIFICATION_HOST_MODULE` and `JUNIOR_CLARIFICATION_RECEIPT_ASSIGNMENT` set to absolute paths. The assignment must be a regular file owned by the serving user with no group or other access. Set its mode to `0600`, and keep the assignment, module, and receipt under operator-controlled directories.

The assignment JSON contains exactly these fields.

| Field | Source |
|---|---|
| `continuationId` | The UUID reported by the local clarification command |
| `tenantId`, `projectId` | Trusted identifiers from the host's identity system |
| `ownerKind`, `ownerId` | Verified owner kind (`human`, `agent`, or `service`) and actor ID |
| `sessionId`, `round` | The originating session and answer round in the saved receipt |
| `receiptPath` | Absolute path to that local receipt, chosen by the operator |

The startup module exports `currentClarificationPrincipal()`. It must verify the current credential and revocation state on every call and return the verified principal, including its current grant ID, scopes, and allowed projects, or `undefined`. Do not wire a static identity from config as the production verifier. Junior does not install an identity provider for this host. Replace the assignment by restarting the serving process with a reviewed assignment.

Call `junior.clarification.receipt` with only `{"continuationId":"<uuid>"}`. The current principal must match the assigned tenant, owner kind and actor, hold `handoff:clarification:read`, and have access to the assigned project. A rotated grant can still read when those checks hold. The result contains the continuation ID and either `pending` or `accepted`.

Repeated starts use one source-checkout session lock and reuse the original batch location. Resubmitting the same answers returns the original continuation after it settles. A changed clarification seed or a different recorded decision for the same round is refused. Legacy batch lookup uses the persisted round and run number.

On an interrupted append, Junior reuses its durable acknowledgement or compares a complete projected claim with the intended claim. An authoritative absence can retry the deterministic append. Elicitation’s MCP state exposes only evidence IDs for assent or refutation. When an acknowledgement is lost, Junior can corroborate the exact payload from the managed local Elicitation installation’s native journal. It binds that recovery to the registered project HOP, the verified installed binary, and the same native directory supplied to the companion at spawn. The journal must be a complete, bounded, stable file owned by the serving UID under the HOP directory. Junior compares the unique persisted event field for field and refuses a different payload.

A projected ID, legacy receipt without a journal binding, custom or injected companion, unsupported or partial journal, or changed HOP binding leaves an otherwise unverified append pending. Journal recovery reads local state without returning evidence text and does not grant permission to submit an answer.
