import { strict as assert } from 'node:assert';
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyAnswers, type ApplyAnswersOptions } from '../clarify.ts';
import { loadClarificationReceiptHost } from './clarification-host-config.ts';
import { serveOperationToolsStdio, type ClarificationReceiptHost, type Principal } from './operations.ts';

const name = 'junior.clarification.receipt';
const scope = 'handoff:clarification:read';

test('startup assigned clarification lookup enforces current ownership and returns only status', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'junior-clarification-projection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artifactDir = join(root, '.delivery', 'fixture', '1');
  mkdirSync(artifactDir, { recursive: true });
  const sessionId = 'clarify:fixture';
  const task = { id: 'fixture', workflow: 'test_first', checks: [] };
  let calls = 0;
  const receipt = await applyAnswers({
    cwd: root, task, answers: { Q1: { stance: 'assent', answer: 'private test wording' } },
    batch: { sessionId, round: 1, artifactDir, playbooks: [], questions: [
      { id: 'Q1', question: 'Continue?', why: 'fixture', suggestedAnswer: null, claimIds: ['fixture-claim'] },
    ] } as NonNullable<ApplyAnswersOptions['batch']>,
    deps: { callHop: (async () => { calls++; return { ok: true, result: { ready: true } }; }) as NonNullable<ApplyAnswersOptions['deps']>['callHop'] },
  });
  assert.equal(receipt.outcome, 'contract');
  const store = readdirSync(artifactDir).find((entry) => entry.startsWith('clarification-receipts-'));
  assert(store);
  const receiptPath = join(artifactDir, store, 'round-1.json');
  const principalPath = join(root, 'verified-principal.json');
  const modulePath = join(root, 'host.mjs');
  const assignmentPath = join(root, 'assignment.json');
  const principal: Principal = {
    actorId: 'owner', tenantId: 'tenant', principalKind: 'human', grantId: 'first',
    scopes: [scope], allowedProjects: ['project'],
  };
  const setPrincipal = (value?: Principal) => writeFileSync(principalPath, JSON.stringify(value ?? null), { mode: 0o600 });
  setPrincipal(principal);
  writeFileSync(modulePath, `import { readFileSync } from 'node:fs';
export function currentClarificationPrincipal() {
  return JSON.parse(readFileSync(${JSON.stringify(principalPath)}, 'utf8')) ?? undefined;
}`, { mode: 0o600 });
  const assignment = {
    continuationId: receipt.continuationId, projectId: 'project', tenantId: 'tenant', ownerId: 'owner', ownerKind: 'human',
    receiptPath, sessionId, round: 1,
  };
  writeFileSync(assignmentPath, JSON.stringify(assignment), { mode: 0o600 });
  const env = { JUNIOR_CLARIFICATION_HOST_MODULE: modulePath, JUNIOR_CLARIFICATION_RECEIPT_ASSIGNMENT: assignmentPath };
  const host = await loadClarificationReceiptHost(env);
  assert(host);
  assert.equal(await loadClarificationReceiptHost({}), undefined);
  await assert.rejects(loadClarificationReceiptHost({ JUNIOR_CLARIFICATION_HOST_MODULE: modulePath }), /startup module and assignment/);
  chmodSync(assignmentPath, 0o644);
  await assert.rejects(loadClarificationReceiptHost(env), /must be private/);
  chmodSync(assignmentPath, 0o600);

  const arguments_ = { continuationId: receipt.continuationId };
  const invoke = (params: unknown = arguments_) => ({
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: params },
  });
  const roundTrip = async (messages: unknown[], configured?: ClarificationReceiptHost) => {
    const replies: any[] = [];
    await serveOperationToolsStdio({
      readLine: async () => messages.length ? JSON.stringify(messages.shift()) : null,
      writeLine: (line) => replies.push(JSON.parse(line)),
    }, undefined, undefined, configured);
    return replies.map(({ result }) => result);
  };
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  const [unconfigured, denied] = await roundTrip([list, invoke()]);
  assert(!unconfigured.tools.some((tool: { name: string }) => tool.name === name));
  assert.equal(denied.structuredContent.code, 'not_found');

  const expected = { continuationId: receipt.continuationId, status: 'accepted' };
  const [listed, projected] = await roundTrip([list, invoke()], host);
  assert(listed.tools.some((tool: { name: string }) => tool.name === name));
  assert.deepEqual(projected.structuredContent, expected);

  setPrincipal({ ...principal, grantId: 'rotated' });
  assert.deepEqual((await roundTrip([invoke()], host))[0].structuredContent, expected);
  for (const wrong of [
    { ...principal, actorId: 'other' },
    { ...principal, principalKind: 'agent' as const },
    { ...principal, tenantId: 'other' },
    { ...principal, scopes: [] },
    { ...principal, allowedProjects: ['other'] },
  ]) {
    setPrincipal(wrong);
    assert.equal((await roundTrip([invoke()], host))[0].structuredContent.code, 'not_found');
  }
  setPrincipal();
  assert.equal((await roundTrip([invoke()], host))[0].structuredContent.code, 'authentication');
  setPrincipal(principal);
  assert.equal((await roundTrip([invoke({ ...arguments_, receiptPath })], host))[0].structuredContent.code, 'invalid_parameters');
  assert.equal((await roundTrip([invoke({ continuationId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa' })], host))[0].structuredContent.code, 'not_found');
  assert.equal(calls, 2);
});
