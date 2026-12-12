import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApprovedBundle } from './playbooks.ts';
import {
  runApprovedStep,
  type PlaybookExecutionHost,
  type RegisteredStepOperation,
  type StepRequest,
} from './playbook-runner.ts';

function fixture() {
  const request: StepRequest = { playbookId: 'publish', version: '1', stepId: 'record', inputs: {} };
  const bundle: ApprovedBundle = {
    extensionVersion: '1.0', contentHash: 'bundle', excludedDrafts: 0, excludedRuntimeEvents: 0,
    playbooks: [{
      id: 'publish', version: '1', title: 'Publish',
      approval: { status: 'approved', approvedBy: 'owner', approvedAt: '2026-12-11', contentHash: 'playbook' },
      steps: [{
        id: 'record', title: 'Record', prerequisites: [], requiresHumanApproval: false,
        expectedState: 'record is present',
        operation: {
          operationId: 'record.save', type: 'write', authorityRef: 'record:write',
          requiresHumanApproval: false, bindings: [],
          bounds: { maxItems: 1, maxBytes: 128, allowedPosts: [], requiresDryRun: false },
        },
        doneCheck: { id: 'stored', description: 'Find the stored record', predicate: { field: 'stored', equals: true } },
        alternatives: [], recovery: [], branches: [{ label: 'Recorded', when: { field: 'stored', equals: true }, next: 'review' }],
      }],
    }],
  };
  let executions = 0;
  const operation: RegisteredStepOperation = {
    type: 'write', authorityRef: 'record:write', requiresHumanApproval: true,
    prepare: async () => ({ action: {}, payload: { reference: 'test-record' } }),
    execute: async () => { executions += 1; },
  };
  const host: PlaybookExecutionHost = {
    principal: { actorId: 'agent', actorKind: 'agent', tenantId: 'tenant', projectId: 'project', scopes: ['record:write'] },
    operations: new Map([['record.save', operation]]),
    readState: async () => ({ state: {}, completedSteps: [] }),
    hasApproval: async () => true,
    observe: async () => ({ stored: true }),
  };
  return { bundle, host, request, operation, executions: () => executions };
}

test('the trusted operation requires its own approval even when the playbook omits it', async () => {
  const { bundle, host, request, executions } = fixture();
  host.hasApproval = async () => false;
  assert.equal((await runApprovedStep(bundle, request, host)).status, 'needs-human-approval');
  assert.equal(executions(), 0);
});

test('an operation without current authority never dispatches', async () => {
  const { bundle, host, request, executions } = fixture();
  host.principal.scopes = [];
  assert.equal((await runApprovedStep(bundle, request, host)).status, 'blocked');
  assert.equal(executions(), 0);
});

test('only independently verified state selects the next step', async () => {
  const { bundle, host, request } = fixture();
  assert.deepEqual(await runApprovedStep(bundle, request, host), { status: 'verified', next: 'review' });
  host.observe = async () => ({ stored: false });
  assert.equal((await runApprovedStep(bundle, request, host)).status, 'executed-unverified');
});

test('a dispatch interrupted after it may have applied requires reconciliation', async () => {
  const { bundle, host, request, operation } = fixture();
  operation.execute = async () => { throw new Error('lost response'); };
  host.observe = async () => assert.fail('the operation did not acknowledge execution');
  assert.equal((await runApprovedStep(bundle, request, host)).status, 'execution-uncertain');
});

test('hosted CLI execution uses the configured bundle instead of a caller path', async () => {
  const { bundle, host, request, executions } = fixture();
  const { runOperationsCommand } = await import('./operations.ts');
  const result: string[] = [];
  const io = { out: (line: string) => { result.push(line); }, err: (line: string) => { result.push(line); } };
  const config = { bundle, host };
  assert.equal(await runOperationsCommand(['execute', '--help-bundle', 'caller.json'], io, config), 2);
  assert.equal(executions(), 0);
  assert.equal(await runOperationsCommand(['execute', JSON.stringify(request)], io, config), 0);
  assert.deepEqual(JSON.parse(result.at(-1) ?? ''), { status: 'verified', next: 'review' });
  assert.equal(executions(), 1);
});

for (const [initialState, verifyState] of [['pending', 'done'], [1, 6]] as const) {
  test(`the Journeeze pilot independently reads the scoped Work item a second time (${typeof verifyState})`, async () => {
    const { bundle, request } = fixture();
    const { createPlaybookExecutionHost } = await import('./journeeze-playbook-host.ts');
    const project = '11111111-1111-1111-1111-111111111111';
    const item = 'report:22222222-2222-2222-2222-222222222222';
    const calls: unknown[] = [];
    let sessions = 0;
    const host = createPlaybookExecutionHost({
      JUNIOR_JOURNEEZE_TENANT_ID: '33333333-3333-3333-3333-333333333333',
      JUNIOR_JOURNEEZE_PROJECT_ID: project,
      JUNIOR_JOURNEEZE_MCP_BRIDGE: '["configured-bridge"]',
    }, async () => {
      sessions += 1;
      const state = sessions === 1 ? initialState : verifyState;
      return {
        call: async (tools) => {
          calls.push(...tools);
          return { isError: false, stderr: '', value: { detail: { item: { item_id: item, state } } } };
        },
        close: async () => {},
      };
    });
    const step = bundle.playbooks[0]?.steps[0];
    assert.ok(step);
    step.operation = {
      ...step.operation, operationId: 'work_get_work_item', type: 'read', authorityRef: 'scope:work.read',
      bindings: [{ name: 'item_id', type: 'string', required: true }],
    };
    step.doneCheck.predicate = { field: 'state', equals: verifyState };
    for (const invalid of [item.slice('report:'.length), `report:${'a'.repeat(200)}`, `${item}\n`, 'report:../bad/path', 'report:Upper']) {
      request.inputs = { item_id: invalid };
      await assert.rejects(runApprovedStep(bundle, request, host), /Journeeze Work item key/);
    }
    assert.equal(sessions, 0);
    request.inputs = { item_id: item };
    assert.equal((await runApprovedStep(bundle, request, host)).status, 'verified');
    assert.equal(sessions, 2);
    assert.deepEqual(calls, Array.from({ length: 2 }, () => ({
      name: 'work_get_work_item', arguments: { project_id: project, item_id: item },
    })));
  });
}

test('the opted-in Journeeze pilot sends only the observed job acceptance and checks the saved role', async () => {
  const { bundle, request } = fixture();
  const { createPlaybookExecutionHost } = await import('./journeeze-playbook-host.ts');
  const project = '11111111-1111-1111-1111-111111111111';
  const item = 'proposal:22222222-2222-2222-2222-222222222222';
  let saved = false;
  const host = createPlaybookExecutionHost({
    JUNIOR_JOURNEEZE_TENANT_ID: '33333333-3333-3333-3333-333333333333',
    JUNIOR_JOURNEEZE_PROJECT_ID: project,
    JUNIOR_JOURNEEZE_MCP_BRIDGE: '["configured-bridge"]',
    JUNIOR_JOURNEEZE_ENABLE_JOB_ACCEPTANCE: '1',
  }, async () => ({
    call: async ([tool]) => {
      if (tool.name === 'work_decide_work_item') {
        assert.deepEqual(tool.arguments, {
          project_id: project, item_id: item, expected_version: 7, decision: { kind: 'accept_job', role: 2 },
        });
        saved = true;
        return { isError: false, stderr: '', value: {} };
      }
      return {
        isError: false, stderr: '',
        value: { detail: {
          item: { item_id: item, state: saved ? 6 : 1, version: saved ? 8 : 7 },
          role: saved ? 2 : 3, can_decide: !saved, decisions: saved ? [] : [9],
        } },
      };
    },
    close: async () => {},
  }));
  const step = bundle.playbooks[0]?.steps[0];
  assert.ok(step);
  step.operation = {
    ...step.operation, operationId: 'work_decide_work_item', authorityRef: 'scope:work.triage',
    bindings: [
      { name: 'item_id', type: 'string', required: true },
      { name: 'expected_version', type: 'number', required: true },
      { name: 'role', type: 'number', required: true },
    ],
  };
  step.doneCheck.predicate = { field: 'role', equals: 2 };
  request.inputs = { item_id: item, expected_version: 6, role: 2 };
  await assert.rejects(runApprovedStep(bundle, request, host), /observed version/);
  assert.equal(saved, false);
  request.inputs = { item_id: item.replace('proposal:', 'report:'), expected_version: 7, role: 2 };
  await assert.rejects(runApprovedStep(bundle, request, host), /proposal Work item key/);
  assert.equal(saved, false);
  request.inputs.item_id = item;
  assert.equal((await runApprovedStep(bundle, request, host)).status, 'verified');
  assert.equal(saved, true);
});

test('the standalone Junior CLI loads and verifies the approved bundle through the configured stdio bridge', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { approvedPlaybookHash } = await import('./playbooks.ts');
  const dir = mkdtempSync(join(tmpdir(), 'junior-hosted-playbook-'));
  try {
    const { bundle, request } = fixture();
    const playbook = bundle.playbooks[0];
    const step = playbook?.steps[0];
    assert.ok(playbook && step);
    playbook.version = request.version = '1.0.0';
    step.operation = {
      ...step.operation, operationId: 'work_get_work_item', type: 'read', authorityRef: 'scope:work.read',
      bindings: [{ name: 'item_id', type: 'string', required: true }],
    };
    step.doneCheck.predicate = { field: 'state', equals: 'done' };
    const item = 'report:22222222-2222-2222-2222-222222222222';
    request.inputs = { item_id: item };
    playbook.approval.contentHash = approvedPlaybookHash(playbook);
    const bundlePath = join(dir, 'approved.json');
    writeFileSync(bundlePath, JSON.stringify({
      kind: 'jevitate.approved-playbooks',
      extensions: { ax: { version: 1, requiredCapabilities: ['playbooks'], playbooks: [playbook] } },
    }));
    const bridgePath = join(dir, 'bridge.mjs');
    writeFileSync(bridgePath, String.raw`
      import { createInterface } from 'node:readline';
      createInterface({ input: process.stdin }).on('line', (line) => {
        const request = JSON.parse(line);
        if (request.id == null) return;
        const result = request.method === 'initialize'
          ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
          : { structuredContent: { detail: { item: { item_id: request.params.arguments.item_id, state: 'done', version: 7 } } } };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + String.fromCharCode(10));
      });
    `);
    const env = {
      ...process.env,
      JUNIOR_PLAYBOOK_HOST_MODULE: join(import.meta.dirname, 'journeeze-playbook-host.ts'),
      JUNIOR_PLAYBOOK_APPROVED_BUNDLE: bundlePath,
      JUNIOR_JOURNEEZE_TENANT_ID: '33333333-3333-3333-3333-333333333333',
      JUNIOR_JOURNEEZE_PROJECT_ID: '11111111-1111-1111-1111-111111111111',
      JUNIOR_JOURNEEZE_MCP_BRIDGE: JSON.stringify([process.execPath, bridgePath]),
    };
    const args = [join(import.meta.dirname, '..', 'junior.ts'), 'operations', 'execute', JSON.stringify(request)];
    const successful = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 10_000 });
    assert.equal(successful.status, 0, successful.stderr || successful.stdout);
    assert.deepEqual(JSON.parse(successful.stdout), { status: 'verified' });
    const { openMcpSession } = await import('../tools/tools-mcp.ts');
    const session = await openMcpSession({
      command: process.execPath,
      args: [join(import.meta.dirname, '..', 'junior.ts'), 'operations', 'serve'], env, timeoutMs: 10_000,
    });
    try {
      const mcp = await session.call([{ name: 'junior.playbook.execute_step', arguments: { ...request } }]);
      assert.equal(mcp.isError, false);
      assert.deepEqual(mcp.value, JSON.parse(successful.stdout));
    } finally {
      await session.close();
    }


    writeFileSync(bundlePath, JSON.stringify({
      extensions: { ax: { version: 1, playbooks: [{ ...playbook, title: 'Changed after approval' }] } },
    }));
    const rejected = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 10_000 });
    assert.equal(rejected.status, 2, rejected.stderr);
    assert.deepEqual(JSON.parse(rejected.stderr), { error: 'playbook_host_configuration_unavailable' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a definite stale refusal exposes a refresh action and never dispatches the write', async () => {
  const { bundle, host, request, operation, executions } = fixture();
  const { PlaybookRefusal } = await import('./playbook-runner.ts');
  const { runOperationsCommand } = await import('./operations.ts');
  operation.prepare = async () => { throw new PlaybookRefusal('stale_state', 'internal version details'); };
  const messages: string[] = [];
  const exit = await runOperationsCommand(['execute', JSON.stringify(request)], {
    out: assert.fail,
    err: (line) => { messages.push(line); },
  }, { bundle, host });
  assert.equal(exit, 2);
  const error = JSON.parse(messages[0] ?? '');
  assert.equal(error.code, 'stale_state');
  assert.equal(error.nextAction.kind, 'refresh_state');
  assert.equal(error.retryable, false);
  assert.doesNotMatch(messages[0] ?? '', /internal version details/);
  assert.equal(executions(), 0);
});
