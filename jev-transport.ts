// ---------------------------------------------------------------------------
// #308: the Jev request budget and the resilient transport.
//
// Two guarantees, for every provider in the gateway table:
//
// 1. An oversized request cannot be sent. A request is a `BudgetedRequest`,
//    made only by `budgetRequest`, which measures the serialized request
//    against the provider's declared budget and refuses one that does not fit.
//    `JevTransport.send` accepts only that type and measures it again before
//    the network call, so a request mutated after measuring, or one built
//    around the type, fails with `BudgetViolation` (a programming error that
//    tests catch), never with a provider HTTP 400.
// 2. A failed call is never a verdict. The transport reads every failure
//    through the provider's error taxonomy (`gateway.ts`), retries rate limits
//    and transient errors with bounded exponential backoff and jitter (and
//    honours Retry-After), paces request starts and bounds concurrency, and
//    returns the final failure with its `errorKind` for the caller to report.
// ---------------------------------------------------------------------------

import { GATEWAYS, type GatewayKind, type JevProviderCapabilities, type ProviderErrorKind } from './gateway.ts';
import { systemClock, type Clock } from './clock.ts';
import type { GateClassifier, GateClassifierResult, GateQuestion } from './worker-gates.ts';

export type ClassifyContext = { state: Record<string, unknown>; questions: Record<string, GateQuestion> };

/** The size limit every request of one provider is built against. */
export interface RequestBudget {
  readonly provider: string;
  readonly maxInputTokens: number;
  readonly charsPerToken: number;
  /** Serialized request characters (state plus questions) one call may carry. */
  readonly maxChars: number;
}

const BUDGETED: unique symbol = Symbol('jev.budgeted');

/** A request measured against a budget. Only `budgetRequest` makes one. */
export interface BudgetedRequest {
  readonly [BUDGETED]: true;
  readonly context: ClassifyContext;
  readonly chars: number;
  readonly budget: RequestBudget;
}

/** A request that does not fit its budget reached a send path: a bug in the request builder. */
export class BudgetViolation extends Error {
  readonly code = 'jev_budget_violation';
  constructor(detail: string) {
    super(`Jev request budget violated: ${detail}`);
    this.name = 'BudgetViolation';
  }
}

export function budgetFor(capabilities: JevProviderCapabilities, provider: string, maxInputTokens: number = capabilities.maxInputTokens): RequestBudget {
  return Object.freeze({
    provider,
    maxInputTokens,
    charsPerToken: capabilities.charsPerToken,
    maxChars: Math.floor(maxInputTokens * capabilities.budgetRatio * capabilities.charsPerToken),
  });
}

/** Serialized size of a request as the transports send it (state plus questions). */
export function measureRequest(context: ClassifyContext): number {
  return JSON.stringify(context.state).length + JSON.stringify(context.questions).length;
}

/** Estimated input tokens of `chars` serialized characters under `budget`. */
export function estimateTokens(chars: number, budget: Pick<RequestBudget, 'charsPerToken'>): number {
  return Math.ceil(chars / budget.charsPerToken);
}

/** Measure `context` against `budget`; null when it does not fit. */
export function budgetRequest(context: ClassifyContext, budget: RequestBudget): BudgetedRequest | null {
  const chars = measureRequest(context);
  if (chars > budget.maxChars) return null;
  return Object.freeze({ [BUDGETED]: true as const, context, chars, budget });
}

/** Re-measure a request right before it is sent; throws BudgetViolation unless it still fits. */
export function assertWithinBudget(request: BudgetedRequest, budget: RequestBudget): void {
  if (!request || (request as { [BUDGETED]?: unknown })[BUDGETED] !== true) {
    throw new BudgetViolation('the request was not built by budgetRequest');
  }
  const chars = measureRequest(request.context);
  if (chars !== request.chars) throw new BudgetViolation(`the request changed after it was measured (${request.chars} -> ${chars} characters)`);
  if (chars > budget.maxChars) {
    throw new BudgetViolation(`${chars} characters exceed the ${budget.provider} budget of ${budget.maxChars} (${budget.maxInputTokens} tokens)`);
  }
}

/** Read one failed classifier result through a provider's error taxonomy; null when it answered. */
export function classifyProviderError(result: GateClassifierResult | undefined, capabilities: JevProviderCapabilities): ProviderErrorKind | null {
  if (!result || typeof result !== 'object') return 'malformed';
  const failedStop = typeof result.stopReason === 'string' && result.stopReason !== 'stop';
  const message = result.errorMessage ?? '';
  if (!message && !failedStop) {
    return result.answers && typeof result.answers === 'object' ? null : 'malformed';
  }
  const status = typeof result.status === 'number' ? result.status : undefined;
  const order = ['too_large', 'rate_limited', 'auth', 'transient'] as const;
  // A pattern names the error more precisely than a status (TypeSafe sends max_tokens_exceeded as HTTP 400).
  for (const kind of order) if (capabilities.errors[kind].patterns.some((pattern) => pattern.test(message))) return kind;
  if (status !== undefined) for (const kind of order) if (capabilities.errors[kind].statuses.includes(status)) return kind;
  if (!message) return 'malformed';
  return 'unknown';
}

const RETRYABLE: ReadonlySet<ProviderErrorKind> = new Set(['rate_limited', 'transient', 'malformed']);
/** A malformed answer is retried once; it rarely repeats, and a second one is an error cell. */
const MALFORMED_ATTEMPTS = 2;

export type TransportResult = GateClassifierResult & {
  /** Set when the final attempt failed; the caller reports it, never as a verdict. */
  errorKind?: ProviderErrorKind;
  attempts: number;
};

export interface TransportStats {
  /** Requests sent through `send`. */
  requests: number;
  /** HTTP attempts, retries included. */
  attempts: number;
  retries: number;
  /** Attempts that failed, by kind, retried or not. */
  failedAttempts: Partial<Record<ProviderErrorKind, number>>;
  /** Requests whose final attempt failed, by kind. */
  failed: Partial<Record<ProviderErrorKind, number>>;
  /** Milliseconds spent waiting for backoff, Retry-After or pacing. */
  waitedMs: number;
}

export interface JevTransport {
  readonly provider: string;
  readonly model: string | undefined;
  readonly capabilities: JevProviderCapabilities;
  readonly budget: RequestBudget;
  send(request: BudgetedRequest, options?: { signal?: AbortSignal }): Promise<TransportResult>;
  stats(): TransportStats;
}

export interface TransportOptions {
  provider: string;
  model?: string;
  capabilities: JevProviderCapabilities;
  /** A lower input limit than the capability table (e.g. a catalog context window). */
  maxInputTokens?: number;
  clock?: Clock;
  /** Jitter source in [0, 1); injectable for deterministic tests. */
  random?: () => number;
}

/** Backoff before retry `attempt` (1-based): exponential, capped, with full jitter in [50%, 100%]. */
export function backoffDelay(attempt: number, capabilities: Pick<JevProviderCapabilities, 'backoffBaseMs' | 'backoffMaxMs'>, random: () => number): number {
  const ceiling = Math.min(capabilities.backoffMaxMs, capabilities.backoffBaseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling * (0.5 + 0.5 * random()));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface TransportPacer {
  inFlight: number;
  waiters: (() => void)[];
  nextStartAt: number;
  pausedUntil: number;
  interval: number;
}

interface TransportState {
  raw: GateClassifier;
  options: TransportOptions;
  capabilities: JevProviderCapabilities;
  clock: Clock;
  random: () => number;
  budget: RequestBudget;
  stats: TransportStats;
  pacer: TransportPacer;
  wait: (ms: number, signal?: AbortSignal) => Promise<void>;
  acquire: (signal?: AbortSignal) => Promise<void>;
  release: () => void;
}

/** A FIFO concurrency bound plus paced request starts for one transport. */
function createPacing(
  capabilities: JevProviderCapabilities,
  clock: Clock,
  stats: TransportStats,
): Pick<TransportState, 'pacer' | 'wait' | 'acquire' | 'release'> {
  const pacer: TransportPacer = { inFlight: 0, waiters: [], nextStartAt: 0, pausedUntil: 0, interval: capabilities.minIntervalMs };

  const wait = async (ms: number, signal?: AbortSignal) => {
    if (ms <= 0) return;
    stats.waitedMs += ms;
    await clock.sleep(ms, signal);
  };

  const release = () => {
    pacer.inFlight -= 1;
    const next = pacer.waiters.shift();
    if (next) next();
  };

  const acquire = async (signal?: AbortSignal) => {
    if (pacer.inFlight >= capabilities.maxConcurrency) {
      await new Promise<void>((resolve) => pacer.waiters.push(resolve));
    }
    pacer.inFlight += 1;
    const now = clock.now();
    const start = Math.max(now, pacer.nextStartAt, pacer.pausedUntil);
    pacer.nextStartAt = start + pacer.interval;
    try {
      await wait(start - now, signal);
    } catch (error) {
      release();
      throw error;
    }
  };

  return { pacer, wait, acquire, release };
}

/** One bounded HTTP attempt, with the caller's abort signal bridged to the request timeout. */
async function attemptOnce(state: TransportState, request: BudgetedRequest, signal?: AbortSignal): Promise<GateClassifierResult> {
  const { capabilities, clock, options, raw } = state;
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = clock.setTimeout(() => controller.abort(new Error(`Jev call timed out after ${capabilities.requestTimeoutMs}ms`)), capabilities.requestTimeoutMs);
  try {
    const timeout = new Promise<GateClassifierResult>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve({
        provider: options.provider,
        model: options.model,
        errorMessage: messageOf(controller.signal.reason ?? 'Jev call aborted'),
      }), { once: true });
    });
    return await Promise.race([raw(request.context, { signal: controller.signal }), timeout]);
  } catch (error) {
    return { provider: options.provider, model: options.model, errorMessage: messageOf(error) };
  } finally {
    clock.clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Send one measured request through retries, backoff, pacing and the concurrency bound. */
async function transportSend(
  state: TransportState,
  request: BudgetedRequest,
  sendOptions: { signal?: AbortSignal } = {},
): Promise<TransportResult> {
  const { budget, capabilities, clock, stats, pacer, wait, acquire, release } = state;
  assertWithinBudget(request, budget);
  stats.requests += 1;
  const signal = sendOptions.signal;
  let attempts = 0;
  for (;;) {
    await acquire(signal);
    let result: GateClassifierResult;
    try {
      attempts += 1;
      stats.attempts += 1;
      result = await attemptOnce(state, request, signal);
    } finally {
      release();
    }
    if (signal?.aborted) return { ...result, errorKind: 'transient', attempts, errorMessage: result.errorMessage ?? 'aborted' };
    // A result already read by an inner transport (it retried) is final here.
    const inner = result.errorKind;
    const kind = inner ?? classifyProviderError(result, capabilities);
    if (kind === null) {
      // Recover the configured pace slowly after a rate limit.
      pacer.interval = Math.max(capabilities.minIntervalMs, Math.floor(pacer.interval * 0.9));
      return { ...result, attempts };
    }
    stats.failedAttempts[kind] = (stats.failedAttempts[kind] ?? 0) + 1;
    const limit = kind === 'malformed' ? Math.min(MALFORMED_ATTEMPTS, capabilities.maxAttempts) : capabilities.maxAttempts;
    if (inner !== undefined || !RETRYABLE.has(kind) || attempts >= limit) {
      stats.failed[kind] = (stats.failed[kind] ?? 0) + 1;
      return {
        ...result,
        errorKind: kind,
        attempts: inner !== undefined ? Math.max(attempts, result.attempts ?? 1) : attempts,
        errorMessage: result.errorMessage ?? (kind === 'malformed' ? 'classifier returned no answers' : kind),
      };
    }
    stats.retries += 1;
    let delay = backoffDelay(attempts, capabilities, state.random);
    if (kind === 'rate_limited') {
      const hinted = typeof result.retryAfterMs === 'number' && result.retryAfterMs >= 0
        ? Math.min(result.retryAfterMs, capabilities.maxRetryAfterMs)
        : undefined;
      if (hinted !== undefined) delay = Math.max(delay, hinted);
      // Every request waits out a rate limit, and the pace slows until calls succeed again.
      pacer.pausedUntil = Math.max(pacer.pausedUntil, clock.now() + delay);
      pacer.interval = Math.min(capabilities.backoffMaxMs, Math.max(pacer.interval * 2, capabilities.minIntervalMs, 250));
    }
    await wait(delay, signal);
  }
}

/**
 * Wrap a raw classifier (one network call per invocation) into a transport
 * with the provider's budget, retries, pacing and concurrency bound.
 */
export function createJevTransport(raw: GateClassifier, options: TransportOptions): JevTransport {
  const capabilities = options.capabilities;
  const clock = options.clock ?? systemClock;
  const maxInputTokens = Math.min(capabilities.maxInputTokens, options.maxInputTokens ?? Number.POSITIVE_INFINITY);
  const budget = budgetFor(capabilities, options.provider, maxInputTokens);
  const stats: TransportStats = { requests: 0, attempts: 0, retries: 0, failedAttempts: {}, failed: {}, waitedMs: 0 };
  const state: TransportState = {
    raw,
    options,
    capabilities,
    clock,
    random: options.random ?? Math.random,
    budget,
    stats,
    ...createPacing(capabilities, clock, stats),
  };

  return {
    provider: options.provider,
    model: options.model,
    capabilities,
    budget,
    send: (request, sendOptions = {}) => transportSend(state, request, sendOptions),
    stats: () => ({ ...stats, failedAttempts: { ...stats.failedAttempts }, failed: { ...stats.failed } }),
  };
}

/**
 * Capabilities for a provider name. An unknown name (an injected classifier,
 * which brings no provider) gets the strictest row's budget and retry policy
 * without request pacing: an injected classifier is a local seam, not a
 * rate-limited gateway.
 */
export function capabilitiesFor(provider: string | undefined): JevProviderCapabilities {
  if (provider && provider in GATEWAYS) return GATEWAYS[provider as GatewayKind].jev;
  return { ...GATEWAYS.typesafe.jev, minIntervalMs: 0 };
}

/** Numeric capability fields a project may override with `jev.limits`. */
export const CAPABILITY_OVERRIDES = [
  'maxInputTokens', 'charsPerToken', 'budgetRatio', 'maxConcurrency', 'minIntervalMs', 'requestTimeoutMs',
  'maxAttempts', 'backoffBaseMs', 'backoffMaxMs', 'maxRetryAfterMs', 'typicalLatencyMs', 'usdPerMillionInputTokens',
] as const;

export type CapabilityOverrides = Partial<Pick<JevProviderCapabilities, typeof CAPABILITY_OVERRIDES[number]>>;

/** Validate a `jev.limits` object; throws naming the offending field. */
export function validateCapabilityOverrides(value: unknown): CapabilityOverrides {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('jev.limits must be an object');
  const out: Record<string, number | null> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!(CAPABILITY_OVERRIDES as readonly string[]).includes(key)) {
      throw new Error(`jev.limits.${key} is not a known limit (expected ${CAPABILITY_OVERRIDES.join(', ')})`);
    }
    if (key === 'usdPerMillionInputTokens' && raw === null) { out[key] = null; continue; }
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) throw new Error(`jev.limits.${key} must be a positive number`);
    if (key === 'budgetRatio' && raw > 1) throw new Error('jev.limits.budgetRatio must be at most 1');
    if (['maxConcurrency', 'maxAttempts', 'maxInputTokens'].includes(key) && !Number.isInteger(raw)) throw new Error(`jev.limits.${key} must be an integer`);
    out[key] = raw;
  }
  return out as CapabilityOverrides;
}

export function applyCapabilityOverrides(base: JevProviderCapabilities, overrides: CapabilityOverrides): JevProviderCapabilities {
  return { ...base, ...overrides };
}

/** Doctor-friendly view of a provider's capabilities (patterns as source text). */
export function describeCapabilities(capabilities: JevProviderCapabilities, provider: string): Record<string, unknown> {
  const budget = budgetFor(capabilities, provider);
  return {
    maxInputTokens: capabilities.maxInputTokens,
    requestBudgetChars: budget.maxChars,
    charsPerToken: capabilities.charsPerToken,
    budgetRatio: capabilities.budgetRatio,
    maxConcurrency: capabilities.maxConcurrency,
    minIntervalMs: capabilities.minIntervalMs,
    requestTimeoutMs: capabilities.requestTimeoutMs,
    retry: {
      maxAttempts: capabilities.maxAttempts,
      backoffBaseMs: capabilities.backoffBaseMs,
      backoffMaxMs: capabilities.backoffMaxMs,
      maxRetryAfterMs: capabilities.maxRetryAfterMs,
    },
    usdPerMillionInputTokens: capabilities.usdPerMillionInputTokens,
    errors: Object.fromEntries(Object.entries(capabilities.errors).map(([kind, rule]) => [kind, {
      statuses: [...rule.statuses],
      patterns: rule.patterns.map((pattern) => pattern.source),
    }])),
  };
}
