// ---------------------------------------------------------------------------
// Behavioral tests for repository scope (git common directory resolution and
// repository-scoped model approvals). Each scenario builds its own temporary
// git repositories and asserts one public outcome. No network, no keys.
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitCommonDir, readRepoModelApprovals, repoApprovalStoreFiles, updateRepoModelApproval } from './repo-scope.ts';

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  return env;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=tester', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', env: gitEnv() });
  if (result.status !== 0) throw Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function tmp(prefix = 'junior-repo-scope-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function repo(): string {
  const dir = tmp();
  git(dir, ['init', '-q']);
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

function worktree(main: string): string {
  const path = join(tmp('junior-repo-wt-'), 'wt');
  git(main, ['worktree', 'add', '-q', '--detach', path]);
  return path;
}

function clone(main: string): string {
  const path = join(tmp('junior-repo-clone-'), 'clone');
  git(tmp(), ['clone', '-q', main, path]);
  return path;
}

function revParse(cwd: string): string {
  return realpathSync(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
}

// --- gitCommonDir matches git rev-parse ------------------------------------

test('gitCommonDir of a main checkout matches git rev-parse', () => {
  const main = repo();
  assert.equal(gitCommonDir(main), revParse(main));
});

test('gitCommonDir of a linked worktree matches git rev-parse', () => {
  const wt = worktree(repo());
  assert.equal(gitCommonDir(wt), revParse(wt));
});

test('gitCommonDir of a subdirectory matches git rev-parse', () => {
  const main = repo();
  const sub = join(main, 'src', 'deep');
  mkdirSync(sub, { recursive: true });
  assert.equal(gitCommonDir(sub), revParse(sub));
});

test('gitCommonDir of a submodule matches git rev-parse', () => {
  const inner = repo();
  const outer = repo();
  git(outer, ['submodule', 'add', '-q', inner, 'mod']);
  assert.equal(gitCommonDir(join(outer, 'mod')), revParse(join(outer, 'mod')));
});

test('a submodule is its own repository, not its superproject', () => {
  const outer = repo();
  git(outer, ['submodule', 'add', '-q', repo(), 'mod']);
  assert.notEqual(gitCommonDir(join(outer, 'mod')), gitCommonDir(outer));
});

test('gitCommonDir outside a repository is null', () => {
  assert.equal(gitCommonDir(tmp()), null);
});

test('a linked worktree shares the main checkout common dir', () => {
  const main = repo();
  assert.equal(gitCommonDir(worktree(main)), gitCommonDir(main));
});

test('a separate clone of the same repository has a different common dir', () => {
  const main = repo();
  assert.notEqual(gitCommonDir(clone(main)), gitCommonDir(main));
});

test('gitCommonDir ignores GIT_DIR in the environment', () => {
  const main = repo();
  const other = repo();
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = join(other, '.git');
  try {
    assert.equal(gitCommonDir(main), revParse(main));
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved;
  }
});

test('a malformed .git file resolves to null instead of the parent repository', () => {
  const main = repo();
  const nested = join(main, 'nested');
  mkdirSync(nested);
  writeFileSync(join(nested, '.git'), 'not a gitdir pointer\n');
  assert.equal(gitCommonDir(nested), null);
});

test('repository approval stores are under the common dir junior directory', () => {
  const main = repo();
  assert.deepEqual(repoApprovalStoreFiles(worktree(main)), [
    join(revParse(main), 'junior', 'external-context-consent.json'),
    join(revParse(main), 'junior', 'model-approvals.json'),
  ]);
});

test('there are no repository approval stores outside a repository', () => {
  assert.deepEqual(repoApprovalStoreFiles(tmp()), []);
});

// --- repository-scoped model approvals -------------------------------------

test('a repository model approval is visible from a linked worktree', () => {
  const main = repo();
  updateRepoModelApproval(main, 'long-horizon', 'approve');
  assert.deepEqual(readRepoModelApprovals(worktree(main)).approved, ['long-horizon']);
});

test('a repository model approval is not visible from a separate clone', () => {
  const main = repo();
  updateRepoModelApproval(main, 'long-horizon', 'approve');
  assert.deepEqual(readRepoModelApprovals(clone(main)).approved, []);
});

test('a copied .git directory does not carry repository model approvals', () => {
  const main = repo();
  updateRepoModelApproval(main, 'long-horizon', 'approve');
  const copy = join(tmp(), 'copy');
  cpSync(main, copy, { recursive: true });
  assert.deepEqual(readRepoModelApprovals(copy).approved, []);
});

test('a copied .git directory reports the foreign model approval as invalid', () => {
  const main = repo();
  updateRepoModelApproval(main, 'long-horizon', 'approve');
  const copy = join(tmp(), 'copy');
  cpSync(main, copy, { recursive: true });
  assert.deepEqual(readRepoModelApprovals(copy).invalid, ['long-horizon']);
});

test('revoking a repository model approval removes it for every worktree', () => {
  const main = repo();
  updateRepoModelApproval(main, 'long-horizon', 'approve');
  updateRepoModelApproval(worktree(main), 'long-horizon', 'revoke');
  assert.deepEqual(readRepoModelApprovals(main).approved, []);
});

test('approving an already approved repository key reports no change', () => {
  const main = repo();
  updateRepoModelApproval(main, 'long-horizon', 'approve');
  assert.equal(updateRepoModelApproval(main, 'long-horizon', 'approve').changed, false);
});

test('a repository model approval outside a repository is refused', () => {
  assert.throws(() => updateRepoModelApproval(tmp(), 'long-horizon', 'approve'), /repo scope needs a git repository/);
});
