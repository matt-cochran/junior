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

test('CLI and stdio MCP use the same startup remote provider and approved offline fallback', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const { openMcpSession } = await import('../tools/tools-mcp.ts');
  const { approvedPlaybookHash, readApprovedBundle } = await import('./playbooks.ts');
  const dir = await mkdtemp(join(tmpdir(), 'junior-help-provider-'));
  try {
    const makePlaybook = (title: string) => {
      const playbook: import('./playbooks.ts').ExecutablePlaybook = {
        id: 'checkout', title, version: '1.0.0',
        approval: { status: 'approved', approvedBy: 'owner', approvedAt: '2026-12-11', contentHash: '' },
        steps: [{
          id: 'review', title, expectedState: 'reviewed', requiresHumanApproval: true,
          branches: [], alternatives: [], recovery: [], prerequisites: [],
          operation: { operationId: 'checkout.review', type: 'read', authorityRef: 'checkout:read',
            requiresHumanApproval: true, bindings: [],
            bounds: { maxItems: 1, maxBytes: 64, allowedPosts: [], requiresDryRun: false } },
          doneCheck: { id: 'checked', description: 'Confirm checkout state', predicate: { field: 'checked', present: true } },
        }],
      };
      playbook.approval.contentHash = approvedPlaybookHash(playbook);
      return playbook;
    };
    const catalog = (playbook: ReturnType<typeof makePlaybook>) => ({
      kind: 'jevitate.approved-playbooks',
      extensions: { ax: { version: 1, requiredCapabilities: ['playbooks'], playbooks: [playbook] } },
    });
    const localPath = join(dir, 'local.json');
    const remotePath = join(dir, 'remote.json');
    const modulePath = join(dir, 'help.mjs');
    const local = catalog(makePlaybook('Local approved help'));
    assert.equal(readApprovedBundle(local).playbooks.length, 1);
    await writeFile(localPath, JSON.stringify(local));
    await writeFile(remotePath, JSON.stringify(catalog(makePlaybook('Remote approved help'))));
    await writeFile(modulePath, `
      import { readFile } from 'node:fs/promises';
      export async function loadApprovedHelp(signal) {
        return JSON.parse(await readFile(${JSON.stringify(remotePath)}, { encoding: 'utf8', signal }));
      }
    `);
    const env: NodeJS.ProcessEnv = { ...process.env, JUNIOR_HELP_HOST_MODULE: modulePath };
    delete env.JUNIOR_PLAYBOOK_HOST_MODULE;
    delete env.JUNIOR_PLAYBOOK_APPROVED_BUNDLE;
    delete env.JUNIOR_CLARIFICATION_HOST_MODULE;
    delete env.JUNIOR_CLARIFICATION_RECEIPT_ASSIGNMENT;
    const source = join(import.meta.dirname, '..', 'junior.ts');
    const cli = () => JSON.parse(execFileSync(process.execPath, [source, 'operations', 'help', '--help-bundle', localPath],
      { env, encoding: 'utf8', timeout: 10000 }));
    const remote = cli();
    assert.equal(remote.mode, 'remote');
    assert.equal(remote.entries[0].title, 'Remote approved help');
    assert.deepEqual(remote.entries[0].execution, { approved: false, authorizedBy: 'execution-host' });

    const session = await openMcpSession({
      command: process.execPath,
      args: [source, 'operations', 'serve', '--help-bundle', localPath], env, timeoutMs: 10000,
    });
    try {
      const name = 'junior.help.search';
      const live = await session.call([{ name, arguments: {} }]);
      assert.equal(live.isError, false);
      assert.deepEqual(live.value, remote);
      const disallowed = await session.call([{ name, arguments: { url: 'https://example.invalid' } }]);
      assert.equal(disallowed.isError, true);
      assert.equal((disallowed.value as { code: string }).code, 'invalid_parameters');

      const corrupted = makePlaybook('Approved before tampering');
      corrupted.steps[0]!.title = 'Untrusted content';
      await writeFile(remotePath, JSON.stringify(catalog(corrupted)));
      const offline = cli();
      assert.equal(offline.mode, 'offline');
      assert.equal(offline.degraded, true);
      assert.equal(offline.entries[0].title, 'Local approved help');
      assert.doesNotMatch(JSON.stringify(offline), /Untrusted content|hash|remote\.json/);
      const fallback = await session.call([{ name, arguments: {} }]);
      assert.equal(fallback.isError, false);
      assert.deepEqual(fallback.value, offline);
    } finally {
      await session.close();
    }
    delete env.JUNIOR_HELP_HOST_MODULE;
    assert.equal(cli().mode, 'local');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a timed-out remote provider gets cancellation and serves local help', async () => {
  const bundle: ApprovedBundle = { extensionVersion: '1.0.0', contentHash: 'test', playbooks: [],
    excludedDrafts: 0, excludedRuntimeEvents: 0 };
  let signal: AbortSignal | undefined;
  const result = await agentHelp({}, {
    bundle, timeoutMs: 10,
    remote: async (current) => {
      signal = current;
      return new Promise<never>(() => {});
    },
  });
  assert.equal(signal?.aborted, true);
  assert.equal(result.mode, 'offline');
  assert.equal(result.degraded, true);
});
