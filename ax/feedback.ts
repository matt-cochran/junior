
// ---------------------------------------------------------------------------
// AX feedback evidence: allowlisted outcome/resistance/help/ticket events with
// authorization, tenant-scoped idempotency and an offline-safe outbox.
//
// The report flow only ever hands this module structured, allowlisted fields.
// Raw prompts, model transcripts and credentials are refused by key and any
// secret-shaped value is redacted before it is stored or transmitted. Delivery
// is optional: `record` persists locally first, so a network outage never
// loses the work; `drain` retries only unresolved events for the authorized
// tenant.
// ---------------------------------------------------------------------------

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { systemClock } from '../clock.ts';
import { writeLockHolder } from '../lock-holder.ts';
import { writeFileAtomic } from '../tools/tools-manifest.ts';

export const FEEDBACK_EVENT_KINDS = ['outcome', 'resistance', 'help', 'ticket'] as const;
export type FeedbackEventKind = (typeof FEEDBACK_EVENT_KINDS)[number];

export const ACTOR_KINDS = ['human', 'agent', 'mixed'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const SURFACES = ['react', 'mcp', 'cli', 'api'] as const;
export type Surface = (typeof SURFACES)[number];

export const SOURCE_KINDS = ['synthetic', 'real'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** Default shared contract version; callers may pin their candidate value. */
export const DEFAULT_CONTRACT_VERSION = '1.0';

/** The only attribute keys any event kind may carry. Anything else is dropped. */
export const FEEDBACK_ATTRIBUTE_ALLOWLIST: Record<FeedbackEventKind, readonly string[]> = {
  outcome: ['status', 'doneCheckRef', 'durationMs'],
  resistance: ['fingerprint', 'observation', 'inferred', 'denominator', 'sampleContext'],
  help: ['helpRef', 'resolved'],
  ticket: ['ticketId', 'ticketUrl', 'repository', 'reproductionIntent', 'verificationPlan'],
};

/**
 * Attribute keys that would capture a raw prompt, transcript or credential.
 * Matching is case-insensitive and ignores `_`/`-`, so `rawPrompt`,
 * `raw_prompt` and `RAW-PROMPT` are all refused.
 */
export const FORBIDDEN_ATTRIBUTE_KEYS: readonly string[] = [
  'prompt', 'rawprompt', 'systemprompt', 'messages', 'message', 'content', 'contents',
  'transcript', 'input', 'inputs', 'payload', 'text', 'body',
  'credentials', 'credential', 'token', 'accesstoken', 'refreshtoken', 'idtoken',
  'password', 'passwd', 'secret', 'clientsecret', 'apikey', 'authorization',
  'auth', 'privatekey', 'cookie', 'session',
];

const FORBIDDEN_NORMALIZED = new Set(FORBIDDEN_ATTRIBUTE_KEYS.map((key) => key.replace(/[^a-z0-9]/g, '')));

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]+/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(?:[A-Za-z0-9]+_)*(?:KEY|TOKEN|SECRET|PASSWORD)(?:_[A-Za-z0-9]+)*\s*[=:]\s*\S+/gi,
];

export type FeedbackAttributeValue = string | number | boolean | null;
export type FeedbackAttributes = Record<string, FeedbackAttributeValue>;

/** The internal principal shape both auth paths resolve to. */
export interface FeedbackPrincipal {
  tenantId: string;
  principalKind: 'user' | 'service' | 'agent';
  actorId: string;
  grantId: string;
  scopes: readonly string[];
  allowedProjectIds: readonly string[];
}

/** Caller-supplied evidence. Volatile identity fields are generated if absent. */
export interface FeedbackEventInput {
  eventId?: string;
  recordedAt?: string;
  tenantId: string;
  productId: string;
  jobId: string;
  journeyId?: string | null;
  stepId?: string | null;
  outcomeId: string;
  operationId: string;
  runId: string;
  contractVersion?: string;
  actorKind: ActorKind;
  surface: Surface;
  sourceKind: SourceKind;
  eventKind: FeedbackEventKind;
  attributes?: Record<string, unknown>;
  /** Client key that deduplicates a replayable submission. */
  idempotencyKey: string;
}

/** The persisted, allowlisted event. Optional journey/step are explicit nulls. */
export interface FeedbackEvent {
  eventId: string;
  recordedAt: string;
  contractVersion: string;
  tenantId: string;
  productId: string;
  jobId: string;
  journeyId: string | null;
  stepId: string | null;
  outcomeId: string;
  operationId: string;
  runId: string;
  actorKind: ActorKind;
  surface: Surface;
  sourceKind: SourceKind;
  eventKind: FeedbackEventKind;
  attributes: FeedbackAttributes;
}
export class FeedbackError extends Error {
  readonly code: 'invalid_event' | 'forbidden_attribute' | 'unauthorized' | 'idempotency_conflict';

  constructor(code: FeedbackError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,199}$/.test(value)
      || SECRET_PATTERNS.some((pattern) => value.replace(pattern, '') !== value)) {
    throw new FeedbackError('invalid_event', 'Invalid evidence identifier');
  }
  return value;
}

function oneOf<T extends string>(value: unknown, variants: readonly T[]): T {
  if (typeof value !== 'string' || !variants.includes(value as T)) {
    throw new FeedbackError('invalid_event', 'Invalid evidence classification');
  }
  return value as T;
}

function cleanAttributes(eventKind: FeedbackEventKind, source: unknown): FeedbackAttributes {
  if (source === undefined) return {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new FeedbackError('invalid_event', 'Invalid evidence attributes');
  }
  const output: FeedbackAttributes = {};
  const allowlist = FEEDBACK_ATTRIBUTE_ALLOWLIST[eventKind];
  for (const [key, value] of Object.entries(source).sort(([a], [b]) => a.localeCompare(b))) {
    if (FORBIDDEN_NORMALIZED.has(key.toLowerCase().replace(/[^a-z0-9]/g, ''))) {
      throw new FeedbackError('forbidden_attribute', 'Forbidden evidence attribute');
    }
    if (!allowlist.includes(key)) continue;
    if (typeof value === 'string') {
      output[key] = SECRET_PATTERNS.reduce((text, pattern) => text.replace(pattern, '[REDACTED]'), value).slice(0, 500);
    } else if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      output[key] = value;
    } else {
      throw new FeedbackError('invalid_event', 'Expected a scalar evidence attribute');
    }
  }
  return output;
}

export function sanitizeFeedbackEvent(
  input: FeedbackEventInput,
  options: { now?: () => Date; generateId?: () => string } = {},
): FeedbackEvent {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new FeedbackError('invalid_event', 'Expected an evidence object');
  }
  if (Object.keys(input).some((key) => FORBIDDEN_NORMALIZED.has(key.toLowerCase().replace(/[^a-z0-9]/g, '')))) {
    throw new FeedbackError('forbidden_attribute', 'Forbidden evidence field');
  }
  const recordedAt = input.recordedAt === undefined ? (options.now ?? (() => systemClock.date()))() : new Date(input.recordedAt);
  if ((input.recordedAt !== undefined && typeof input.recordedAt !== 'string') || !Number.isFinite(recordedAt.getTime())) {
    throw new FeedbackError('invalid_event', 'Invalid evidence timestamp');
  }
  identifier(input.idempotencyKey);
  const eventKind = oneOf(input.eventKind, FEEDBACK_EVENT_KINDS);
  return {
    eventId: identifier(input.eventId ?? (options.generateId ?? randomUUID)()),
    recordedAt: recordedAt.toISOString(),
    contractVersion: identifier(input.contractVersion ?? DEFAULT_CONTRACT_VERSION),
    tenantId: identifier(input.tenantId),
    productId: identifier(input.productId),
    jobId: identifier(input.jobId),
    journeyId: input.journeyId == null ? null : identifier(input.journeyId),
    stepId: input.stepId == null ? null : identifier(input.stepId),
    outcomeId: identifier(input.outcomeId),
    operationId: identifier(input.operationId),
    runId: identifier(input.runId),
    actorKind: oneOf(input.actorKind, ACTOR_KINDS),
    surface: oneOf(input.surface, SURFACES),
    sourceKind: oneOf(input.sourceKind, SOURCE_KINDS),
    eventKind,
    attributes: cleanAttributes(eventKind, input.attributes),
  };
}

function requestFingerprint(event: FeedbackEvent): string {
  const { eventId: _eventId, recordedAt: _recordedAt, ...body } = event;
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}
/** Verify the principal may write feedback at all (drain has no target). */
export function authorizeFeedbackWrite(principal: FeedbackPrincipal): void {
  if (!principal || principal.scopes?.includes('feedback:write') !== true) {
    throw new FeedbackError('unauthorized', 'Principal lacks the feedback:write scope');
  }
}

/** Verify tenant, scope and authorized project before reading or mutating. */
export function authorizeFeedback(
  principal: FeedbackPrincipal,
  target: { tenantId: string; productId: string },
): void {
  authorizeFeedbackWrite(principal);
  if (!principal.tenantId || principal.tenantId !== target.tenantId) {
    throw new FeedbackError('unauthorized', 'Feedback tenant does not match the principal tenant');
  }
  if (!principal.allowedProjectIds?.includes(target.productId)) {
    throw new FeedbackError('unauthorized', 'Principal lacks access to the feedback project');
  }
}
// Storage
// ---------------------------------------------------------------------------

export interface FeedbackOutboxEntry {
  event: FeedbackEvent;
  state: 'pending' | 'blocked';
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
}

export interface FeedbackIdempotencyRecord {
  key: string;
  fingerprint: string;
  eventId: string;
  operationId: string;
}

export interface FeedbackStoreSnapshot {
  entries: FeedbackOutboxEntry[];
  idempotency: FeedbackIdempotencyRecord[];
}

/** Persistence seam: the outbox saves after every accepted mutation. */
export interface FeedbackStore {
  load(): FeedbackStoreSnapshot;
  save(snapshot: FeedbackStoreSnapshot): void;
  transact?<T>(update: (snapshot: FeedbackStoreSnapshot) => T): T;
}

function emptySnapshot(): FeedbackStoreSnapshot {
  return { entries: [], idempotency: [] };
}

export function createMemoryFeedbackStore(initial?: Partial<FeedbackStoreSnapshot>): FeedbackStore {
  let state: FeedbackStoreSnapshot = {
    entries: initial?.entries ? [...initial.entries] : [],
    idempotency: initial?.idempotency ? [...initial.idempotency] : [],
  };
  return {
    load: () => structuredClone(state),
    save: (snapshot) => { state = structuredClone(snapshot); },
  };
}

/** File-backed store so queued evidence survives a process restart. */
export function createFileFeedbackStore(path: string): FeedbackStore {
  const store: FeedbackStore = {
    load: () => {
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<FeedbackStoreSnapshot>;
        if (!Array.isArray(parsed?.entries) || !Array.isArray(parsed?.idempotency)) {
          throw new Error('Invalid feedback outbox snapshot');
        }
        return { entries: parsed.entries, idempotency: parsed.idempotency };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptySnapshot();
        throw error;
      }
    },
    save: (snapshot) => writeFileAtomic(path, JSON.stringify(snapshot, null, 2), { mode: 0o600 }),
    transact: (update) => {
      mkdirSync(dirname(path), { recursive: true });
      const lock = `${path}.lock`;
      const fd = openSync(lock, 'wx', 0o600);
      try {
        writeLockHolder(fd);
        const snapshot = store.load();
        const result = update(snapshot);
        store.save(snapshot);
        return result;
      } finally {
        try {
          closeSync(fd);
        } finally {
          unlinkSync(lock);
        }
      }
    },
  };
  return store;
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

export type FeedbackDeliveryStatus = 'accepted' | 'duplicate' | 'rejected';

export interface FeedbackDeliveryAck {
  eventId: string;
  status: FeedbackDeliveryStatus;
  reason?: string;
  /** When false, a rejected event is blocked instead of retried. */
  retryable?: boolean;
}

/** Optional network boundary. A throw or a missing ack preserves local work. */
export interface FeedbackTransport {
  /** Each batch belongs to one tenant and project. */
  send(events: readonly FeedbackEvent[]): Promise<readonly FeedbackDeliveryAck[]>;
}

export interface FeedbackOutboxOptions {
  store?: FeedbackStore;
  now?: () => Date;
  generateId?: () => string;
  /** Retry delay after the given attempt number. */
  backoffMs?: (attempt: number) => number;
}

export interface FeedbackRecordResult {
  status: 'accepted' | 'duplicate';
  eventId: string;
  operationId: string;
}

export interface FeedbackBatchResult {
  index: number;
  status: 'accepted' | 'duplicate' | 'rejected';
  eventId?: string;
  operationId?: string;
  reason?: string;
}

export interface FeedbackDrainResult {
  delivered: number;
  failed: number;
  blocked: number;
  skipped: number;
}

const DEFAULT_BACKOFF_MS = (attempt: number): number => Math.min(60_000, 1000 * 2 ** Math.max(0, attempt - 1));

function dedupKey(principal: FeedbackPrincipal, event: FeedbackEvent, idempotencyKey: string): string {
  return [principal.tenantId, event.productId, event.operationId, principal.actorId, idempotencyKey].join('\0');
}

/** Tenant-scoped, retryable outbox over an injectable store. */
export class FeedbackOutbox {
  private readonly store: FeedbackStore;
  private readonly now: () => Date;
  private readonly generateId: () => string;
  private readonly backoffMs: (attempt: number) => number;

  constructor(options: FeedbackOutboxOptions = {}) {
    this.store = options.store ?? createMemoryFeedbackStore();
    this.now = options.now ?? (() => systemClock.date());
    this.generateId = options.generateId ?? (() => randomUUID());
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  }

  private transact<T>(update: (snapshot: FeedbackStoreSnapshot) => T): T {
    if (this.store.transact) return this.store.transact(update);
    const snapshot = this.store.load();
    const result = update(snapshot);
    this.store.save(snapshot);
    return result;
  }

  /** Authorize, sanitize, deduplicate and queue one event. */
  record(input: FeedbackEventInput, principal: FeedbackPrincipal): FeedbackRecordResult {
    authorizeFeedback(principal, { tenantId: input.tenantId, productId: input.productId });
    const event = sanitizeFeedbackEvent(input, { now: this.now, generateId: this.generateId });
    const fingerprint = requestFingerprint(event);
    const key = dedupKey(principal, event, input.idempotencyKey);
    return this.transact((snapshot) => {
      const existing = snapshot.idempotency.find((record) => record.key === key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new FeedbackError('idempotency_conflict', 'A different body was submitted under the same idempotency key');
        }
        return { status: 'duplicate', eventId: existing.eventId, operationId: existing.operationId };
      }
      if (snapshot.entries.some(({ event: queued }) =>
        queued.tenantId === event.tenantId && queued.productId === event.productId && queued.eventId === event.eventId,
      )) {
        throw new FeedbackError('idempotency_conflict', 'This event ID already exists in the project queue');
      }
      snapshot.entries.push({ event, state: 'pending', attempts: 0, nextAttemptAt: null, lastError: null });
      snapshot.idempotency.push({ key, fingerprint, eventId: event.eventId, operationId: event.operationId });
      return { status: 'accepted', eventId: event.eventId, operationId: event.operationId };
    });
  }

  /** Bulk ingestion envelope: unresolved events report a stable reason. */
  recordBatch(inputs: readonly FeedbackEventInput[], principal: FeedbackPrincipal): FeedbackBatchResult[] {
    return inputs.map((input, index) => {
      try {
        const result = this.record(input, principal);
        return { index, status: result.status, eventId: result.eventId, operationId: result.operationId };
      } catch (err) {
        const reason = err instanceof FeedbackError ? err.code : 'invalid_event';
        return { index, status: 'rejected', reason };
      }
    });
  }

  /** Explicitly retry one previously rejected observation after the operator
   * resolves its remote consent or capability issue. The original identity
   * and evidence are preserved; draining still requires remote authorization. */
  retryBlocked(eventId: string, projectId: string, principal: FeedbackPrincipal): boolean {
    authorizeFeedback(principal, {tenantId: principal.tenantId, productId: projectId});
    return this.transact((snapshot) => {
      const entry = snapshot.entries.find(({event, state}) => state === 'blocked'
        && event.tenantId === principal.tenantId && event.productId === projectId && event.eventId === eventId);
      if (!entry) return false;
      entry.state = 'pending';
      entry.nextAttemptAt = null;
      return true;
    });
  }

  entries(tenantId?: string): FeedbackOutboxEntry[] {
    return this.store.load().entries.filter((entry) => tenantId === undefined || entry.event.tenantId === tenantId);
  }

  pending(tenantId?: string): FeedbackOutboxEntry[] {
    return this.entries(tenantId).filter((entry) => entry.state === 'pending');
  }

  private isDue(entry: FeedbackOutboxEntry, now: Date): boolean {
    return entry.nextAttemptAt === null || Date.parse(entry.nextAttemptAt) <= now.getTime();
  }

  /**
   * Attempt delivery for the principal's tenant only. An unavailable transport
   * or a missing ack keeps the event queued with a backoff; the local work is
   * never dropped.
   */
  async drain(transport: FeedbackTransport, principal: FeedbackPrincipal): Promise<FeedbackDrainResult> {
    authorizeFeedbackWrite(principal);
    const now = this.now();
    const tenantEntries = this.store.load().entries.filter((entry) =>
      entry.event.tenantId === principal.tenantId && principal.allowedProjectIds.includes(entry.event.productId),
    );
    const due = tenantEntries.filter((entry) => entry.state === 'pending' && this.isDue(entry, now));
    const result: FeedbackDrainResult = { delivered: 0, failed: 0, blocked: 0, skipped: tenantEntries.length - due.length };
    if (due.length === 0) return result;

    const batches = new Map<string, FeedbackOutboxEntry[]>();
    for (const entry of due) {
      const project = entry.event.productId;
      const batch = batches.get(project);
      if (batch) batch.push(entry);
      else batches.set(project, [entry]);
    }
    for (const batch of batches.values()) {
      let acks: readonly FeedbackDeliveryAck[] = [];
      try {
        acks = await transport.send(batch.map((entry) => entry.event));
      } catch {
        // Preserve this project's outstanding events while other projects can still deliver.
      }
      const ackById = new Map(acks.map((ack) => [ack.eventId, ack]));
      this.transact((snapshot) => {
        for (const submitted of batch) {
          const index = snapshot.entries.findIndex(({ event }) =>
            event.tenantId === submitted.event.tenantId && event.productId === submitted.event.productId
            && event.eventId === submitted.event.eventId
            && requestFingerprint(event) === requestFingerprint(submitted.event),
          );
          const entry = snapshot.entries[index];
          if (!entry) continue;
          const ack = ackById.get(entry.event.eventId);
          if (ack && (ack.status === 'accepted' || ack.status === 'duplicate')) {
            snapshot.entries.splice(index, 1);
            result.delivered += 1;
            continue;
          }
          if (entry.attempts !== submitted.attempts || entry.state !== 'pending') continue;
          entry.attempts += 1;
          entry.lastError = ack?.reason ?? 'no acknowledgement';
          if (ack && ack.retryable === false) {
            entry.state = 'blocked';
            entry.nextAttemptAt = null;
            result.blocked += 1;
          } else {
            entry.nextAttemptAt = new Date(now.getTime() + this.backoffMs(entry.attempts)).toISOString();
            result.failed += 1;
          }
        }
      });
    }
    return result;
  }
}
