import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { installCompanions, installCompanionSkills, installationDisabled, type CompanionInstallReport, type CompanionSkillReport } from './companions.ts';
import { matrixInit } from './matrix-init.ts';
import { ensureLocalExcludes } from './isolation.ts';
import { DEFAULT_MODEL, DEFAULT_PROVIDER, INSTALL_TIMEOUT_MS, PI_PACKAGE, SKILL_MANIFEST_FILENAME, TESTED_PI_VERSION, MATRIX_COMMIT, MATRIX_REMINDER, MATRIX_UPDATE_SKIP, asSpawn, compareSemver, exists, readText, type SetupDeps } from './setup-env.ts';
import { installSkill, type InitOptions as SkillInitOptions, type SkillResult, type SkillTargetSelection, type SkillScope } from './setup-skill.ts';
import { applyAgentInstructions, type ApplyAgentInstructionsResult, type AgentTarget } from './agent-instructions.ts';

/** `init` flags plus the R11 opt-out for the managed agent instruction block. */
export type InitOptions = SkillInitOptions & { agentInstructions?:boolean };
import { doctor, summarizeInstall } from './setup-doctor.ts';
import { installStoreDenyRules } from './harness.ts';
import { runSync } from './spawn-sync.ts';
import { LOCAL_CONFIG_FILE, PROJECT_CONFIG_FILE } from './project-config.ts';

export type MatrixOutcome = {
 /** True only when this run created `.crossmatrix/` through `crossmatrix-mcp init`. */
 created:boolean;
 /** True when a `.crossmatrix/` store was already present before this run. */
 existing?:boolean;
 /** Why creation was skipped: explicit opt-out, update rule, or a matrixInit failure. */
 skipped?:string;
};

export type PiInstallAction = 'installed'|'upgraded'|'current'|'newer'|'disabled'|'failed';
export type PiInstallOutcome = {
 /** The version found before this run, or null when Pi was absent/unknown. */
 from:string|null;
 /** The version in place after this run; on a failed attempt the old version remains. */
 to:string|null;
 action:PiInstallAction;
 error?:string;
};

export type InitResult = {
 storeLockdown?: { path: string; changed: boolean };
 command:'init'|'update';
 cwd:string;
 created:string[];
 preserved:string[];
 ready:boolean;
 pi:PiCheck;
 skill:SkillResult;
 /** Exact Junior-owned paths newly added to the repository-local exclude file. */
 excluded:string[];
 /** Outcome of the project Crossmatrix store step, independent of `ready`. */
 matrix:MatrixOutcome;
 /** `update` only: the project config's Pi pin before and after this run. */
 piPin?:{ from:string; to:string; action:'raised'|'current'|'newer'|'unreadable' };
 install?:{ requested:boolean; attempted:boolean; ok:boolean; command?:string[]; spec?:string; skipped?:string; error?:string; note?:string; pi:PiInstallOutcome };
 /** Distinguishes the Pi attempt from the prebuilt-tools attempt. */
 installSummary:InitInstallSummary;
 /** Managed `<junior>` blocks written by this run (ADR 0018 R11), or the opt-out. */
 agentInstructions:ApplyAgentInstructionsResult|{ skipped:true };
 instructions:string[];
};

/** Reuse the tested Pi version pinned in an existing project config, so
 * `init --install` can restore the exact version even when Pi is absent. */

function exampleTask(cwd:string, execPath:string):any {
 return {
  id:'example-task',
  deliverable:'Verify the delivery worker setup end to end',
  cwd,
  acceptance:['The delivery worker reports ready for review'],
  checks:[{command:execPath, args:['-e',"console.log('setup check passed')"]}],
 };
}

/** Exact repo-relative paths `init` newly created and therefore owns. A
 * pre-existing untracked config, task or skill is never hidden from the user.
 * `.delivery/` is always excluded because it is runtime-owned output. */
function generatedExcludePatterns(skill:SkillResult, created:string[]):string[] {
 const patterns=['/.delivery/'];
 if (created.includes(LOCAL_CONFIG_FILE)) patterns.push(`/${LOCAL_CONFIG_FILE}`);
 if (created.includes('tasks/example-task.json')) patterns.push('/tasks/example-task.json');
 if (skill.scope === 'project') {
  for (const action of skill.actions) {
   // Junior wrote (or already matches) these copies; outdated or customized ones are the user's.
   if (action.status === 'outdated' || action.status === 'customized') continue;
   const root=action.manager === 'codex' ? '.agents/skills' : '.claude/skills';
   patterns.push(`/${root}/junior/`, `/${root}/${SKILL_MANIFEST_FILENAME}`);
  }
 }
 return [...new Set(patterns)];
}

/** Create the project store through the matrix-init seam. The managed tools
 * manifest is derived from `toolsRoot`/`HOME` so an injected environment never
 * reaches the real user profile. */
function defaultMatrixInit(deps:SetupDeps, dir:string):{created:string[]} {
 const env=deps.env ?? process.env;
 const home=env.HOME || env.USERPROFILE || homedir();
 const statePath=join(deps.toolsRoot ?? join(home,'.junior','tools'),'installed.json');
 return matrixInit({ cwd:dir, env, exists:deps.exists, readFile:deps.readFile, statePath }, { dir });
}

/** Idempotent project setup. Creates project defaults and an example task only
 * when absent; existing files and all global auth/model configuration are
 * preserved. Installation happens only when `opts.install` is true. */
/** Raise an older `pi.testedVersion` in delivery.config.json to `tested`,
 * preserving every other field and the file's two-space formatting. */
/** True when the local overlay exists and pins `pi`. */
function localPinHolder(deps:SetupDeps, localPath:string):boolean {
 if (!exists(deps,localPath)) return false;
 try { return JSON.parse(readText(deps,localPath))?.pi !== undefined; } catch { return false; }
}

function refreshProjectPiPin(deps:SetupDeps, path:string, tested:string, write:(p:string,d:string)=>void):NonNullable<InitResult['piPin']>|undefined {
 let config:any;
 try { config=JSON.parse(readText(deps,path)); } catch { return { from:'', to:'', action:'unreadable' }; }
 const pinned=config?.pi?.testedVersion;
 if (typeof pinned !== 'string' || !/^\d+\.\d+\.\d+/.test(pinned)) return undefined;
 const order=compareSemver(pinned,tested);
 if (order === 0) return { from:pinned, to:pinned, action:'current' };
 if (order > 0) return { from:pinned, to:pinned, action:'newer' };
 config.pi={ ...config.pi, testedVersion:tested };
 write(path, JSON.stringify(config,null,2)+'\n');
 return { from:pinned, to:tested, action:'raised' };
}

type TestedPi={ name:string; version:string };

function seedProjectFiles(deps:SetupDeps, opts:InitOptions, cwd:string, write:(p:string,d:string)=>void, mkdir:(p:string)=>void, tested:TestedPi):{ created:string[]; preserved:string[]; piPin:InitResult['piPin'] } {
 const created:string[]=[];
 const preserved:string[]=[];
 const defaultsPath=join(cwd,PROJECT_CONFIG_FILE);
 const localPath=join(cwd,LOCAL_CONFIG_FILE);
 const projectExists=exists(deps,defaultsPath);
 const localExists=exists(deps,localPath);
 let piPin:InitResult['piPin'];
 // #311: a fresh init writes only the gitignored personal overlay, so the
 // checkout stays clean; delivery.config.json appears when team policy is
 // first written (for example by `junior adr init`) and is then committed.
 if (projectExists) preserved.push(PROJECT_CONFIG_FILE);
 if (localExists) preserved.push(LOCAL_CONFIG_FILE);
 if (!projectExists && !localExists) {
  const personal:any={ provider:DEFAULT_PROVIDER, model:DEFAULT_MODEL };
  if (tested) personal.pi={ name:tested.name, testedVersion:tested.version };
  write(localPath, JSON.stringify(personal,null,2)+'\n');
  created.push(LOCAL_CONFIG_FILE);
 }
 // `junior update` moves a consumer to the Pi this Junior is tested with: a
 // pin older than the built-in tested version (written by an older init) is
 // raised in whichever file holds it; a newer pin is a deliberate choice.
 if (opts.command === 'update' && (projectExists || localExists)) {
  const pinPath=localPinHolder(deps,localPath) || !projectExists ? localPath : defaultsPath;
  piPin=refreshProjectPiPin(deps, pinPath, tested.version, write);
 }

 const examplePath=join(cwd,'tasks','example-task.json');
 if (exists(deps,examplePath)) preserved.push('tasks/example-task.json');
 else {
  mkdir(join(cwd,'tasks'));
  write(examplePath, JSON.stringify(exampleTask(cwd, deps.execPath ?? process.execPath),null,2)+'\n');
  created.push('tasks/example-task.json');
 }
 return { created, preserved, piPin };
}

function installInitSkills(deps:SetupDeps, opts:InitOptions):{ skill:SkillResult; projectSkill:SkillResult } {
 // `update` also refreshes existing user-scope copies (doctor reports them),
 // but never creates a new user-level install. A plain `init` stays project-only.
 const isUpdate=opts.command === 'update' || opts.update === true;
 if (!isUpdate) {
  const skill=installSkill(deps, opts);
  return { skill, projectSkill:skill };
 }
 const primary=installSkill(deps,{ ...opts, recognizeUnrecorded:true, createMissing:opts.scope !== 'user' });
 if (opts.scope === 'user') return { skill:primary, projectSkill:primary };
 const user=installSkill(deps,{ ...opts, skillRoot:undefined, scope:'user', recognizeUnrecorded:true, createMissing:false });
 const actions=[...primary.actions, ...user.actions];
 return { skill:{ ...primary, actions, ok:actions.every((a)=>a.status !== 'outdated' && a.status !== 'customized') }, projectSkill:primary };
}

function existingPiInstall(deps:SetupDeps, readiness:ReturnType<typeof doctor>, tested:TestedPi):InitResult['install'] {
 const installed=readiness.pi.version;
 if (installationDisabled(deps.env)) {
  return { requested:true, attempted:false, ok:true, skipped:'JUNIOR_NO_INSTALL',
   pi:{ from:installed, to:installed, action:'disabled' } };
 }
 if (readiness.pi.found && installed) {
  const comparison=compareSemver(installed,tested.version);
  if (comparison === 0) {
   return { requested:true, attempted:false, ok:true,
    pi:{ from:installed, to:installed, action:'current' } };
  } else if (comparison > 0) {
   const note=`installed pi ${installed} is newer than the tested ${tested.version}; leaving it alone`;
   return { requested:true, attempted:false, ok:true, note,
    pi:{ from:installed, to:installed, action:'newer' } };
  }
 }
 return undefined;
}

function installPi(deps:SetupDeps, readiness:ReturnType<typeof doctor>, tested:TestedPi):NonNullable<InitResult['install']> {
 const existing=existingPiInstall(deps, readiness, tested);
 if (existing) return existing;
 const installed=readiness.pi.version;
 if (!tested) {
  const error=`Cannot determine the exact tested Pi version from a local package.json; install with \`npm install -g --ignore-scripts ${PI_PACKAGE}\` using the active Node/nvm.`;
  return { requested:true, attempted:false, ok:false, error,
   pi:{ from:installed, to:installed, action:'failed', error } };
 }
 const spec=`${tested.name}@${tested.version}`;
 const args=['install','-g','--ignore-scripts',spec];
 const r=(deps.exec ?? ((c:string,a:string[],o?:any)=>asSpawn(c,a,o)))('npm',args,{timeout:INSTALL_TIMEOUT_MS, env:deps.env ?? process.env});
 const ok=r.status===0;
 const error=ok ? undefined : (r.error || (r.stderr || `npm install exited ${r.status}`));
 return { requested:true, attempted:true, ok, command:['npm',...args], spec,
  ...(error ? { error } : {}),
  pi:{ from:installed, to:ok ? tested.version : installed,
   action:ok ? (installed ? 'upgraded' : 'installed') : 'failed', ...(error ? { error } : {}) } };
}

function applyInitAgentInstructions(deps:SetupDeps, opts:InitOptions, cwd:string, command:'init'|'update', excluded:string[], instructions:string[]):InitResult['agentInstructions'] {
 if (opts.agentInstructions === false) return { skipped:true };
 const agentInstructions=applyAgentInstructions(cwd,{ target:(opts.target ?? 'both') as AgentTarget, command, deps });
 for (const file of agentInstructions.files) {
  if (file.action === 'conflict') instructions.push(`${file.path}: ${file.reason} <junior> tags at lines ${(file.lines ?? []).join(', ')}; fix them by hand, then rerun junior update`);
 }
 // Like a generated delivery.config.json, an instruction file init creates is
 // excluded locally so a fresh project stays ready for a worktree handoff; a
 // file the user already had is theirs to commit.
 const createdFiles=agentInstructions.files.filter((file)=>file.action === 'created').map((file)=>file.path);
 if (createdFiles.length) {
  excluded.push(...ensureLocalExcludes(cwd, createdFiles.map((path)=>`/${path}`)).added);
  instructions.push(`Created ${createdFiles.join(' and ')} with the Junior <junior> block and excluded locally; to share it with your team, remove its line from .git/info/exclude and commit it.`);
 }
 const editedFiles=agentInstructions.files.filter((file)=>file.action === 'added' || file.action === 'updated').map((file)=>file.path);
 if (editedFiles.length) instructions.push(`Commit the <junior> block in ${editedFiles.join(' and ')}; worktree handoffs need a clean checkout.`);
 return agentInstructions;
}

function setupMatrixStore(deps:SetupDeps, opts:InitOptions, cwd:string, command:'init'|'update', lockStore:()=>void, instructions:string[]):MatrixOutcome {
 const storePath=join(cwd,'.crossmatrix');
 const hadStore=exists(deps, storePath);
 // `update` only creates committed project state when explicitly opted in;
 // `init --no-matrix` opts out. `init --update` is still an init.
 const shouldCreate=!hadStore && ((command === 'init' && opts.matrix !== false) || (command === 'update' && opts.matrix === true));
 let matrix:MatrixOutcome;
 if (shouldCreate) {
  try {
   const createdNow=(deps.matrixInit ?? ((dir:string)=>defaultMatrixInit(deps,dir)))(cwd).created ?? [];
   matrix={ created: createdNow.includes('.crossmatrix') };
   if (matrix.created) lockStore();
  } catch (e) {
   matrix={ created:false, skipped: e instanceof Error ? e.message : String(e) };
  }
 } else if (hadStore) {
  matrix={ created:false, existing:true };
 } else {
  matrix={ created:false, skipped: command === 'update' ? MATRIX_UPDATE_SKIP : 'matrix store creation disabled with --no-matrix' };
 }
 // Remind only when the store was just created or is still missing after init;
 // a plain update that follows the no-project-state rule stays quiet.
 if (matrix.created) {
  instructions.push(MATRIX_COMMIT);
 } else if (!exists(deps, storePath) && !(command === 'update' && opts.matrix !== true)) {
  instructions.push(MATRIX_REMINDER);
 }
 return matrix;
}

export function init(deps:SetupDeps = {}, opts:InitOptions = {}):InitResult {
 const cwd=deps.cwd ?? process.cwd();
 const write=(deps.writeFile ?? ((p:string,d:string)=>writeFileSync(p,d)));
 const mkdir=(deps.mkdir ?? ((p:string)=>mkdirSync(p,{recursive:true})));

 const tested={name:PI_PACKAGE,version:TESTED_PI_VERSION};
 const { created, preserved, piPin }=seedProjectFiles(deps, opts, cwd, write, mkdir, tested);
 const { skill, projectSkill }=installInitSkills(deps, opts);
 const excluded=ensureLocalExcludes(cwd, generatedExcludePatterns(projectSkill, created)).added;
 // Lock an existing .crossmatrix/ store to the CLI/MCP before doctor reads the
 // rules (#194); a store created below is locked right after creation.
 let storeLockdown:{path:string; changed:boolean}|undefined;
 const lockStore=()=>{ try { const r=installStoreDenyRules({ projectDir:cwd }); if (r.changed) storeLockdown=r; } catch { /* doctor reports it */ } };
 lockStore();
 let readiness=doctor(deps);
 let install:InitResult['install'];
 if (opts.install) install=installPi(deps, readiness, tested);
 if (install?.attempted && install.ok) readiness=doctor(deps);
 const skillAdvice=skill.actions.filter((a)=>a.status === 'outdated' || a.status === 'customized').map((a)=>a.message);
 const instructions=readiness.ok && skill.ok ? [] : [...(readiness.ok ? [] : readiness.remediation), ...skillAdvice];
 const command=opts.command ?? 'init';
 const agentInstructions=applyInitAgentInstructions(deps, opts, cwd, command, excluded, instructions);
 if (install?.note) instructions.push(install.note);
 const matrix=setupMatrixStore(deps, opts, cwd, command, lockStore, instructions);
 return { ...(storeLockdown ? { storeLockdown } : {}), command, cwd, created, preserved, ready:readiness.ok && skill.ok, pi:readiness.pi, ...(piPin ? { piPin } : {}), skill, excluded, matrix, install,
  installSummary:summarizeInstall(install,null), agentInstructions, instructions };
}


const SKILL_TARGETS:SkillTargetSelection[]=['codex','claude','both','none'];
function isSkillTarget(value:string|undefined):value is SkillTargetSelection {
 return !!value && (SKILL_TARGETS as string[]).includes(value);
}

const INIT_BOOLEAN_FLAGS=new Map<string,(opts:InitOptions)=>void>([
 ['--install',(o)=>{ o.install=true; }],
 ['--no-install',(o)=>{ o.install=false; }],
 ['--no-companions',(o)=>{ o.companions=false; }],
 ['--user',(o)=>{ o.scope='user'; }],
 ['--project',(o)=>{ o.scope='project'; }],
 ['--upgrade',(o)=>{ o.upgrade=true; }],
 ['--update',(o)=>{ o.update=true; }],
 ['--with-triz',(o)=>{ o.withTriz=true; }],
 ['--no-matrix',(o)=>{ o.matrix=false; }],
 ['--with-matrix',(o)=>{ o.matrix=true; }],
 ['--force',(o)=>{ o.force=true; }],
 ['--no-skill',(o)=>{ o.target='none'; }],
 ['--no-agent-instructions',(o)=>{ o.agentInstructions=false; }],
]);

function applyInitValueFlag(opts:InitOptions, argv:string[], i:number):number {
 const a=argv[i];
 if (a === '--scope') { opts.scope = argv[++i] === 'user' ? 'user' : 'project'; return i; }
 if (a.startsWith('--scope=')) { opts.scope = a.slice('--scope='.length) === 'user' ? 'user' : 'project'; return i; }
 if (a === '--target') { const v=argv[++i]; opts.target=isSkillTarget(v) ? v : 'both'; return i; }
 if (a.startsWith('--target=')) { const v=a.slice('--target='.length); opts.target=isSkillTarget(v) ? v : 'both'; return i; }
 if (a === '--skill-root') { opts.skillRoot=argv[++i]; return i; }
 if (a.startsWith('--skill-root=')) opts.skillRoot=a.slice('--skill-root='.length);
 return i;
}

/** Parse the `init` flags shared by the `worker.ts` and `junior.ts` CLIs. */
export function parseInitOptions(argv:string[]):InitOptions {
 // The CLI installs Pi, the managed tools and the companion tools by default.
 const opts:InitOptions={ install:true };
 for (let i=0;i<argv.length;i++) {
  const setFlag=INIT_BOOLEAN_FLAGS.get(argv[i]);
  if (setFlag) setFlag(opts);
  else i=applyInitValueFlag(opts,argv,i);
 }
 return opts;
}

// ---------------------------------------------------------------------------
// Companion tools (fmeca, cpm, jevitate npm packages and their agent skills).
//
// Each companion's own installer writes its skills; Junior only orchestrates.
// Paths that become untracked during the skill install are recorded as exact
// local Git exclusions, exactly like Junior's own generated files, so a fresh
// project stays ready for a `worktree` handoff. A tracked file an installer
// edits (for example a shared AGENTS.md block) is reported, never hidden.
// ---------------------------------------------------------------------------

export type CompanionSetupResult = {
 install:CompanionInstallReport | null;
 skills:CompanionSkillReport;
 excluded:string[];
 modifiedTracked:string[];
 ok:boolean;
};

function gitLines(cwd:string, args:string[]):string[] | null {
 const r=runSync('git',args,{cwd});
 if (r.error || r.status !== 0) return null;
 return r.stdout.split('\n').map((l)=>l.trim()).filter(Boolean);
}

export function setupCompanions(
 deps:SetupDeps,
 opts:{ target?:SkillTargetSelection; scope?:SkillScope; install?:boolean; update?:boolean },
):CompanionSetupResult {
 const cwd=deps.cwd ?? process.cwd();
 const cdeps={ env:deps.env, exists:deps.exists, exec:deps.exec };
 const untracked=()=>gitLines(cwd,['ls-files','--others','--exclude-standard']);
 const modified=()=>gitLines(cwd,['diff','--name-only']);
 const beforeUntracked=new Set(untracked() ?? []);
 const beforeModified=new Set(modified() ?? []);
 const install=opts.install === false ? null : installCompanions(cdeps,{ update:opts.update });
 const skills=installCompanionSkills(cdeps,{ target:opts.target ?? 'both', scope:opts.scope ?? 'project', cwd });
 const created=(untracked() ?? []).filter((p)=>!beforeUntracked.has(p));
 const excluded=created.length ? ensureLocalExcludes(cwd, created.map((p)=>`/${p}`)).added : [];
 const modifiedTracked=(modified() ?? []).filter((p)=>!beforeModified.has(p));
 return { install, skills, excluded, modifiedTracked, ok:(install ? install.ok : true) && skills.ok };
}
