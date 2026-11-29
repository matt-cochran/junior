# Junior 0.22.0 integration

This candidate combines PR #299 with the remaining work and verification for
issues #289, #291, #295 and #300. It also adds priority-guided routing
configuration: coding calls and Jev calls have separate destinations, keys and
tradeoffs. See [Call routing](routing.md).

The integration branch preserves PR #299's commits. All coding lanes use local
worktrees and focused checks, followed by one combined regression gate. No
ticket lane opens its own pull request or triggers CI. The tracked plan is
`.cpm-planner/plans/junior-0.22.0/main.json`.

Acceptance covers direct Typesafe routing across all Jev commands; refusal to
switch a pinned gateway when its key is absent; credential alias propagation;
project/repository approval protection and worktree/clone containment;
batch-level ADR progress and retained scaling behavior; and a passing
StructureOS structural gate. Routing recommendations never change account
settings, keys, consent or provider policies. Only an explicit
`--jev-provider` changes the project configuration.

Validation on the combined candidate:

```sh
npm ci --ignore-scripts
npm test
node scripts/smoke-installed.mjs
```

The build transpiles TypeScript and makes no typecheck claim. Package smoke
installs a local tarball and exercises the compiled CLI outside the checkout.
No live paid model call is required for these checks. A missing Typesafe key
remains a configuration blocker for real Jev calls even when code tests pass.

Publishing uses the existing staged promotion and tag-driven workflow. This
integration does not tag or publish the package; CI and the release decision
follow review of the integrated candidate.
