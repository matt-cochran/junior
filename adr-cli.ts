// ---------------------------------------------------------------------------
// `junior adr` command surface (issues #220, #221, #223).
//
// This module is deliberately a thin shell: it parses arguments, calls the ADR
// config, init, gate, ticket and ledger functions, and prints their results. It
// owns no gate or ledger logic of its own.
// ---------------------------------------------------------------------------

import { readdirSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { adrDiscovery, adrDiscoveryMessage, lintAdrs, runAdr } from './adr.ts';
import {
  defaultGate,
  detectAdrDir,
  detectAdrFormat,
  detectFilePattern,
  proposeAdrConfig,
  readAdrConfig,
  writeAdrConfig,
  type AdrConfig,
} from './adr-config.ts';
import { initAdrs } from './adr-init.ts';
import { loadAllAdrs } from './adr-foreign.ts';
import { runSync } from './spawn-sync.ts';
import { runDecide } from './adr-cli-decide.ts';
import { runCheck, runCheckTickets } from './adr-cli-check.ts';
import { isForeignRecord, runScope } from './adr-cli-scope.ts';
import {
  output, errorOutput, failure, valueAfter, flagSet,
  type AdrCliDeps,
} from './adr-cli-common.ts';
export type { AdrCliDeps, AdrGit } from './adr-cli-common.ts';
export { defaultBase } from './adr-cli-check.ts';

export const ADR_CLI_USAGE = [
  'Usage: junior adr <command> [options]',
  '  init [--dir <dir>] [--record-decision] [--yes]',
  '  check --stage design --input <file> [--json]',
  '  check --stage implementation [--base <ref>] [--result <result.json>] [--whole-change | --all-files]',
  '        [--no-exclude] [--no-prefilter] [--no-relevance] [--no-cache] [--json]',
  '  check --stage ticket (--ticket <id> | --draft <file>) [--json]',
  '  decide <F-id> (--override --reason <text> | --amend --adr <ADR-NNNN> | --revise)',
  '         [--standing --expires <date|until-adr-change>] [--by <name>]',
  '    decide --adr <ADR-id> [--rule <rule-id>] (--override --reason <text> | --amend --amendment <ADR-NNNN> | --revise)',
  '         [--standing --expires <date|until-adr-change>] [--stage <stage>] [--by <name>]',
  '    decide --revoke <decision-id> --by <name> --reason <text>   append a revocation of a recorded decision',
  '         one decision for every finding of that ADR rule (of every rule without --rule), now and later',
  '  check-tickets [--state open|all] [--limit N] [--markdown <file>] [--post]',
  '  scope [--adr <ADR-id>]... [--max-candidates <n>] [--samples <k>] [--fresh] [--json]',
  '  new|lint|sync delegate to `junior matrix adr`',
].join('\n');

function plannedInitFiles(root: string, dir: string, withRecordDecision: boolean): string[] {
  const absolute = join(root, dir);
  const files: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(absolute);
  } catch {
    names = [];
  }
  if (withRecordDecision && !names.some((name) => /^\d{4}-record-architecture-decisions\.md$/.test(name))) {
    let next = 1;
    for (const name of names) {
      const match = /^(\d{4})-.+\.md$/.exec(name);
      if (match) next = Math.max(next, Number(match[1]) + 1);
    }
    files.push(`${dir}/${String(next).padStart(4, '0')}-record-architecture-decisions.md`);
  }
  if (!names.includes('README.md')) files.push(`${dir}/README.md`);
  return files;
}

function previewConfig(root: string, dir: string): AdrConfig {
  const absolute = join(root, dir);
  const filePattern = detectFilePattern(absolute);
  const patternConfig = filePattern === undefined ? undefined : {filePattern};
  return {
    dir,
    format: detectAdrFormat(absolute, patternConfig),
    gate: defaultGate(absolute, patternConfig),
    ...(filePattern === undefined ? {} : {filePattern}),
  };
}

function printConfig(out: (s: string) => void, config: AdrConfig): void {
  out(`Proposed config:\n${JSON.stringify(config, null, 2)}\n`);
}

async function runInit(argv: string[], deps: AdrCliDeps): Promise<number> {
  const root = deps.cwd ?? process.cwd();
  const out = output(deps);
  const yes = flagSet(argv, '--yes');
  const withRecordDecision = flagSet(argv, '--record-decision');
  const dirOption = valueAfter(argv, '--dir');

  const existing = detectAdrDir(root);
  if (existing) {
    const proposed = proposeAdrConfig(root);
    if (!proposed) return failure(out, 'no ADR directory found');
    if (yes) writeAdrConfig(root, proposed);
    printConfig(out, proposed);
    return 0;
  }

  const dir = dirOption ?? 'docs/adr';
  if (!yes) {
    const planned = plannedInitFiles(root, dir, withRecordDecision);
    out(`ADR directory: ${dir}\n`);
    out(planned.length === 0 ? 'Would create: nothing\n' : `Would create:\n${planned.map((file) => `  ${file}`).join('\n')}\n`);
    printConfig(out, previewConfig(root, dir));
    return 0;
  }

  const result = initAdrs(root, {
    dir,
    ...(withRecordDecision ? {withRecordDecision: true} : {}),
  });
  writeAdrConfig(root, result.config);
  out(`Created:\n${result.created.length === 0 ? '  nothing\n' : result.created.map((file) => `  ${file}`).join('\n') + '\n'}`);
  printConfig(out, result.config);
  return 0;
}

function subcommandUsage(command: string | undefined): string {
  const lines = ADR_CLI_USAGE.split('\n');
  const own: string[] = [];
  let matched = false;
  for (const line of lines.slice(1)) {
    const continuation = /^ {4,}/.test(line);
    if (!continuation) matched = command !== undefined && line.trim().split(/\s/)[0]!.split('|').includes(command);
    if (matched) own.push(line);
  }
  return own.length > 0 ? [lines[0], ...own].join('\n') : ADR_CLI_USAGE;
}

function runLint(rest: string[], deps: AdrCliDeps): number {
  const out = output(deps);
  const root = deps.cwd ?? process.cwd();
  const configured = readAdrConfig(root) ?? proposeAdrConfig(root);
  const detection = configured ? null : detectAdrDir(root);
  let label = configured?.dir ?? detection?.dir ?? 'docs/adr';
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--dir') label = rest[++i] ?? label;
    else if (arg.startsWith('--dir=')) label = arg.slice('--dir='.length);
  }
  const dir = isAbsolute(label) ? label : join(root, label);
  const config = configured?.filePattern === undefined ? undefined : {filePattern: configured.filePattern};
  try {
    const adrs = loadAllAdrs(dir, config);
    const foreignPaths = new Set(adrs.filter(isForeignRecord).map((adr) => adr.path));
    const findings = lintAdrs(adrs, {foreignPaths});
    const discovery = adrDiscovery(dir, adrs.length, {...config, dir: label});
    if (discovery) errorOutput(deps)(`${adrDiscoveryMessage(discovery, config)}\n`);
    out(`${JSON.stringify(discovery ? {findings, discovery} : {findings}, null, 2)}\n`);
    return findings.some((entry) => entry.severity === 'error') ? 1 : 0;
  } catch (err) {
    return failure(errorOutput(deps), err instanceof Error ? err.message : String(err));
  }
}

/** ADR 0018 R1-R5: the `junior adr` command parser and dispatcher. */
/** Real git through runSync (argv, no shell), in the project directory. */
function defaultGit(cwd: string): NonNullable<AdrCliDeps['git']> {
  return (args) => {
    const result = runSync('git', args, {cwd, encoding: 'utf8'} as any);
    return {status: typeof result.status === 'number' ? result.status : 1, stdout: String(result.stdout ?? '')};
  };
}

export async function runAdrCli(argv: string[], deps: AdrCliDeps = {}): Promise<number> {
  // The CLI entry passes no deps; tests inject them. Give production a real git.
  if (!deps.git) deps = {...deps, git: defaultGit(deps.cwd ?? process.cwd())};
  const command = argv[0];
  const rest = argv.slice(1);
  const out = output(deps);

  // #252: `--help`/`-h` on any subcommand prints usage and never runs it (`adr new --help`
  // used to write an ADR titled "--help").
  if (rest.includes('--help') || rest.includes('-h')) {
    out(`${subcommandUsage(command)}\n`);
    return 0;
  }

  if (command === 'lint') return runLint(rest, deps);
  if (command === 'new' || command === 'sync') {
    return runAdr([command, ...rest]);
  }
  if (command === 'init') return runInit(rest, deps);
  if (command === 'check') return runCheck(rest, deps);
  if (command === 'decide') return runDecide(rest, deps);
  if (command === 'check-tickets') return runCheckTickets(rest, deps);
  if (command === 'scope') return runScope(rest, deps);

  out(`${ADR_CLI_USAGE}\n`);
  return 1;
}
