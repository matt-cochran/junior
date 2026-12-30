import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finish } from './worker-outcome.ts';
import { resolveExplicitApproval } from './worker-approval.ts';
import { buildPrompt } from './worker-prompt.ts';
import { mockReceipt } from './worker-receipt.ts';
import { collectGitEvidence } from './evidence.ts';
import { createManualClock } from './clock.ts';

const OUTCOME_START = Date.parse('2026-02-03T04:05:06.000Z');

function outcomeState(over: any = {}): any {
  const cwd = over.cwd ?? mkdtempSync(join(tmpdir(), 'delivery-outcome-'));
  const dir = over.dir ?? join(cwd, '.delivery', 'task', 'stamp');
  mkdirSync(dir, { recursive: true });
  const before = collectGitEvidence(cwd);
  return {
    mock: true,
    deps: {},
    settings: { checkTimeoutMs: 120000 },
    sourceCwd: cwd,
    executionCwd: cwd,
    isolation: 'worktree',
    dir,
    heartbeat: { update() {}, setState() {}, snapshot() { return {}; } },
    emit() {},
    requested: { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash' },
    requestedSource: 'project',
    resume: undefined,
    prior: undefined,
    review: undefined,
    signal: undefined,
    mode: 'off',
    jev: undefined,
    decision: { selected: 'evaluate' },
    lineage: {},
    modelRoute: {},
    providerRouting: {},
    externalContext: undefined,
    piIsolation: undefined,
    worktreePath: undefined,
    reportWorkflow: false,
    reportPath: null,
    prepareRun: false,
    preparePlan: undefined,
    prepareHistory: [],
    isQa: false,
    isRepair: false,
    templates: {},
    classify: undefined,
    before,
    streamResult: undefined,
    workerStatus: 0,
    receipt: mockReceipt({ provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash' }),
    receiptOk: true,
    legacyError: undefined,
    segments: [],
    checks: [],
    workerRan: true,
    stopped: false,
    clock: createManualClock(OUTCOME_START),
    deadlineAt: OUTCOME_START + 60_000,
    deadlineDuringChecks: false,
    runStartedAt: OUTCOME_START,
    stderr: '',
    t: { id: 'task', cwd },
    ...over,
  };
}

test('a credential-lock worker failure replaces the generic worker error with its summary', async () => {
  const summary = 'Pi could not create its credential lock; make the agent directory writable, then retry.';
  const state = outcomeState({
    workerStatus: 1,
    workerFailure: { category: 'credential_lock', summary, retryable: false, detail: 'EROFS auth.json.lock' },
  });
  const result = await finish(state);
  assert.equal(result.workerError, summary);
});

test('a credential-lock worker failure is retained on the result', async () => {
  const summary = 'Pi could not create its credential lock; make the agent directory writable, then retry.';
  const state = outcomeState({
    workerStatus: 1,
    workerFailure: { category: 'credential_lock', summary, retryable: false, detail: 'EROFS auth.json.lock' },
  });
  const result = await finish(state);
  assert.equal(result.workerFailure.category, 'credential_lock');
});

test('a resume fallback is copied onto the result', async () => {
  const resumeFallback = { reason: 'prior session unavailable', priorResult: '/prior/result.json', sessionId: 'abcdef12…' };
  const result = await finish(outcomeState({ resumeFallback }));
  assert.deepEqual(result.resumeFallback, resumeFallback);
});

test('the result records the configured per-check timeout', async () => {
  const result = await finish(outcomeState({ settings: { checkTimeoutMs: 654321 } }));
  assert.equal(result.checkTimeoutMs, 654321);
});

test('the evaluate prompt asks for the report to be updated after each acceptance criterion', () => {
  const prompt = buildPrompt({ id: 'task', cwd: '/tmp' }, 'evaluate', null, '/tmp/analysis-report.md');
  assert.match(prompt, /update .*analysis-report\.md after each acceptance criterion/i);
});

test('--approve-model naming the requested model records a run approval', () => {
  const config: any = { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash', roster: [], approved: [] };
  const approval = resolveExplicitApproval(config, { approveModel: 'moonshotai/kimi-k2.7-code' },
    { provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code' }, undefined);
  assert.deepEqual(approval, { source: 'run', key: 'moonshotai/kimi-k2.7-code' });
});

test('#251: a credit-exhausted failure replaces "did not complete cleanly" on a clean Pi exit', async () => {
  const summary = 'The provider refused the request for lack of credit (HTTP 402); add credit or raise the key limit, then rerun. Stop dispatching further lanes on this key.';
  const state = outcomeState({
    workerStatus: 0,
    receiptOk: false,
    receipt: { ...outcomeState().receipt, errored: true, assistantMessages: 1 },
    workerFailure: { category: 'provider_credit_exhausted', summary, retryable: false, detail: '402', httpStatus: 402 },
  });
  const result = await finish(state);
  assert.equal(result.workerError, summary);
  assert.equal(result.workerFailure.category, 'provider_credit_exhausted');
});

test('the final heartbeat reports elapsed and remaining time from the run clock', async () => {
  const updates: any[] = [];
  const state = outcomeState({ heartbeat: { update(u: any) { updates.push(u); }, setState() {}, snapshot() { return {}; } } });
  state.clock.advance(1500);
  await finish(state);
  const done = updates.find((u) => u.phase === 'done');
  assert.deepEqual({ elapsedMs: done.elapsedMs, remainingMs: done.remainingMs }, { elapsedMs: 1500, remainingMs: 58500 });
});

test('the terminal runtime state is published only after the restart receipt is readable', async (t) => {
  const state = outcomeState();
  t.after(() => rmSync(state.sourceCwd, { recursive: true, force: true }));
  const terminalReceipts: string[] = [];
  state.heartbeat.update = (patch: any) => {
    if (patch.phase !== 'done') return;
    const receipt = JSON.parse(readFileSync(join(state.dir, 'result.json'), 'utf8'));
    assert.equal(receipt.runtime.state, patch.state);
    terminalReceipts.push(receipt.status);
  };

  const result = await finish(state);

  assert.deepEqual(terminalReceipts, [result.status]);
});

test('a run state without a clock falls back to the system clock', async () => {
  const updates: any[] = [];
  const now = Date.now();
  const state = outcomeState({ clock: undefined, runStartedAt: now, deadlineAt: now + 60_000,
    heartbeat: { update(u: any) { updates.push(u); }, setState() {}, snapshot() { return {}; } } });
  await finish(state);
  const done = updates.find((u) => u.phase === 'done');
  assert.ok(done.elapsedMs >= 0 && done.elapsedMs < 60_000);
});


function outcomeRepo(files: Record<string, string>): string {
  const cwd = mkdtempSync(join(tmpdir(), 'delivery-outcome-repo-'));
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd });
  execFileSync('git', ['config', 'user.name', 'Outcome Test'], { cwd });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(cwd, path, '..'), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
  execFileSync('git', ['add', '.'], { cwd });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd });
  return cwd;
}

function truncatedStream(stopReason = 'output_truncated', budgetExceeded = false): any {
  return { interrupted: false, timedOut: false, deadlineExceeded: false, outputTruncated: true,
    budgetExceeded, stopReason, runtime: {}, outputBreakdown: {} };
}

test('an output-truncated run carries an output_truncated continuation proposal', async (t) => {
  const cwd = outcomeRepo({ 'src/a.ts': 'base\n', 'src/b.ts': 'base\n' });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = outcomeState({
    cwd,
    streamResult: truncatedStream(),
    t: { id: 'task', cwd, scope: { owned: ['src/a.ts', 'src/b.ts'] } },
  });
  const result = await finish(state);
  assert.equal(result.continuation.reason, 'output_truncated');
});

test('a budget-exceeded run names the remaining owned files on its continuation proposal', async (t) => {
  const cwd = outcomeRepo({ 'src/a.ts': 'base\n', 'src/b.ts': 'base\n', 'tests/worker.test.ts': 'base\n' });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = outcomeState({
    cwd,
    streamResult: truncatedStream('budget_exceeded', true),
    t: { id: 'task', cwd, scope: { owned: ['src/a.ts', 'src/b.ts', 'tests/worker.test.ts'] } },
  });
  writeFileSync(join(cwd, 'src/b.ts'), 'changed\n');
  const result = await finish(state);
  assert.deepEqual(result.continuation.remainingFiles, ['src/a.ts', 'tests/worker.test.ts']);
});

test('a budget-stopped run reports the budget_exceeded terminal status', async (t) => {
  const cwd = outcomeRepo({ 'src/a.ts': 'base\n' });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = outcomeState({
    cwd,
    streamResult: truncatedStream('budget_exceeded', true),
    t: { id: 'task', cwd, scope: { owned: ['src/a.ts'] } },
  });
  const result = await finish(state);
  assert.equal(result.status, 'budget_exceeded');
});

test('a continuation split puts remaining code files before remaining test files', async (t) => {
  const cwd = outcomeRepo({ 'src/a.ts': 'base\n', 'src/b.ts': 'base\n', 'tests/worker.test.ts': 'base\n' });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = outcomeState({
    cwd,
    streamResult: truncatedStream(),
    t: { id: 'task', cwd, scope: { owned: ['src/a.ts', 'src/b.ts', 'tests/worker.test.ts'] } },
  });
  writeFileSync(join(cwd, 'src/a.ts'), 'changed\n');
  const result = await finish(state);
  assert.deepEqual(result.continuation.split.map((part: any) => part.files), [['src/b.ts'], ['tests/worker.test.ts']]);
});

test('a continuation next contract copies the contract fields and resumes from this result', async (t) => {
  const cwd = outcomeRepo({ 'src/a.ts': 'base\n' });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const checks = [{ command: 'node', args: ['--test', 'worker-outcome.test.ts'] }];
  const state = outcomeState({
    cwd,
    streamResult: truncatedStream(),
    t: { id: 'task', cwd, workflow: 'test_first', acceptance: ['ships'], checks, isolation: 'worktree',
      scope: { owned: ['src/a.ts'] } },
  });
  const result = await finish(state);
  assert.deepEqual(result.continuation.next, {
    id: 'task-cont-1', cwd, workflow: 'test_first', acceptance: ['ships'], checks,
    isolation: 'worktree', resumeFrom: join(state.dir, 'result.json'),
  });
});

test('a completed run carries no continuation proposal', async () => {
  const result = await finish(outcomeState());
  assert.equal(result.continuation, undefined);
});
