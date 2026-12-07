// Layered-config reader tests.
//
// Every scenario writes the value only to `delivery.local.json` and asserts one
// observable outcome through that module's public surface. A missing project
// file is deliberate: the local overlay alone must take effect.

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManualClock } from './clock.ts';
import { loadModelConfig } from './roster.ts';
import { readDataPolicy } from './data-policy.ts';
import { matrixConfig } from './matrix-defaults.ts';
import { applyUpgrades } from './model-cli.ts';
import { readDeliveryConfig } from './land.ts';
import { runPlanCommand } from './plan-junior.ts';
import { loadDefaults } from './setup-env.ts';
import { resolveMachineConfig } from './admission.ts';
import { loadCodeExcludes } from './codemap.ts';
import { openPullRequests } from './compact-prs.ts';
import { reviewQueue } from './review-queue.ts';
import { readTicketsConfig } from './tickets.ts';
import { resolveExternalContextAuthorization } from './worker-contract.ts';
import { finish } from './worker-outcome.ts';
import { mockReceipt } from './worker-receipt.ts';
import { collectGitEvidence } from './evidence.ts';

const NOW = Date.parse('2026-02-03T04:05:06.000Z');

function workspace(t: any): string {
  const dir = mkdtempSync(join(tmpdir(), 'junior-config-readers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function localConfig(root: string, value: unknown): void {
  writeFileSync(join(root, 'delivery.local.json'), JSON.stringify(value));
}

function projectConfig(root: string, value: unknown): void {
  writeFileSync(join(root, 'delivery.config.json'), JSON.stringify(value));
}

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

test('roster reads a model set only in the local overlay', (t) => {
  const root = workspace(t);
  localConfig(root, { model: 'local/only-model' });
  assert.equal(loadModelConfig(root).model, 'local/only-model');
});

test('data policy reads models.dataPolicy set only in the local overlay', (t) => {
  const root = workspace(t);
  localConfig(root, { models: { dataPolicy: { dataCollection: 'deny' } } });
  assert.equal(readDataPolicy(root)?.dataCollection, 'deny');
});

test('matrix defaults read matrix.model set only in the local overlay', (t) => {
  const root = workspace(t);
  localConfig(root, { matrix: { model: 'local-matrix-model' } });
  assert.equal(matrixConfig(root).model, 'local-matrix-model');
});

test('model upgrade writes a personal model change to the local overlay', (t) => {
  const root = workspace(t);
  localConfig(root, { provider: 'openrouter', model: 'old/model' });
  applyUpgrades(root, [{ profile: 'general', from: 'old/model', to: 'new/model', isDefault: true }]);
  assert.equal(JSON.parse(readFileSync(join(root, 'delivery.local.json'), 'utf8')).model, 'new/model');
});

test('model upgrade keeps a team roster change in the project file', (t) => {
  const root = workspace(t);
  projectConfig(root, { provider: 'openrouter', model: 'm', models: { routing: 'auto' } });
  localConfig(root, { model: 'm' });
  applyUpgrades(root, [{ profile: 'deep', from: 'a/old', to: 'a/new', isDefault: false }]);
  assert.equal(JSON.parse(readFileSync(join(root, 'delivery.config.json'), 'utf8')).models.roster[0].model, 'a/new');
});

test('land reads land.compile set only in the local overlay', (t) => {
  const root = workspace(t);
  localConfig(root, { land: { compile: ['node', '-e', 'process.exit(0)'] } });
  assert.deepEqual(readDeliveryConfig(root).land.compile, ['node', '-e', 'process.exit(0)']);
});

test('plan contracts resolve a repository set only in the local overlay', (t) => {
  const root = workspace(t);
  const repo = join(root, 'triz');
  mkdirSync(repo, { recursive: true });
  localConfig(root, { plan: { repos: { triz: repo } } });
  const plan = {
    deliverables: [{
      id: 'a',
      owned_files: ['triz:README.md'],
      metadata: {
        artifact: 'do a',
        owner: 'agent',
        repo: 'triz',
        junior: { workflow: 'test_first', acceptance: ['ok'], checks: [{ command: 'true' }] },
      },
    }],
  };
  writeFileSync(join(root, 'plan.json'), JSON.stringify(plan));
  const { result } = runPlanCommand(['contracts', 'plan.json', '--out', 'contracts'], { cwd: root, out: () => {} });
  assert.equal(JSON.parse(readFileSync(result.written[0], 'utf8')).cwd, repo);
});

test('run defaults read a model set only in the local overlay', (t) => {
  const root = workspace(t);
  localConfig(root, { model: 'local/run-model' });
  assert.equal(loadDefaults(root).model, 'local/run-model');
});

test('machine config reads machine.slots set only in the local overlay', (t) => {
  const root = workspace(t);
  localConfig(root, { machine: { slots: 3 } });
  assert.equal(resolveMachineConfig(root).slots, 3);
});

test('codemap excludes read codemap.exclude set only in the local overlay', (t) => {
  const root = workspace(t);
  localConfig(root, { codemap: { exclude: ['local/**'] } });
  assert.deepEqual(loadCodeExcludes(root), ['local/**']);
});

test('compact queries a repository set only in the local overlay', async (t) => {
  const root = workspace(t);
  localConfig(root, { compact: { repos: ['owner/local'] } });
  const calls: string[][] = [];
  await openPullRequests({
    cwd: root,
    runGh: async (args) => {
      calls.push(args);
      return { code: 0, stdout: '[]', stderr: '' };
    },
  });
  assert.ok(calls.some((args) => args.includes('--repo') && args.includes('owner/local')));
});

test('review queue reads agingMinutes set only in the local overlay', (t) => {
  const root = workspace(t);
  localConfig(root, { reviewQueue: { agingMinutes: 5 } });
  assert.equal(reviewQueue({ cwd: root, clock: createManualClock(NOW) }).agingMinutes, 5);
});

test('tickets read a tickets block set only in the local overlay', (t) => {
  const root = workspace(t);
  localConfig(root, { tickets: { provider: 'jira', project: 'LOCAL' } });
  assert.equal(readTicketsConfig(root).provider, 'jira');
});

test('worker contract reads external-context consent set only in the local overlay', (t) => {
  const root = workspace(t);
  localConfig(root, { externalContextConsent: true });
  assert.equal(resolveExternalContextAuthorization({}, root, 'openrouter').granted, true);
});

test('worker outcome reads scope.incidental set only in the local overlay', async (t) => {
  const root = workspace(t);
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'generated'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.ts'), 'base\n');
  writeFileSync(join(root, 'generated', 'x.txt'), 'base\n');
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 't@example.com']);
  git(root, ['config', 'user.name', 'tester']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  localConfig(root, { scope: { incidental: ['generated/**'] } });
  const dir = join(root, '.delivery', 'task', 'stamp');
  mkdirSync(dir, { recursive: true });
  const before = collectGitEvidence(root);
  const state: any = {
    mock: true, deps: {}, settings: { checkTimeoutMs: 120000 },
    sourceCwd: root, executionCwd: root, isolation: 'worktree', dir,
    heartbeat: { update() {}, setState() {}, snapshot() { return {}; } },
    emit() {}, requested: { provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash' },
    requestedSource: 'project', resume: undefined, prior: undefined, review: undefined,
    signal: undefined, mode: 'off', jev: undefined, decision: { selected: 'evaluate' },
    lineage: {}, modelRoute: {}, providerRouting: {}, externalContext: undefined,
    piIsolation: undefined, worktreePath: undefined, reportWorkflow: false, reportPath: null,
    prepareRun: false, preparePlan: undefined, prepareHistory: [], isQa: false, isRepair: false,
    templates: {}, classify: undefined, before, streamResult: undefined, workerStatus: 0,
    receipt: mockReceipt({ provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash' }),
    receiptOk: true, legacyError: undefined, segments: [], checks: [], workerRan: true,
    stopped: false, clock: createManualClock(NOW), deadlineAt: NOW + 60_000,
    deadlineDuringChecks: false, runStartedAt: NOW, stderr: '',
    t: { id: 'task', cwd: root, scope: { owned: ['src/a.ts'] } },
  };
  writeFileSync(join(root, 'generated', 'x.txt'), 'changed\n');
  const result = await finish(state);
  assert.deepEqual(result.scope.incidental, ['generated/x.txt']);
});

test('land refuses malformed delivery.config.json', (t) => {
  const root = workspace(t);
  writeFileSync(join(root, 'delivery.config.json'), '{not json');
  assert.throws(() => readDeliveryConfig(root), /not valid JSON/);
});

test('data policy refuses malformed delivery.config.json', (t) => {
  const root = workspace(t);
  writeFileSync(join(root, 'delivery.config.json'), '{not json');
  assert.throws(() => readDataPolicy(root), /not valid JSON/);
});

test('codemap excludes refuse malformed delivery.config.json', (t) => {
  const root = workspace(t);
  writeFileSync(join(root, 'delivery.config.json'), '{not json');
  assert.throws(() => loadCodeExcludes(root), /not valid JSON/);
});

test('tickets refuse malformed delivery.config.json', (t) => {
  const root = workspace(t);
  writeFileSync(join(root, 'delivery.config.json'), '{not json');
  assert.throws(() => readTicketsConfig(root), /not valid JSON/);
});

test('plan contracts refuse malformed delivery.config.json', (t) => {
  const root = workspace(t);
  writeFileSync(join(root, 'delivery.config.json'), '{not json');
  writeFileSync(join(root, 'plan.json'), JSON.stringify({ deliverables: [] }));
  assert.throws(() => runPlanCommand(['contracts', 'plan.json', '--out', 'contracts'], { cwd: root, out: () => {} }), /not valid JSON/);
});
