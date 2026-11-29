// ---------------------------------------------------------------------------
// Repository scope for human approvals.
//
// A project-scoped approval lives in one checkout. A repository-scoped one
// lives in the repository's git common directory (`<common>/junior/`), which
// every linked worktree of that repository shares, so one human grant covers
// the main checkout and all of its worktrees. Git never commits, pushes or
// clones unknown directories under `.git`, so a fresh clone or fork has its
// own common directory and an empty store: it inherits nothing.
//
// The common directory is resolved from the filesystem only. It never spawns
// git and deliberately ignores GIT_DIR, GIT_COMMON_DIR and GIT_WORK_TREE, so an
// agent cannot point the lookup at another store through the environment.
// Unusual layouts (a GIT_DIR-only setup with no `.git` entry, a
// --separate-git-dir checkout without core.worktree, a symlinked `.git`)
// resolve to null and fall back to project scope.
//
// Records bind to the realpath of the common directory through a sha256
// token that is checked on every read. A copied `.git` (`cp -r`) or a moved
// repository therefore fails closed and needs a fresh grant.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  existsSync as nodeExistsSync,
  mkdirSync,
  readFileSync as nodeReadFileSync,
  realpathSync as nodeRealpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { systemClock, type Clock } from './clock.ts';

/** Filesystem seam. `isDirectory` and `realpathSync` are optional so a
 * minimal in-memory fs (such as roster's RosterFs) can be passed: without
 * `isDirectory`, a `.git` entry whose read throws is treated as a directory;
 * without `realpathSync`, paths are only resolved. */
export interface RepoScopeFs {
  existsSync(p: string): boolean;
  readFileSync(p: string, e: 'utf8'): string;
  isDirectory?(p: string): boolean;
  realpathSync?(p: string): string;
}

const NODE_FS: RepoScopeFs = {
  existsSync: (p) => nodeExistsSync(p),
  readFileSync: (p, e) => nodeReadFileSync(p, e),
  isDirectory: (p) => { try { return statSync(p).isDirectory(); } catch { return false; } },
  realpathSync: (p) => nodeRealpathSync(p),
};

function isDirectory(fs: RepoScopeFs, path: string): boolean {
  if (fs.isDirectory) return fs.isDirectory(path);
  try { fs.readFileSync(path, 'utf8'); return false; } catch { return true; }
}

function realpath(fs: RepoScopeFs, path: string): string {
  if (!fs.realpathSync) return resolve(path);
  try { return fs.realpathSync(path); } catch { return resolve(path); }
}

/**
 * The git common directory for `cwd`, or null outside a repository.
 *
 * Walks up from `cwd` to the first `.git` entry:
 * - a directory is itself the common directory (a main checkout);
 * - a `gitdir: X` file points at G = resolve(dir, X); the common directory is
 *   `resolve(G, <G/commondir>)` for a linked worktree, otherwise G (a
 *   submodule, which is its own repository).
 * A malformed `.git` entry yields null rather than continuing upward, so a
 * broken nested checkout never borrows its parent repository's approvals.
 * A `.git` file is trusted only when git's own back-pointers agree with it: a
 * linked worktree's admin dir must sit under `<common>/worktrees/` and name
 * this `.git` file, and a submodule's `core.worktree` must name this checkout.
 * A symlinked `.git` entry yields null.
 */
export function gitCommonDir(cwd: string, fs: RepoScopeFs = NODE_FS): string | null {
  let dir = realpath(fs, resolve(cwd));
  for (;;) {
    const entry = join(dir, '.git');
    if (fs.existsSync(entry)) return commonDirFor(dir, entry, fs);
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function commonDirFor(dir: string, entry: string, fs: RepoScopeFs): string | null {
  // A symlinked `.git` (directory or file) could borrow another repository's
  // common dir; git never creates one, so it resolves to no repository.
  if (realpath(fs, entry) !== entry) return null;
  // An empty or partial .git directory is not a repository. In particular,
  // never create human approval stores beneath a stray ancestor directory.
  if (isDirectory(fs, entry)) return fs.existsSync(join(entry, 'HEAD'))
    && fs.existsSync(join(entry, 'objects')) && isDirectory(fs, join(entry, 'objects')) ? entry : null;
  let text: string;
  try { text = fs.readFileSync(entry, 'utf8'); } catch { return null; }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!match) return null;
  const gitdir = realpath(fs, resolve(dir, match[1]));
  if (!fs.existsSync(gitdir) || !isDirectory(fs, gitdir)) return null;
  const commondirFile = join(gitdir, 'commondir');
  if (fs.existsSync(commondirFile)) {
    // A linked worktree: its admin dir must be <common>/worktrees/<name> and
    // its `gitdir` back-pointer must name this very `.git` file, so a planted
    // or rewritten `.git` file cannot claim another repository's worktree.
    let pointer: string;
    try { pointer = fs.readFileSync(commondirFile, 'utf8').trim(); } catch { return null; }
    if (!pointer) return null;
    const common = realpath(fs, resolve(gitdir, pointer));
    if (!fs.existsSync(common) || !isDirectory(fs, common)) return null;
    if (dirname(gitdir) !== join(common, 'worktrees')) return null;
    if (backPointer(join(gitdir, 'gitdir'), gitdir, fs) !== entry) return null;
    return common;
  }
  // A submodule (or another separate git dir) is its own repository. Accept it
  // only when its config's core.worktree names this checkout; a pointer at
  // another repository's main `.git` (which has no core.worktree) is refused.
  if (coreWorktree(gitdir, fs) !== dir) return null;
  return gitdir;
}

/** The path a worktree admin dir's `gitdir` file names, resolved and
 * realpathed, or null when it is missing or empty. */
function backPointer(file: string, gitdir: string, fs: RepoScopeFs): string | null {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8').trim(); } catch { return null; }
  return text ? realpath(fs, resolve(gitdir, text)) : null;
}

/** The realpathed `core.worktree` of a git dir's config, or null. */
function coreWorktree(gitdir: string, fs: RepoScopeFs): string | null {
  let text: string;
  try { text = fs.readFileSync(join(gitdir, 'config'), 'utf8'); } catch { return null; }
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header) { section = header[1].trim().toLowerCase(); continue; }
    const value = /^\s*worktree\s*=\s*(.+?)\s*$/i.exec(line);
    if (section === 'core' && value) return realpath(fs, resolve(gitdir, value[1].replace(/^"(.*)"$/, '$1')));
  }
  return null;
}

/** The repository-scoped approval directory under a git common directory. */
export function repoStoreDir(common: string): string {
  return join(common, 'junior');
}

/** The repository-scoped store directory for `cwd`, or null outside git. */
export function repoStoreDirFor(cwd: string, fs: RepoScopeFs = NODE_FS): string | null {
  const common = gitCommonDir(cwd, fs);
  return common ? repoStoreDir(common) : null;
}

export const REPO_CONSENT_FILE = 'external-context-consent.json';
export const REPO_MODEL_APPROVALS_FILE = 'model-approvals.json';

/** Absolute paths of both repository approval stores for `cwd`, or [] outside git. */
export function repoApprovalStoreFiles(cwd: string, fs: RepoScopeFs = NODE_FS): string[] {
  const store = repoStoreDirFor(cwd, fs);
  return store ? [join(store, REPO_CONSENT_FILE), join(store, REPO_MODEL_APPROVALS_FILE)] : [];
}

/** Token binding a repository consent record to its common dir and provider.
 * The `repo` prefix keeps it distinct from a project token for the same path. */
export function repoConsentToken(common: string, provider: string): string {
  const digest = createHash('sha256').update(`repo\u0000${common}\u0000${provider}`).digest('hex');
  return `xctx_${digest.slice(0, 32)}`;
}

/** Token binding a repository model approval to its common dir and key. */
export function repoModelApprovalToken(common: string, key: string): string {
  return createHash('sha256').update(`model\u0000${common}\u0000${key}`).digest('hex');
}

// ---------------------------------------------------------------------------
// Repository-scoped model approvals: <common>/junior/model-approvals.json
// ---------------------------------------------------------------------------

export const REPO_MODEL_APPROVALS_VERSION = 1;

export type RepoModelApproval = { key: string; recordedAt: string; token: string };

export type RepoModelApprovals = {
  /** The git common directory, or null outside a repository. */
  repository: string | null;
  /** The store file, or null outside a repository. */
  path: string | null;
  /** Keys whose token matches this repository, in recorded order. */
  approved: string[];
  /** Keys present in the file whose token does not match (copied or moved). */
  invalid: string[];
};

/** Read the repository's approved model keys. A record whose token was issued
 * for another common directory is reported in `invalid` and never approves. */
export function readRepoModelApprovals(cwd: string, fs: RepoScopeFs = NODE_FS): RepoModelApprovals {
  const common = gitCommonDir(cwd, fs);
  if (!common) return { repository: null, path: null, approved: [], invalid: [] };
  const path = join(repoStoreDir(common), REPO_MODEL_APPROVALS_FILE);
  const approved: string[] = [];
  const invalid: string[] = [];
  for (const record of readRawModelApprovals(path, fs)) {
    if (record.token === repoModelApprovalToken(common, record.key)) {
      if (!approved.includes(record.key)) approved.push(record.key);
    } else if (!invalid.includes(record.key)) {
      invalid.push(record.key);
    }
  }
  return { repository: common, path, approved, invalid };
}

function readRawModelApprovals(path: string, fs: RepoScopeFs): RepoModelApproval[] {
  let parsed: any;
  try {
    if (!fs.existsSync(path)) return [];
    parsed = JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch {
    return [];
  }
  const list = parsed && typeof parsed === 'object' && Array.isArray(parsed.approved) ? parsed.approved : [];
  const out: RepoModelApproval[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const key = typeof entry.key === 'string' ? entry.key.trim() : '';
    if (!key || typeof entry.token !== 'string') continue;
    out.push({ key, token: entry.token, recordedAt: typeof entry.recordedAt === 'string' ? entry.recordedAt : '' });
  }
  return out;
}

/** Add (`approve`) or remove (`revoke`) one repository-scoped model key.
 * Throws outside a repository. `changed` is false when nothing moved. Invalid
 * (foreign-token) records for the key are dropped on either action. */
export function updateRepoModelApproval(
  cwd: string,
  key: string,
  action: 'approve' | 'revoke',
  clock: Clock = systemClock,
): { repository: string; path: string; approved: string[]; changed: boolean } {
  const common = gitCommonDir(cwd);
  if (!common) throw Error('repo scope needs a git repository');
  const path = join(repoStoreDir(common), REPO_MODEL_APPROVALS_FILE);
  const records = readRawModelApprovals(path, NODE_FS);
  const before = JSON.stringify(records);
  const kept = records.filter((record) => record.key !== key);
  const existing = records.find((record) => record.key === key && record.token === repoModelApprovalToken(common, key));
  const next = action === 'approve'
    ? (existing
      ? records.filter((record) => record.key !== key || record === existing)
      : [...kept, { key, recordedAt: clock.iso(), token: repoModelApprovalToken(common, key) }])
    : kept;
  const changed = JSON.stringify(next) !== before;
  if (changed) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ version: REPO_MODEL_APPROVALS_VERSION, approved: next }, null, 2)}\n`);
  }
  const approved = next.filter((record) => record.token === repoModelApprovalToken(common, record.key)).map((record) => record.key);
  return { repository: common, path, approved, changed };
}
