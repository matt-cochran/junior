// ---------------------------------------------------------------------------
// Executable playbooks from an approved Jevitate catalog (the AX extension).
//
// This module is deliberately local/offline and dependency-free: it reads an
// already-exported catalog value, negotiates the `jevitate.ax` extension
// explicitly, keeps unpublished drafts and runtime events out of the approved
// bundle, and exposes pure planners for a single step.
//
// The contract in one line: **approved guidance is not approval to execute.**
// A playbook carries provenance and an ordered, branched, bounded plan; the
// execution host still authorizes every typed operation against the acting
// principal. `planStep` never claims execution authority, and
// `authorizeOperation` never accepts playbook approval as an input.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';

export const AX_EXTENSION_NAME = 'jevitate.ax';
export const AX_SUPPORTED_MAJOR = 1;
export const DESCRIPTOR_VERSION = 1 as const;

/** Capabilities this reader understands. An extension that *requires* one we
 * do not know must fail visibly rather than run half-understood guidance. */
export const AX_KNOWN_CAPABILITIES = [
  'actor-descriptor',
  'shared-outcome-anchor',
  'input-bindings',
  'done-check-reference',
  'guidance',
  'execution-descriptor',
  'playbooks',
  'independent-verification',
] as const;

export type AxErrorCode =
  | 'AX_INVALID'
  | 'AX_UNSUPPORTED_VERSION'
  | 'AX_UNKNOWN_CAPABILITY'
  | 'E_AUTHENTICATION'
  | 'E_INSUFFICIENT_AUTHORITY'
  | 'E_REQUIRED_APPROVAL'
  | 'E_INVALID_PARAMETERS'
  | 'E_STALE_STATE'
  | 'E_THROTTLED'
  | 'E_UNAVAILABLE';

export class AxExtensionError extends Error {
  readonly code: AxErrorCode;
  constructor(code: AxErrorCode, message: string) {
    super(message);
    this.name = 'AxExtensionError';
    this.code = code;
  }
}

export type ActorKind = 'human' | 'agent' | 'mixed';
export type Surface = 'react' | 'mcp' | 'cli' | 'api';

export interface CatalogRefs {
  jobId: string;
  journeyId: string;
  stepId: string;
  outcomeId: string;
}

export interface InputBinding {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'json' | 'secret';
  required: boolean;
  description?: string;
}

/** A versioned actor and execution descriptor referencing catalog IDs. */
export interface ActorDescriptor {
  actorId: string;
  actorKind: ActorKind;
  surface: Surface;
  authorityRef: string;
}

export interface ExecutionDescriptor {
  descriptorVersion: typeof DESCRIPTOR_VERSION;
  refs: CatalogRefs;
  actor: ActorDescriptor;
  requiredInputs: InputBinding[];
  doneCheckRef: string;
}

export type OperationType = 'read' | 'write' | 'post' | 'verify' | 'human-confirm';

/** Hard caps applied to every typed operation. */
export interface ActionBounds {
  maxItems: number;
  maxBytes: number;
  allowedPosts: string[];
  requiresDryRun: boolean;
}

export const DEFAULT_BOUNDS: ActionBounds = {
  maxItems: 50,
  maxBytes: 262_144,
  allowedPosts: [],
  requiresDryRun: true,
};

export interface TypedOperation {
  operationId: string;
  type: OperationType;
  authorityRef: string;
  requiresHumanApproval: boolean;
  bindings: InputBinding[];
  bounds: ActionBounds;
}

export type PrerequisiteKind = 'input-present' | 'authority-granted' | 'prior-step' | 'state-equals';

export interface Prerequisite {
  id: string;
  kind: PrerequisiteKind;
  description: string;
  ref?: string;
  value?: unknown;
}

export type DonePredicate =
  | { field: string; equals: unknown }
  | { field: string; atLeast: number }
  | { field: string; atMost: number }
  | { field: string; present: true };

/** The narrow, independently checked postcondition for a step. */
export interface DoneCheck {
  id: string;
  description: string;
  predicate: DonePredicate;
}

export interface BranchCondition {
  field: string;
  equals?: unknown;
  atLeast?: number;
  atMost?: number;
}

export interface Branch {
  label: string;
  when: BranchCondition;
  next: string | null;
}

export interface Alternative {
  id: string;
  description: string;
  operationId: string;
  when: string;
}

export interface Recovery {
  code: string;
  description: string;
  safe: boolean;
  next: string | null;
}

export interface PlaybookStep {
  id: string;
  title: string;
  prerequisites: Prerequisite[];
  operation: TypedOperation;
  expectedState: string;
  doneCheck: DoneCheck;
  branches: Branch[];
  alternatives: Alternative[];
  recovery: Recovery[];
  requiresHumanApproval: boolean;
}

export interface GuidanceApproval {
  status: 'approved' | 'draft';
  approvedBy: string;
  approvedAt: string;
  contentHash: string;
}

export interface ExecutablePlaybook {
  id: string;
  version: string;
  title: string;
  /** Approved catalog references this guidance serves (optional). */
  refs?: { jobId?: string; journeyId?: string; outcomeId?: string };
  approval: GuidanceApproval;
  steps: PlaybookStep[];
}

export interface AxExtension {
  name?: string;
  version: string | number;
  capabilities?: string[];
  requiredCapabilities?: string[];
  playbooks?: unknown[];
}

export interface ApprovedBundle {
  extensionVersion: string;
  contentHash: string;
  playbooks: ExecutablePlaybook[];
  excludedDrafts: number;
  excludedRuntimeEvents: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isApproved(playbook: Record<string, unknown>): boolean {
  return asRecord(playbook.approval)?.status === 'approved';
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  const obj = asRecord(value);
  return obj ? Object.fromEntries(Object.keys(obj).sort().map((key) => [key, sortKeys(obj[key])])) : value;
}

export function canonicalHash(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(sortKeys(value))).digest('hex')}`;
}

export function approvedPlaybookHash({ approval: _approval, ...content }: ExecutablePlaybook): string {
  return canonicalHash(content);
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
function parseSemver(version: string): [number, number, number] | undefined {
  const parsed = VERSION.exec(version);
  if (!parsed || parsed[0] !== version) return undefined;
  return [Number(parsed[1]), Number(parsed[2]), Number(parsed[3])];
}

export function negotiateAxExtension(catalog: Record<string, unknown>,
  options: { requiredCapabilities?: readonly string[] } = {},
) {
  const raw = catalog.ax ?? asRecord(catalog.extensions)?.ax;
  if (raw === undefined) return { present: false, version: undefined };
  const ax = asRecord(raw);
  const version = typeof ax?.version === 'number' ? `${ax.version}.0.0` : ax?.version;
  const parsed = typeof version === 'string' ? parseSemver(version) : undefined;
  if (!ax || !parsed || typeof version !== 'string') throw new AxExtensionError('AX_INVALID', 'Invalid AX extension version.');
  if (parsed[0] !== AX_SUPPORTED_MAJOR) throw new AxExtensionError('AX_UNSUPPORTED_VERSION', 'Unsupported AX extension major.');
  const required = ax.requiredCapabilities ?? [];
  const capabilities = ax.capabilities ?? required;
  if (!Array.isArray(required) || !Array.isArray(capabilities) || capabilities.some((x) => typeof x !== 'string')
      || required.some((x) => !(AX_KNOWN_CAPABILITIES as readonly unknown[]).includes(x))
      || options.requiredCapabilities?.some((x) => !capabilities.includes(x))) {
    throw new AxExtensionError('AX_UNKNOWN_CAPABILITY', 'Unsupported required AX capability.');
  }
  if (ax.playbooks !== undefined && !Array.isArray(ax.playbooks)) throw new AxExtensionError('AX_INVALID', 'Invalid playbook collection.');
  return { present: true, version };
}

function hasReadableSteps(candidate: Record<string, unknown>): boolean {
  const steps = candidate.steps;
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > 1000) return false;
  const ids = new Set<string>();
  for (const raw of steps) {
    const step = asRecord(raw);
    const op = asRecord(step?.operation);
    const check = asRecord(step?.doneCheck);
    const bounds = asRecord(op?.bounds);
    const predicate = asRecord(check?.predicate);
    if (!step || typeof step.id !== 'string' || !step.id || ids.has(step.id)
        || typeof step.title !== 'string' || typeof step.expectedState !== 'string'
        || typeof step.requiresHumanApproval !== 'boolean' || !op || typeof op.operationId !== 'string'
        || typeof op.authorityRef !== 'string' || typeof op.requiresHumanApproval !== 'boolean'
        || !['read', 'write', 'post', 'verify', 'human-confirm'].includes(String(op.type))
        || !Array.isArray(op.bindings) || !op.bindings.every((raw: unknown) => {
          const binding = asRecord(raw);
          return binding && typeof binding.name === 'string' && typeof binding.required === 'boolean'
            && ['string', 'number', 'boolean', 'json', 'secret'].includes(String(binding.type));
        })
        || !bounds || !Number.isSafeInteger(bounds.maxItems) || !Number.isSafeInteger(bounds.maxBytes)
        || typeof bounds.requiresDryRun !== 'boolean' || !Array.isArray(bounds.allowedPosts)
        || !bounds.allowedPosts.every((x) => typeof x === 'string') || !predicate
        || typeof predicate.field !== 'string' || typeof check?.id !== 'string'
        || ![step.prerequisites, step.branches, step.alternatives, step.recovery]
          .every((rows) => Array.isArray(rows) && rows.every(asRecord))) return false;
    ids.add(step.id);
  }
  return true;
}

/**
 * Read only the approved playbooks from a catalog. Drafts and runtime events
 * stay outside the bundle; every approved playbook's content hash must match
 * the hash recorded in its approval provenance, otherwise the bundle is
 * rejected rather than silently served.
 */
export function readApprovedBundle(catalog: unknown): ApprovedBundle {
  const record = asRecord(catalog);
  if (!record) throw new AxExtensionError('AX_INVALID', 'catalog: expected an object');
  const negotiation = negotiateAxExtension(record, { requiredCapabilities: [] });
  if (!negotiation.present &&
      !(record.kind === 'journeeze.catalog-bundle' && record.version === 1 && asRecord(record.catalog)) &&
      typeof record.catalogVersion !== 'string') {
    throw new AxExtensionError('AX_INVALID', 'catalog: expected a Jevitate catalog bundle or AX companion');
  }
  const ax = asRecord(record.ax ?? asRecord(record.extensions)?.ax);
  const rawPlaybooks = Array.isArray(ax?.playbooks) ? ax.playbooks : [];
  const approved: ExecutablePlaybook[] = [];
  const versions = new Set<string>();
  let excludedDrafts = 0;
  for (const raw of rawPlaybooks) {
    const candidate = asRecord(raw);
    if (!candidate || !isApproved(candidate)) {
      excludedDrafts += 1;
      continue;
    }
    const playbook = candidate as unknown as ExecutablePlaybook;
    if (typeof playbook.approval.approvedBy !== 'string' || !playbook.approval.approvedBy.trim() ||
        typeof playbook.approval.approvedAt !== 'string' || !Number.isFinite(Date.parse(playbook.approval.approvedAt))) {
      throw new AxExtensionError('AX_INVALID', 'catalog: malformed approval provenance');
    }
    if (playbook.approval.contentHash !== approvedPlaybookHash(playbook)) {
      throw new AxExtensionError('AX_INVALID', `playbook ${String(candidate.id)}: content hash mismatch`);
    }
    if (typeof playbook.id !== 'string' || !playbook.id || typeof playbook.title !== 'string' ||
        typeof playbook.version !== 'string' || !parseSemver(playbook.version) || !hasReadableSteps(candidate)) {
      throw new AxExtensionError('AX_INVALID', 'catalog: malformed approved playbook');
    }
    const identity = JSON.stringify([playbook.id, playbook.version]);
    if (versions.has(identity)) {
      throw new AxExtensionError('AX_INVALID', 'catalog: duplicate approved playbook version');
    }
    versions.add(identity);
    approved.push(playbook);
  }
  return {
    extensionVersion: negotiation.version ?? '0.0.0',
    contentHash: canonicalHash(approved),
    playbooks: approved,
    excludedDrafts,
    excludedRuntimeEvents: Array.isArray(record.runtimeEvents) ? record.runtimeEvents.length : 0,
  };
}

export interface Principal {
  actorId: string;
  actorKind: ActorKind;
  projectId: string;
  tenantId: string;
  scopes: readonly string[];
}

export interface PlanContext {
  state: Record<string, unknown>;
  completedSteps: readonly string[];
  inputs: Record<string, unknown>;
  grants: readonly string[];
}

type PlannedInput = { name: string; value: unknown };
export interface StepPlan {
  status: 'ready' | 'blocked' | 'needs-human-approval';
  stepId: string;
  operation: TypedOperation;
  doneCheck: DoneCheck;
  inputs: PlannedInput[];
  unmet: Prerequisite[];
  missingInputs: string[];
  guidance: { executionAuthorized: false };
}

export function authorizeOperation(operation: TypedOperation, principal: Principal) {
  if (!principal?.actorId || !principal.tenantId || !principal.projectId) {
    return { allowed: false, code: 'E_AUTHENTICATION' };
  }
  if (!operation.authorityRef || !principal.scopes.includes(operation.authorityRef)) {
    return { allowed: false, code: 'E_INSUFFICIENT_AUTHORITY' };
  }
  if (operation.requiresHumanApproval || operation.type === 'human-confirm') {
    return { allowed: false, code: 'E_REQUIRED_APPROVAL' };
  }
  return { allowed: true, code: 'authorized' };
}

function validBinding(type: InputBinding['type'], value: unknown): boolean {
  if (type === 'secret') return typeof value === 'string' && /^(?:secret:|vault:\/\/)[A-Za-z0-9_.:/-]{1,200}$/.test(value);
  if (type === 'json') {
    try { return JSON.stringify(value) !== undefined; } catch { return false; }
  }
  return typeof value === type && (type !== 'number' || Number.isFinite(value));
}

function prerequisiteMet(p: Prerequisite, inputs: PlannedInput[], ctx: PlanContext): boolean {
  if (typeof p.ref !== 'string') return false;
  switch (p.kind) {
    case 'input-present': return inputs.some(({ name }) => name === p.ref);
    case 'authority-granted': return ctx.grants.includes(p.ref);
    case 'prior-step': return ctx.completedSteps.includes(p.ref);
    case 'state-equals': return Object.hasOwn(ctx.state, p.ref) && Object.is(ctx.state[p.ref], p.value);
  }
  return false;
}

export function planStep(playbook: ExecutablePlaybook, stepId: string, ctx: PlanContext): StepPlan {
  const step = playbook.steps.find(({ id }) => id === stepId);
  if (!step) throw new AxExtensionError('E_INVALID_PARAMETERS', 'Step unavailable.');
  const missingInputs: string[] = [];
  const inputs: PlannedInput[] = [];
  for (const { name, type, required } of step.operation.bindings) {
    if (!Object.hasOwn(ctx.inputs, name)) {
      if (required) missingInputs.push(name);
      continue;
    }
    const value = ctx.inputs[name];
    if (validBinding(type, value)) inputs.push({ name, value });
    else missingInputs.push(name);
  }
  const unexpected = Object.keys(ctx.inputs).filter((key) => !step.operation.bindings.some(({ name }) => name === key));
  const unmet = step.prerequisites.filter((p) => !prerequisiteMet(p, inputs, ctx));
  const blocked = unmet.length > 0 || missingInputs.length > 0 || unexpected.length > 0;
  return {
    status: blocked ? 'blocked' : step.requiresHumanApproval || step.operation.requiresHumanApproval
      ? 'needs-human-approval' : 'ready',
    stepId, operation: step.operation, doneCheck: step.doneCheck, inputs, unmet, missingInputs, guidance: { executionAuthorized: false },
  };
}

export interface ActionRequest {
  operationId: string;
  bytes: number;
  items?: number;
  postDestination?: string;
  dryRun?: boolean;
}

export function boundAction(request: ActionRequest, bounds: ActionBounds): { allowed: boolean; adjustments: string[] } {
  const adjustments: string[] = [];
  const items = request.items ?? 1;
  if (!Number.isSafeInteger(items) || items < 0 || items > Math.min(bounds.maxItems, DEFAULT_BOUNDS.maxItems)) {
    adjustments.push('item limit exceeded');
  }
  if (!Number.isSafeInteger(request.bytes) || request.bytes < 0 || request.bytes > Math.min(bounds.maxBytes, DEFAULT_BOUNDS.maxBytes)) {
    adjustments.push('byte limit exceeded');
  }
  if (request.postDestination !== undefined && !bounds.allowedPosts.includes(request.postDestination)) {
    adjustments.push('post destination is outside the approved bounds');
  }
  if (bounds.requiresDryRun && !request.dryRun) adjustments.push('dry run required');
  return { allowed: adjustments.length === 0, adjustments };
}

interface Observation { source: 'independent'; values: Record<string, unknown> }
function matches(predicate: DonePredicate | BranchCondition, values: Record<string, unknown>): boolean {
  if (!Object.hasOwn(values, predicate.field)) return false;
  const value = values[predicate.field];
  if (Object.hasOwn(predicate, 'equals') && 'equals' in predicate) return Object.is(value, predicate.equals);
  if ('atLeast' in predicate && typeof predicate.atLeast === 'number') return typeof value === 'number' && value >= predicate.atLeast;
  if ('atMost' in predicate && typeof predicate.atMost === 'number') return typeof value === 'number' && value <= predicate.atMost;
  return 'present' in predicate && predicate.present === true && value !== undefined && value !== null;
}

export function verifyOutcome(check: DoneCheck, observation: Observation): { satisfied: boolean; reason: string } {
  const satisfied = observation.source === 'independent' && matches(check.predicate, observation.values);
  return { satisfied, reason: satisfied ? 'independent check passed' : 'the independent outcome check failed' };
}

export function selectBranch(step: PlaybookStep, observation: Observation): Branch | undefined {
  return observation.source === 'independent' ? step.branches.find(({ when }) => matches(when, observation.values)) : undefined;
}
