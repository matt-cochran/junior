import { openMcpSession, type McpSequenceOptions } from '../tools/tools-mcp.ts';
import { PlaybookRefusal, type PlaybookExecutionHost, type RegisteredStepOperation } from './playbook-runner.ts';

const READ_WORK_ITEM = 'work_get_work_item';
const READ_SCOPE = 'scope:work.read';
const DECIDE_WORK_ITEM = 'work_decide_work_item';
const TRIAGE_SCOPE = 'scope:work.triage';
const ACCEPT_JOB_DECISION = 9;
// Journeeze's WorkItemState wire values, excluding the unspecified sentinel.
const WORK_ITEM_STATES: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
// Match Journeeze's AttentionKey domain. Project and tenant remain UUID-only.
const MAX_ITEM_KEY_CHARS = 200;
const INVALID_ITEM_KEY_CHAR = /[^a-z0-9:._-]/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function createPlaybookExecutionHost(
  env: NodeJS.ProcessEnv = process.env,
  open = openMcpSession,
): PlaybookExecutionHost {
  const tenantId = env.JUNIOR_JOURNEEZE_TENANT_ID;
  const projectId = env.JUNIOR_JOURNEEZE_PROJECT_ID;
  const bridge: unknown = JSON.parse(env.JUNIOR_JOURNEEZE_MCP_BRIDGE ?? 'null');
  if (!tenantId || !UUID.test(tenantId) || !projectId || !UUID.test(projectId)
      || !Array.isArray(bridge) || bridge.length === 0
      || !bridge.every((part): part is string => typeof part === 'string' && part.length > 0)) {
    throw new Error('Journeeze playbooks require tenant, project, and MCP bridge configuration.');
  }
  const options: McpSequenceOptions = { command: bridge[0], args: bridge.slice(1), timeoutMs: 30_000 };

  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const session = await open(options);
    try {
      const response = await session.call([{ name, arguments: { ...args, project_id: projectId } }]);
      if (response.isError) {
        const code = record(response.value)?.code;
        if (code === 'stale_state' || code === 'invalid_parameters' || code === 'insufficient_authority'
            || code === 'authentication' || code === 'required_approval' || code === 'requires_human_approval') {
          throw new PlaybookRefusal(code === 'requires_human_approval' ? 'required_approval' : code, 'Journeeze refused the requested operation.');
        }
        throw new Error('The Journeeze operation was not acknowledged.');
      }
      return response.value;
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  async function readItem(id: string): Promise<Record<string, unknown>> {
    const detail = record(record(await call(READ_WORK_ITEM, { item_id: id }))?.detail);
    const item = record(detail?.item);
    const state = item?.state;
    const validState = typeof state === 'string' ||
      (typeof state === 'number' && WORK_ITEM_STATES.has(state));
    if (!item || item.item_id !== id || !validState) {
      throw new Error('Journeeze did not return the requested Work item.');
    }
    return {
      item_id: item.item_id, state, version: item.version,
      role: detail?.role, can_decide: detail?.can_decide, decisions: detail?.decisions,
    };
  }

  type BoundStep = Parameters<RegisteredStepOperation['prepare']>[0];
  function itemId(step: BoundStep): string {
    const item = step.plan.inputs.find((input) => input.name === 'item_id')?.value;
    if (typeof item !== 'string' || item.length > MAX_ITEM_KEY_CHARS || !item.includes(':')
        || INVALID_ITEM_KEY_CHAR.test(item)) {
      throw new PlaybookRefusal('invalid_parameters', 'This operation requires a declared Journeeze Work item key.');
    }
    return item;
  }

  function acceptance(step: BoundStep) {
    const expected = step.plan.inputs.find((input) => input.name === 'expected_version')?.value;
    const role = step.plan.inputs.find((input) => input.name === 'role')?.value;
    if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0 || (role !== 1 && role !== 2)) {
      throw new PlaybookRefusal('invalid_parameters', 'Job acceptance requires the observed item version and a primary or secondary role.');
    }
    const item = itemId(step);
    // Only a proposed job is a valid target for this opted-in mutation.
    if (!item.startsWith('proposal:') || !UUID.test(item.slice('proposal:'.length))) {
      throw new PlaybookRefusal('invalid_parameters', 'Job acceptance requires a proposal Work item key.');
    }
    return { item_id: item, expected_version: expected, decision: { kind: 'accept_job', role } };
  }

  const read: RegisteredStepOperation = {
    type: 'read',
    authorityRef: READ_SCOPE,
    requiresHumanApproval: false,
    prepare: async (step) => ({
      action: { dryRun: true },
      payload: { item_id: itemId(step) },
    }),
    execute: async (step) => { await readItem(itemId(step)); },
  };
  const operations = new Map([[READ_WORK_ITEM, read]]);
  const scopes = [READ_SCOPE];
  if (env.JUNIOR_JOURNEEZE_ENABLE_JOB_ACCEPTANCE === '1') {
    scopes.push(TRIAGE_SCOPE);
    operations.set(DECIDE_WORK_ITEM, {
      type: 'write',
      authorityRef: TRIAGE_SCOPE,
      requiresHumanApproval: false,
      prepare: async (step) => {
        const request = acceptance(step);
        const current = await readItem(request.item_id);
        if (current.version !== request.expected_version || current.can_decide !== true
            || !Array.isArray(current.decisions) || !current.decisions.includes(ACCEPT_JOB_DECISION)) {
          throw new PlaybookRefusal('stale_state', 'The Work item does not allow job acceptance at the observed version.');
        }
        return { action: { dryRun: true }, payload: request };
      },
      execute: async (_step, payload) => {
        const args = record(payload);
        if (!args) throw new Error('Malformed prepared Work decision.');
        await call(DECIDE_WORK_ITEM, args);
      },
    });
  }
  return {
    principal: { actorId: 'journeeze-playbook-bridge', actorKind: 'agent', tenantId, projectId, scopes },
    operations,
    readState: async () => ({ state: {}, completedSteps: [] }),
    hasApproval: async () => false,
    observe: async (step) => {
      const current = await readItem(itemId(step));
      if (step.plan.operation.operationId === DECIDE_WORK_ITEM) {
        const request = acceptance(step);
        if (current.role !== request.decision.role || typeof current.version !== 'number'
            || !Number.isSafeInteger(current.version) || current.version <= request.expected_version) {
          throw new Error('The accepted role is not independently observable.');
        }
      }
      return current;
    },
  };
}
