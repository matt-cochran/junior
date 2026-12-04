// Behavioral tests for the Jev request budget and the resilient transport
// (#308). Every scenario is offline: the raw classifier is a fake that
// simulates TypeSafe's max_tokens_exceeded, HTTP 429 with Retry-After, 5xx,
// refused credentials and success; time is a manual clock whose sleeps return
// at once. Each test asserts one observable outcome.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createManualClock, type Clock } from './clock.ts';
import { GATEWAYS, type JevProviderCapabilities } from './gateway.ts';
import {
  BudgetViolation,
  assertWithinBudget,
  backoffDelay,
  budgetFor,
  budgetRequest,
  classifyProviderError,
  createJevTransport,
  validateCapabilityOverrides,
  type ClassifyContext,
} from './jev-transport.ts';
import { budgetedClassifier, createJevClassifier, createTypesafeClassifier, parseRetryAfter, type GateClassifier, type GateClassifierResult } from './worker-gates.ts';

const TYPESAFE = GATEWAYS.typesafe.jev;
const TOO_LARGE = 'TypeSafe Jev HTTP 400: {"detail":{"error_type":"max_tokens_exceeded"}}';
const RATE_LIMITED = 'TypeSafe Jev HTTP 429: {"detail":{"error_type":"api_usage_error","message":"Rate limit exceeded. Please retry shortly."}}';

/** A clock whose sleeps return at once and record their length. */
function instantClock(): Clock & { slept: number[] } {
  const clock = createManualClock(0);
  const slept: number[] = [];
  return { ...clock, slept, sleep: async (ms: number) => { slept.push(ms); clock.advance(ms); } };
}

const CONTEXT: ClassifyContext = { state: { deliverable: 'x' }, questions: { q1: { type: 'choice', instructions: 'Does it conform?', criteria: { conforms: 'Conforms' } } } };
const ANSWERED: GateClassifierResult = { answers: { q1: { type: 'choice', choice: 'conforms', confidence: 0.9 } } };

/** A raw classifier that returns `script` results in order, then answers. */
function scripted(script: GateClassifierResult[]) {
  let calls = 0;
  const raw: GateClassifier = async () => script[calls++] ?? ANSWERED;
  return { raw, calls: () => calls };
}

function transport(raw: GateClassifier, capabilities: JevProviderCapabilities = TYPESAFE, clock: Clock = instantClock()) {
  return createJevTransport(raw, { provider: 'typesafe', model: 'jev-latest', capabilities, clock, random: () => 0.5 });
}

const request = (context: ClassifyContext = CONTEXT) => budgetRequest(context, budgetFor(TYPESAFE, 'typesafe'))!;

// --- budget as a type --------------------------------------------------------

test('a request larger than the provider budget cannot be built', () => {
  const huge: ClassifyContext = { state: { text: 'x'.repeat(80_000) }, questions: {} };
  assert.equal(budgetRequest(huge, budgetFor(TYPESAFE, 'typesafe')), null);
});

test('the TypeSafe budget is 75% of 32,768 tokens at 3 characters per token', () => {
  assert.equal(budgetFor(TYPESAFE, 'typesafe').maxChars, 73_728);
});

test('a budgeted request mutated after measuring is refused before sending', () => {
  const context: ClassifyContext = { state: { text: 'short' }, questions: {} };
  const built = budgetRequest(context, budgetFor(TYPESAFE, 'typesafe'))!;
  (context.state as Record<string, unknown>).text = 'x'.repeat(100_000);
  assert.throws(() => assertWithinBudget(built, budgetFor(TYPESAFE, 'typesafe')), BudgetViolation);
});

test('an object that only looks like a budgeted request is refused', () => {
  const forged = { context: CONTEXT, chars: 10, budget: budgetFor(TYPESAFE, 'typesafe') } as unknown as Parameters<typeof assertWithinBudget>[0];
  assert.throws(() => assertWithinBudget(forged, budgetFor(TYPESAFE, 'typesafe')), /not built by budgetRequest/);
});

test('a project classifier throws BudgetViolation for an oversized request without calling the provider', async () => {
  const { raw, calls } = scripted([]);
  const classify = budgetedClassifier(raw, 'typesafe', 'jev-latest', TYPESAFE);
  await assert.rejects(classify({ state: { text: 'x'.repeat(80_000) }, questions: {} }), BudgetViolation);
  assert.equal(calls(), 0);
});

test('a catalog input limit below the declared one lowers the budget', () => {
  const t = createJevTransport(async () => ANSWERED, { provider: 'openrouter', capabilities: GATEWAYS.openrouter.jev, maxInputTokens: 10_000 });
  assert.equal(t.budget.maxInputTokens, 10_000);
});

// --- error taxonomy ----------------------------------------------------------

test('TypeSafe HTTP 400 max_tokens_exceeded reads as too_large', () => {
  assert.equal(classifyProviderError({ status: 400, errorMessage: TOO_LARGE }, TYPESAFE), 'too_large');
});

test('TypeSafe HTTP 429 api_usage_error reads as rate_limited', () => {
  assert.equal(classifyProviderError({ status: 429, errorMessage: RATE_LIMITED }, TYPESAFE), 'rate_limited');
});

test('an HTTP 503 reads as transient', () => {
  assert.equal(classifyProviderError({ status: 503, errorMessage: 'TypeSafe Jev HTTP 503: upstream' }, TYPESAFE), 'transient');
});

test('an OpenRouter 403 refusal in the message text reads as auth', () => {
  assert.equal(classifyProviderError({ stopReason: 'error', errorMessage: 'System One API error (403): permitted hostnames only' }, GATEWAYS.openrouter.jev), 'auth');
});

test('a result without answers reads as malformed', () => {
  assert.equal(classifyProviderError({ stopReason: 'stop' }, TYPESAFE), 'malformed');
});

test('an answered result is not an error', () => {
  assert.equal(classifyProviderError(ANSWERED, TYPESAFE), null);
});

// --- retries -----------------------------------------------------------------

test('a 429 with Retry-After waits at least the hinted time, then succeeds', async () => {
  const clock = instantClock();
  const { raw } = scripted([{ status: 429, retryAfterMs: 7_000, errorMessage: RATE_LIMITED }]);
  const result = await transport(raw, TYPESAFE, clock).send(request());
  assert.deepEqual([result.errorKind, result.attempts, clock.slept.some((ms) => ms >= 7_000)], [undefined, 2, true]);
});

test('a Retry-After beyond the cap waits only the cap', async () => {
  const clock = instantClock();
  const { raw } = scripted([{ status: 429, retryAfterMs: 10_000_000, errorMessage: RATE_LIMITED }]);
  await transport(raw, TYPESAFE, clock).send(request());
  assert.equal(Math.max(...clock.slept), TYPESAFE.maxRetryAfterMs);
});

test('a 5xx is retried with backoff and the later answer is returned', async () => {
  const { raw } = scripted([{ status: 502, errorMessage: 'TypeSafe Jev HTTP 502' }, { status: 503, errorMessage: 'TypeSafe Jev HTTP 503' }]);
  const result = await transport(raw).send(request());
  assert.deepEqual([result.answers?.q1?.choice, result.attempts], ['conforms', 3]);
});

test('a 5xx on every attempt ends as a transient error after maxAttempts', async () => {
  const failing: GateClassifier = async () => ({ status: 500, errorMessage: 'TypeSafe Jev HTTP 500' });
  const result = await transport(failing).send(request());
  assert.deepEqual([result.errorKind, result.attempts], ['transient', TYPESAFE.maxAttempts]);
});

test('too_large is never retried by the transport (the caller splits)', async () => {
  const { raw, calls } = scripted([{ status: 400, errorMessage: TOO_LARGE }]);
  const result = await transport(raw).send(request());
  assert.deepEqual([result.errorKind, calls()], ['too_large', 1]);
});

test('refused credentials are not retried', async () => {
  const { raw, calls } = scripted([{ status: 401, errorMessage: 'TypeSafe Jev HTTP 401: invalid api key' }]);
  await transport(raw).send(request());
  assert.equal(calls(), 1);
});

test('a malformed answer is retried once', async () => {
  const { raw, calls } = scripted([{ stopReason: 'stop' }, { stopReason: 'stop' }, { stopReason: 'stop' }]);
  const result = await transport(raw).send(request());
  assert.deepEqual([result.errorKind, calls()], ['malformed', 2]);
});

test('backoff grows exponentially and is capped', () => {
  assert.deepEqual([1, 2, 3, 10].map((attempt) => backoffDelay(attempt, TYPESAFE, () => 1)), [1_000, 2_000, 4_000, 30_000]);
});

test('a thrown network error is read as transient and retried', async () => {
  let calls = 0;
  const raw: GateClassifier = async () => {
    calls += 1;
    if (calls === 1) throw new Error('fetch failed');
    return ANSWERED;
  };
  const result = await transport(raw).send(request());
  assert.equal(result.attempts, 2);
});

test('a result an inner transport already classified is not retried again', async () => {
  const { raw, calls } = scripted([{ errorKind: 'rate_limited', attempts: 6, errorMessage: RATE_LIMITED }]);
  await transport(raw).send(request());
  assert.equal(calls(), 1);
});

// --- pacing and concurrency --------------------------------------------------

test('no more than maxConcurrency calls are in flight at once', async () => {
  let inFlight = 0;
  let peak = 0;
  const raw: GateClassifier = async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    inFlight -= 1;
    return ANSWERED;
  };
  const t = transport(raw, { ...TYPESAFE, maxConcurrency: 2, minIntervalMs: 0 });
  await Promise.all(Array.from({ length: 8 }, () => t.send(request())));
  assert.equal(peak, 2);
});

test('request starts are paced at the provider interval', async () => {
  const clock = instantClock();
  const t = transport(async () => ANSWERED, { ...TYPESAFE, maxConcurrency: 1, minIntervalMs: 250 }, clock);
  for (let index = 0; index < 3; index += 1) await t.send(request());
  assert.equal(clock.now(), 500);
});

test('the transport counts retries and failed attempts by kind', async () => {
  const { raw } = scripted([{ status: 429, errorMessage: RATE_LIMITED }, { status: 503, errorMessage: 'HTTP 503' }]);
  const t = transport(raw);
  await t.send(request());
  assert.deepEqual([t.stats().retries, t.stats().failedAttempts], [2, { rate_limited: 1, transient: 1 }]);
});

// --- provider wiring and configuration ---------------------------------------

test('Retry-After in delta seconds is read in milliseconds', () => {
  assert.equal(parseRetryAfter('3'), 3_000);
});

test('Retry-After as an HTTP date is read relative to the clock', () => {
  const clock = createManualClock('2026-12-03T10:00:00Z');
  assert.equal(parseRetryAfter('Thu, 03 Dec 2026 10:00:05 GMT', clock), 5_000);
});

test('the TypeSafe client reports the status and Retry-After of a 429', async () => {
  const fetchImpl = (async () => new Response('{"detail":{"error_type":"api_usage_error"}}', { status: 429, headers: { 'retry-after': '2' } })) as typeof fetch;
  const result = await createTypesafeClassifier({ kind: 'typesafe', baseUrl: 'https://example.invalid', model: 'jev-latest', transport: 'http', key: 'k' }, fetchImpl)(CONTEXT);
  assert.deepEqual([result.status, result.retryAfterMs], [429, 2_000]);
});

test('a project Jev classifier carries its provider transport', async () => {
  const created = await createJevClassifier('typesafe', { gateway: { env: { TYPESAFE_JEV_API_KEY: 'k' }, readAuthFile: () => '{}' }, fetch: (async () => new Response('{}')) as typeof fetch });
  assert.deepEqual([created.classify.transport?.provider, created.classify.transport?.budget.maxInputTokens], ['typesafe', 32_768]);
});

test('jev.limits overrides the declared provider limits', async () => {
  const created = await createJevClassifier('typesafe', { gateway: { env: { TYPESAFE_JEV_API_KEY: 'k' }, readAuthFile: () => '{}' }, limits: { maxConcurrency: 1, minIntervalMs: 1_000 } });
  assert.deepEqual([created.capabilities.maxConcurrency, created.capabilities.minIntervalMs], [1, 1_000]);
});

test('an unknown jev.limits field is rejected naming it', () => {
  assert.throws(() => validateCapabilityOverrides({ maxTokens: 5 }), /jev\.limits\.maxTokens is not a known limit/);
});
