import { resolveOpenRouterApiBase } from './openrouter-endpoint.ts';
// ---------------------------------------------------------------------------
// Named gateways for Jev (ADR-0006).
//
// One per-kind table resolves the base URL, the ordered key sources and the
// Jev model-id mapping. `openrouter` keeps the Pi `registry.classify` transport
// that Junior uses today; `typesafe` calls the TypeSafe systemone endpoint
// directly. Adding a kind (for example `litellm`) is a table row plus its
// model-id mapping; call sites do not change.
//
// No key value is ever included in an error, receipt, run record, doctor
// output or log (ADR-0006 R5). Resolution reads the environment first and the
// Pi `auth.json` entry second, never throws on a missing or malformed file.
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { openRouterAuthPath } from './billing.ts';
import type { DataPolicy } from './data-policy.ts';

export type GatewayKind = 'openrouter' | 'typesafe';

export const GATEWAY_KINDS: readonly GatewayKind[] = ['openrouter', 'typesafe'];

export type Gateway = {
  baseUrl: string;
  /** Environment variable consulted first for this gateway's key. */
  keyEnv: string;
  /** Alternate environment names, in priority order after keyEnv. */
  keyAliases?: readonly string[];
  /** Entry name under the Pi `auth.json` document consulted second. */
  authKey: string;
  /** Jev model id sent to this gateway. */
  jevModel: string;
  /** `pi` uses the Pi registry classifier; `http` calls the gateway directly. */
  jevTransport: 'pi' | 'http';
  /** #308: what this gateway accepts for one Jev call, and how it says no. */
  jev: JevProviderCapabilities;
};

/** #308: how a failed Jev call is read. `too_large` is split, `rate_limited`
 * and `transient` are retried with backoff, `auth` stops the run, the rest
 * become `error` cells. None of them is ever a verdict. */
export type ProviderErrorKind = 'too_large' | 'rate_limited' | 'auth' | 'transient' | 'malformed' | 'unknown';

/** One error class: HTTP statuses (when the transport reports one) or message patterns. */
export type ProviderErrorRule = { statuses: readonly number[]; patterns: readonly RegExp[] };

export type ProviderErrorTaxonomy = Record<'too_large' | 'rate_limited' | 'auth' | 'transient', ProviderErrorRule>;

/**
 * #308: a Jev provider's request limits, pacing and error taxonomy, declared
 * once per gateway. Batch planning, the request budget, retries, pacing,
 * `junior doctor` and the plan estimate all read these values; a project can
 * override the numbers with `jev.limits` in delivery.config.json.
 */
export type JevProviderCapabilities = {
  /** Input limit of one request in tokens. */
  maxInputTokens: number;
  /** Characters per token used to size requests; low on purpose, so token use is overestimated. */
  charsPerToken: number;
  /** Share of the input limit a request may fill, leaving room for the gateway's own prompt. */
  budgetRatio: number;
  /** Requests in flight at once. */
  maxConcurrency: number;
  /** Minimum milliseconds between request starts. */
  minIntervalMs: number;
  /** One attempt is abandoned (and counted transient) after this long. */
  requestTimeoutMs: number;
  /** Attempts per request for retryable errors (rate_limited, transient, malformed), first included. */
  maxAttempts: number;
  /** Exponential backoff base and cap, before jitter. */
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** A Retry-After longer than this is capped (the attempt still waits, then retries). */
  maxRetryAfterMs: number;
  /** Typical latency of one call, for the plan's ETA. */
  typicalLatencyMs: number;
  /** Price per million input tokens in USD, for the plan's cost estimate; null when unknown. */
  usdPerMillionInputTokens: number | null;
  /** How this provider reports each failure class. */
  errors: ProviderErrorTaxonomy;
};

/** Message patterns every provider shares; a gateway row adds its own. */
const COMMON_ERRORS: ProviderErrorTaxonomy = {
  too_large: {
    statuses: [413],
    patterns: [/max_tokens_exceeded/i, /context_length_exceeded/i, /maximum context length/i, /too many (input )?tokens/i, /prompt is too long/i, /request (entity )?too large/i],
  },
  rate_limited: {
    statuses: [429],
    patterns: [/rate.?limit/i, /too many requests/i, /\b(?:HTTP|status|error)\s*\(?429\b/i, /quota exceeded/i],
  },
  auth: {
    statuses: [401, 403],
    patterns: [/\b(?:HTTP|status|error)\s*\(?40[13]\b/i, /invalid api key/i, /unauthori[sz]ed/i, /authentication failed/i, /permitted hostnames only/i],
  },
  transient: {
    statuses: [408, 425, 500, 502, 503, 504, 520, 522, 524, 529],
    patterns: [/\b(?:HTTP|status|error)\s*\(?5\d\d\b/i, /timed? ?out/i, /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|network error/i, /overloaded/i, /temporarily unavailable/i],
  },
};

function withErrors(extra: Partial<ProviderErrorTaxonomy>): ProviderErrorTaxonomy {
  const merged = {} as ProviderErrorTaxonomy;
  for (const kind of Object.keys(COMMON_ERRORS) as (keyof ProviderErrorTaxonomy)[]) {
    merged[kind] = {
      statuses: [...COMMON_ERRORS[kind].statuses, ...(extra[kind]?.statuses ?? [])],
      patterns: [...COMMON_ERRORS[kind].patterns, ...(extra[kind]?.patterns ?? [])],
    };
  }
  return merged;
}

export const GATEWAYS: Record<GatewayKind, Gateway> = {
  openrouter: {
    baseUrl: 'https://openrouter.ai/api',
    keyEnv: 'OPENROUTER_API_KEY',
    authKey: 'openrouter',
    jevModel: 'typesafe/jev-1.13',
    jevTransport: 'pi',
    jev: {
      // Pi's catalog lists typesafe/jev-1.13 on OpenRouter with a 262,144-token
      // context window; the classifier's own catalog value wins when lower.
      maxInputTokens: 262_144,
      charsPerToken: 3,
      budgetRatio: 0.75,
      maxConcurrency: 4,
      minIntervalMs: 100,
      requestTimeoutMs: 60_000,
      maxAttempts: 5,
      backoffBaseMs: 1_000,
      backoffMaxMs: 30_000,
      maxRetryAfterMs: 120_000,
      typicalLatencyMs: 2_500,
      // Pi catalog price for typesafe/jev-1.13 (input only; output is free).
      usdPerMillionInputTokens: 0.042,
      errors: withErrors({
        // OpenRouter reports the upstream's refusal in the message text.
        rate_limited: { statuses: [], patterns: [/\b429\b/] },
        transient: { statuses: [], patterns: [/\b50[234]\b/, /provider returned error/i] },
      }),
    },
  },
  typesafe: {
    baseUrl: 'https://api.typesafe.ai',
    keyEnv: 'TYPESAFE_JEV_API_KEY',
    keyAliases: ['TYPESAFE_API_KEY'],
    authKey: 'typesafe',
    jevModel: 'jev-latest',
    jevTransport: 'http',
    jev: {
      // Measured 2026-11-29 against jev-latest (jev-1.14.0): a 31,989-token
      // request was answered, a ~35k one refused with HTTP 400
      // max_tokens_exceeded. GET /v1/models publishes no limit.
      maxInputTokens: 32_768,
      charsPerToken: 3,
      budgetRatio: 0.75,
      // #308: an unpaced large check got HTTP 429 api_usage_error on 452 of
      // 2094 calls, so requests are paced and bounded.
      maxConcurrency: 4,
      minIntervalMs: 250,
      requestTimeoutMs: 60_000,
      maxAttempts: 6,
      backoffBaseMs: 1_000,
      backoffMaxMs: 30_000,
      maxRetryAfterMs: 120_000,
      typicalLatencyMs: 2_500,
      usdPerMillionInputTokens: 0.042,
      errors: withErrors({
        // HTTP 400 {"detail":{"error_type":"max_tokens_exceeded"}} is matched by the common too_large patterns.
        // HTTP 429 api_usage_error "Rate limit exceeded. Please retry shortly."
        rate_limited: { statuses: [], patterns: [/api_usage_error/] },
      }),
    },
  },
};

/** Reject any kind not in the table, naming the allowed kinds (R2). */
export function validateGatewayKind(kind: unknown): GatewayKind {
  if (typeof kind !== 'string' || !(GATEWAY_KINDS as readonly string[]).includes(kind)) {
    throw Error(`Invalid gateway kind ${String(kind)} (expected ${GATEWAY_KINDS.join(' or ')})`);
  }
  return kind as GatewayKind;
}

export type GatewayDeps = {
  /** Injected environment; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Injected auth-file reader; defaults to `fs.readFileSync(path, 'utf8')`. */
  readAuthFile?: (path: string) => string;
  /** Injected auth path; defaults to `openRouterAuthPath(env)`. */
  authPath?: string;
  /** A validated data-destination policy; paths that cannot carry it are refused (ADR 0017 R3). */
  policy?: DataPolicy | null;
};

/** Read one `auth.json` entry using the same shape rules as billing.ts's
 * `readOpenRouterAuthFile` (`api_key`/`api` with `key`, or `oauth` with
 * `access`). Never throws on a missing, unreadable or malformed file. */
function readAuthEntry(authPath: string, authKey: string, readFile: (path: string) => string): string | null {
  try {
    const parsed = JSON.parse(readFile(authPath));
    const c = parsed?.[authKey];
    if (!c || typeof c !== 'object') return null;
    if ((c.type === 'api_key' || c.type === 'api') && typeof c.key === 'string' && c.key.trim()) return c.key.trim();
    if (c.type === 'oauth' && typeof c.access === 'string' && c.access.trim()) return c.access.trim();
  } catch { /* absent, unreadable or malformed auth is simply no key */ }
  return null;
}

/** Resolve one gateway's key: environment first (trimmed, non-blank), then the
 * Pi `auth.json` entry. Returns null when neither source yields a key. */
export function resolveGatewayKey(kind: GatewayKind, deps: GatewayDeps = {}): string | null {
  const gateway = GATEWAYS[validateGatewayKind(kind)];
  const env = deps.env ?? process.env;
  for (const name of [gateway.keyEnv, ...(gateway.keyAliases ?? [])]) {
    const fromEnv = env[name];
    if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim();
  }
  const readFile = deps.readAuthFile ?? ((path: string) => readFileSync(path, 'utf8'));
  const authPath = deps.authPath ?? openRouterAuthPath(env);
  return readAuthEntry(authPath, gateway.authKey, readFile);
}

export type JevProvider = 'auto' | 'openrouter' | 'typesafe';

export function validateJevProvider(v: unknown): JevProvider {
  if (v !== 'auto' && v !== 'openrouter' && v !== 'typesafe') {
    throw Error(`Invalid jev.provider ${String(v)} (expected auto, openrouter or typesafe)`);
  }
  return v;
}

/** An explicit Jev provider whose key is missing (R4). The message names the
 * provider and its key environment variable, never a key value (R5). */
export class GatewayError extends Error {
  readonly code = 'jev_provider_key_missing' as const;
  constructor(provider: JevProvider, keyEnv: string) {
    super(`Jev provider ${provider} requires ${keyEnv} to be configured`);
    this.name = 'GatewayError';
  }
}

export type ResolvedJevGateway = {
  kind: GatewayKind;
  baseUrl: string;
  model: string;
  transport: 'pi' | 'http';
  key: string;
};

function build(kind: GatewayKind, key: string, env?: NodeJS.ProcessEnv): ResolvedJevGateway {
  const gateway = GATEWAYS[kind];
  const baseUrl = kind === 'openrouter' ? resolveOpenRouterApiBase(env).replace(/\/v1$/, '') : gateway.baseUrl;
  return { kind, baseUrl, model: gateway.jevModel, transport: gateway.jevTransport, key };
}

/** A path that cannot express the routing preferences is refused while a
 * policy is set, unless the policy explicitly lists it (ADR 0017 R3). */
function assertPolicyCovers(kind: GatewayKind, policy: DataPolicy | null | undefined): void {
  if (!policy || kind !== 'typesafe') return;
  if (policy.allowUncovered?.includes('typesafe')) return;
  throw new Error("data_policy_unsatisfied: TypeSafe direct path cannot carry the OpenRouter data policy; list 'typesafe' in allowUncovered to permit it");
}

/** Resolve the Jev gateway. `auto` prefers `typesafe` when its key resolves,
 * otherwise `openrouter`, otherwise null. An explicit provider without its key
 * throws GatewayError rather than silently switching paid paths (R4). */
export function resolveJevGateway(provider: JevProvider = 'auto', deps: GatewayDeps = {}): ResolvedJevGateway | null {
  if (provider === 'auto') {
    const typesafe = resolveGatewayKey('typesafe', deps);
    if (typesafe) {
      assertPolicyCovers('typesafe', deps.policy);
      return build('typesafe', typesafe);
    }
    const openrouter = resolveGatewayKey('openrouter', deps);
    return openrouter ? build('openrouter', openrouter, deps.env) : null;
  }
  const key = resolveGatewayKey(provider, deps);
  if (!key) throw new GatewayError(provider, GATEWAYS[provider].keyEnv);
  assertPolicyCovers(provider, deps.policy);
  return build(provider, key, deps.env);
}

/** Environment overrides a companion spawn inherits: the OpenRouter key and,
 * when it resolves, the TypeSafe key. Empty when no gateway key resolves. */
export function companionGatewayEnv(deps: GatewayDeps = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const openrouter = resolveGatewayKey('openrouter', deps);
  if (openrouter) out.OPENROUTER_API_KEY = openrouter;
  const typesafe = resolveGatewayKey('typesafe', deps);
  if (typesafe) {
    out.TYPESAFE_JEV_API_KEY = typesafe;
    out.TYPESAFE_API_KEY = typesafe;
  }
  return out;
}
