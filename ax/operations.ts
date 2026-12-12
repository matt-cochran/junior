import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { PlaybookRefusal, runApprovedStep, type PlaybookExecutionHost, type StepRequest } from './playbook-runner.ts';
import { planStep, readApprovedBundle, type ApprovedBundle, type PlanContext } from './playbooks.ts';
import { agentHelp, localAgentHelp, type AgentHelpOptions, type HelpQuery } from './help.ts';
import { loadRemoteHelpProvider } from './help-host-config.ts';

export interface HostedPlaybooks { bundle: ApprovedBundle; host: PlaybookExecutionHost }

export interface Principal {
  tenantId: string;
  actorId: string;
  principalKind: 'human' | 'agent' | 'service';
  grantId: string;
  scopes: readonly string[];
  allowedProjects: readonly string[];
}

export interface OperationDescriptor {
  id: string;
  tool: string;
  title: string;
  summary: string;
  surfaces: readonly ('cli' | 'mcp')[];
  effect: 'read' | 'write';
  scope: string;
  prerequisites: readonly string[];
  requiresApproval: boolean;
  done: { id: string; description: string };
  input: { type: 'object'; additionalProperties: false; required: readonly string[]; properties: Record<string, { type: string }> };
  result: { type: 'object'; additionalProperties: false; required: readonly string[]; properties: Record<string, { type: string | readonly string[]; enum?: readonly string[] }> };
}

export interface OperationsIo { out(line: string): void; err(line: string): void }
type ErrorCode = 'authentication' | 'insufficient_authority' | 'required_approval' | 'invalid_parameters' | 'not_found' | 'stale_state' | 'temporarily_unavailable' | 'throttled' | 'conflict';
type OperationError = { code: ErrorCode; message: string; retryable: boolean; nextAction?: { kind: string } };
type ServedOperationOutcome = { ok: true; value: Record<string, unknown> } | { ok: false; error: OperationError };

const recoveryActions: Record<ErrorCode, string> = {
  authentication: 'authenticate', insufficient_authority: 'request_authority', required_approval: 'request_approval',
  invalid_parameters: 'correct_arguments', not_found: 'discover_operation', stale_state: 'refresh_state',
  temporarily_unavailable: 'retry_later', throttled: 'backoff', conflict: 'reconcile_state',
};

function operationError(code: ErrorCode, message?: string): OperationError {
  return {
    code, message: message ?? code.replaceAll('_', ' '),
    retryable: code === 'temporarily_unavailable' || code === 'throttled',
    nextAction: { kind: recoveryActions[code] },
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matchesType(value: unknown, type: string | undefined): boolean {
  if (type === 'object') return record(value);
  if (type === 'array') return Array.isArray(value);
  return typeof value === type;
}

function validateOperationArguments(operation: OperationDescriptor, args: unknown): OperationError | undefined {
  if (!record(args)
      || operation.input.required.some((key) => !Object.hasOwn(args, key))
      || Object.entries(args).some(([key, value]) => !Object.hasOwn(operation.input.properties, key)
        || !matchesType(value, operation.input.properties[key]?.type))) {
    return operationError('invalid_parameters', 'Arguments do not match the operation schema.');
  }
  return undefined;
}

export function authorizeOperation(operation: OperationDescriptor, principal: Principal | undefined, projectId: string) {
  if (!principal?.grantId) return { allowed: false, code: 'authentication' } as const;
  if (!Array.isArray(principal.scopes) || !principal.scopes.includes(operation.scope)
      || !Array.isArray(principal.allowedProjects) || !principal.allowedProjects.includes(projectId)) {
    return { allowed: false, code: 'insufficient_authority' } as const;
  }
  if (operation.requiresApproval) return { allowed: false, code: 'required_approval' } as const;
  return { allowed: true, operationId: operation.id } as const;
}

export const CONTINUATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export interface ClarificationReceiptHost {
  /** Resolves current verified authority on each call, including revocation. */
  currentPrincipal(): Principal | undefined | Promise<Principal | undefined>;
  projectId: string;
  tenantId: string;
  ownerId: string;
  ownerKind: Principal['principalKind'];
  continuationId: string;
  readStatus(): 'accepted' | 'pending' | undefined | Promise<'accepted' | 'pending' | undefined>;
}


const CLARIFICATION_RECEIPT_OPERATION: OperationDescriptor = {
  id: 'clarification.receipt',
  tool: 'junior.clarification.receipt',
  title: 'Read assigned clarification status',
  summary: 'Read the status of a local clarification continuation assigned to the authenticated owner.',
  surfaces: ['mcp'],
  effect: 'read',
  scope: 'handoff:clarification:read',
  prerequisites: ['The host has assigned the continuation to the authorized owner.'],
  requiresApproval: false,
  done: { id: 'clarification.receipt.read', description: 'Returns the status and opaque continuation ID.' },
  input: {
    type: 'object', additionalProperties: false, required: ['continuationId'],
    properties: { continuationId: { type: 'string' } },
  },
  result: {
    type: 'object', additionalProperties: false, required: ['continuationId', 'status'],
    properties: { continuationId: { type: 'string' }, status: { type: 'string', enum: ['accepted', 'pending'] } },
  },
};

async function callClarificationReceipt(args: unknown, host: ClarificationReceiptHost): Promise<ServedOperationOutcome> {
  const malformed = validateOperationArguments(CLARIFICATION_RECEIPT_OPERATION, args);
  if (malformed) return { ok: false, error: malformed };
  const { continuationId } = args as { continuationId: string };
  if (continuationId.length !== 36 || !CONTINUATION_ID.test(continuationId)) {
    return { ok: false, error: operationError('invalid_parameters', 'Expected an opaque continuation ID.') };
  }
  const unavailable = () => ({ ok: false as const, error: operationError('not_found', 'Clarification receipt unavailable.') });
  try {
    const principal = await host.currentPrincipal();
    if (!principal?.grantId) return { ok: false, error: operationError('authentication') };
    if (!authorizeOperation(CLARIFICATION_RECEIPT_OPERATION, principal, host.projectId).allowed ||
        principal.tenantId !== host.tenantId || principal.actorId !== host.ownerId ||
        principal.principalKind !== host.ownerKind ||
        continuationId !== host.continuationId) {
      return unavailable();
    }
    const status = await host.readStatus();
    return status === 'accepted' || status === 'pending' ? { ok: true, value: { continuationId, status } } : unavailable();
  } catch {
    return unavailable();
  }
}

type Schema = OperationDescriptor['input'];
function schema(required: string[], properties: Record<string, string>): Schema {
  return { type: 'object', required, additionalProperties: false,
    properties: Object.fromEntries(Object.entries(properties).map(([key, type]) => [key, { type }])) };
}

function readOperation(id: string, title: string, summary: string, input: Schema, result: Schema, prerequisites: string[] = []): OperationDescriptor {
  return { id, tool: `junior.${id}`, title, summary, surfaces: ['cli', 'mcp'], effect: 'read', scope: '',
    prerequisites, requiresApproval: false, done: { id: `${id}.complete`, description: summary }, input, result };
}

const READ_OPERATIONS = [
  readOperation('operations.list', 'List operation descriptors', 'Returns the versioned operation catalog.',
    schema([], {}), schema(['contractVersion', 'operations'], { contractVersion: 'string', operations: 'array' })),
  readOperation('operations.describe', 'Inspect an operation', 'Returns an operation’s arguments, scope and result schema.',
    schema(['operationId'], { operationId: 'string' }), schema(['operation'], { operation: 'object' })),
  readOperation('operations.validate', 'Validate arguments', 'Checks arguments against an operation schema.',
    schema(['operationId', 'args'], { operationId: 'string', args: 'object' }), schema(['ok', 'operationId'], { ok: 'boolean', operationId: 'string' })),
  readOperation('operations.recover', 'Inspect error recovery', 'Returns the safe next action for an operation error.',
    schema(['code'], { code: 'string' }), schema(['code', 'message', 'retryable', 'nextAction'],
      { code: 'string', message: 'string', retryable: 'boolean', nextAction: 'object' })),
];

const HELP_OPERATION = readOperation('help.search', 'Find approved agent guidance',
  'Returns prerequisites, done checks and recovery steps from the configured guidance bundle.',
  schema([], { text: 'string', operationId: 'string', playbookId: 'string', stepId: 'string',
    jobId: 'string', journeyId: 'string', outcomeId: 'string' }),
  { ...schema(['mode', 'degraded', 'entries', 'warnings', 'nextAction'],
    { mode: 'string', degraded: 'boolean', entries: 'array', warnings: 'array' }),
    properties: { mode: { type: 'string' }, degraded: { type: 'boolean' }, entries: { type: 'array' },
      warnings: { type: 'array' }, nextAction: { type: ['string', 'null'] } } },
  ['A host-configured approved bundle is available.']);

const PLAN_OPERATION = readOperation('playbook.plan_step', 'Plan an approved playbook step',
  'Lists required inputs and approval from the selected playbook version.',
  schema(['playbookId', 'version', 'stepId'], { playbookId: 'string', version: 'string', stepId: 'string', inputs: 'object', state: 'object', completedSteps: 'array' }),
  schema(['status', 'stepId', 'operation', 'doneCheck', 'inputs', 'unmet', 'missingInputs', 'guidance'],
    { status: 'string', stepId: 'string', operation: 'object', doneCheck: 'object', inputs: 'array', unmet: 'array', missingInputs: 'array', guidance: 'object' }),
  ['A host-configured approved bundle is available.']);

export function servedOperationTools(bundle?: ApprovedBundle, hosted = false, hasReceipts = false): OperationDescriptor[] {
  return [
    ...READ_OPERATIONS,
    ...(bundle ? [HELP_OPERATION, PLAN_OPERATION] : []),
    ...(hosted ? [EXECUTE_OPERATION] : []),
    ...(hasReceipts ? [CLARIFICATION_RECEIPT_OPERATION] : []),
  ];
}

export function callServedOperation(tool: string, args: unknown, bundle?: ApprovedBundle,
  catalog = servedOperationTools(bundle),
): ServedOperationOutcome {
  const descriptor = catalog.find((entry) => entry.tool === tool && entry.effect === 'read' && entry.scope === '');
  if (!descriptor) return { ok: false, error: operationError('not_found', 'Operation unavailable.') };
  const invalid = validateOperationArguments(descriptor, args);
  if (invalid) return { ok: false, error: invalid };
  const input = args as Record<string, unknown>;
  switch (descriptor.id) {
    case 'operations.list': return { ok: true, value: { contractVersion: '1.0', operations: catalog } };
    case 'operations.describe': {
      const operation = catalog.find(({ id }) => id === input.operationId);
      return operation ? { ok: true, value: { operation } } : { ok: false, error: operationError('not_found') };
    }
    case 'operations.validate': {
      const operation = catalog.find(({ id }) => id === input.operationId);
      if (!operation) return { ok: false, error: operationError('not_found') };
      const error = validateOperationArguments(operation, input.args);
      return error ? { ok: false, error } : { ok: true, value: { ok: true, operationId: operation.id } };
    }
    case 'operations.recover':
      return typeof input.code === 'string' && Object.hasOwn(recoveryActions, input.code)
        ? { ok: true, value: { ...operationError(input.code as ErrorCode) } }
        : { ok: false, error: operationError('invalid_parameters', 'Unknown recovery code.') };
    case 'help.search':
      return bundle ? { ok: true, value: { ...localAgentHelp(input as HelpQuery, bundle) } }
        : { ok: false, error: operationError('not_found') };
    case 'playbook.plan_step': {
      const playbook = bundle?.playbooks.find(({ id, version }) => id === input.playbookId && version === input.version);
      if (!playbook || typeof input.stepId !== 'string' || !playbook.steps.some(({ id }) => id === input.stepId)) {
        return { ok: false, error: operationError('not_found') };
      }
      const completedSteps = input.completedSteps ?? [];
      if (!Array.isArray(completedSteps) || !completedSteps.every((step) => typeof step === 'string')) {
        return { ok: false, error: operationError('invalid_parameters', 'Expected completed step IDs.') };
      }
      const context: PlanContext = {
        state: record(input.state) ? input.state : {}, inputs: record(input.inputs) ? input.inputs : {},
        completedSteps, grants: [],
      };
      const plan = planStep(playbook, input.stepId, context);
      return { ok: true, value: { ...plan, inputs: plan.inputs.map(({ name }) => ({ name })) } };
    }
  }
  return { ok: false, error: operationError('not_found') };
}

async function searchHelpOperation(
  args: unknown, bundle: ApprovedBundle, remote: AgentHelpOptions['remote'],
): Promise<ServedOperationOutcome> {
  const invalid = validateOperationArguments(HELP_OPERATION, args);
  if (invalid) return { ok: false, error: invalid };
  return { ok: true, value: { ...await agentHelp(args as HelpQuery, remote ? { bundle, remote } : { bundle }) } };
}

interface OperationStdioIo { readLine(): Promise<string | null>; writeLine(line: string): void }

export async function serveOperationToolsStdio(
  io: OperationStdioIo, bundle?: ApprovedBundle, host?: PlaybookExecutionHost, receipts?: ClarificationReceiptHost,
  remoteHelp?: AgentHelpOptions['remote'],
): Promise<void> {
  const execution = bundle && host ? { bundle, host } : undefined;
  const catalog = servedOperationTools(bundle, Boolean(execution), Boolean(receipts));
  while (true) {
    const line = await io.readLine();
    if (line === null) return;
    let message: unknown;
    try { message = JSON.parse(line); }
    catch { io.writeLine(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })); continue; }
    if (!record(message) || message.id === undefined || message.id === null) continue;
    const reply = (body: object) => io.writeLine(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body }));
    if (message.method === 'initialize') {
      const supported = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
      const proposed = record(message.params) ? message.params.protocolVersion : undefined;
      reply({ result: { protocolVersion: typeof proposed === 'string' && supported.has(proposed) ? proposed : '2025-11-25',
        capabilities: { tools: {} }, serverInfo: { name: 'junior-operations', version: '1.0' } } });
    } else if (message.method === 'ping') {
      reply({ result: {} });
    } else if (message.method === 'tools/list') {
      const tools = catalog.map(({ tool, title, summary, input, result }) =>
        ({ name: tool, title, description: summary, inputSchema: input, outputSchema: result }));
      reply({ result: { tools } });
    } else if (message.method === 'tools/call' && record(message.params)) {
      const outcome = receipts && message.params.name === CLARIFICATION_RECEIPT_OPERATION.tool
        ? await callClarificationReceipt(message.params.arguments ?? {}, receipts)
        : execution && message.params.name === EXECUTE_OPERATION.tool
          ? await callPlaybook(message.params.arguments, execution)
          : bundle && message.params.name === HELP_OPERATION.tool
            ? await searchHelpOperation(message.params.arguments ?? {}, bundle, remoteHelp)
            : typeof message.params.name === 'string'
              ? callServedOperation(message.params.name, message.params.arguments ?? {}, bundle, catalog)
              : { ok: false as const, error: operationError('invalid_parameters') };
      const structuredContent = outcome.ok ? outcome.value : outcome.error;
      reply({ result: { isError: !outcome.ok, structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] } });
    } else {
      reply({ error: { code: -32601, message: 'Method not found' } });
    }
  }
}

const EXECUTE_OPERATION: OperationDescriptor = {
  id: 'playbook.execute_step', tool: 'junior.playbook.execute_step', title: 'Execute approved playbook step',
  summary: 'Execute one approved, host-configured step and check its outcome independently.',
  surfaces: ['cli', 'mcp'], effect: 'write', scope: 'host-authorized',
  prerequisites: ['An approved playbook and scoped host are configured.'],
  requiresApproval: true, done: { id: 'playbook.step.verified', description: 'The independent check passed.' },
  input: { type: 'object', additionalProperties: false, required: ['playbookId', 'version', 'stepId', 'inputs'],
    properties: { playbookId: { type: 'string' }, version: { type: 'string' }, stepId: { type: 'string' }, inputs: { type: 'object' } } },
  result: { type: 'object', additionalProperties: false, required: ['status'],
    properties: { status: { type: 'string' }, next: { type: 'string' }, reason: { type: 'string' } } },
};

async function callPlaybook(args: unknown, execution: HostedPlaybooks): Promise<ServedOperationOutcome> {
  const malformed = validateOperationArguments(EXECUTE_OPERATION, args);
  if (malformed) return { ok: false, error: malformed };
  const request = args as StepRequest;
  if (!record(request.inputs) || [request.playbookId, request.version, request.stepId].some((value) => !value || value.length > 200)) {
    return { ok: false, error: operationError('invalid_parameters') };
  }
  try {
    const result = await runApprovedStep(execution.bundle, request, execution.host);
    return result.status === 'verified' && result.next === null
      ? { ok: true, value: { status: 'verified' } } : { ok: true, value: result };
  } catch (error) {
    return { ok: false, error: operationError(error instanceof PlaybookRefusal ? error.code : 'temporarily_unavailable') };
  }
}

export async function runOperationsCommand(
  args: string[], io: OperationsIo = { out: console.log, err: console.error }, execution?: HostedPlaybooks,
): Promise<number> {
  const [command, ...rest] = args;
  const usage = 'Usage: junior operations list | describe <id> | validate <id> --args <json> | recover <code> | help --help-bundle <file> [query] | plan --help-bundle <file> <json> | execute <json> | serve [--help-bundle <file>]';
  if (!command || command === '--help' || command === '-h') {
    io.out(usage);
    return 0;
  }
  const invalid = () => { io.err(JSON.stringify(operationError('invalid_parameters'))); return 2; };
  const output = (outcome: ServedOperationOutcome) => {
    if (outcome.ok) { io.out(JSON.stringify(outcome.value)); return 0; }
    io.err(JSON.stringify(outcome.error));
    switch (outcome.error.code) {
      case 'required_approval': return 3;
      case 'insufficient_authority': return 4;
      case 'authentication': return 5;
      case 'throttled':
      case 'temporarily_unavailable': return 6;
      default: return 2;
    }
  };
  if (command === 'list' && (!rest.length || rest.length === 1 && rest[0] === '--json')) {
    return output(callServedOperation('junior.operations.list', {}));
  }
  if (command === 'describe' && (rest.length === 1 || rest.length === 2 && rest[1] === '--json')) {
    return output(callServedOperation('junior.operations.describe', { operationId: rest[0] }));
  }
  if (command === 'validate' && rest.length === 3 && rest[1] === '--args') {
    let parsed: unknown;
    try { parsed = JSON.parse(rest[2] ?? ''); }
    catch { return invalid(); }
    return output(callServedOperation('junior.operations.validate', { operationId: rest[0], args: parsed }));
  }
  if (command === 'recover' && rest.length === 1) {
    return output(callServedOperation('junior.operations.recover', { code: rest[0] }));
  }
  if (!['execute', 'serve', 'help', 'plan'].includes(command)) return invalid();
  let bundle: ApprovedBundle | undefined;
  if (command === 'help' || command === 'plan' || command === 'serve' && rest.length) {
    if (rest[0] !== '--help-bundle' || !rest[1]
        || rest.length > (command === 'serve' ? 2 : 3) || command === 'plan' && rest.length !== 3) return invalid();
    try { bundle = readApprovedBundle(JSON.parse(await readFile(rest[1], 'utf8'))); }
    catch { return invalid(); }
    if (command === 'help') {
      let remote: AgentHelpOptions['remote'];
      try { remote = await loadRemoteHelpProvider(process.env); }
      catch { io.err(JSON.stringify({ error: 'help_host_configuration_unavailable' })); return 2; }
      return output(await searchHelpOperation(rest[2] ? { text: rest[2] } : {}, bundle, remote));
    }
    if (command === 'plan') {
      let parsed: unknown;
      try { parsed = JSON.parse(rest[2] ?? ''); }
      catch { return invalid(); }
      return output(callServedOperation('junior.playbook.plan_step', parsed, bundle));
    }
  }
  if (!execution) {
    try { execution = await (await import('./playbook-host-config.ts')).loadHostedPlaybooks(process.env); }
    catch { io.err(JSON.stringify({ error: 'playbook_host_configuration_unavailable' })); return 2; }
  }
  if (bundle && execution) return invalid();
  if (command === 'execute') {
    if (rest.length !== 1) return invalid();
    let request: unknown;
    try { request = JSON.parse(rest[0] ?? ''); }
    catch { return invalid(); }
    if (!execution) return output({ ok: false, error: operationError('not_found', 'Playbook host is unavailable.') });
    const result = await callPlaybook(request, execution);
    const code = output(result);
    return code || (result.ok && result.value.status !== 'verified' ? 1 : 0);
  }
  const { loadClarificationReceiptHost } = await import('./clarification-host-config.ts');
  let receipts: ClarificationReceiptHost | undefined;
  try { receipts = await loadClarificationReceiptHost(process.env); }
  catch { io.err('Invalid clarification receipt host configuration.'); return 2; }
  const helpBundle = bundle ?? execution?.bundle;
  let remote: AgentHelpOptions['remote'];
  try { if (helpBundle) remote = await loadRemoteHelpProvider(process.env); }
  catch { io.err(JSON.stringify({ error: 'help_host_configuration_unavailable' })); return 2; }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  try {
    await serveOperationToolsStdio({
      readLine: async () => { const result = await lines.next(); return result.done ? null : result.value; },
      writeLine: io.out,
    }, helpBundle, execution?.host, receipts, remote);
  } finally {
    input.close();
  }
  return 0;
}
