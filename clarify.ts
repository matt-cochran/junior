// ---------------------------------------------------------------------------
// Clarification loop: turn an unclear contract into a ready spec.
//
// When the readiness gate calls for clarification (an unclear contract or an
// unresolved blocking assumption) or the routed playbooks include
// `vague-feature`, the deterministic thing to do is ask before implementing.
// This module:
//   * opens an elicitation session through the hop (`clarify:<contract id>`),
//     seeded from a named jevitate job (`jtbd-bridge.ts` `seedElicitation`) or
//     from the contract text (one claim per acceptance criterion and per stated
//     assumption);
//   * builds the ranked batch from `question.next`'s single signal plus the
//     `state.get` clarify/remediate signals (deduplicated, bounded) and writes
//     it to `clarify.json`/`clarify.md`, returning `needs_answers`;
//   * applies the manager's answers (`user_assent`/`user_refutation` evidence or
//     an amendment claim), re-assesses readiness, and either drafts a cpm plan
//     (a plan-sized routing) or a prepare brief (otherwise); an explicit
//     workflow instead receives a clarified contract with the answers recorded
//     as constraints;
//   * escalates to the manager with the open blockers after the bounded number
//     of unready rounds.
//
// App-research evidence is only ever recorded from a discover-workflow report
// that literally contains a `path:line` excerpt: nothing is invented.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { callHop } from './tools/tools.ts';
import { localElicitationJournal, matchLocalElicitationEvidence } from './tools/elicitation-journal.ts';
import { HopError, sha256Hex, withManifestLock, writeFileAtomic } from './tools/tools-manifest.ts';
import { canonicalJson } from './matrix-adapters.ts';
import {
  elicitationClaims,
  elicitationSignals,
  elicitationTopSignal,
  strictItems,
} from './companion-shapes.ts';
import { buildPlanFromSpec, type PlanDocument } from './spec-bridge.ts';
import { briefMdPath, briefPath, renderBrief, validateBrief, type Brief } from './prepare.ts';
import { seedElicitation } from './jtbd-bridge.ts';
import { systemClock, type Clock } from './clock.ts';

export const CLARIFY_FILENAME = 'clarify.json';
export const CLARIFY_MD_FILENAME = 'clarify.md';
const CLARIFIED_CONTRACT_FILENAME = 'clarified-contract.json';
const CLARIFIED_ANSWERS_FILENAME = 'clarified-answers.json';
/** At most this many deduplicated questions are returned per batch. */
export const MAX_CLARIFY_QUESTIONS = 7;
/** At most this many unready rounds run before the loop escalates. */
export const MAX_CLARIFY_ROUNDS = 3;
/** Routings that warrant a cpm draft plan rather than an options brief. */
export const PLAN_SIZED_PLAYBOOKS = ['planned-change'] as const;

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

export function clarifyPath(dir: string): string {
  return join(dir, CLARIFY_FILENAME);
}

export function clarifyMdPath(dir: string): string {
  return join(dir, CLARIFY_MD_FILENAME);
}

/** The elicitation session id for one contract. */
export function clarifySessionId(contractId: string): string {
  return `clarify:${contractId}`;
}

export type ClarifyStance = 'assent' | 'refute' | 'amend';

export interface ClarifyAnswer {
  answer: string;
  stance: ClarifyStance;
}

export const CLARIFY_ANSWERS_TEMPLATE = {
  Q1: { stance: 'assent', answer: 'Your answer here' },
} as const;

export const CLARIFY_ANSWERS_SCHEMA = {
  type: 'object',
  additionalProperties: {
    type: 'object',
    required: ['stance', 'answer'],
    additionalProperties: false,
    properties: {
      stance: { enum: ['assent', 'refute', 'amend'] },
      answer: { type: 'string', minLength: 1 },
    },
  },
} as const;

export interface ClarifyQuestion {
  /** Stable `Q1`.. id used by the answers file and the artifacts. */
  id: string;
  question: string;
  /** The signal this question resolves. */
  why: string;
  /** The strongest existing evidence's answer, or null when none applies. */
  suggestedAnswer: string | null;
  claimIds: string[];
  /** The coverage dimension the signal concerns, when it names one. */
  dimension?: string;
}

export interface ClarifyBatch {
  outcome: 'needs_answers';
  sessionId: string;
  round: number;
  questions: ClarifyQuestion[];
  /** Machine-readable contract accepted by `junior handoff --answers`. */
  answersSchema: typeof CLARIFY_ANSWERS_SCHEMA;
  /** Copy-paste starter object; replace Q1 with a returned question id. */
  answersTemplate: typeof CLARIFY_ANSWERS_TEMPLATE;
  blockers: string[];
  playbooks: string[];
  artifactDir: string | null;
}

type ClarifyResult =
  | ClarifyBatch
  | { outcome: 'plan_drafted'; sessionId: string; round: number; spec: unknown; plan: PlanDocument; planPath: string }
  | { outcome: 'brief'; sessionId: string; round: number; spec: unknown; brief: Brief; briefPath: string; briefMdPath: string }
  | { outcome: 'contract'; sessionId: string; round: number; spec: unknown; contract: any; contractPath: string }
  | { outcome: 'escalated'; sessionId: string; round: number; blockers: string[] };

type AcceptedClarification = ClarifyResult & { continuationId: string };
type PendingClarification = {
  outcome: 'pending';
  sessionId: string;
  round: number;
  continuationId: string;
  message: string;
};

export type ClarifyContinuation = AcceptedClarification | PendingClarification;


export interface ClarifyDeps {
  /** Stable source checkout for the session lock across isolated runs. */
  sourceCwd?: string;
  /** Artifact directory for `clarify.json`/`clarify.md`. */
  dir?: string;
  /** The hop manifest the elicitation session is recorded through. */
  hopPath?: string;
  /** Injectable hop call seam for offline tests. */
  callHop?: typeof callHop;
  /** Optional discover-workflow report whose `path:line` excerpts support claims. */
  discoverReport?: string;
  /** The routed playbook ids that decide the plan/brief continuation. */
  playbooks?: string[];
  maxQuestions?: number;
  maxRounds?: number;
  /** Time source for the fallback artifact directory stamp (default: the system clock). */
  clock?: Clock;
}

/** `questionBatch` also carries the next round and its blockers. */
export interface QuestionBatchDeps extends ClarifyDeps {
  round?: number;
  blockers?: string[];
  journalBinding?: string;
}

// ---------------------------------------------------------------------------
// Applicability and sizing
// ---------------------------------------------------------------------------

/** True when the readiness signal or the routed playbooks call for clarification. */
export function clarificationApplies(
  attention: { decision?: string; trigger?: string } | null | undefined,
  plan: { playbooks?: Array<{ id?: string }> } | null | undefined,
): boolean {
  const trigger = attention?.trigger;
  // An advisory attention (a generic blocking assumption under enforce) is
  // recorded but never opens a clarification session; the run proceeds.
  if (attention?.decision === 'clarify' && (trigger === 'contract_clear' || trigger === 'blocking_assumptions')) {
    return true;
  }
  const ids = asArray(plan?.playbooks).map((playbook) => text(playbook?.id)).filter(Boolean);
  return ids.includes('vague-feature');
}

/** Inputs that decide whether the clarification gate runs for one task. */
export interface ClarityGateInput {
  attention: { decision?: string; trigger?: string } | null | undefined;
  workflow?: string;
  checkBack?: string;
  preparedFrom?: unknown;
  clarifiedFrom?: unknown;
  playbooks?: Array<{ id?: string }>;
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * True when the clarification gate should run. `checkBack: 'off'` and a task
 * already prepared from a brief or previously clarified never re-enter. An
 * auto (or unspecified) workflow keeps the readiness and vague-feature rules;
 * an explicit workflow only clarifies for an unclear contract (the
 * contract_clear trigger), never for a blocking assumption or the
 * vague-feature routing alone.
 */
export function clarityGateApplies(input: ClarityGateInput): boolean {
  if (input.checkBack === 'off') return false;
  if (nonEmptyString(input.preparedFrom) || nonEmptyString(input.clarifiedFrom)) return false;
  if (input.workflow === undefined || input.workflow === 'auto') {
    return clarificationApplies(input.attention, { playbooks: input.playbooks });
  }
  // Only an unclear contract gates an explicit workflow. blocking_assumptions
  // is at or above 0.6 on 94% of runs that came back clean, so it does not
  // separate problem contracts (ADR 0009, session junior-pi-hub-value H16).
  return input.attention?.decision === 'clarify' && input.attention?.trigger === 'contract_clear';
}

/** True when a routing's work is large enough to warrant a cpm draft plan. */
export function isPlanSized(playbooks: string[] = []): boolean {
  return playbooks.some((id) => (PLAN_SIZED_PLAYBOOKS as readonly string[]).includes(id));
}

// ---------------------------------------------------------------------------
// Hop access
// ---------------------------------------------------------------------------

function hopCaller(deps: ClarifyDeps): { call: typeof callHop; hop: string } | null {
  if (!deps.callHop && !deps.hopPath) return null;
  return { call: deps.callHop ?? callHop, hop: deps.hopPath ?? 'hop.json' };
}

async function elicit(deps: ClarifyDeps, tool: string, args: unknown, journalBinding?: string): Promise<any> {
  const caller = hopCaller(deps);
  if (!caller) throw new Error('clarification requires a hop path (task.hopFrom) or an injected callHop');
  const journal = journalBinding && !deps.callHop ? localElicitationJournal(caller.hop) : undefined;
  if (journalBinding && journal?.binding !== journalBinding) {
    throw new Error('The registered Elicitation session configuration changed.');
  }
  const outcome = await caller.call(caller.hop, 'elicitation', {
    tool, arguments: args, ...(journal ? { expectedRevision: journal.revision } : {}),
  });
  if (!outcome.ok) {
    throw new Error(`elicitation ${tool} failed: ${outcome.error?.message ?? outcome.note ?? 'unknown error'}`);
  }
  return outcome.result;
}

// ---------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------

interface Seed {
  sessionOpen: { session_id: string; coverage_schema: { dimensions: Array<{ tag: string; required: boolean }> } };
  claims: any[];
}

interface ClaimPayloadInput {
  sessionId: string;
  claimId: string;
  predicate: string;
  value: string;
  category: string;
  modality: string;
  dimension: string;
  label: string;
}

function claimPayload({ sessionId, claimId, predicate, value, category, modality, dimension, label }: ClaimPayloadInput): any {
  return {
    variant: 'add_claim',
    session_id: sessionId,
    claim: {
      id: claimId,
      session_id: sessionId,
      subject: { id: sessionId, label },
      predicate,
      object: { kind: 'value', value },
      polarity: 'positive',
      category,
      modality,
      dimensions: dimension ? [dimension] : [],
      source: { turn_id: claimId },
    },
  };
}

/** One claim per acceptance criterion and per stated assumption. */
export function seedFromContract(task: any, sessionId: string): Seed {
  const acceptance = asArray(task?.acceptance);
  const assumptions = asArray(task?.assumptions);
  const label = text(task?.deliverable) || text(task?.id) || 'clarification';
  const dimensions = [
    { tag: 'acceptance', required: true },
    ...(assumptions.length > 0 ? [{ tag: 'assumptions', required: false }] : []),
  ];
  const claims: any[] = [];
  acceptance.forEach((criterion, index) => {
    const value = isRecord(criterion) ? text(criterion.text ?? criterion.statement ?? criterion) : text(criterion);
    claims.push(claimPayload({
      sessionId,
      claimId: `clarify:${text(task?.id)}/acceptance:${index}`,
      predicate: `acceptance_${index + 1}`,
      value,
      category: 'requirement',
      modality: 'goal',
      dimension: 'acceptance',
      label,
    }));
  });
  assumptions.forEach((assumption, index) => {
    const value = isRecord(assumption) ? text(assumption.text ?? assumption.statement ?? assumption) : text(assumption);
    claims.push(claimPayload({
      sessionId,
      claimId: `clarify:${text(task?.id)}/assumption:${index}`,
      predicate: `assumption_${index + 1}`,
      value,
      category: 'constraint',
      modality: 'assumption',
      dimension: 'assumptions',
      label,
    }));
  });
  return { sessionOpen: { session_id: sessionId, coverage_schema: { dimensions } }, claims };
}

/** Turn the contract's named jevitate job into a session seed. */
export function seedFromJob(job: unknown, sessionId: string): Seed {
  const base = seedElicitation(job);
  return {
    sessionOpen: { ...base.sessionOpen, session_id: sessionId },
    claims: base.claims.map((payload) => ({
      ...payload,
      session_id: sessionId,
      claim: { ...payload.claim, session_id: sessionId },
    })),
  };
}

// ---------------------------------------------------------------------------
// App-research evidence (never invented)
// ---------------------------------------------------------------------------

const FILE_LINE = /[A-Za-z0-9_./-]+\.[A-Za-z0-9]+:\d+/g;

/**
 * The discover-workflow report to draw checkable excerpts from: a context path
 * under the checkout, else the most recent `analysis-report.md` written for the
 * contract. Returns null when no report exists (evidence is never invented).
 */
export function resolveDiscoverReport(task: any, cwd: string): string | null {
  const fromContext = asArray(task?.context)
    .map((entry) => (isRecord(entry) ? text(entry.path) : text(entry)))
    .find((path) => path.endsWith('analysis-report.md'));
  if (fromContext) {
    const abs = resolve(cwd, fromContext);
    if (existsSync(abs)) return abs;
  }
  const base = join(cwd, '.delivery', text(task?.id));
  if (!existsSync(base)) return null;
  let best: { path: string; mtime: number } | null = null;
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(base, entry.name, 'analysis-report.md');
    if (!existsSync(candidate)) continue;
    const mtime = statSync(candidate).mtimeMs;
    if (!best || mtime > best.mtime) best = { path: candidate, mtime };
  }
  return best?.path ?? null;
}

/**
 * Evidence for claims the run can check in code: only `path:line` excerpts that
 * literally appear in a discover-workflow report are recorded. A report without
 * an excerpt (or a claim list without a target) yields nothing.
 */
export function discoverEvidenceFromReport(report: unknown, claimIds: string[]): any[] {
  const excerpts = String(report ?? '').match(FILE_LINE) ?? [];
  const target = claimIds.find((id) => !!text(id));
  if (excerpts.length === 0 || !target) return [];
  const excerpt = excerpts[0];
  const id = `evidence:${target}:app_research_support`;
  return [{
    variant: 'add_evidence',
    session_id: null,
    evidence: {
      id,
      session_id: null,
      claim_id: target,
      source_type: 'app_research_support',
      detail: `excerpt ${excerpt}`,
      source: { turn_id: id },
    },
  }];
}

// ---------------------------------------------------------------------------
// Question batches
// ---------------------------------------------------------------------------

interface ElicitationClaimView {
  id: string;
  value: string;
  label: string;
}

function claimView(claim: Record<string, any>): ElicitationClaimView {
  const object = isRecord(claim.object) ? claim.object : null;
  const value = object ? text(object.value ?? object.id) : text(claim.object ?? claim.value ?? claim.statement);
  const subject = isRecord(claim.subject) ? claim.subject : null;
  const label = subject ? text(subject.label ?? subject.id) : text(claim.subject);
  return { id: text(claim.id), value, label };
}

/** The claims `state.get` returns, keyed by claim id (array or map shape). */
function stateClaims(state: unknown): Map<string, ElicitationClaimView> {
  const map = new Map<string, ElicitationClaimView>();
  for (const claim of strictItems(elicitationClaims(state), 'elicitation', 'state.get', state)) {
    if (!isRecord(claim)) continue;
    const id = text(claim.id);
    if (id) map.set(id, claimView(claim));
  }
  return map;
}

/** The clarify/remediate signals `state.get` returns, in server order. */
function stateSignals(state: unknown): Array<Record<string, any>> {
  return strictItems(elicitationSignals(state), 'elicitation', 'state.get', state)
    .filter(isRecord)
    .filter((signal) => {
      const kind = text(signal.kind);
      return kind === 'clarify' || kind === 'remediate';
    });
}

/** The single top signal `question.next` returns, or null. */
function topSignal(result: unknown): Record<string, any> | null {
  const raw = elicitationTopSignal(result);
  if (!raw) return null;
  const kind = text(raw.kind);
  if (kind !== 'clarify' && kind !== 'remediate') return null;
  return raw;
}

function signalClaims(signal: Record<string, any>): string[] {
  return asArray(signal.claims).map(text).filter(Boolean);
}

function signalKey(signal: Record<string, any>): string {
  return `${text(signal.code)}|${text(signal.dimension)}|${[...signalClaims(signal)].sort().join(',')}`;
}

/** One `ClarifyQuestion` from a real elicitation signal. */
/** Longest claim label quoted as question context. The label is usually the
 * whole deliverable, so quoting it in full repeats the contract in every
 * question of a batch. */
export const MAX_QUESTION_CONTEXT_CHARS = 160;

/** Collapse whitespace and cut `value` to `max` characters with an ellipsis. */
function boundedExcerpt(value: string, max = MAX_QUESTION_CONTEXT_CHARS): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

function questionForSignal(
  signal: Record<string, any>,
  claims: Map<string, ElicitationClaimView>,
  index: number,
): ClarifyQuestion {
  const claimIds = signalClaims(signal);
  let question = text(signal.suggested_question);
  if (text(signal.code) === 'open_hypothesis' && claimIds.length === 1) {
    const claim = claims.get(claimIds[0]);
    if (claim && claim.value) {
      question = claim.label
        ? `Confirm or refute: ${claim.value} (context: ${boundedExcerpt(claim.label)})`
        : `Confirm or refute: ${claim.value}`;
    }
  }
  const message = text(signal.message);
  const code = text(signal.code);
  const why = message ? `${message} (${code})` : code;
  const suggested = signal.suggested_answer ?? signal.suggestedAnswer;
  const suggestedAnswer = suggested === undefined || suggested === null || suggested === '' ? null : String(suggested);
  const dimension = text(signal.dimension);
  return { id: `Q${index + 1}`, question, why, suggestedAnswer, claimIds, ...(dimension ? { dimension } : {}) };
}

/** Render the ranked question batch as compact Markdown. */
export function renderClarifyMd(batch: ClarifyBatch): string {
  const lines = [`# Clarification questions (${batch.sessionId})`, '', `Round ${batch.round}`, '', '## Ranked questions', ''];
  if (batch.questions.length === 0) lines.push('- (none)');
  for (const q of batch.questions) {
    lines.push(`- ${q.id}: ${q.question}`);
    lines.push(`  - why: ${q.why}`);
    lines.push(`  - suggested answer: ${q.suggestedAnswer ?? '(none)'}`);
    if (q.claimIds.length) lines.push(`  - claims: ${q.claimIds.join(', ')}`);
  }
  if (batch.blockers.length) {
    lines.push('', '## Blockers');
    for (const blocker of batch.blockers) lines.push(`- ${blocker}`);
  }
  return lines.join('\n');
}

function writeClarifyArtifacts(dir: string, batch: ClarifyBatch): void {
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(clarifyPath(dir), JSON.stringify(batch, null, 2), { mode: 0o600 });
  writeFileSync(clarifyMdPath(dir), renderClarifyMd(batch));
}

/**
 * Build the ranked clarification batch from the real elicitation responses:
 * `question.next`'s single signal first, then the remaining `state.get` clarify
 * or remediate signals in server order, deduplicated by (code, dimension,
 * claims) and capped at `maxQuestions`. The batch is written to
 * `clarify.json`/`clarify.md` and returned as `needs_answers`.
 */
export async function questionBatch(sessionId: string, deps: QuestionBatchDeps = {}): Promise<ClarifyBatch> {
  const max = deps.maxQuestions ?? MAX_CLARIFY_QUESTIONS;
  const nextResult = await elicit(deps, 'question.next', { session_id: sessionId }, deps.journalBinding);
  const state = await elicit(deps, 'state.get', { session_id: sessionId }, deps.journalBinding);
  const claims = stateClaims(state);
  const ranked: Array<Record<string, any>> = [];
  const top = topSignal(nextResult);
  if (top) ranked.push(top);
  for (const signal of stateSignals(state)) ranked.push(signal);
  const seen = new Set<string>();
  const questions: ClarifyQuestion[] = [];
  for (const signal of ranked) {
    if (questions.length >= max) break;
    const key = signalKey(signal);
    if (seen.has(key)) continue;
    seen.add(key);
    questions.push(questionForSignal(signal, claims, questions.length));
  }
  const batch: ClarifyBatch = {
    outcome: 'needs_answers',
    sessionId,
    round: deps.round ?? 1,
    questions,
    answersSchema: CLARIFY_ANSWERS_SCHEMA,
    answersTemplate: CLARIFY_ANSWERS_TEMPLATE,
    blockers: deps.blockers ?? [],
    playbooks: deps.playbooks ?? [],
    artifactDir: deps.dir ?? null,
  };
  if (deps.dir) writeClarifyArtifacts(deps.dir, batch);
  return batch;
}

const clarificationStateDir = (cwd: string, taskId: string) => join(resolve(cwd), '.delivery', taskId, '.clarification');

export class ClarificationConflict extends Error {}
class UnverifiedClarificationEvidence extends Error {}

async function withClarificationSession<T>(stateDir: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    return await withManifestLock(join(stateDir, 'session'), 5_000, run);
  } catch (error) {
    if (error instanceof HopError && error.code === 'LOCKED') {
      throw new ClarificationConflict('Another handoff is still updating this clarification session.');
    }
    throw error;
  }
}

type AppendPayload = { variant: 'add_claim' | 'add_evidence'; session_id: string; claim?: any; evidence?: any };

function projectedClaims(state: unknown, sessionId: string): Array<Record<string, any>> | undefined {
  if (!isRecord(state)) return undefined;
  const projected = isRecord(state.state) ? state.state : state;
  if (projected.session_id !== sessionId) return undefined;
  const claims = elicitationClaims(state);
  if (!claims.recognized || !claims.items.every((row) => isRecord(row) && typeof row.id === 'string')
      || new Set(claims.items.map(({ id }) => id)).size !== claims.items.length) return undefined;
  return claims.items;
}

function projectedAppend(claims: Array<Record<string, any>>, payload: AppendPayload): 'same' | 'missing' | 'unknown' {
  if (payload.variant === 'add_claim') {
    const claim = claims.find(({ id }) => id === payload.claim.id);
    if (!claim) return 'missing';
    const { standing: _standing, evidence: _evidence, ...projected } = claim;
    if (canonicalJson(projected) !== canonicalJson(payload.claim)) {
      throw new ClarificationConflict('Elicitation already has a different claim under this clarification identity.');
    }
    return 'same';
  }
  const target = claims.find(({ id }) => id === payload.evidence.claim_id);
  if (!target || !claims.every(({ evidence }) => Array.isArray(evidence) && evidence.every((id) => typeof id === 'string'))) {
    return 'unknown';
  }
  // The current companion projects evidence IDs, not their submitted details.
  return claims.some(({ evidence }) => evidence.includes(payload.evidence.id)) ? 'unknown' : 'missing';
}

function clarificationJournalBinding(deps: ClarifyDeps): string | undefined {
  return !deps.callHop && deps.hopPath ? localElicitationJournal(deps.hopPath)?.binding : undefined;
}

async function appendClarification(
  deps: ClarifyDeps, payload: AppendPayload, recovering: boolean,
  initial?: Array<Record<string, any>>, journalBinding?: string,
): Promise<void> {
  const inspect = async () => projectedClaims(
    await elicit(deps, 'state.get', { session_id: payload.session_id }, journalBinding), payload.session_id);
  const reconcileEvidence = async () => {
    if (payload.variant !== 'add_evidence' || !journalBinding || deps.callHop || !deps.hopPath) return false;
    const found = await matchLocalElicitationEvidence(deps.hopPath, journalBinding, payload.session_id, payload.evidence);
    if (found === 'conflict') {
      throw new ClarificationConflict('Elicitation already has a different evidence payload under this clarification identity.');
    }
    return found === 'same';
  };
  const claims = initial ?? (recovering ? await inspect().catch(() => undefined) : undefined);
  if (claims) {
    const disposition = projectedAppend(claims, payload);
    if (disposition === 'same') return;
    if (disposition === 'unknown') {
      if (await reconcileEvidence()) return;
      throw new UnverifiedClarificationEvidence('The existing Elicitation evidence cannot be matched to the proposed payload.');
    }
  } else if (recovering) {
    if (await reconcileEvidence()) return;
    throw new Error('Elicitation did not return authoritative clarification state.');
  }
  try {
    await elicit(deps, 'append', payload, journalBinding);
  } catch (error) {
    const current = await inspect().catch(() => undefined);
    if (current && projectedAppend(current, payload) === 'same') return;
    if (await reconcileEvidence()) return;
    throw error;
  }
}

function clarificationSeed(task: any, sessionId: string): Seed {
  return isRecord(task?.job) ? seedFromJob(task.job, sessionId) : seedFromContract(task, sessionId);
}

function clarificationSeedDigest(task: any, seed: Seed): string {
  return sha256Hex(canonicalJson({
    seed,
    deliverable: task?.deliverable,
    acceptance: task?.acceptance,
    assumptions: task?.assumptions,
    constraints: task?.constraints,
    checks: task?.checks,
    workflow: task?.workflow ?? 'auto',
  }));
}

type StartReceipt = { digest: string; journalBinding?: string; discoveryDigest?: string; artifactDir: string | null; acknowledged: string[]; completed: boolean };

/** Open or resume the same project-local session and present its current batch. */
export async function startClarification(task: any, deps: ClarifyDeps = {}): Promise<ClarifyBatch> {
  const taskId = text(task?.id) || 'contract';
  const sessionId = clarifySessionId(taskId);
  const sourceCwd = deps.sourceCwd ?? task?.cwd ?? process.cwd();
  const stateDir = clarificationStateDir(sourceCwd, taskId);
  const startPath = join(stateDir, 'start.json');
  return withClarificationSession(stateDir, async () => {
    const seed = clarificationSeed(task, sessionId);
    const digest = clarificationSeedDigest(task, seed);
    const existing = existsSync(startPath) ? JSON.parse(readFileSync(startPath, 'utf8')) as StartReceipt : undefined;
    if (existing && (existing.digest !== digest || !Array.isArray(existing.acknowledged))) {
      throw new ClarificationConflict('This task ID already has a different clarification seed. Use a new task ID for a different contract.');
    }
    const artifactDir = existing?.artifactDir ?? pinnedArtifactDir(stateDir) ?? readLatestClarify(sourceCwd, taskId)?.dir ?? deps.dir ?? null;
    if (existing?.completed && artifactDir) {
      const saved = readSavedBatch(artifactDir, sessionId);
      if (!saved) throw new ClarificationConflict('The saved clarification batch is unavailable.');
      return saved;
    }
    const evidence = deps.discoverReport && existsSync(deps.discoverReport)
      ? discoverEvidenceFromReport(readFileSync(deps.discoverReport, 'utf8'), seed.claims.map(({ claim }) => claim.id))
      : [];
    const discoveryDigest = sha256Hex(canonicalJson(evidence));
    if (existing && existing.discoveryDigest !== discoveryDigest) {
      throw new ClarificationConflict('The discovery evidence changed during clarification seeding.');
    }
    const receipt: StartReceipt = existing ?? {
      digest, discoveryDigest, journalBinding: clarificationJournalBinding(deps), artifactDir: artifactDir ? resolve(artifactDir) : null, acknowledged: [], completed: false,
    };
    const save = () => writeFileAtomic(startPath, JSON.stringify(receipt), { mode: 0o600 });
    save();
    let opened: unknown;
    try { opened = await elicit(deps, 'session.open', seed.sessionOpen, receipt.journalBinding); }
    catch (error) {
      if (existing) throw new ClarificationConflict('Clarification seeding is pending reconciliation with Elicitation.');
      throw error;
    }
    const claims = projectedClaims(opened, sessionId);
    const projection = isRecord(opened) && isRecord(opened.state) ? opened.state : opened;
    if (claims && isRecord(projection) && canonicalJson(projection.coverage_schema) !== canonicalJson(seed.sessionOpen.coverage_schema)) {
      throw new ClarificationConflict('The Elicitation session has a different coverage schema.');
    }
    const payloads: AppendPayload[] = [
      ...seed.claims,
      ...evidence.map((payload) => ({ ...payload, session_id: sessionId, evidence: { ...payload.evidence, session_id: sessionId } })),
    ];
    for (const payload of payloads) {
      const hash = sha256Hex(canonicalJson(payload));
      if (receipt.acknowledged.includes(hash)) continue;
      try {
        await appendClarification(deps, payload, Boolean(existing), payload.variant === 'add_claim' ? claims : undefined, receipt.journalBinding);
      } catch (error) {
        if (error instanceof ClarificationConflict) throw error;
        throw new ClarificationConflict('Clarification seeding is pending reconciliation with Elicitation.');
      }
      receipt.acknowledged.push(hash);
      save();
    }
    const saved = artifactDir ? readSavedBatch(artifactDir, sessionId) : null;
    const result = saved ?? await questionBatch(sessionId, { ...deps, dir: receipt.artifactDir ?? undefined, round: 1, journalBinding: receipt.journalBinding })
      .catch(() => { throw new ClarificationConflict('Clarification was seeded but its question batch could not be confirmed.'); });
    receipt.completed = true;
    save();
    return result;
  });
}

function pinnedArtifactDir(stateDir: string): string | undefined {
  const path = join(stateDir, 'artifact.json');
  if (!existsSync(path)) return undefined;
  const { artifactDir } = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof artifactDir !== 'string' || resolve(artifactDir) !== artifactDir) {
    throw new ClarificationConflict('The saved clarification artifact location is invalid.');
  }
  return artifactDir;
}

function readSavedBatch(dir: string, sessionId: string): ClarifyBatch | null {
  const path = clarifyPath(dir);
  if (!existsSync(path)) return null;
  const batch = JSON.parse(readFileSync(path, 'utf8'));
  if (!isRecord(batch) || batch.sessionId !== sessionId || (batch.outcome !== undefined && batch.outcome !== 'needs_answers')
      || !Number.isSafeInteger(batch.round) || batch.round < 1 || !Array.isArray(batch.questions)) {
    throw new ClarificationConflict('Invalid saved clarification batch.');
  }
  return batch as ClarifyBatch;
}

/** Prefer the session's stable artifact, then the largest persisted round and run ordinal for legacy batches. */
export function readLatestClarify(cwd: string, contractId: string): { batch: ClarifyBatch; dir: string } | null {
  const base = join(cwd, '.delivery', contractId);
  if (!existsSync(base)) return null;
  const sessionId = clarifySessionId(contractId);
  const stateDir = clarificationStateDir(cwd, contractId);
  const pinned = pinnedArtifactDir(stateDir);
  if (pinned) {
    const batch = readSavedBatch(pinned, sessionId);
    if (batch) return { batch, dir: pinned };
  }
  const startPath = join(stateDir, 'start.json');
  if (existsSync(startPath)) {
    const start = JSON.parse(readFileSync(startPath, 'utf8')) as StartReceipt;
    if (typeof start.artifactDir === 'string') {
      const batch = readSavedBatch(start.artifactDir, sessionId);
      if (batch) return { batch, dir: start.artifactDir };
      if (start.completed) throw new ClarificationConflict('The saved clarification batch is unavailable.');
    }
  }
  let best: { batch: ClarifyBatch; dir: string; run: number } | null = null;
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const dir = join(base, entry.name);
    const batch = readSavedBatch(dir, sessionId);
    const run = Number(entry.name);
    if (batch && Number.isSafeInteger(run) && (!best || batch.round > best.batch.round
        || batch.round === best.batch.round && run > best.run)) best = { batch, dir, run };
  }
  return best && { batch: best.batch, dir: best.dir };
}

function answerPayload(
  sessionId: string,
  round: number,
  question: ClarifyQuestion,
  answer: ClarifyAnswer,
): AppendPayload | undefined {
  // The same question label can recur with a different approved answer in a later round.
  const questionKey = round === 1 ? question.id : `round-${round}:${question.id}`;
  if (answer.stance === 'amend') {
    const id = `clarify:${sessionId}/amendment:${questionKey}`;
    return {
      variant: 'add_claim',
      session_id: sessionId,
      claim: {
        id,
        session_id: sessionId,
        subject: { id: sessionId, label: 'clarification' },
        predicate: 'amendment',
        object: { kind: 'value', value: text(answer.answer) },
        polarity: 'positive',
        category: 'requirement',
        modality: 'fact',
        dimensions: question.dimension ? [question.dimension] : [],
        source: { turn_id: id },
      },
    };
  }
  // A question tied to no claim (e.g. a coverage gap) has nothing to attach
  // assent or refutation evidence to; its dimension's own claims are asked
  // individually. Only an amendment adds a claim for it (above).
  if (!question.claimIds.length) return;
  const source_type = answer.stance === 'refute' ? 'user_refutation' : 'user_assent';
  const claimId = question.claimIds[0];
  const id = `evidence:${claimId}:${source_type}:${questionKey}`;
  return {
    variant: 'add_evidence',
    session_id: sessionId,
    evidence: {
      id,
      session_id: sessionId,
      claim_id: claimId,
      source_type,
      detail: text(answer.answer),
      source: { turn_id: id },
    },
  };
}

/** Draft a valid prepare brief from an exported elicitation spec. */
export function briefFromSpec(spec: unknown, task: any): Brief {
  const requirements = asArray((spec as any)?.requirements).filter(isRecord);
  const effective = requirements.length > 0
    ? requirements
    : [{ id: 'default', statement: text(task?.deliverable) || 'Implement the clarified work', acceptance_criteria: [] }];
  const scope = effective
    .map((requirement, index) => ({ id: `U${index + 1}`, text: text(requirement.statement ?? requirement.capability ?? requirement.id) }))
    .filter((item) => item.text);
  if (scope.length === 0) scope.push({ id: 'U1', text: 'Deliverable' });
  const options = effective.map((requirement, index) => ({
    id: `R${index + 1}`,
    title: text(requirement.id ?? `Option ${index + 1}`),
    approach: text(requirement.statement ?? requirement.capability ?? requirement.id),
    files: [] as string[],
    effort: { optimistic: 2, likely: 4, pessimistic: 8 },
    risks: [] as string[],
    tradeoffs: 'Derived from the clarified elicitation spec.',
  }));
  const acceptanceProof = effective
    .flatMap((requirement) => asArray(requirement.acceptance_criteria).map(text))
    .filter(Boolean)
    .map((acceptance) => ({ acceptance, proof: 'clarified spec acceptance criterion' }));
  const brief: Brief = {
    understanding: { scope, outOfScope: [], assumptions: [], acceptanceProof },
    options,
    recommendation: { option: options[0].id, why: 'The first clarified requirement' },
  };
  return brief;
}

function slugify(value: unknown): string {
  const slug = text(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'clarified';
}

function writeDraftPlan(cwd: string, contractId: string, plan: PlanDocument): string {
  const out = join(cwd, '.cpm-planner', 'plans', slugify(contractId), 'main.json');
  mkdirSync(dirname(out), { recursive: true });
  writeFileAtomic(out, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 });
  return out;
}

/** One `Clarified Qn: ... -> stance: answer` line per answered batch question. */
function clarifiedLines(batch: ClarifyBatch, answers: Record<string, ClarifyAnswer>): string[] {
  const lines: string[] = [];
  for (const question of asArray(batch.questions)) {
    const answer = answers[question.id];
    if (!answer) continue;
    lines.push(`Clarified ${question.id}: ${question.question} -> ${answer.stance}: ${answer.answer}`);
  }
  return lines;
}

/** Append this round's clarified lines to the session's running record, so a
 * multi-round clarification keeps every earlier answer, and return them all. */
function recordClarifiedLines(dir: string, lines: string[]): string[] {
  const path = join(dir, CLARIFIED_ANSWERS_FILENAME);
  let recorded: string[] = [];
  if (existsSync(path)) {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed) || parsed.some((line) => typeof line !== 'string')) {
      throw new Error(`${path} is not a JSON array of strings`);
    }
    recorded = parsed;
  }
  const all = [...recorded, ...lines.filter((line) => !recorded.includes(line))];
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(path, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  return all;
}

export interface ApplyAnswersOptions {
  cwd: string;
  task: any;
  answers: Record<string, ClarifyAnswer>;
  deps?: ClarifyDeps;
  /** The intended round, when the caller wants to distinguish identical answers across rounds. */
  round?: number;
  /** The batch to continue (defaults to the latest on disk). */
  batch?: ClarifyBatch;
}

/** Reject malformed manager input before it can append evidence or write an artifact. */
export function validateClarifyAnswers(answers: unknown, batch: ClarifyBatch): asserts answers is Record<string, ClarifyAnswer> {
  if (!isRecord(answers) || Object.keys(answers).length === 0) {
    throw new Error('Invalid clarification answers: expected a non-empty JSON object keyed by question id.');
  }
  const known = new Set(batch.questions.map((question) => question.id));
  for (const [id, value] of Object.entries(answers)) {
    if (!known.has(id)) throw new Error(`Invalid clarification answers: unknown question id '${id}'.`);
    if (!isRecord(value) || Object.keys(value).some((key) => key !== 'stance' && key !== 'answer')) {
      throw new Error(`Invalid clarification answer for ${id}: expected only stance and answer.`);
    }
    if (value.stance !== 'assent' && value.stance !== 'refute' && value.stance !== 'amend') {
      throw new Error(`Invalid clarification answer for ${id}: stance must be assent, refute, or amend.`);
    }
    if (typeof value.answer !== 'string' || value.answer.trim() === '') {
      throw new Error(`Invalid clarification answer for ${id}: answer must be a non-empty string.`);
    }
  }
}

type ReceiptBinding = { digest: string; sessionId: string; round: number };
type StoredClarification =
  | Exclude<AcceptedClarification, { outcome: 'contract' }>
  | (Omit<Extract<AcceptedClarification, { outcome: 'contract' }>, 'contract'> & { contractDigest: string });
type ClarificationReceipt =
  | (ReceiptBinding & { status: 'pending'; continuationId: string; journalBinding?: string; batch?: ClarifyBatch; acknowledged?: string[] })
  | (ReceiptBinding & { status: 'accepted'; result: StoredClarification });

function readClarificationReceipt(path: string, sessionId: string, round: number): ClarificationReceipt | undefined {
  if (!existsSync(path)) return undefined;
  const receipt = JSON.parse(readFileSync(path, 'utf8'));
  if (!isRecord(receipt) || typeof receipt.digest !== 'string' ||
      receipt.sessionId !== sessionId || receipt.round !== round ||
      (receipt.status === 'pending'
        ? typeof receipt.continuationId !== 'string' ||
          (receipt.acknowledged !== undefined && (!Array.isArray(receipt.acknowledged) ||
            !receipt.acknowledged.every((value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))))
        : receipt.status !== 'accepted' || !isRecord(receipt.result) ||
          receipt.result.sessionId !== sessionId ||
          receipt.result.round !== (receipt.result.outcome === 'needs_answers' ? round + 1 : round) ||
          typeof receipt.result.continuationId !== 'string' || receipt.result.outcome === 'pending')) {
    throw new Error('Invalid clarification receipt. Resolve the saved decision before retrying.');
  }
  return receipt as ClarificationReceipt;
}

/** Narrow projection for a trusted host. The locator and binding must be resolved before calling. */
export function readClarificationReceiptStatus(
  path: string, sessionId: string, round: number, continuationId: string,
): 'accepted' | 'pending' | undefined {
  const receipt = readClarificationReceipt(path, sessionId, round);
  if (!receipt) return undefined;
  const id = receipt.status === 'accepted' ? receipt.result.continuationId : receipt.continuationId;
  return id === continuationId ? receipt.status : undefined;
}

function replayClarification(receipt: ClarificationReceipt): ClarifyContinuation {
  if (receipt.status === 'accepted') {
    if (receipt.result.outcome !== 'contract') return receipt.result;
    const { contractDigest, ...result } = receipt.result;
    const contract = JSON.parse(readFileSync(result.contractPath, 'utf8'));
    if (sha256Hex(canonicalJson(contract)) !== contractDigest) {
      throw new Error('The original clarified contract changed. Resolve the saved decision before retrying.');
    }
    return { ...result, contract };
  }
  const { continuationId, sessionId, round } = receipt;
  return {
    outcome: 'pending', continuationId, sessionId, round,
    message: 'The decision may have reached elicitation. Verify the saved session before attempting recovery.',
  };
}

function storedClarification(result: AcceptedClarification): StoredClarification {
  if (result.outcome !== 'contract') return result;
  const { contract, ...receipt } = result;
  return { ...receipt, contractDigest: sha256Hex(canonicalJson(contract)) };
}

/**
 * Apply the manager's answers, re-assess readiness and either write the
 * clarified contract (an explicit workflow), hand the exported spec to the cpm
 * plan bridge (plan-sized routing) or to the prepare brief, or return the next
 * question batch / escalate after the bounded rounds.
 */
export async function applyAnswers(options: ApplyAnswersOptions): Promise<ClarifyContinuation> {
  const stateDir = clarificationStateDir(options.cwd, text(options.task?.id));
  return withClarificationSession(stateDir, () => applyLockedAnswers(options));
}

async function applyLockedAnswers(options: ApplyAnswersOptions): Promise<ClarifyContinuation> {
  const { cwd, task } = options;
  const found = options.batch
    ? { batch: options.batch, dir: options.batch.artifactDir ?? join(cwd, '.delivery', text(task?.id), String((options.deps?.clock ?? systemClock).now())) }
    : readLatestClarify(cwd, text(task?.id));
  if (!found) throw new Error(`No clarification session found for ${text(task?.id)}; no persisted question batch was found. Run the same unchanged contract again and wait for needs_answers before submitting answers.`);
  const batch = found.batch;
  const sessionId = batch.sessionId;
  if (sessionId !== clarifySessionId(text(task?.id))) {
    throw new Error('Invalid clarification answers: the saved session belongs to a different task.');
  }
  const latestRound = batch.round ?? 1;
  const round = options.round ?? latestRound;
  if (!Number.isSafeInteger(latestRound) || !Number.isSafeInteger(round) || round < 1 || round > latestRound) {
    throw new Error('Invalid clarification answers: the requested round is unavailable.');
  }

  // The resolution order for the artifact dir and routing is: explicit deps,
  // then the batch recorded at start.
  const deps: ClarifyDeps = {
    ...options.deps,
    dir: options.deps?.dir ?? found.dir,
    hopPath: options.deps?.hopPath
      ?? (typeof task?.hopFrom === 'string' && task.hopFrom.trim() ? resolve(cwd, task.hopFrom) : undefined),
    playbooks: options.deps?.playbooks ?? batch.playbooks,
  };
  const artifactDir = resolve(found.dir);
  const configuredDir = resolve(deps.dir as string);
  const stateDir = clarificationStateDir(cwd, text(task?.id));
  const seedReceipt = join(stateDir, 'start.json');
  if (existsSync(seedReceipt)) {
    const { digest } = JSON.parse(readFileSync(seedReceipt, 'utf8')) as StartReceipt;
    if (digest !== clarificationSeedDigest(task, clarificationSeed(task, sessionId))) {
      throw new ClarificationConflict('Invalid clarification answers: this task no longer matches its clarification seed.');
    }
  }
  const pinned = pinnedArtifactDir(stateDir) ?? readLatestClarify(cwd, text(task?.id))?.dir;
  if (pinned && resolve(pinned) !== artifactDir) {
    throw new ClarificationConflict('This session already has a different clarification artifact location.');
  }
  const scope = sha256Hex(canonicalJson({ artifactDir, cwd: resolve(cwd), sessionId }));
  // Keep the usual handoff paths. Partition explicitly overridden output directories
  // so one session cannot overwrite another session's contract or answers.
  const dir = configuredDir === artifactDir ? artifactDir : join(configuredDir, `clarification-${scope}`);
  deps.dir = dir;
  const receiptDir = join(artifactDir, `clarification-receipts-${scope}`);
  const receiptPath = (number: number) => join(receiptDir, `round-${number}.json`);
  const readReceipt = (number: number) => readClarificationReceipt(receiptPath(number), sessionId, number);
  const digest = sha256Hex(canonicalJson({
    sessionId, task, answers: options.answers, hopPath: deps.hopPath, configuredDir,
    playbooks: deps.playbooks,
  }));
  if (!existsSync(receiptDir)) {
    validateClarifyAnswers(options.answers, batch);
    mkdirSync(receiptDir, { recursive: true, mode: 0o700 });
  }

  const existing = readReceipt(round);
  if (existing && existing.digest !== digest) {
    throw new ClarificationConflict('Invalid clarification answers: this round already has a different recorded decision.');
  }
  if (existing?.status === 'accepted') return replayClarification(existing);

  // A next-round file can precede the durable commit of the preceding outcome.
  // Resolve that exact pending decision first, including after a crash.
  const previous = !options.batch && round > 1 && !existing ? readReceipt(round - 1) : undefined;
  if (previous?.status === 'accepted' && options.round === undefined && previous.digest === digest) {
    return replayClarification(previous);
  }
  if (previous?.status === 'pending' && previous.digest !== digest) {
    throw new ClarificationConflict('A different prior-round clarification decision is still pending.');
  }
  const recorded = existing ?? (previous?.status === 'pending' ? previous : undefined);
  const decisionRound = recorded?.round ?? round;
  if (!recorded && round !== latestRound) {
    throw new Error('Invalid clarification answers: the requested round has no saved decision.');
  }
  const decisionBatch = recorded?.batch ?? (decisionRound === latestRound ? batch : undefined);
  if (!decisionBatch) {
    if (recorded) return replayClarification(recorded);
    throw new Error('Invalid clarification answers: the requested round is unavailable.');
  }
  if (decisionBatch.sessionId !== sessionId || decisionBatch.round !== decisionRound) {
    throw new ClarificationConflict('The pending clarification batch has a different session or round.');
  }
  validateClarifyAnswers(options.answers, decisionBatch);
  if (!pinnedArtifactDir(stateDir)) {
    writeFileAtomic(join(stateDir, 'artifact.json'), JSON.stringify({ artifactDir }), { mode: 0o600 });
  }
  const pending: Extract<ClarificationReceipt, { status: 'pending' }> = recorded ?? {
    status: 'pending', digest, continuationId: randomUUID(), sessionId, round: decisionRound,
    batch: decisionBatch, acknowledged: [], journalBinding: clarificationJournalBinding(deps),
  };
  const savePending = () => writeFileAtomic(receiptPath(decisionRound), JSON.stringify(pending), { mode: 0o600 });
  savePending();
  try {
    const acknowledgements = pending.acknowledged ?? [];
    for (const question of decisionBatch.questions) {
      const answer = Object.hasOwn(options.answers, question.id) ? options.answers[question.id] : undefined;
      if (!answer) continue;
      const payload = answerPayload(sessionId, decisionRound, question, answer);
      if (!payload) continue;
      const hash = sha256Hex(canonicalJson(payload));
      if (acknowledgements.includes(hash)) continue;
      await appendClarification(deps, payload, Boolean(recorded), undefined, pending.journalBinding);
      acknowledgements.push(hash);
      pending.acknowledged = acknowledgements;
      savePending();
    }
    const result: AcceptedClarification = {
      ...await continueClarification(options, decisionBatch, deps, pending.journalBinding),
      continuationId: pending.continuationId,
    };
    const receipt: ClarificationReceipt = {
      status: 'accepted', digest, sessionId, round: decisionRound, result: storedClarification(result),
    };
    writeFileAtomic(receiptPath(decisionRound), JSON.stringify(receipt), { mode: 0o600 });
    return result;
  } catch (error) {
    // An evidence ID alone cannot prove which answer reached the companion.
    if (error instanceof ClarificationConflict) throw error;
    return replayClarification(pending);
  }
}

async function continueClarification(
  options: ApplyAnswersOptions,
  batch: ClarifyBatch,
  deps: ClarifyDeps,
  journalBinding?: string,
): Promise<ClarifyResult> {
  const { cwd, task } = options;
  const { sessionId } = batch;
  const explicitWorkflow = typeof task?.workflow === 'string' && task.workflow !== 'auto';
  const clarified = explicitWorkflow
    ? recordClarifiedLines(deps.dir as string, clarifiedLines(batch, options.answers ?? {}))
    : [];

  const readiness = await elicit(deps, 'readiness.assess', { session_id: sessionId }, journalBinding);
  const ready = readiness?.ready === true;
  const blockers = asArray(readiness?.blockers).map(text).filter(Boolean);
  const round = batch.round ?? 1;

  if (ready) {
    if (explicitWorkflow) {
      const dir = deps.dir as string;
      const contract = { ...task, constraints: [...asArray(task?.constraints), ...clarified], clarifiedFrom: clarifyPath(dir) };
      const contractPath = join(dir, CLARIFIED_CONTRACT_FILENAME);
      writeFileAtomic(contractPath, `${JSON.stringify(contract, null, 2)}\n`, { mode: 0o600 });
      return { outcome: 'contract', sessionId, round, spec: null, contract, contractPath };
    }
    const exported = await elicit(deps, 'spec.export', { session_id: sessionId }, journalBinding);
    const spec = isRecord(exported) && 'spec' in exported ? exported.spec : exported;
    if (isPlanSized(deps.playbooks ?? [])) {
      const plan = buildPlanFromSpec(spec);
      const planPath = writeDraftPlan(cwd, text(task?.id), plan);
      return { outcome: 'plan_drafted', sessionId, round, spec, plan, planPath };
    }
    const brief = briefFromSpec(spec, task);
    validateBrief(brief);
    const dir = deps.dir as string;
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(briefPath(dir), JSON.stringify(brief, null, 2), { mode: 0o600 });
    writeFileSync(briefMdPath(dir), renderBrief(brief));
    return { outcome: 'brief', sessionId, round, spec, brief, briefPath: briefPath(dir), briefMdPath: briefMdPath(dir) };
  }

  const maxRounds = deps.maxRounds ?? MAX_CLARIFY_ROUNDS;
  if (round < maxRounds) {
    return questionBatch(sessionId, {
      ...deps,
      round: round + 1,
      journalBinding,
      blockers,
      playbooks: deps.playbooks ?? [],
    });
  }
  return { outcome: 'escalated', sessionId, round, blockers };
}
