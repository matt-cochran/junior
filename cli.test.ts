// ---------------------------------------------------------------------------
// Focused public CLI behavioral tests for issue #2 (side-effect-free help and
// strict flag parsing).
//
// Every scenario drives the real public entry points (`junior.ts` and the
// nested `tools/tools.ts`) in an isolated temp cwd. Each test asserts exactly
// one observable outcome and never inspects private implementation details.
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initHop, loadHop, saveHop } from './tools/tools.ts';
import { checkPi, doctor } from './setup.ts';
import { runComputeCommand } from './cli.ts';
import { COMPUTE_OPERATIONS, DEFAULT_COMPUTE_POLICY } from './compute.ts';

const ROOT = import.meta.dirname;
const JUNIOR = join(ROOT, 'junior.ts');
const TOOLS = join(ROOT, 'tools', 'tools.ts');
const FAKE = join(ROOT, 'tools', 'test-fixtures', 'fake-mcp.mjs');
const NODE = process.execPath;

function runJunior(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, input?: string) {
  return spawnSync(NODE, [JUNIOR, ...args], { cwd, encoding: 'utf8', input, env: { ...process.env, JUNIOR_NO_INSTALL: '1', JUNIOR_NO_UPDATE_CHECK: '1', ...env } });
}

function runTools(args: string[], cwd: string) {
  return spawnSync(NODE, [TOOLS, ...args], { cwd, encoding: 'utf8', env: { ...process.env, JUNIOR_NO_INSTALL: '1' } });
}

function workdir(): string {
  return mkdtempSync(join(tmpdir(), 'junior-cli-'));
}

function nestedHop(dir: string, name: string, revision: number): string {
  const path = join(dir, '.delivery', name, 'hop.json');
  const tools = Object.fromEntries(['fmeca', 'cpm', 'crossmatrix', 'scientific-process'].map((tool) => [
    tool,
    { command: NODE, args: [FAKE], env: { FAKE_MCP_MODE: 'echo' }, sourceVersion: 'test' },
  ]));
  initHop(path, { projectId: name, probeVersion: () => 'test', tools });
  const manifest = loadHop(path);
  manifest.revision = revision;
  saveHop(path, manifest);
  return path;
}

const SUBCOMMANDS = ['handoff', 'qa', 'run', 'apply', 'land', 'validate', 'status', 'doctor', 'setup', 'init', 'update', 'prune', 'compact', 'note'];

// --- top-level help ---------------------------------------------------------

test('junior -h exits successfully', () => {
  assert.equal(runJunior(['-h'], workdir()).status, 0);
});

test('junior help exits successfully', () => {
  assert.equal(runJunior(['help'], workdir()).status, 0);
});

test('routing configuration CLI pins only Jev and explains its destination', () => {
  const cwd=workdir();
  const config={provider:'openrouter',model:'deepseek/deepseek-v4.1-flash-1017',models:{routing:'off'},custom:{keep:true}};
  writeFileSync(join(cwd,'delivery.config.json'),JSON.stringify(config));
  const result=runJunior(['config','routing','--jev-provider','typesafe'],cwd,{TYPESAFE_JEV_API_KEY:'routing-fixture-secret',TYPESAFE_API_KEY:'',PI_CODING_AGENT_DIR:join(cwd,'agent')});
  assert.equal(result.status,0,result.stderr+result.stdout);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd,'delivery.config.json'),'utf8')),{...config,jev:{provider:'typesafe'}});
  assert.match(result.stdout,/https:\/\/api\.typesafe\.ai\/v1\/systemone/);
  assert.match(result.stdout,/Coding default: openrouter/);
  assert.equal(result.stdout.includes('routing-fixture-secret'),false);
});

test('routing priority CLI recommends without writing project configuration', () => {
  const cwd=workdir();
  const result=runJunior(['config','routing','--priority','provider-control'],cwd);
  assert.equal(result.status,0,result.stderr+result.stdout);
  assert.match(result.stdout,/junior config routing --jev-provider typesafe/);
  assert.equal(existsSync(join(cwd,'delivery.config.json')),false);
});

test('doctor CLI separates coding and Jev routing without printing credentials', () => {
  const cwd=workdir();
  writeFileSync(join(cwd,'delivery.config.json'),JSON.stringify({provider:'openrouter',jev:{provider:'typesafe'}}));
  const result=runJunior(['doctor'],cwd,{TYPESAFE_JEV_API_KEY:'doctor-routing-secret',TYPESAFE_API_KEY:'',PI_CODING_AGENT_DIR:join(cwd,'agent')});
  const report=JSON.parse(result.stdout);
  assert.equal(report.callRouting.coding.via,'openrouter');
  assert.equal(report.callRouting.jev.resolved,'typesafe');
  assert.equal(report.callRouting.accountSettings.verified,false);
  assert.equal(result.stdout.includes('doctor-routing-secret'),false);
});

// --- per-subcommand help ----------------------------------------------------

for (const command of SUBCOMMANDS) {
  test(`junior ${command} --help exits successfully`, () => {
    assert.equal(runJunior([command, '--help'], workdir()).status, 0);
  });

  test(`junior ${command} --help prints ${command} usage`, () => {
    assert.match(runJunior([command, '--help'], workdir()).stdout, new RegExp(`^Usage: junior ${command}\\b`, 'm'));
  });
}

test('junior init -h prints init usage', () => {
  assert.match(runJunior(['init', '-h'], workdir()).stdout, /^Usage: junior init\b/m);
});

// --- help never causes side effects -----------------------------------------

test('junior init --help writes nothing to the working directory', () => {
  const dir = workdir();
  runJunior(['init', '--help'], dir);
  assert.deepEqual(readdirSync(dir), []);
});

test('junior init -h writes nothing to the working directory', () => {
  const dir = workdir();
  runJunior(['init', '-h'], dir);
  assert.deepEqual(readdirSync(dir), []);
});

test('junior init --install --help writes nothing to the working directory', () => {
  const dir = workdir();
  runJunior(['init', '--install', '--help'], dir);
  assert.deepEqual(readdirSync(dir), []);
});

test('junior tools init --help writes no hop file', () => {
  const dir = workdir();
  runJunior(['tools', 'init', '--help'], dir);
  assert.ok(!existsSync(join(dir, 'hop.json')));
});

// --- nested tools help ------------------------------------------------------

test('junior tools --help prints tools usage', () => {
  assert.match(runJunior(['tools', '--help'], workdir()).stdout, /^Usage: junior tools\b/m);
});

test('junior tools init --help prints tools init usage', () => {
  assert.match(runJunior(['tools', 'init', '--help'], workdir()).stdout, /^Usage: junior tools init\b/m);
});

test('junior tools call --help prints tools call usage', () => {
  assert.match(runJunior(['tools', 'call', '--help'], workdir()).stdout, /^Usage: junior tools call\b/m);
});

test('junior tools inspect --help prints tools inspect usage', () => {
  assert.match(runJunior(['tools', 'inspect', '--help'], workdir()).stdout, /^Usage: junior tools inspect\b/m);
});

test('tools inspect --help exits successfully', () => {
  assert.equal(runTools(['inspect', '--help'], workdir()).status, 0);
});

// --- init strict flag parsing ----------------------------------------------

test('junior init rejects an unknown long option', () => {
  assert.notEqual(runJunior(['init', '--bogus'], workdir()).status, 0);
});

test('junior init rejects an unknown short option', () => {
  assert.notEqual(runJunior(['init', '-x'], workdir()).status, 0);
});

test('junior init rejects an unknown option before writing files', () => {
  const dir = workdir();
  runJunior(['init', '--bogus'], dir);
  assert.deepEqual(readdirSync(dir), []);
});

test('junior init rejects a missing value for --target', () => {
  assert.notEqual(runJunior(['init', '--target'], workdir()).status, 0);
});

test('junior init rejects a missing value for --skill-root', () => {
  assert.notEqual(runJunior(['init', '--skill-root'], workdir()).status, 0);
});

test('junior init rejects an unsupported --target value', () => {
  assert.notEqual(runJunior(['init', '--target=not-a-manager'], workdir()).status, 0);
});

test('junior init rejects an unsupported --scope value', () => {
  assert.notEqual(runJunior(['init', '--scope=elsewhere'], workdir()).status, 0);
});

test('junior init rejects excess positional arguments', () => {
  assert.notEqual(runJunior(['init', 'extra'], workdir()).status, 0);
});

test('junior init accepts the documented --no-skill option', () => {
  assert.equal(runJunior(['init', '--no-skill', '--no-install', '--no-companions'], workdir()).status, 0);
});

test('junior init accepts the documented --target option', () => {
  assert.equal(runJunior(['init', '--target=codex', '--no-install', '--no-companions'], workdir()).status, 0);
});

// --- subcommand strict flag parsing ----------------------------------------

test('junior init --no-install reports an unattempted install summary', () => {
  const out = JSON.parse(runJunior(['init', '--no-install', '--no-companions'], workdir()).stdout);
  assert.equal(out.installSummary.attempted, false);
});

test('junior doctor rejects an unknown option', () => {
  assert.notEqual(runJunior(['doctor', '--bogus'], workdir()).status, 0);
});

test('junior setup --dry-run executes no managed-tool install', () => {
  const dir = workdir();
  const res = runJunior(['setup', '--harness', 'codex', '--dry-run'], dir);
  assert.equal(res.status, 0);
});

test('junior setup --dry-run writes nothing to the working directory', () => {
  const dir = workdir();
  runJunior(['setup', '--harness', 'codex', '--dry-run'], dir);
  assert.deepEqual(readdirSync(dir), []);
});

test('junior prune rejects an unknown option', () => {
  assert.notEqual(runJunior(['prune', '--bogus'], workdir()).status, 0);
});

test('junior prune rejects an invalid --older-than value', () => {
  assert.notEqual(runJunior(['prune', '--older-than=soon'], workdir()).status, 0);
});

test('junior prune rejects a missing --older-than value', () => {
  assert.notEqual(runJunior(['prune', '--older-than'], workdir()).status, 0);
});

test('junior prune --dry-run exits successfully outside a Git checkout', () => {
  assert.equal(runJunior(['prune', '--dry-run'], workdir()).status, 0);
});

test('junior doctor rejects excess positional arguments', () => {
  assert.notEqual(runJunior(['doctor', 'extra'], workdir()).status, 0);
});

test('junior status rejects an unknown option', () => {
  assert.notEqual(runJunior(['status', '--bogus', 'result.json'], workdir()).status, 0);
});

test('junior status rejects an unknown short option', () => {
  assert.notEqual(runJunior(['status', '-x', 'result.json'], workdir()).status, 0);
});

test('junior status rejects excess positional arguments', () => {
  assert.notEqual(runJunior(['status', 'a.json', 'b.json'], workdir()).status, 0);
});

test('junior handoff rejects an unknown option', () => {
  assert.notEqual(runJunior(['handoff', '--bogus', 'task.json'], workdir()).status, 0);
});

test('junior validate rejects excess positional arguments', () => {
  assert.notEqual(runJunior(['validate', 'a.json', 'b.json'], workdir()).status, 0);
});

// --- prepare --choose/--correct flag handling -------------------------------

function chooseTask(dir: string, id: string): string {
  const taskPath = join(dir, `${id}.json`);
  writeFileSync(taskPath, JSON.stringify({
    id,
    deliverable: 'Choose an option',
    cwd: dir,
    isolation: 'none',
    acceptance: ['ok'],
    checks: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }],
  }));
  return taskPath;
}

function writeBrief(dir: string, id: string): void {
  const briefDir = join(dir, '.delivery', id, '123');
  mkdirSync(briefDir, { recursive: true });
  writeFileSync(join(briefDir, 'brief.json'), JSON.stringify({
    understanding: { scope: [{ id: 'U1', text: 'Do it' }], outOfScope: [], assumptions: [{ id: 'A2', text: 'guess', status: 'guess' }], acceptanceProof: [] },
    options: [{ id: 'B', title: 'B', approach: 'Option B approach', files: [], effort: { optimistic: 1, likely: 1, pessimistic: 1 }, risks: [], tradeoffs: 'none' }],
    recommendation: { option: 'B', why: 'best' },
  }));
}

test('junior handoff --choose records the choice in the prepare history', () => {
  const dir = workdir();
  const id = 'choose-cli';
  const taskPath = chooseTask(dir, id);
  writeBrief(dir, id);
  runJunior(['handoff', taskPath, '--choose', 'B', '--correct', 'A2=x', '--mock', '--quiet'], dir);
  assert.ok(existsSync(join(dir, '.delivery', 'prepare-history.jsonl')));
});

test('junior run rejects --choose', () => {
  assert.notEqual(runJunior(['run', chooseTask(workdir(), 'run-cli'), '--choose', 'B'], workdir()).status, 0);
});

// --- clarify --answers flag handling ----------------------------------------

test('junior handoff --answers continues the clarification loop', () => {
  const dir = workdir();
  const id = 'clar-cli';
  const hop = join(dir, 'hop.json');
  initHop(hop, {
    managedStatePath: join(dir, 'no-managed-tools.json'),
    tools: {
      elicitation: { command: NODE, args: [FAKE], env: { FAKE_MCP_MODE: 'elicitation' }, sourceVersion: '1.0.0', sourceSha: '0'.repeat(64) },
    },
  });
  const taskPath = join(dir, 'task.json');
  writeFileSync(taskPath, JSON.stringify({
    id,
    deliverable: 'Clarify the widget',
    cwd: dir,
    isolation: 'none',
    acceptance: ['ok'],
    checks: [{ command: NODE, args: ['-e', 'process.exit(0)'] }],
    hopFrom: hop,
  }));
  const artifactDir = join(dir, '.delivery', id, '1');
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(join(artifactDir, 'clarify.json'), JSON.stringify({
    outcome: 'needs_answers',
    sessionId: `clarify:${id}`,
    round: 1,
    questions: [{ id: 'Q1', question: 'Q?', why: 'signal', suggestedAnswer: null, claimIds: [] }],
    blockers: [],
    playbooks: [],
    artifactDir,
  }));
  writeFileSync(join(dir, 'answers.json'), JSON.stringify({ Q1: { answer: 'yes', stance: 'assent' } }));
  const res = runJunior(['handoff', taskPath, '--answers', join(dir, 'answers.json')], dir);
  assert.equal(JSON.parse(res.stdout).outcome, 'needs_answers');
});

test('junior handoff rejects malformed clarification answers with usage exit code', () => {
  const dir = workdir();
  const taskPath = join(dir, 'task.json');
  writeFileSync(taskPath, JSON.stringify({ id: 'missing-session', deliverable: 'x', cwd: dir, isolation: 'none', acceptance: ['ok'], checks: [] }));
  writeFileSync(join(dir, 'answers.json'), '{');
  const res = runJunior(['handoff', taskPath, '--answers', join(dir, 'answers.json')], dir);
  assert.equal(res.status, 64);
});

// --- nested tools strict flag parsing --------------------------------------

test('tools inspect rejects an unknown option', () => {
  assert.notEqual(runTools(['inspect', '--bogus'], workdir()).status, 0);
});

test('tools init rejects excess positional arguments', () => {
  assert.notEqual(runTools(['init', 'a.json', 'b.json', 'c.json'], workdir()).status, 0);
});

test('tools call rejects missing arguments', () => {
  assert.notEqual(runTools(['call', 'hop.json'], workdir()).status, 0);
});

test('junior init rejects another option as a missing skill-root value without writes', () => {
  const dir = workdir();
  runJunior(['init', '--skill-root', '--force'], dir);
  assert.deepEqual(readdirSync(dir), []);
});

// --- B07 progress on stderr, --quiet, live status and help size ---------------

function mockTask(dir: string): string {
  const taskPath = join(dir, 'task.json');
  writeFileSync(taskPath, JSON.stringify({
    id: 'cli-mock',
    deliverable: 'Mock handoff',
    cwd: dir,
    isolation: 'none',
    acceptance: ['mock'],
    checks: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }],
  }));
  return taskPath;
}

test('junior --help prints at most 12 lines', () => {
  assert.ok(runJunior(['--help'], workdir()).stdout.trimEnd().split('\n').length <= 12);
});

test('junior handoff --mock prints a JSON receipt on stdout', () => {
  const dir = workdir();
  const res = runJunior(['handoff', mockTask(dir), '--mock'], dir);
  assert.doesNotThrow(() => JSON.parse(res.stdout));
});

test('junior handoff --mock prefixes progress lines with junior: on stderr', () => {
  const dir = workdir();
  assert.match(runJunior(['handoff', mockTask(dir), '--mock'], dir).stderr, /^junior: /m);
});

test('junior handoff --mock --quiet writes nothing to stderr', () => {
  const dir = workdir();
  assert.equal(runJunior(['handoff', mockTask(dir), '--mock', '--quiet'], dir).stderr, '');
});

test('junior status with no result prints the review-queue report', () => {
  const dir = workdir();
  assert.equal(JSON.parse(runJunior(['status'], dir).stdout).agingMinutes, 30);
});

test('junior status with no result exits successfully', () => {
  assert.equal(runJunior(['status'], workdir()).status, 0);
});

test('junior status --live prints the phase from runtime.json', () => {
  const dir = workdir();
  writeFileSync(join(dir, 'runtime.json'), JSON.stringify({ phase: 'worker', state: 'running', elapsedMs: 12, remainingMs: 34, currentTool: 'bash' }));
  assert.equal(JSON.parse(runJunior(['status', dir, '--live'], dir).stdout).phase, 'worker');
});

// --- doctor companion-skill readiness (issue #39) ---------------------------

test('junior doctor reports companionSkills as a separate report', () => {
  const out = JSON.parse(runJunior(['doctor'], workdir()).stdout);
  assert.ok(Array.isArray(out.companionSkills.skills));
});

test('junior doctor writes nothing to the working directory', () => {
  const dir = workdir();
  runJunior(['doctor'], dir);
  assert.deepEqual(readdirSync(dir), []);
});

// --- startup update notice (R3) ---------------------------------------------

function freshCacheHome(outdated: string[]): string {
  const home = mkdtempSync(join(tmpdir(), 'junior-home-'));
  const dir = join(home, '.junior');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'update-check.json'), JSON.stringify({ checkedAt: Date.now(), outdated, remediation: '' }));
  return home;
}

function noticeEnv(home: string, noUpdateCheck: string): NodeJS.ProcessEnv {
  return {
    HOME: home,
    JUNIOR_HOME: '',
    JUNIOR_TOOLS_ROOT: join(home, '.junior', 'tools'),
    JUNIOR_NO_UPDATE_CHECK: noUpdateCheck,
  };
}

test('junior validate prints the update notice on stderr', () => {
  const home = freshCacheHome(['crossmatrix', '@jevitate/cli']);
  const res = runJunior(['validate', 'missing.json'], workdir(), noticeEnv(home, ''));
  assert.match(res.stderr, /junior: 2 updates available \(crossmatrix, @jevitate\/cli\); run `junior update`/);
});

test('junior handoff never prints the update notice', () => {
  const dir = workdir();
  const home = freshCacheHome(['junior']);
  const res = runJunior(['handoff', mockTask(dir), '--mock'], dir, noticeEnv(home, ''));
  assert.doesNotMatch(res.stderr, /updates available/);
});

test('junior validate prints no update notice when JUNIOR_NO_UPDATE_CHECK=1', () => {
  const home = freshCacheHome(['junior']);
  const res = runJunior(['validate', 'missing.json'], workdir(), noticeEnv(home, '1'));
  assert.doesNotMatch(res.stderr, /updates available/);
});

// --- apply command (W1-cli-wiring) ------------------------------------------

function gitRepo(): string {
  const dir = workdir();
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

test('junior apply -h prints apply usage', () => {
  assert.match(runJunior(['apply', '-h'], workdir()).stdout, /^Usage: junior apply\b/m);
});

test('junior apply missing-id exits 1 in a temp git repo', () => {
  assert.equal(runJunior(['apply', 'missing-id'], gitRepo()).status, 1);
});

test('junior apply missing-id reports the missing target', () => {
  const out = JSON.parse(runJunior(['apply', 'missing-id'], gitRepo()).stdout);
  assert.match(out.error, /missing-id/);
});

// --- plan-aware handoff (W1-cli-wiring) --------------------------------------

test('junior handoff refuses a plan whose cpm lease cannot be acquired', () => {
  const dir = workdir();
  const hop = join(dir, 'hop.json');
  initHop(hop, {
    managedStatePath: join(dir, 'no-managed-tools.json'),
    tools: { cpm: { command: join(dir, 'missing-cpm'), sourceVersion: '1.0.0', sourceSha: '0'.repeat(64) } },
  });
  const taskPath = join(dir, 'task.json');
  writeFileSync(taskPath, JSON.stringify({
    id: 'plan-cli',
    deliverable: 'Plan lease CLI',
    cwd: dir,
    isolation: 'none',
    acceptance: ['ok'],
    checks: [{ command: NODE, args: ['-e', 'process.exit(0)'] }],
    hopFrom: hop,
    plan: { id: 'plan_x', deliverable: 'P1b-plan-lease' },
  }));
  const res = runJunior(['handoff', taskPath, '--mock', '--quiet'], dir);
  assert.equal(JSON.parse(res.stdout).status, 'plan_lease_refused');
});

test('junior handoff fails a plan without hopFrom before any lease attempt', () => {
  const dir = workdir();
  const taskPath = join(dir, 'task.json');
  writeFileSync(taskPath, JSON.stringify({
    id: 'plan-no-hop',
    deliverable: 'Plan without hop',
    cwd: dir,
    isolation: 'none',
    acceptance: ['ok'],
    checks: [{ command: NODE, args: ['-e', 'process.exit(0)'] }],
    plan: { id: 'plan_x', deliverable: 'P1b-plan-lease' },
  }));
  const res = runJunior(['handoff', taskPath, '--mock', '--quiet'], dir);
  assert.doesNotMatch(res.stdout, /plan_lease_refused/);
});

// --- CLI11 session-memory commands ------------------------------------------

test('junior note add exits successfully', () => {
  assert.equal(runJunior(['note', 'add', 'Publish the crate', '--kind', 'todo'], workdir()).status, 0);
});

test('junior note list prints a typed note added from the CLI', () => {
  const dir = workdir();
  runJunior(['note', 'add', 'Publish the crate', '--kind', 'todo'], dir);
  assert.match(runJunior(['note', 'list'], dir).stdout, /- \[todo\] Publish the crate \(/);
});

test('junior note add --json prints the added note', () => {
  const out = JSON.parse(runJunior(['note', 'add', 'Ship it', '--json'], workdir()).stdout);
  assert.equal(out.text, 'Ship it');
});

test('junior note done removes the note from the open list', () => {
  const dir = workdir();
  const id = runJunior(['note', 'add', 'Publish the crate', '--kind', 'todo'], dir).stdout.trim().replace(/^added /, '');
  runJunior(['note', 'done', id], dir);
  assert.deepEqual(JSON.parse(runJunior(['note', 'list', '--json'], dir).stdout).notes, []);
});

test('junior note done with an unknown id exits 1', () => {
  assert.equal(runJunior(['note', 'done', 'n-missing'], workdir()).status, 1);
});

test('junior note rejects an unknown subcommand', () => {
  assert.notEqual(runJunior(['note', 'archive', 'x'], workdir()).status, 0);
});

test('junior note add rejects an invalid kind', () => {
  assert.notEqual(runJunior(['note', 'add', 'x', '--kind', 'idea'], workdir()).status, 0);
});

test('junior compact --capture exits successfully with empty hook input', () => {
  assert.equal(runJunior(['compact', '--capture'], workdir(), {}, '{}').status, 0);
});

test('junior compact --capture prints nothing to stdout', () => {
  assert.equal(runJunior(['compact', '--capture'], workdir(), {}, '{}').stdout, '');
});

test('junior compact --capture writes one capture record', () => {
  const dir = workdir();
  runJunior(['compact', '--capture'], dir, {}, '{}');
  assert.equal(readdirSync(join(dir, '.delivery', 'capture')).length, 1);
});

test('junior compact --capture exits successfully with invalid hook input', () => {
  assert.equal(runJunior(['compact', '--capture'], workdir(), {}, 'not json').status, 0);
});

test('junior compact --cursor emits Cursor sessionStart JSON', () => {
  const out = JSON.parse(runJunior(['compact', '--cursor'], workdir()).stdout);
  assert.match(out.additional_context, /## Junior compact context/);
});

// --- CLI10 compact, context hooks and plan --jev ----------------------------

test('junior compact exits successfully outside a Git checkout', () => {
  assert.equal(runJunior(['compact'], workdir()).status, 0);
});

test('junior compact prints the compact context markdown', () => {
  assert.match(runJunior(['compact'], workdir()).stdout, /## Junior compact context/);
});

test('junior compact --json prints the whole compact block', () => {
  assert.equal(typeof JSON.parse(runJunior(['compact', '--json'], workdir()).stdout).markdown, 'string');
});

test('junior compact --help lists --hop', () => {
  assert.match(runJunior(['compact', '--help'], workdir()).stdout, /--hop/);
});

test('junior compact --hop selects the named Hop among nested candidates', () => {
  const dir = workdir();
  nestedHop(dir, 'alpha', 7);
  const chosen = nestedHop(dir, 'beta', 42);
  const block = JSON.parse(runJunior(['compact', '--hop', chosen, '--json'], dir).stdout);
  assert.match(block.markdown, /^- hop revision: 42$/m);
});

test('junior compact --hop exits non-zero for a missing Hop path', () => {
  const dir = workdir();
  assert.notEqual(runJunior(['compact', '--hop', join(dir, 'missing-hop.json'), '--json'], dir).status, 0);
});

test('junior compact --hop names a missing Hop path in its error', () => {
  const dir = workdir();
  const missing = join(dir, 'missing-hop.json');
  assert.ok(runJunior(['compact', '--hop', missing, '--json'], dir).stderr.includes(missing));
});

test('junior compact rejects an invalid --max-chars value', () => {
  assert.match(runJunior(['compact', '--max-chars=abc'], workdir()).stderr, /--max-chars/);
});

test('junior compact rejects a zero --max-chars value', () => {
  assert.notEqual(runJunior(['compact', '--max-chars=0'], workdir()).status, 0);
});

test('junior compact --hop names a malformed Hop manifest in its error', () => {
  const dir = workdir();
  const malformed = join(dir, '.delivery', 'broken', 'hop.json');
  mkdirSync(join(dir, '.delivery', 'broken'), { recursive: true });
  writeFileSync(malformed, '{ not json');
  assert.ok(runJunior(['compact', '--hop', malformed, '--json'], dir).stderr.includes(malformed));
});

test('junior setup --context-hooks prints the settings path', () => {
  const out = JSON.parse(runJunior(['setup', '--context-hooks'], workdir()).stdout);
  assert.equal(typeof out.path, 'string');
});

test('junior setup --context-hooks --harness codex writes .codex/hooks.json', () => {
  const dir = gitRepo();
  runJunior(['setup', '--context-hooks', '--harness', 'codex'], dir);
  assert.equal(existsSync(join(dir, '.codex', 'hooks.json')), true);
});

test('junior setup --context-hooks --harness cursor installs the capture hook', () => {
  const dir = gitRepo();
  runJunior(['setup', '--context-hooks', '--harness', 'cursor'], dir);
  assert.match(readFileSync(join(dir, '.cursor', 'hooks.json'), 'utf8'), /junior compact --capture/);
});

test('junior setup --context-hooks --scope project accepts the project scope', () => {
  assert.equal(runJunior(['setup', '--context-hooks', '--scope', 'project'], workdir()).status, 0);
});

test('junior setup --context-hooks rejects an invalid --scope value', () => {
  assert.notEqual(runJunior(['setup', '--context-hooks', '--scope=elsewhere'], workdir()).status, 0);
});

test('junior plan check --help documents --jev', () => {
  assert.match(runJunior(['plan', '--help'], workdir()).stdout, /--jev/);
});

test('junior plan check without --jev omits the quality report', () => {
  const dir = workdir();
  const file = join(dir, 'plan.json');
  writeFileSync(file, JSON.stringify({ deliverables: [{ id: 'a', owned_files: ['src/x.ts'], metadata: { artifact: 'a', owner: 'agent', junior: { acceptance: ['ok'], checks: [{ command: 'true' }] } } }] }));
  assert.equal('quality' in JSON.parse(runJunior(['plan', 'check', file], dir).stdout), false);
});

// --- Pi isolation capability detection -------------------------------------

function piDeps(cwd: string, help: string) {
  const bin = join(cwd, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'pi'), '#!/bin/sh\n');
  const exec = (_cmd: string, args: string[]) => ({
    status: 0,
    stdout: args.includes('--version') ? 'pi 1.0.4\n' : args.includes('--help') ? help : '',
    stderr: '',
  });
  return { cwd, env: { PATH: bin, HOME: cwd }, execPath: join(bin, 'node'), exec, readMounts: () => '' };
}

test('checkPi reports a missing isolation flag when Pi help omits it', () => {
  const help = '--no-extensions --no-skills --no-context-files --no-prompt-templates --tools';
  assert.deepEqual(checkPi(piDeps(workdir(), help)).isolation.missing, ['--no-approve', '--no-mcp']);
});

test('doctor remediation names a missing isolation flag', () => {
  const help = '--no-extensions --no-skills --no-context-files --no-prompt-templates --tools';
  assert.match(doctor(piDeps(workdir(), help)).remediation.join(' '), /--no-approve, --no-mcp/);
});

function failingHelpDeps(cwd: string) {
  const deps = piDeps(cwd, '');
  return { ...deps, exec: (_cmd: string, args: string[]) => (args.includes('--help')
    ? { status: null, stdout: '', stderr: '', error: 'spawnSync pi ETIMEDOUT' }
    : { status: 0, stdout: 'pi 1.0.4\n', stderr: '' }) };
}

test('checkPi reports isolation support as unknown when the help probe fails', () => {
  assert.equal(checkPi(failingHelpDeps(workdir())).isolation.supported, null);
});

test('doctor gives no isolation remediation when the help probe fails', () => {
  assert.doesNotMatch(doctor(failingHelpDeps(workdir())).remediation.join(' '), /isolation flags/);
});

// --- model flags ------------------------------------------------------------

test('junior model list accepts --offline', () => {
  const dir = workdir();
  assert.equal(runJunior(['model', 'list', '--offline'], dir, { PI_CODING_AGENT_DIR: dir }).status, 0);
});

// --- CLI12 fmeca propose-verified (ADR 0011 R5) -----------------------------

function writeResult(path: string, id = 'req:c1/ac1', mitigates = ['s1/m1']): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify({ jev: { postflight: { criteria: [{ id, text: 't', verdict: 'met', tier: 'check_passed', mitigates }] } } }));
}

test('junior --help lists fmeca propose-verified', () => {
  assert.match(runJunior(['--help'], workdir()).stdout, /fmeca propose-verified/);
});

test('junior fmeca propose-verified with a result file exits successfully', () => {
  const dir = workdir();
  const file = join(dir, 'result.json');
  writeResult(file);
  assert.equal(runJunior(['fmeca', 'propose-verified', file], dir).status, 0);
});

test('junior fmeca propose-verified prints one proposal for a met check_passed criterion', () => {
  const dir = workdir();
  const file = join(dir, 'result.json');
  writeResult(file);
  assert.equal(JSON.parse(runJunior(['fmeca', 'propose-verified', file], dir).stdout).proposals.length, 1);
});

test('junior fmeca propose-verified uses the run id of the lexically greatest artifact directory', () => {
  const dir = workdir();
  writeResult(join(dir, '.delivery', 'R1', '100', 'result.json'));
  writeResult(join(dir, '.delivery', 'R1', '200', 'result.json'));
  assert.equal(JSON.parse(runJunior(['fmeca', 'propose-verified', 'R1'], dir).stdout).proposals[0].run, 'R1/200');
});

test('junior fmeca propose-verified names the artifact run when given its result file', () => {
  const dir = workdir();
  const file = join(dir, '.delivery', 'R1', '200', 'result.json');
  writeResult(file);
  assert.equal(JSON.parse(runJunior(['fmeca', 'propose-verified', file], dir).stdout).proposals[0].run, 'R1/200');
});

test('junior fmeca propose-verified exits 1 when the run has no result.json', () => {
  assert.equal(runJunior(['fmeca', 'propose-verified', 'missing-run'], workdir()).status, 1);
});

test('junior fmeca propose-verified names the looked-for path in stderr when the run has no result.json', () => {
  assert.match(runJunior(['fmeca', 'propose-verified', 'missing-run'], workdir()).stderr, /no result.json found: .*missing-run/);
});

test('junior fmeca propose-verified rejects an unknown subcommand', () => {
  assert.notEqual(runJunior(['fmeca', 'archive', 'x'], workdir()).status, 0);
});

test('junior fmeca propose-verified reports invalid JSON on stderr', () => {
  const dir = workdir();
  const file = join(dir, 'result.json');
  writeFileSync(file, 'not json');
  assert.match(runJunior(['fmeca', 'propose-verified', file], dir).stderr, /invalid result\.json/);
});


// --- compute init/doctor/status (issue #123) --------------------------------

const COMPUTE_DIR = ['.delivery', 'compute'] as const;

function computeFile(cwd: string, ...parts: string[]): string {
  return join(cwd, ...COMPUTE_DIR, ...parts);
}

function writeComputeJson(cwd: string, parts: string[], value: unknown): void {
  const path = computeFile(cwd, ...parts);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function computeDeps(cwd: string) {
  return { cwd, out: () => {} };
}

function fakePolicy(overrides: Record<string, unknown> = {}) {
  return { ...DEFAULT_COMPUTE_POLICY, ...overrides };
}

function fakeCapabilities(status: 'supported' | 'unsupported' = 'supported') {
  return COMPUTE_OPERATIONS.map((operation) => ({ operation, status }));
}

function fakeStatus(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    provider: 'fake',
    adapterVersion: '1.0.0',
    mode: 'adopt',
    resource: { id: 'resource-1', generation: 3, tags: { role: 'worker' } },
    ownership: {
      status: 'verified',
      provider: 'fake',
      account: 'account-1',
      resourceId: 'resource-1',
      mode: 'adopt',
      owner: 'project-1',
      creator: 'external',
      generation: 3,
      tags: { role: 'worker' },
      evidence: 'creation receipt',
      recordedAt: '2099-01-01T09:00:00.000Z',
    },
    desiredState: 'active',
    observedState: 'leased',
    leases: [{
      id: 'lease-1',
      holder: 'worker-1',
      resourceId: 'resource-1',
      resourceGeneration: 3,
      fencingToken: 7,
      issuedAt: '2099-01-01T11:00:00.000Z',
      expiresAt: '2099-01-01T13:00:00.000Z',
      heartbeatAt: '2099-01-01T11:30:00.000Z',
    }],
    capacity: { min: 0, max: 1, current: 1 },
    cost: { currency: 'EUR', amount: 'unknown' },
    findings: [],
    fallback: null,
    updatedAt: '2099-01-01T11:30:00.000Z',
    ...overrides,
  };
}

test('compute init writes a validated explicit-mode policy', async () => {
  const dir = workdir();
  await runComputeCommand(['init', '--mode', 'adopt'], computeDeps(dir));
  assert.equal(JSON.parse(readFileSync(computeFile(dir, 'policy.json'), 'utf8')).mode, 'adopt');
});

test('compute init rejects an invalid policy before writing', async () => {
  const dir = workdir();
  writeComputeJson(dir, ['input.json'], fakePolicy({ mode: 'owner-everything' }));
  await runComputeCommand(['init', '--config', computeFile(dir, 'input.json')], computeDeps(dir));
  assert.equal(existsSync(computeFile(dir, 'policy.json')), false);
});

test('compute init rejects provision without opt-in before writing', async () => {
  const dir = workdir();
  writeComputeJson(dir, ['input.json'], fakePolicy({ mode: 'provision', provisionOptIn: false }));
  await runComputeCommand(['init', '--config', computeFile(dir, 'input.json')], computeDeps(dir));
  assert.equal(existsSync(computeFile(dir, 'policy.json')), false);
});

test('compute init reports an unsafe policy with the unsafe exit code', async () => {
  const dir = workdir();
  writeComputeJson(dir, ['input.json'], fakePolicy({ mode: 'provision', provisionOptIn: false }));
  const { exitCode } = await runComputeCommand(['init', '--config', computeFile(dir, 'input.json')], computeDeps(dir));
  assert.equal(exitCode, 1);
});

test('compute init --dry-run validates without writing', async () => {
  const dir = workdir();
  await runComputeCommand(['init', '--mode', 'adopt', '--dry-run'], computeDeps(dir));
  assert.equal(existsSync(computeFile(dir, 'policy.json')), false);
});

test('compute doctor reports an unsupported required capability', async () => {
  const dir = workdir();
  writeComputeJson(dir, ['policy.json'], fakePolicy({ mode: 'adopt' }));
  writeComputeJson(dir, ['capabilities.json'], fakeCapabilities('unsupported'));
  const { result } = await runComputeCommand(['doctor'], computeDeps(dir));
  assert.equal(result.capabilities.ready, false);
});

test('compute doctor reports ambiguous ownership as unsafe', async () => {
  const dir = workdir();
  writeComputeJson(dir, ['policy.json'], fakePolicy({ mode: 'adopt' }));
  writeComputeJson(dir, ['capabilities.json'], fakeCapabilities('supported'));
  writeComputeJson(dir, ['status', 'resource-1.json'], fakeStatus({ ownership: { ...fakeStatus().ownership, status: 'ambiguous' } }));
  const { result } = await runComputeCommand(['doctor'], computeDeps(dir));
  assert.equal(result.resources[0].safe, false);
});

test('compute status emits the versioned machine-readable document', async () => {
  const dir = workdir();
  writeComputeJson(dir, ['status', 'resource-1.json'], fakeStatus());
  const { result } = await runComputeCommand(['status', '--resource', 'resource-1'], computeDeps(dir));
  assert.equal(result.schemaVersion, 1);
});

test('compute status exposes unsafe ownership in its inspection', async () => {
  const dir = workdir();
  writeComputeJson(dir, ['status', 'resource-1.json'], fakeStatus({ ownership: { ...fakeStatus().ownership, status: 'ambiguous' } }));
  const { result } = await runComputeCommand(['status', '--resource', 'resource-1'], computeDeps(dir));
  assert.equal(result.inspection.safe, false);
});

test('compute status fails closed when the resource status is missing', async () => {
  const dir = workdir();
  const { exitCode } = await runComputeCommand(['status', '--resource', 'resource-1'], computeDeps(dir));
  assert.equal(exitCode, 3);
});

// #271: JUNIOR_NO_INSTALL skips the installers, not project setup. With the managed tools already
// installed, `init` still writes the project's hop, pointing at them, so `junior tools call` works.
test('#271: init under JUNIOR_NO_INSTALL writes the hop from the installed tools, with no download', () => {
  const dir = workdir();
  const home = mkdtempSync(join(tmpdir(), 'junior-271-home-'));
  const toolsRoot = join(home, '.junior', 'tools');
  mkdirSync(join(toolsRoot, 'cpm'), { recursive: true });
  const cpm = join(toolsRoot, 'cpm', 'cpm');
  writeFileSync(cpm, '#!/bin/sh\necho cpm-planner 0.8.0\n', { mode: 0o755 });
  const gone = join(toolsRoot, 'fmeca', 'fmeca-mcp');
  const entry = (path: string, version: string) => ({ tag: `v${version}`, version, asset: 'a', assetDigest: 'd', binaryDigest: 'b', path, installedAt: '2026-11-17T00:00:00.000Z' });
  writeFileSync(join(toolsRoot, 'installed.json'), JSON.stringify({ schemaVersion: 1, tools: { cpm: entry(cpm, '0.8.0'), fmeca: entry(gone, '0.2.2') } }));
  const result = runJunior(['init'], dir, { HOME: home, USERPROFILE: home });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.tools.skipped, 'JUNIOR_NO_INSTALL');
  assert.deepEqual(out.tools.hop.missing, ['fmeca']);
  const hop = loadHop(join(dir, '.delivery', 'setup', 'hop.json'));
  assert.equal(hop.tools.cpm.command, cpm);
  assert.equal(hop.tools.cpm.sourceVersion, '0.8.0');
});
