import assert from 'node:assert/strict';
import test from 'node:test';
import { callServedOperation, runOperationsCommand, servedOperationTools } from './operations.ts';
import { agentHelp } from './help.ts';
import type { ApprovedBundle } from './playbooks.ts';



test('MCP help searches a host-configured approved bundle and rejects caller-supplied paths', () => {
  const bundle = { extensionVersion: '1.0.0', contentHash: 'test', playbooks: [], excludedDrafts: 0, excludedRuntimeEvents: 0 };
  const tool = 'junior.help.search';
  assert.equal(callServedOperation(tool, {}).error?.code, 'not_found');
  assert.ok(servedOperationTools(bundle).some((operation) => operation.tool === tool));
  assert.deepEqual(callServedOperation(tool, { text: 'publish' }, bundle).value, {
    mode: 'local',
    degraded: false,
    entries: [],
    warnings: [],
    nextAction: 'No approved guidance matched; continue with local work or refine the query.',
  });
  assert.equal(callServedOperation(tool, { path: 'untrusted.json' }, bundle).error?.code, 'invalid_parameters');
});



test('MCP plans the selected approved version and keeps input values out of the result', () => {
  const bundle: import('./playbooks.ts').ApprovedBundle = {
    extensionVersion: '1.0.0', contentHash: 'fixture', excludedDrafts: 0, excludedRuntimeEvents: 0,
    playbooks: [{
      id: 'checkout', version: '1.0.0', title: 'Checkout',
      approval: { status: 'approved', approvedBy: 'owner', approvedAt: '2026-12-11T00:00:00Z', contentHash: 'fixture' },
      steps: [{
        id: 'review', title: 'Review checkout', prerequisites: [], requiresHumanApproval: true,
        expectedState: 'checkout reviewed',
        operation: {
          operationId: 'checkout.review', type: 'human-confirm', authorityRef: 'checkout:review',
          requiresHumanApproval: true, bindings: [{ name: 'reference', type: 'secret', required: true }],
          bounds: { maxItems: 1, maxBytes: 1024, allowedPosts: [], requiresDryRun: false },
        },
        doneCheck: { id: 'reviewed', description: 'Read checkout status', predicate: { field: 'status', equals: 'reviewed' } },
        branches: [], alternatives: [], recovery: [],
      }],
    }],
  };
  const result = callServedOperation('junior.playbook.plan_step', {
    playbookId: 'checkout', version: '1.0.0', stepId: 'review',
    inputs: { reference: 'vault://checkout/test-reference' },
  }, bundle);
  const plan = result.value as import('./playbooks.ts').StepPlan;
  assert.equal(plan.status, 'needs-human-approval');
  assert.equal(plan.guidance.executionAuthorized, false);
  assert.deepEqual(plan.inputs, [{ name: 'reference' }]);
  assert.equal(plan.doneCheck.id, 'reviewed');
});

test('CLI and MCP share structured recovery and reject prototype names', async () => {
  const messages: string[] = [];
  const exit = await runOperationsCommand(['recover', 'stale_state'], { out: (line) => messages.push(line), err: assert.fail });
  assert.equal(exit, 0);
  const outcome = callServedOperation('junior.operations.recover', { code: 'stale_state' });
  assert(outcome.ok);
  assert.deepEqual(JSON.parse(messages[0] ?? ''), outcome.value);
  assert.deepEqual(outcome.value.nextAction, { kind: 'refresh_state' });
  const invalid = callServedOperation('junior.operations.recover', { code: 'toString' });
  assert(!invalid.ok);
  assert.equal(invalid.error.code, 'invalid_parameters');
});

test('remote errors preserve offline guidance and omit provider details', async () => {
  const bundle: ApprovedBundle = { extensionVersion: '1.0.0', contentHash: 'test', playbooks: [],
    excludedDrafts: 0, excludedRuntimeEvents: 0 };
  const result = await agentHelp({}, { bundle, remote: async () => { throw new Error('private credential details'); } });
  assert.equal(result.mode, 'offline');
  assert.equal(result.degraded, true);
  assert.deepEqual(result.entries, []);
  assert.doesNotMatch(JSON.stringify(result), /credential/);
});
