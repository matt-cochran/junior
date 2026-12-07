// ---------------------------------------------------------------------------
// Pi bash guard (junior issue #42).
//
// A bash command that reads stdin can block a live Pi run until Junior's
// per-tool watchdog kills the whole process group. This extension rewrites the
// model's bash input before execution so the command reads stdin from
// /dev/null and carries a timeout that fires before Junior's backstop.
//
// The input rewrite is exported as a pure function so it can be unit tested
// without loading Pi. Pi loads the default export via `pi -e <path>`.
// ---------------------------------------------------------------------------

import { resolve, relative, isAbsolute, delimiter, dirname, join, basename, sep } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { COMMAND_PLACEMENT_ERROR, decideCommand, parseCommandPolicy, tokenizeCommand } from './command-policy.ts';
import { POLICY_GUARD_ERROR, guardCommand, guardRawCommand } from './command-guards.ts';
import { gitCommonDir, repoStoreDir } from './repo-scope.ts';
import type { PolicyEvent } from './policy-events.ts';

/** Everything `guardBashInput` may read from the environment. */
export type GuardEnv = Record<string, string | undefined>;

/** True when `target` resolves to `root` itself or a descendant of it. */
function within(root:string, target:string):boolean {
 const rel=relative(resolve(root), resolve(target));
 return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** The configured absolute write directories, in order. An absent or blank
 * value means no write restriction. */
function writeRoots(env:GuardEnv|undefined):string[] {
 const raw=env?.JUNIOR_PI_WRITE_ROOTS;
 if (typeof raw !== 'string' || !raw.trim()) return [];
 return raw.split(delimiter).map((p)=>p.trim()).filter(Boolean);
}

export const CROSSMATRIX_STORE_REASON='Junior: the .crossmatrix/ store is read only through `junior matrix context|files|features|stale` (or the crossmatrix MCP); do not read its files.';

export const APPROVAL_STORE_REASON='Junior: the approval stores (.junior/budget-approvals.json, .delivery/external-context-consent.json, and the repository stores <git common dir>/junior/external-context-consent.json and model-approvals.json) are written only by `junior auth budget approve`, `junior auth consent grant [--scope repo]` and `junior model approve --scope repo` run by a human on a terminal.';

/** Human approval records, relative to the execution checkout or source root. */
const APPROVAL_STORE_FILES=['.junior/budget-approvals.json','.delivery/external-context-consent.json'];

/** The repository approval store directories (`<git common dir>/junior`) of
 * every root. A linked worktree's common dir is outside the checkout, so the
 * relative store list alone would not cover it. */
function repoStoreDirs(roots:string[]):string[] {
 const out:string[]=[];
 for (const root of roots) {
  const common=gitCommonDir(root);
  if (common) { const dir=repoStoreDir(common); if (!out.includes(dir)) out.push(dir); }
 }
 return out;
}

/** Read-type tools that may name a file or directory directly. */
const PATH_READ_TOOLS=new Set(['read','grep','find','ls']);

/** True when `target` resolves inside a `.crossmatrix` store under an allowed
 * root (the execution checkout or, when configured, the source root). */
function insideStore(target:string, roots:string[]):boolean {
 for (const root of roots) if (within(resolve(root,'.crossmatrix'), target)) return true;
 return false;
}

/** True when a bash command text mentions the `.crossmatrix` store as a path. */
function mentionsStore(command:string):boolean {
 return /(?:^|[\\/\s'"`=])\.crossmatrix(?:[\\/]|(?=$|[\s'";&|)]))/.test(command);
}

/** `target` with symlinks resolved: the realpath of its nearest existing
 * ancestor joined with the not-yet-existing remainder. A symlinked checkout
 * or a symlinked route into the main checkout therefore cannot slip a write
 * past a path comparison. */
function realTarget(target:string):string {
 let head=resolve(target);
 const tail:string[]=[];
 for (;;) {
  try { if (existsSync(head)) return join(realpathSync(head), ...tail); } catch { /* fall through */ }
  const parent=dirname(head);
  if (parent === head) return resolve(target);
  tail.unshift(basename(head));
  head=parent;
 }
}

export const GIT_METADATA_REASON='Junior: workers do not write git metadata (.git files or directories) with write or edit; use git commands for repository changes.';

/** True when a resolved path names a `.git` entry or a path inside one. */
function insideGitMetadata(target:string):boolean {
 return target.split(sep).includes('.git');
}

/** True when `target` resolves to one of the human approval store files under
 * an allowed root, or anywhere inside a repository approval store directory.
 * Only the exact project file is guarded, not a similarly named file in
 * another directory. */
function insideApprovalStore(target:string, roots:string[], repoDirs:string[]):boolean {
 const candidates=[resolve(target), realTarget(target)];
 for (const resolved of candidates) {
  for (const root of roots) for (const file of APPROVAL_STORE_FILES) {
   if (resolve(root,file)===resolved || realTarget(resolve(root,file))===resolved) return true;
  }
  for (const dir of repoDirs) if (within(dir, resolved)) return true;
 }
 return false;
}

/** True when a bash command text names an approval store file as a path
 * token: the name is not part of a longer file name, so a redirect such as
 * `>budget-approvals.json` is caught and `budget-approvals.json.md` is not. */
function mentionsApprovalStore(command:string):boolean {
 return /(?<![\w.-])(?:budget-approvals|external-context-consent|model-approvals)\.json(?![\w.-])/.test(command);
}

/** True when a bash command names a repository approval store directory: its
 * absolute path, or a `.git/junior` path token (so `cd .git/junior && mv x y`
 * is caught even without naming a store file). */
function mentionsRepoStore(command:string, repoDirs:string[]):boolean {
 if (/(?:^|[\\/\s'"`=])\.git[\\/]+junior(?=$|[\\/\s'"`;&|)])/.test(command)) return true;
 for (const dir of repoDirs) {
  for (let at=command.indexOf(dir); at !== -1; at=command.indexOf(dir, at+dir.length)) {
   const next=command.charAt(at+dir.length);
   if (next === '' || !/[\w.-]/.test(next)) return true;
  }
 }
 return false;
}

/** A command that is itself the sanctioned store interface, not a file read.
 * `guardBashInput` may already have prefixed the stdin redirect. */
function isStoreCli(command:string):boolean {
 const trimmed=command.trim().replace(/^exec\s*<\/dev\/null\s*\n/,'').trim();
 // One sanctioned invocation only: chaining, pipes or substitution could read the store.
 if (/[;&|`\n]|\$\(/.test(trimmed)) return false;
 return /^(?:junior\s+matrix\b|crossmatrix-mcp\b)/.test(trimmed);
}

function inputPath(input:any):string|undefined {
 const path=input && typeof input === 'object' ? input.path : undefined;
 return typeof path === 'string' && path.trim() ? path : undefined;
}

function guardReadPath(input:any, cwd:string, storeRoots:string[]):{block:true; reason:string}|null {
 const path=inputPath(input);
 if (path && insideStore(resolve(cwd,path),storeRoots)) return { block:true, reason:CROSSMATRIX_STORE_REASON };
 return null;
}

function guardWritePath(input:any, env:GuardEnv, cwd:string, storeRoots:string[]):{block:true; reason:string}|null {
 const path=inputPath(input);
 if (!path) return null;
 const resolved=resolve(cwd,path);
 if (insideStore(resolved,storeRoots)) return { block:true, reason:CROSSMATRIX_STORE_REASON };
 if (insideApprovalStore(resolved,storeRoots,repoStoreDirs(storeRoots))) return { block:true, reason:APPROVAL_STORE_REASON };
 if (insideGitMetadata(resolved) || insideGitMetadata(realTarget(resolved))) return { block:true, reason:GIT_METADATA_REASON };
 const roots=writeRoots(env);
 if (!roots.length) return null;
 if (!roots.some((root)=>within(root, resolved))) {
  return { block:true, reason:`Junior isolation: writes are limited to the execution checkout (${roots[0]}); use a relative path.` };
 }
 return null;
}

/** A bash command naming the source checkout outside `.delivery` is refused. */
function guardSourceCheckout(command:string, source:string):{block:true; reason:string}|null {
 const root=resolve(source);
 const reason='Junior isolation: the source checkout is off limits; run commands inside the execution checkout.';
 for (let at=command.indexOf(root); at !== -1; at=command.indexOf(root, at+root.length)) {
  const next=command.charAt(at+root.length);
  // The bare root (`cd /src`, `"/src"`) is the source checkout itself.
  if (next !== '/') { if (next === '' || !/[\w.-]/.test(next)) return { block:true, reason }; continue; }
  const segment=command.slice(at+root.length+1).split(/[\/\s'"]/)[0];
  if (segment !== '.delivery') return { block:true, reason };
 }
 return null;
}

function guardBashPath(input:any, env:GuardEnv, cwd:string, storeRoots:string[]):{block:true; reason:string}|null {
 const command=input && typeof input === 'object' ? input.command : undefined;
 if (typeof command !== 'string') return null;
 if (!isStoreCli(command) && mentionsStore(command)) return { block:true, reason:CROSSMATRIX_STORE_REASON };
 if (mentionsApprovalStore(command)) return { block:true, reason:APPROVAL_STORE_REASON };
 if (mentionsRepoStore(command, repoStoreDirs(storeRoots))) return { block:true, reason:APPROVAL_STORE_REASON };
 const source=env?.JUNIOR_PI_SOURCE_ROOT;
 if (typeof source !== 'string' || !source.trim()) return null;
 return guardSourceCheckout(command, source);
}

/** Enforce worktree isolation at the tool boundary. Returns a blocking
 * instruction for a write/edit outside the configured write roots, for a bash
 * command that reaches into the source checkout outside `.delivery`, for a
 * tool call that touches the read-only .crossmatrix/ store, or for a write,
 * edit or bash command that touches a human approval store. Everything else
 * (including any tool when its guard variable is unset) is allowed via null. */
export function guardPathAccess(toolName:string, input:any, env:GuardEnv, cwd:string):{block:true; reason:string}|null {
 const storeRoots=[cwd, ...(typeof env?.JUNIOR_PI_SOURCE_ROOT==='string' && env.JUNIOR_PI_SOURCE_ROOT.trim() ? [env.JUNIOR_PI_SOURCE_ROOT] : [])];
 if (PATH_READ_TOOLS.has(toolName)) return guardReadPath(input, cwd, storeRoots);
 if (toolName === 'write' || toolName === 'edit') return guardWritePath(input, env, cwd, storeRoots);
 if (toolName === 'bash') return guardBashPath(input, env, cwd, storeRoots);
 return null;
}

/** Parse `JUNIOR_PI_BASH_TIMEOUT_S` as a positive whole number of seconds.
 * Anything else (absent, blank, zero, negative, fractional, non-numeric)
 * yields null so a bad value never overrides the model's own timeout. */
export function parseBashTimeoutSeconds(env: GuardEnv | undefined): number | null {
 const raw = env?.JUNIOR_PI_BASH_TIMEOUT_S;
 if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
 const seconds = Number(raw);
 return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

/** Parse the already-validated contract policy carried in the environment.
 * The worker merges any manifest rules before setting the value, so the guard
 * never reads a manifest. An absent value means no policy; a value that is set
 * but cannot be parsed fails closed, so every command is refused. */
function commandPolicy(env:GuardEnv|undefined):ReturnType<typeof parseCommandPolicy> | 'invalid' {
 const raw=env?.JUNIOR_COMMAND_POLICY;
 if (typeof raw!=='string' || !raw.trim()) return null;
 try { return parseCommandPolicy(raw, process.cwd()); } catch { return 'invalid'; }
}

/** A shell command that prints the typed refusal and never runs the model's
 * original command. The JSON is single-quoted for `printf`, so any quote in
 * the payload is escaped as the usual shell `'\''` sequence. */
function commandPlacementRefusal(command:string, decision:ReturnType<typeof decideCommand>):string {
 const payload:Record<string, unknown>={
  error:COMMAND_PLACEMENT_ERROR,
  argv:command,
  ...(decision.rule ? { rule:decision.rule } : {}),
  ...(decision.wrapper ? { wrapper:decision.wrapper } : {}),
 };
 const quoted=JSON.stringify(payload).replace(/'/g, `'\\''`);
 return `printf '%s\\n' '${quoted}' >&2; exit 126`;
}

/** A stateless default-guard refusal: it prints the typed event and never runs
 * the model's original command. */
function commandGuardRefusal(command:string, event:PolicyEvent):string {
 const payload:Record<string, unknown>={
  error:POLICY_GUARD_ERROR,
  argv:command,
  kind:event.kind,
  reason:event.reason,
 };
 const quoted=JSON.stringify(payload).replace(/'/g, `'\\''`);
 return `printf '%s\\n' '${quoted}' >&2; exit 126`;
}

/** Rewrite a bash tool input in place: a command refused by the contract
 * command policy is replaced by a typed E_COMMAND_PLACEMENT refusal that exits
 * non-zero. Otherwise stdin comes from /dev/null, and when
 * `JUNIOR_PI_BASH_TIMEOUT_S` is a positive integer the timeout becomes the
 * smaller of the model's timeout and that bound. Non-bash input (no string
 * `command`) is returned untouched. */
export function guardBashInput<T>(input: T, env: GuardEnv | undefined = process.env): T {
 if (!input || typeof input !== 'object') return input;
 const target = input as Record<string, any>;
 if (typeof target.command !== 'string') return input;
 const policy=commandPolicy(env);
 if (policy === 'invalid') {
  target.command=commandPlacementRefusal(target.command, { decision:'refuse', placement:'unknown' } as ReturnType<typeof decideCommand>);
  return input;
 }
 // Hook bypass is stateless and always applies to the worker's bash; no-build
 // is not, because the worker's own bash is not contract evidence.
 const guards={ noBuild:'off' as const, hookBypass:policy?.guards?.hookBypass ?? 'refuse' as const };
 const tokenized=tokenizeCommand(target.command);
 if (tokenized.opaque) {
  const guard=guardRawCommand(target.command, { source:'worker_bash', lastBuild:'none', guards });
  if (guard?.action === 'refuse') {
   target.command=commandGuardRefusal(target.command, guard.event);
   return input;
  }
 } else {
  for (const segment of tokenized.segments) {
   const guard=guardCommand(segment, { source:'worker_bash', lastBuild:'none', guards });
   if (guard?.action === 'refuse') {
    target.command=commandGuardRefusal(target.command, guard.event);
    return input;
   }
  }
 }
 if (policy) {
  const decision=decideCommand(policy, target.command);
  if (decision.decision === 'refuse') {
   target.command=commandPlacementRefusal(target.command, decision);
   return input;
  }
 }
 target.command = `exec </dev/null\n${target.command}`;
 const bound = parseBashTimeoutSeconds(env);
 if (bound !== null) {
  const model = typeof target.timeout === 'number' && Number.isFinite(target.timeout) && target.timeout > 0 ? target.timeout : null;
  target.timeout = model !== null ? Math.min(model, bound) : bound;
 }
 return input;
}

/** Pin OpenRouter's upstream provider for a whole Junior deliverable. Pi sends
 * `x-session-id` with `sessionAffinityFormat: openrouter`, which keeps one
 * provider per Pi session; continuation segments, repairs and re-dispatches are
 * new sessions, so the stable `JUNIOR_PI_AFFINITY_KEY` restores affinity. */
export function applyAffinityHeader(headers:Record<string,string|null>, env:GuardEnv|undefined):void {
 const key=env?.JUNIOR_PI_AFFINITY_KEY;
 if (typeof key==='string' && key) headers['x-session-id']=key;
}

/** Merge `JUNIOR_PI_OPENROUTER_ROUTING` (a JSON object) into an object
 * payload's `provider` settings, preserving any existing provider entries. An
 * absent, blank, non-object or malformed value leaves the payload unchanged. */
export function applyProviderRouting(payload:any, env:GuardEnv|undefined):any {
 const raw=env?.JUNIOR_PI_OPENROUTER_ROUTING;
 if (typeof raw!=='string' || !raw.trim()) return payload;
 if (!payload || typeof payload!=='object' || Array.isArray(payload)) return payload;
 let routing:unknown;
 try { routing=JSON.parse(raw); } catch { return payload; }
 if (!routing || typeof routing!=='object' || Array.isArray(routing)) return payload;
 const target=payload as Record<string,any>;
 const provider=target.provider && typeof target.provider==='object' && !Array.isArray(target.provider) ? target.provider : {};
 return {...target, provider:{...provider, ...(routing as Record<string,any>)}};
}

/** Pi extension entry point: pin provider affinity and routing before the
 * request, rewrite every bash `tool_call` before execution, then block a call
 * that would escape the execution checkout. Pi blocks the call when the
 * handler returns `{block:true, reason}`. */
export default function (pi: any): void {
 pi.on('before_provider_headers', (event: any) => { if (event) applyAffinityHeader(event.headers, process.env); });
 pi.on('before_provider_request', (event: any) => event ? applyProviderRouting(event.payload, process.env) : event);
 pi.on('tool_call', (event: any) => {
  if (!event) return;
  if (event.toolName === 'bash') event.input = guardBashInput(event.input, process.env);
  return guardPathAccess(event.toolName, event.input, process.env, process.cwd()) ?? undefined;
 });
}
