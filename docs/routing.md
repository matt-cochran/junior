# Choose where coding and Jev requests go

Junior has two separate routes. Coding runs through Pi using the project model provider. Jev evaluates
contracts and other questions using `jev.provider`. Sending Jev directly to Typesafe does not move
OpenRouter coding requests or change OpenRouter account settings.

Start with an offline explanation of the current project:

```sh
junior config routing
junior config routing --json
junior config routing --priority provider-control
junior config routing --priority one-key
```

The output names the coding default, Jev's selected and resolved destinations, endpoint, credential
source name, and any missing-key or policy blocker. It never prints a key or starts Pi or a model call.
Task overrides and approved model routing can select a coding model other than the project default.
An explicit handoff task's `jev.provider` can also override the project Jev default. OpenRouter
endpoints shown are defaults: the report does not load custom Pi provider endpoint overrides. Confirm
custom Pi configuration or run receipts when you need the effective endpoint. Junior's direct Typesafe
endpoint comes from its gateway table.
The `--priority` options only recommend a choice; they do not change configuration.

| Your priority | Jev route | Credentials when coding uses OpenRouter | Main tradeoff |
| --- | --- | --- | --- |
| Keep OpenRouter provider controls intact | Direct Typesafe (`typesafe`) | Two: OpenRouter and Typesafe | Jev has a separate credential and trust relationship. Its inputs go to Typesafe under Typesafe's terms. |
| Manage one model credential | OpenRouter (`openrouter`) | One OpenRouter credential | Jev is subject to OpenRouter account privacy and provider restrictions; assess those policies if a call is blocked. |

Direct Typesafe is a way to avoid changing broad OpenRouter account settings for Jev. It is not a
privacy guarantee. Review [Typesafe's data-processing terms](https://typesafe.ai/legal/data-processing)
for the direct destination. Coding keeps its configured route under either choice.

## Pin direct Typesafe

Store the key interactively, or supply `TYPESAFE_JEV_API_KEY` in Junior's launching environment.
`TYPESAFE_API_KEY` is also accepted; the canonical name takes precedence when both are present.

```sh
junior auth set typesafe
junior config routing --jev-provider typesafe --dry-run
junior config routing --jev-provider typesafe
```

This changes only the project's `jev.provider` field in `delivery.config.json`, preserving other Jev
settings, coding models, project policies and unrelated fields. It does not store keys, grant consent,
or modify OpenRouter account settings. A missing credential is reported as a blocker: pinned Typesafe
never falls back to OpenRouter.

```json
{
  "provider": "openrouter",
  "model": "deepseek/deepseek-v4.1-flash",
  "jev": {"provider": "typesafe"}
}
```

Jev then uses `https://api.typesafe.ai/v1/systemone` with model `jev-latest`. OpenRouter coding continues
to use its own route. Existing external-context consent and budget approvals still apply.

If `models.dataPolicy` is configured, direct Typesafe cannot express OpenRouter-specific request
constraints. Junior blocks that route unless the policy explicitly contains
`"allowUncovered": ["typesafe"]`. Review that exception before adding it; the routing setter never
adds an exception or weakens a policy for you.

## Use OpenRouter or automatic selection

```sh
junior config routing --jev-provider openrouter
junior config routing --jev-provider auto
```

`openrouter` pins Jev to OpenRouter using its credential. `auto` prefers direct Typesafe when a Typesafe
key resolves, otherwise OpenRouter. Available credentials can therefore change an automatic destination;
pin a provider when you need a stable route. Inspection reports missing credentials without attempting
the legacy Pi/OpenRouter fallback.

## Project controls and account controls have different scopes

Junior's `models.dataPolicy` constrains requests from this project. OpenRouter account privacy and
provider preferences can affect every request on that account, including other tools and projects.
Junior's offline routing report cannot verify those account settings and does not modify them.

OpenRouter documents both [provider privacy and logging controls](https://openrouter.ai/docs/guides/privacy/provider-logging)
and [provider selection](https://openrouter.ai/docs/guides/routing/provider-selection). Account training
opt-out can exclude providers that train on inputs. Jev may be blocked by a particular account policy;
it does not universally require relaxing that policy. Changing account-wide preferences to permit one
route can change other OpenRouter usage, so assess the scope first. Direct Jev avoids changing those
settings while still sending its inputs to Typesafe.

The configuration command exits successfully when it can inspect or save valid configuration, even if
the report names a missing credential or policy blocker. Invalid arguments or malformed configuration
return a nonzero exit code and are never written over.
