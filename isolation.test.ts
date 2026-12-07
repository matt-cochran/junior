// ---------------------------------------------------------------------------
// Behavioral tests for Git-applied local exclusions in isolation.ts.
//
// Every scenario builds a disposable real Git fixture under os.tmpdir() and
// drives the public ensureLocalExcludes API. Each test asserts exactly one
// observable outcome: a checkout stays clean, the shared exclude file is
// reused, existing bytes survive, or an unapplied pattern is reported. No
// temporary repository is left behind.
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { acquireLock, ensureLocalExcludes, lockPathFor, otherKindLockConflict, ownedFileLockKeys, provisionIsolationSetup, validateIsolationSetup } from './isolation.ts';
import { createManualClock } from './clock.ts';
import { parseCommandPolicy } from './command-policy.ts';

const GENERATED = ['/.delivery/', '/delivery.config.json', '/tasks/example-task.json'];

const git = (cwd: string, args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const status = (cwd: string) => (git(cwd, ['status', '--porcelain']).stdout ?? '').trim();

/** A temporary arena removed when the test finishes. */
const arena = (t: any): string => {
  const dir = mkdtempSync(join(tmpdir(), 'junior-exclude-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A committed repository at <root>/main. */
const repoIn = (root: string): string => {
  const dir = join(root, 'main');
  mkdirSync(dir);
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 't@example.com']);
  git(dir, ['config', 'user.name', 'tester']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(dir, 'base.txt'), 'base\n');
  git(dir, ['add', 'base.txt']);
  git(dir, ['commit', '-qm', 'base']);
  return dir;
};

/** A detached linked worktree of `repo` at <root>/<name>. */
const worktreeIn = (repo: string, root: string, name: string): string => {
  const path = join(root, name);
  const r = git(repo, ['worktree', 'add', '-q', '--detach', path, 'HEAD']);
  if (r.status !== 0) throw Error(r.stderr || `git worktree add exited ${r.status}`);
  return path;
};

/** Create the generated files that the requested patterns are meant to hide. */
const createGeneratedFiles = (cwd: string): void => {
  mkdirSync(join(cwd, '.delivery', 'run'), { recursive: true });
  writeFileSync(join(cwd, '.delivery', 'run', 'result.json'), '{}\n');
  writeFileSync(join(cwd, 'delivery.config.json'), '{}\n');
  mkdirSync(join(cwd, 'tasks'), { recursive: true });
  writeFileSync(join(cwd, 'tasks', 'example-task.json'), '{}\n');
};

const excludeFile = (repo: string): string => join(repo, '.git', 'info', 'exclude');
const occurrences = (text: string, line: string) => text.split('\n').filter((l) => l.trim() === line).length;

// --- main checkout -----------------------------------------------------------

test('ensureLocalExcludes keeps a main checkout clean when generated paths exist', (t) => {
  const repo = repoIn(arena(t));
  createGeneratedFiles(repo);
  ensureLocalExcludes(repo, GENERATED);
  assert.equal(status(repo), '');
});

// --- linked worktree ---------------------------------------------------------

test('ensureLocalExcludes keeps a linked worktree clean when generated paths exist', (t) => {
  const root = arena(t);
  const repo = repoIn(root);
  const wt = worktreeIn(repo, root, 'wt1');
  createGeneratedFiles(wt);
  ensureLocalExcludes(wt, GENERATED);
  assert.equal(status(wt), '');
});

// --- idempotence -------------------------------------------------------------

test('a repeated ensureLocalExcludes reports no newly added patterns', (t) => {
  const repo = repoIn(arena(t));
  createGeneratedFiles(repo);
  ensureLocalExcludes(repo, GENERATED);
  const second = ensureLocalExcludes(repo, GENERATED);
  assert.deepEqual(second.added, []);
});

test('a repeated ensureLocalExcludes stores one copy of each pattern', (t) => {
  const repo = repoIn(arena(t));
  ensureLocalExcludes(repo, ['/.delivery/']);
  ensureLocalExcludes(repo, ['/.delivery/']);
  assert.equal(occurrences(readFileSync(excludeFile(repo), 'utf8'), '/.delivery/'), 1);
});

// --- two linked worktrees ----------------------------------------------------

test('two linked worktrees share one exclude file', (t) => {
  const root = arena(t);
  const repo = repoIn(root);
  const first = ensureLocalExcludes(worktreeIn(repo, root, 'wt1'), GENERATED);
  const second = ensureLocalExcludes(worktreeIn(repo, root, 'wt2'), GENERATED);
  assert.equal(first.path, second.path);
});

test('two linked worktrees store one copy of each shared pattern', (t) => {
  const root = arena(t);
  const repo = repoIn(root);
  ensureLocalExcludes(worktreeIn(repo, root, 'wt1'), GENERATED);
  ensureLocalExcludes(worktreeIn(repo, root, 'wt2'), GENERATED);
  assert.equal(occurrences(readFileSync(excludeFile(repo), 'utf8'), '/.delivery/'), 1);
});

// --- preservation ------------------------------------------------------------

test('ensureLocalExcludes preserves pre-existing exclude content byte for byte', (t) => {
  const repo = repoIn(arena(t));
  const before = 'custom pattern\n# a comment\n';
  writeFileSync(excludeFile(repo), before);
  ensureLocalExcludes(repo, ['/.delivery/']);
  assert.equal(readFileSync(excludeFile(repo), 'utf8').slice(0, before.length), before);
});

// --- unapplied patterns ------------------------------------------------------

test('ensureLocalExcludes reports a pattern Git does not ignore as unapplied', (t) => {
  const repo = repoIn(arena(t));
  assert.deepEqual(ensureLocalExcludes(repo, ['!keep']).unapplied, ['!keep']);
});

test('ensureLocalExcludes omits an unapplied pattern from added', (t) => {
  const repo = repoIn(arena(t));
  assert.deepEqual(ensureLocalExcludes(repo, ['!keep']).added, []);
});

test('ensureLocalExcludes names an unapplied pattern in its error', (t) => {
  const repo = repoIn(arena(t));
  assert.match(ensureLocalExcludes(repo, ['!keep']).error ?? '', /!keep/);
});

// ---------------------------------------------------------------------------
// isolationSetup validation names the expected entry shapes before any paid
// call, so a malformed contract can be corrected without guessing.
// ---------------------------------------------------------------------------

test('a string links entry names the from and to fields', () => {
  assert.throws(() => validateIsolationSetup({ links: ['node_modules'] }), /from.*to/);
});

test('a non-string copy entry names the expected relative path string', () => {
  assert.throws(() => validateIsolationSetup({ copy: [{ path: 'deps' }] }), /copy entry.*string/);
});

test('a non-object commands entry names the command and args fields', () => {
  assert.throws(() => validateIsolationSetup({ commands: ['npm ci'] }), /command.*args/);
});

// ---------------------------------------------------------------------------
// Idempotent isolation setup provisioning (links and copies).
//
// The resume path reuses a prior worktree where isolationSetup already ran, so
// provisioning must treat an identical existing symlink as satisfied while
// still reporting a conflicting destination (different symlink, file, dir).
// Every fixture lives under os.tmpdir() and is removed by the arena helper.
// ---------------------------------------------------------------------------

// A fixed run clock: the setup deadline is 60 s after it, whenever the suite runs.
const SETUP_START = Date.parse('2026-01-01T00:00:00.000Z');
const SETUP_OPTS = { deadlineAt: SETUP_START + 60_000, checkTimeoutMs: 5_000, clock: createManualClock(SETUP_START) };

/** Source and worktree directories plus a node_modules link source. */
const setupFixture = (t: any) => {
  const root = arena(t);
  const source = join(root, 'source');
  const worktree = join(root, 'worktree');
  mkdirSync(join(source, 'node_modules'), { recursive: true });
  writeFileSync(join(source, 'node_modules', 'pkg.txt'), 'pkg\n');
  mkdirSync(worktree);
  return { root, source, worktree };
};

const NODE_MODULES_LINK = { links: [{ from: 'node_modules', to: 'node_modules' }] };

// --- links -------------------------------------------------------------------

test('provisioning a link twice into the same worktree succeeds the second time', (t) => {
  const { source, worktree } = setupFixture(t);
  provisionIsolationSetup(NODE_MODULES_LINK, source, worktree, '', SETUP_OPTS);
  const second = provisionIsolationSetup(NODE_MODULES_LINK, source, worktree, '', SETUP_OPTS);
  assert.equal(second.ok, true);
});

test('a repeated link provisioning logs that the link is already present', (t) => {
  const { root, source, worktree } = setupFixture(t);
  const artifacts = join(root, 'artifacts');
  mkdirSync(artifacts);
  provisionIsolationSetup(NODE_MODULES_LINK, source, worktree, artifacts, SETUP_OPTS);
  provisionIsolationSetup(NODE_MODULES_LINK, source, worktree, artifacts, SETUP_OPTS);
  assert.match(readFileSync(join(artifacts, 'isolation-setup.log'), 'utf8'), /link node_modules already present/);
});

test('a link destination symlink pointing at a different target fails', (t) => {
  const { source, worktree } = setupFixture(t);
  mkdirSync(join(source, 'other'));
  symlinkSync(join(source, 'other'), join(worktree, 'node_modules'), 'dir');
  const result = provisionIsolationSetup(NODE_MODULES_LINK, source, worktree, '', SETUP_OPTS);
  assert.equal(result.ok, false);
});

test('a conflicting link failure names the destination path', (t) => {
  const { source, worktree } = setupFixture(t);
  mkdirSync(join(source, 'other'));
  symlinkSync(join(source, 'other'), join(worktree, 'node_modules'), 'dir');
  const result = provisionIsolationSetup(NODE_MODULES_LINK, source, worktree, '', SETUP_OPTS);
  assert.match(result.error ?? '', /node_modules/);
});

test('a regular file at the link destination still fails', (t) => {
  const { source, worktree } = setupFixture(t);
  writeFileSync(join(worktree, 'node_modules'), 'occupied\n');
  const result = provisionIsolationSetup(NODE_MODULES_LINK, source, worktree, '', SETUP_OPTS);
  assert.equal(result.ok, false);
});

// --- copies ------------------------------------------------------------------

test('provisioning a copied symlink twice succeeds the second time', (t) => {
  const { source, worktree } = setupFixture(t);
  symlinkSync(join(source, 'node_modules'), join(source, 'deps'), 'dir');
  const setup = { copy: ['deps'] };
  provisionIsolationSetup(setup, source, worktree, '', SETUP_OPTS);
  const second = provisionIsolationSetup(setup, source, worktree, '', SETUP_OPTS);
  assert.equal(second.ok, true);
});

test('a copied symlink destination pointing elsewhere fails', (t) => {
  const { source, worktree } = setupFixture(t);
  mkdirSync(join(source, 'other'));
  symlinkSync(join(source, 'node_modules'), join(source, 'deps'), 'dir');
  symlinkSync(join(source, 'other'), join(worktree, 'deps'), 'dir');
  const result = provisionIsolationSetup({ copy: ['deps'] }, source, worktree, '', SETUP_OPTS);
  assert.equal(result.ok, false);
});

// ---------------------------------------------------------------------------
// Command placement for isolationSetup.commands.
//
// A policy-refused setup command must never reach spawnSync; the probe script
// writes a marker only when it actually runs. Without a policy the same setup
// command runs exactly as before.
// ---------------------------------------------------------------------------

const setupCommandFixture = (t: any) => {
  const { source, worktree } = setupFixture(t);
  const marker = join(worktree, 'setup-marker.txt');
  writeFileSync(
    join(worktree, 'setup.js'),
    "require('node:fs').writeFileSync(process.argv[2], 'ran')\n",
  );
  return { source, worktree, marker };
};

const refusedCommandPolicy = (worktree: string) => parseCommandPolicy({
  enforce: true,
  rules: [{
    match: [process.execPath, 'setup.js'],
    placement: 'remote',
    wrapper: '/nonexistent/remote-wrapper.sh',
  }],
}, worktree)!;

test('a commandPolicy-refused setup command is not spawned', (t) => {
  const { source, worktree, marker } = setupCommandFixture(t);
  provisionIsolationSetup(
    { commands: [{ command: process.execPath, args: ['setup.js', marker] }] },
    source,
    worktree,
    '',
    { ...SETUP_OPTS, commandPolicy: refusedCommandPolicy(worktree) },
  );
  assert.equal(existsSync(marker), false);
});

test('a commandPolicy-refused setup command fails with E_COMMAND_PLACEMENT', (t) => {
  const { source, worktree, marker } = setupCommandFixture(t);
  const result = provisionIsolationSetup(
    { commands: [{ command: process.execPath, args: ['setup.js', marker] }] },
    source,
    worktree,
    '',
    { ...SETUP_OPTS, commandPolicy: refusedCommandPolicy(worktree) },
  );
  assert.match(result.error ?? '', /E_COMMAND_PLACEMENT/);
});

test('a setup command without a commandPolicy still runs', (t) => {
  const { source, worktree, marker } = setupCommandFixture(t);
  provisionIsolationSetup(
    { commands: [{ command: process.execPath, args: ['setup.js', marker] }] },
    source,
    worktree,
    '',
    SETUP_OPTS,
  );
  assert.equal(existsSync(marker), true);
});

test('worktreeWriteRemediation explains a read-only .git and stays silent otherwise (#201)', async () => {
  const { worktreeWriteRemediation } = await import('./isolation.ts');
  const hint = worktreeWriteRemediation("fatal: could not create leading directories of '.git/worktrees/worktree': Read-only file system");
  assert.match(hint, /isolation "none"/);
  assert.match(hint, /\.git directory is not writable/);
  assert.equal(worktreeWriteRemediation('fatal: invalid reference: HEAD'), '');
});

// --- #265: the setup deadline and lock timestamps read the injected clock -----

test('a setup command is still attempted one millisecond before the deadline on the run clock', (t) => {
  const { source, worktree, marker } = setupCommandFixture(t);
  const clock = createManualClock(SETUP_START);
  clock.advance(59_999);
  const result = provisionIsolationSetup(
    { commands: [{ command: process.execPath, args: ['setup.js', marker] }] },
    source, worktree, '', { ...SETUP_OPTS, clock },
  );
  // With 1 ms left the command is spawned (and bounded by that 1 ms), not skipped.
  assert.doesNotMatch(result.error ?? '', /wall deadline exceeded/);
  assert.equal(result.steps.filter((s: any) => s.kind === 'command').length, 1);
});

test('a setup command runs when the run clock leaves its check timeout', (t) => {
  const { source, worktree, marker } = setupCommandFixture(t);
  const clock = createManualClock(SETUP_START);
  clock.advance(55_000);
  const result = provisionIsolationSetup(
    { commands: [{ command: process.execPath, args: ['setup.js', marker] }] },
    source, worktree, '', { ...SETUP_OPTS, clock },
  );
  assert.equal(result.ok, true);
  assert.equal(existsSync(marker), true);
});

test('a setup command is skipped once the run clock reaches the deadline', (t) => {
  const { source, worktree, marker } = setupCommandFixture(t);
  const clock = createManualClock(SETUP_START);
  clock.advance(60_000);
  const result = provisionIsolationSetup(
    { commands: [{ command: process.execPath, args: ['setup.js', marker] }] },
    source, worktree, '', { ...SETUP_OPTS, clock },
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /wall deadline exceeded before setup command/);
  assert.equal(existsSync(marker), false);
});

test('acquireLock records the injected clock time as startedAt', (t) => {
  const root = arena(t);
  const clock = createManualClock('2026-03-04T05:06:07.890Z');
  const lock = acquireLock(join(root, 'locks'), 'checkout:/x', { id: 'a' }, clock);
  t.after(() => lock.handle?.release());
  const payload = JSON.parse(readFileSync(lock.lockPath, 'utf8'));
  assert.equal(payload.startedAt, '2026-03-04T05:06:07.890Z');
  assert.equal(payload.id, 'a');
  assert.equal('clock' in payload, false);
});

// ---------------------------------------------------------------------------
// Per-owned-file run locks for isolation none (#306).
//
// These scenarios drive the public lock helpers and the run entry point. Each
// asserts one observable outcome: the lock keys a contract owns, a stale lock
// reclaimed on stderr, cross-kind exclusion, or the absence of a partial run
// directory after a refused start.
// ---------------------------------------------------------------------------


test('ownedFileLockKeys scopes one file lock per owned path in sorted order', () => {
  const keys = ownedFileLockKeys({ scope: { owned: ['src/z.ts', './src/a.ts'] } }, '/repo');
  assert.deepEqual(keys, ['file:/repo:src/a.ts', 'file:/repo:src/z.ts']);
});

test('ownedFileLockKeys keeps the checkout lock when the contract owns no files', () => {
  assert.deepEqual(ownedFileLockKeys({}, '/repo'), ['checkout:/repo']);
});

test('acquireLock reclaims a lock whose holder pid is not running', (t) => {
  const root = arena(t);
  const lockDir = join(root, 'locks');
  mkdirSync(lockDir, { recursive: true });
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid!;
  const key = 'file:/repo:src/a.ts';
  writeFileSync(lockPathFor(lockDir, key), JSON.stringify({ key, pid: deadPid, hostname: hostname() }));
  assert.ok(acquireLock(lockDir, key).handle);
});

test('acquireLock reports a reclaimed stale lock path and dead pid on stderr', (t) => {
  const root = arena(t);
  const lockDir = join(root, 'locks');
  mkdirSync(lockDir, { recursive: true });
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid!;
  const key = 'file:/repo:src/a.ts';
  const lockPath = lockPathFor(lockDir, key);
  writeFileSync(lockPath, JSON.stringify({ key, pid: deadPid, hostname: hostname() }));
  const writes: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: any) => { writes.push(String(chunk)); return true; }) as any;
  try {
    acquireLock(lockDir, key).handle?.release();
  } finally {
    process.stderr.write = original;
  }
  assert.match(writes.join(''), new RegExp(`reclaimed stale lock .*${deadPid} not running`));
});

test('a checkout lock blocks a file lock in the same checkout', (t) => {
  const root = arena(t);
  const lockDir = join(root, 'locks');
  const held = acquireLock(lockDir, 'checkout:/repo', { id: 'holder-run' });
  t.after(() => held.handle?.release());
  assert.match(otherKindLockConflict(lockDir, '/repo', 'file') ?? '', /holder-run/);
});

test('a file lock blocks a checkout lock in the same checkout', (t) => {
  const root = arena(t);
  const lockDir = join(root, 'locks');
  const held = acquireLock(lockDir, 'file:/repo:src/a.ts', { id: 'holder-run' });
  t.after(() => held.handle?.release());
  assert.match(otherKindLockConflict(lockDir, '/repo', 'checkout') ?? '', /src\/a\.ts/);
});

test('a run with disjoint owned files proceeds while another file lock is held', async (t) => {
  const root = arena(t);
  const held = acquireLock(join(root, '.delivery', 'locks'), `file:${root}:src/a.ts`, { id: 'holder-run' });
  t.after(() => held.handle?.release());
  const { run } = await import('./worker.ts');
  const r = await run({ id: 'disjoint', deliverable: 'lock', cwd: root, acceptance: ['ok'], externalContextConsent: true, scope: { owned: ['src/b.ts'] }, checks: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }] }, true);
  assert.equal(r.status, 'simulation_passed');
});

test('a run refused by an overlapping owned-file lock names the overlapping file', async (t) => {
  const root = arena(t);
  const held = acquireLock(join(root, '.delivery', 'locks'), `file:${root}:src/a.ts`, { id: 'holder-run' });
  t.after(() => held.handle?.release());
  const { run } = await import('./worker.ts');
  const r = await run({ id: 'locked', deliverable: 'lock', cwd: root, acceptance: ['ok'], scope: { owned: ['src/a.ts'] }, checks: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }] }, true);
  assert.match(r.workerError, /src\/a\.ts/);
});

test('a run refused by an overlapping owned-file lock leaves no partial run directory', async (t) => {
  const root = arena(t);
  const held = acquireLock(join(root, '.delivery', 'locks'), `file:${root}:src/a.ts`, { id: 'holder-run' });
  t.after(() => held.handle?.release());
  const { run } = await import('./worker.ts');
  await run({ id: 'locked', deliverable: 'lock', cwd: root, acceptance: ['ok'], scope: { owned: ['src/a.ts'] }, checks: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }] }, true);
  assert.equal(existsSync(join(root, '.delivery', 'locked')), false);
});
