import { createInterface } from 'node:readline';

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
  result: { type: 'object'; additionalProperties: false; required: readonly string[]; properties: Record<string, { type: string; enum?: readonly string[] }> };
}

export interface OperationsIo { out(line: string): void; err(line: string): void }
type ErrorCode = 'authentication' | 'insufficient_authority' | 'required_approval' | 'invalid_parameters' | 'not_found';
type OperationError = { code: ErrorCode; message: string; retryable: false };
type ServedOperationOutcome = { ok: true; value: Record<string, unknown> } | { ok: false; error: OperationError };

function operationError(code: ErrorCode, message?: string): OperationError {
  return { code, message: message ?? code.replaceAll('_', ' '), retryable: false };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateOperationArguments(operation: OperationDescriptor, args: unknown): OperationError | undefined {
  if (!record(args)
      || operation.input.required.some((key) => !Object.hasOwn(args, key))
      || Object.entries(args).some(([key, value]) => !Object.hasOwn(operation.input.properties, key)
        || typeof value !== operation.input.properties[key]?.type)) {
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

interface OperationStdioIo { readLine(): Promise<string | null>; writeLine(line: string): void }

export async function serveOperationToolsStdio(
  io: OperationStdioIo, _bundle?: unknown, _executionHost?: unknown, receipts?: ClarificationReceiptHost,
): Promise<void> {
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
      const descriptor = CLARIFICATION_RECEIPT_OPERATION;
      reply({ result: { tools: receipts ? [{ name: descriptor.tool, title: descriptor.title,
        description: descriptor.summary, inputSchema: descriptor.input, outputSchema: descriptor.result }] : [] } });
    } else if (message.method === 'tools/call' && record(message.params)) {
      const outcome = receipts && message.params.name === CLARIFICATION_RECEIPT_OPERATION.tool
        ? await callClarificationReceipt(message.params.arguments ?? {}, receipts)
        : { ok: false as const, error: operationError('not_found', 'Operation unavailable.') };
      const structuredContent = outcome.ok ? outcome.value : outcome.error;
      reply({ result: { isError: !outcome.ok, structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] } });
    } else {
      reply({ error: { code: -32601, message: 'Method not found' } });
    }
  }
}

export async function runOperationsCommand(
  args: string[], io: OperationsIo = { out: console.log, err: console.error },
): Promise<number> {
  if (args.length !== 1 || args[0] !== 'serve') {
    io.err('Usage: junior operations serve');
    return 2;
  }
  const { loadClarificationReceiptHost } = await import('./clarification-host-config.ts');
  let receipts: ClarificationReceiptHost | undefined;
  try { receipts = await loadClarificationReceiptHost(process.env); }
  catch { io.err('Invalid clarification receipt host configuration.'); return 2; }
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  try {
    await serveOperationToolsStdio({
      readLine: async () => { const result = await lines.next(); return result.done ? null : result.value; },
      writeLine: io.out,
    }, undefined, undefined, receipts);
  } finally {
    input.close();
  }
  return 0;
}
