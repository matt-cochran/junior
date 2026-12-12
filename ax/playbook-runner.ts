import {
  authorizeOperation,
  boundAction,
  planStep,
  selectBranch,
  verifyOutcome,
  type ActionRequest,
  type ApprovedBundle,
  type PlanContext,
  type Principal,
  type StepPlan,
  type TypedOperation,
} from './playbooks.ts';

/** A definite refusal from a trusted adapter, established before the write. */
type RefusalCode = 'invalid_parameters' | 'stale_state' | 'insufficient_authority' | 'authentication' | 'required_approval';

export class PlaybookRefusal extends Error {
  readonly code: RefusalCode;

  constructor(code: RefusalCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'PlaybookRefusal';
  }
}

export interface StepRequest {
  playbookId: string;
  version: string;
  stepId: string;
  inputs: PlanContext['inputs'];
}

interface BoundStep {
  principal: Principal;
  request: StepRequest;
  approvalHash: string;
  plan: StepPlan;
}

interface PreparedStep {
  action: Omit<ActionRequest, 'operationId' | 'bytes'>;
  payload: unknown;
}

export interface RegisteredStepOperation {
  type: Exclude<TypedOperation['type'], 'human-confirm'>;
  authorityRef: string;
  requiresHumanApproval: boolean;
  prepare: (step: BoundStep) => Promise<PreparedStep>;
  execute: (step: BoundStep, payload: unknown) => Promise<void>;
}

export interface PlaybookExecutionHost {
  principal: Principal;
  operations: ReadonlyMap<string, RegisteredStepOperation>;
  readState: (request: StepRequest) => Promise<Pick<PlanContext, 'state' | 'completedSteps'>>;
  /** Validate a scoped approval for this precise bound action using the host's approval store. */
  hasApproval: (step: BoundStep, prepared: PreparedStep) => Promise<boolean>;
  /** An independent read from authoritative state. The operation output is deliberately unavailable. */
  observe: (step: BoundStep) => Promise<Record<string, unknown>>;
}

type StepResult =
  | { status: 'blocked' | 'needs-human-approval' | 'execution-uncertain' | 'executed-unverified'; reason: string }
  | { status: 'verified'; next: string | null };

/** Execute one step from the host's approved bundle using only host-registered operations. */
export async function runApprovedStep(
  bundle: ApprovedBundle,
  request: StepRequest,
  host: PlaybookExecutionHost,
): Promise<StepResult> {
  const playbook = bundle.playbooks.find((candidate) =>
    candidate.id === request.playbookId && candidate.version === request.version);
  const step = playbook?.steps.find((candidate) => candidate.id === request.stepId);
  if (!playbook || !step || playbook.approval.status !== 'approved') {
    return { status: 'blocked', reason: 'approved step not found' };
  }
  const registered = host.operations.get(step.operation.operationId);
  if (!registered || registered.type !== step.operation.type
      || registered.authorityRef !== step.operation.authorityRef) {
    return { status: 'blocked', reason: 'operation is unavailable on this host' };
  }
  const authority = authorizeOperation({ ...step.operation, requiresHumanApproval: false }, host.principal);
  if (!authority.allowed) return { status: 'blocked', reason: authority.code };
  const state = await host.readState(request);
  const plan = planStep(playbook, request.stepId, {
    ...state, inputs: request.inputs, grants: host.principal.scopes,
  });
  if (plan.status === 'blocked') return { status: 'blocked', reason: 'inputs or prerequisites are incomplete' };

  const bound: BoundStep = {
    principal: host.principal, request, plan, approvalHash: playbook.approval.contentHash,
  };
  const prepared = await registered.prepare(bound);
  const size = Buffer.byteLength(JSON.stringify(prepared.payload) ?? '');
  const action = boundAction({
    ...prepared.action, operationId: plan.operation.operationId, bytes: size,
  }, plan.operation.bounds);
  if (!action.allowed || action.adjustments.length > 0) {
    return { status: 'blocked', reason: action.adjustments.join(', ') };
  }
  if ((plan.status === 'needs-human-approval' || registered.requiresHumanApproval)
      && !await host.hasApproval(bound, prepared)) {
    return { status: 'needs-human-approval', reason: 'host approval required for the bound action' };
  }
  try {
    await registered.execute(bound, prepared.payload);
  } catch (error) {
    if (error instanceof PlaybookRefusal) throw error;
    return {
      status: 'execution-uncertain',
      reason: 'the operation may have applied; reconcile its state before retrying',
    };
  }
  try {
    const observation = { source: 'independent' as const, values: await host.observe(bound) };
    const verdict = verifyOutcome(plan.doneCheck, observation);
    if (!verdict.satisfied) return { status: 'executed-unverified', reason: verdict.reason };
    return { status: 'verified', next: selectBranch(step, observation)?.next ?? null };
  } catch {
    return { status: 'executed-unverified', reason: 'the independent outcome check did not complete' };
  }
}
