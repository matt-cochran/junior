// ---------------------------------------------------------------------------
// `junior adr check` and `junior adr check-tickets` (issues #220, #221, #223).
//
// This module owns the check implementation: subjects, gate execution, report
// and the compact latest.json. Dispatch and help live in adr-cli.ts.
// ---------------------------------------------------------------------------

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { adrDiscovery, adrDiscoveryMessage } from './adr.ts';
import {
  adrExcludePatterns,
  excludeMatcher,
  isAdrCheckArtifact,
  proposeAdrConfig,
  readAdrConfig,
  type AdrConfig,
} from './adr-config.ts';
import {
  renderGateMarkdown,
  runAdrGate,
  type AdrGateFinding,
  type AdrGateResult,
  type GateProgress,
  type GateSubject,
} from './adr-gate.ts';
import {
  checkTicket,
  checkTickets,
  renderTicketReport,
  writeBack,
  type TicketCheckResult,
} from './adr-tickets.ts';
import { implementationSubject, loadGateAdrs, resolveGateConfig } from './worker-adr-gate.ts';
import { createProjectJevClassifier } from './worker-gates.ts';
import { ClassifierUnavailableError } from './matrix-analyze.ts';
import {
  extractAcceptance,
  readTicketsConfig,
  type Ticket,
  type TicketAdapter,
  type TicketQuery,
  type TicketState,
  type TicketsConfig,
} from './tickets.ts';
import { createGithubAdapter } from './tickets-github.ts';
import { createJiraAdapter, type JiraFetch } from './tickets-jira.ts';
import type { GateClassifier } from './worker.ts';
import { readExternalContextConsent } from './auth.ts';
import { openJudgementCache } from './adr-cache.ts';
import { buildWholeChangeSubject } from './adr-change.ts';
import { systemClock } from './clock.ts';
import {
  output, errorOutput, failure, valueAfter, flagSet, currentNow, readingDate, latestPath, judgementCachePath, findingPath,
  type AdrCliDeps,
} from './adr-cli-common.ts';

/** The Jev classifier for a check. A check sends ADR and design/ticket text to
 * the gateway, so it needs the same recorded external-context consent a
 * handoff needs; without it the command stops before any request. */
async function classifierFor(deps: AdrCliDeps, root: string): Promise<GateClassifier | {consentRequired: string}> {
  if (deps.classify) return deps.classify;
  const created = await createProjectJevClassifier(root);
  const consent = readExternalContextConsent(root, created.gateway);
  if (!consent.granted) {
    return {consentRequired: `external-context consent required: an ADR check sends ADR and work text to ${created.gateway}; run junior auth consent grant ${created.gateway} --project ${root} (or --scope repo to cover every worktree of this repository)${consent.reason ? ` (${consent.reason})` : ''}`};
  }
  return created.classify;
}

function changedPaths(fromPorcelain: string): string[] {
  const paths: string[] = [];
  for (const line of fromPorcelain.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let raw = line.length > 3 ? line.slice(3).trim() : line.trim();
    const arrow = raw.lastIndexOf(' -> ');
    if (arrow >= 0) raw = raw.slice(arrow + 4).trim();
    if (raw.startsWith('"') && raw.endsWith('"')) {
      try {
        raw = JSON.parse(raw);
      } catch {
        raw = raw.slice(1, -1);
      }
    }
    if (raw !== '' && !paths.includes(raw)) paths.push(raw);
  }
  return paths;
}

function resultChangedPaths(path: string): string[] {
  const parsed: any = JSON.parse(readFileSync(path, 'utf8'));
  const changed = parsed?.evidence?.runChangedFiles;
  if (!Array.isArray(changed)) return [];
  const paths: string[] = [];
  for (const entry of changed) {
    const candidate = entry?.path;
    if (typeof candidate === 'string' && candidate !== '' && !paths.includes(candidate)) paths.push(candidate);
  }
  return paths;
}

function resultWorktree(path: string): string | undefined {
  try {
    const parsed: any = JSON.parse(readFileSync(path, 'utf8'));
    const candidate = parsed?.isolation?.worktree ?? parsed?.executionCwd;
    return typeof candidate === 'string' && candidate !== '' ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function gitOutput(deps: AdrCliDeps, args: string[]): string {
  if (!deps.git) throw new Error('this command needs deps.git');
  const result = deps.git(args);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed with status ${result.status}`);
  return result.stdout;
}

/**
 * #249: with no `--base`, diff against the remote's default branch (`origin/HEAD`), else
 * `origin/main`, else `origin/master`. A repository with none of them fails naming `--base`.
 */
export function defaultBase(deps: AdrCliDeps): string {
  const git = deps.git;
  if (!git) throw new Error('this command needs deps.git');
  const head = git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  const resolved = head.status === 0 ? head.stdout.trim().replace(/^refs\/remotes\//, '') : '';
  if (resolved !== '') return resolved;
  for (const candidate of ['origin/main', 'origin/master']) {
    if (git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`]).status === 0) return candidate;
  }
  throw new Error('cannot find the default branch (no origin/HEAD, origin/main or origin/master); pass --base <ref>');
}

function implementationDiffBase(argv: string[], deps: AdrCliDeps): string {
  const base = valueAfter(argv, '--base') ?? defaultBase(deps);
  try {
    const merged = gitOutput(deps, ['merge-base', base, 'HEAD']).trim();
    if (merged !== '') return merged;
  } catch {
    // A missing merge base falls back to the requested ref.
  }
  return base;
}

/** #291: an excluded path is never judged, so it is listed without reading its diff. */
function subjectFor(root: string, path: string, base: string, isExcluded: (path: string) => boolean): GateSubject {
  return isExcluded(path) || isAdrCheckArtifact(path) ? {target: path, files: [path]} : implementationSubject(root, path, base);
}

/** Where an implementation check reads changed files: a --result worktree when it exists, else the project. */
function implementationContentRoot(argv: string[], root: string): string {
  const result = valueAfter(argv, '--result');
  if (!result) return root;
  const worktree = resultWorktree(result);
  return worktree !== undefined && existsSync(worktree) ? worktree : root;
}

function implementationSubjects(argv: string[], deps: AdrCliDeps, isExcluded: (path: string) => boolean): GateSubject[] {
  const root = deps.cwd ?? process.cwd();
  const result = valueAfter(argv, '--result');
  if (result) {
    const worktree = resultWorktree(result);
    const contentRoot = worktree !== undefined && existsSync(worktree) ? worktree : root;
    return resultChangedPaths(result).map((path) => subjectFor(contentRoot, path, 'HEAD', isExcluded));
  }

  const paths: string[] = [];
  const add = (path: string) => {
    if (path !== '' && !paths.includes(path)) paths.push(path);
  };

  const base = valueAfter(argv, '--base') ?? defaultBase(deps);
  for (const path of gitOutput(deps, ['diff', '--name-only', `${base}...HEAD`])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)) {
    add(path);
  }
  for (const path of changedPaths(gitOutput(deps, ['status', '--porcelain=v1', '--untracked-files=all']))) add(path);

  const diffBase = implementationDiffBase(argv, deps);
  return paths.map((path) => subjectFor(root, path, diffBase, isExcluded));
}

function wholeChangeSubject(argv: string[], deps: AdrCliDeps, isExcluded: (path: string) => boolean): GateSubject {
  const root = deps.cwd ?? process.cwd();
  const result = valueAfter(argv, '--result');
  const git = {...(deps.git !== undefined ? {git: deps.git} : {}), exclude: isExcluded};
  if (result) {
    const worktree = resultWorktree(result);
    const contentRoot = worktree !== undefined && existsSync(worktree) ? worktree : root;
    return buildWholeChangeSubject({root: contentRoot, base: 'HEAD', ...git});
  }
  return buildWholeChangeSubject({root, base: implementationDiffBase(argv, deps), ...git});
}

function findingId(finding: AdrGateFinding): string {
  const { stage, subject, deliverable, adrId, adrHash, ruleId, target, verdict, location, evidence, evidenceHash } = finding;
  const identity = JSON.stringify([stage, subject, deliverable, adrId, adrHash, ruleId, target, verdict, evidenceHash ?? [location, evidence]]);
  return `F-${createHash('sha256').update(identity).digest('hex').slice(0, 24)}`;
}

function ticketFromDraft(path: string): Ticket {
  const body = readFileSync(path, 'utf8');
  const lines = body.split(/\r?\n/);
  return {
    id: 'draft',
    url: '',
    title: lines[0] ?? '',
    body: lines.slice(1).join('\n'),
    labels: [],
    acceptance: extractAcceptance(body),
    updatedAt: lstatSync(path).mtime.toISOString(),
  };
}

function jiraFetch(): JiraFetch {
  return async (url, init) => {
    const response = await (globalThis as any).fetch(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? {body: init.body} : {}),
    });
    return {
      status: response.status,
      ok: response.ok,
      json: () => response.json(),
      text: () => response.text(),
    };
  };
}

function ticketConfig(root: string, deps: AdrCliDeps, soft: boolean): TicketsConfig | null {
  try {
    const run = deps.git
      ? (command: string, args: string[]) => {
          const result = deps.git!(args);
          return {status: result.status, stdout: result.stdout};
        }
      : undefined;
    return readTicketsConfig(root, run ? {run} : {});
  } catch (error) {
    if (soft) return null;
    throw error;
  }
}

function adapterFor(config: TicketsConfig, root: string): TicketAdapter {
  if (config.provider === 'jira') {
    if (!config.baseUrl || !config.project) {
      throw new Error('tickets.baseUrl and tickets.project are required for the Jira adapter');
    }
    return createJiraAdapter({baseUrl: config.baseUrl, project: config.project}, {fetch: jiraFetch()});
  }
  if (!config.repo) throw new Error('tickets.repo is required for the GitHub adapter');
  return createGithubAdapter(config.repo, {cwd: root});
}

function preflight(root: string, deps: AdrCliDeps): {config: AdrConfig; adrs: ReturnType<typeof loadGateAdrs>} | null {
  const resolved = resolveGateConfig(root);
  if (!resolved) return null;
  return {config: resolved.config, adrs: loadGateAdrs(root, resolved.config)};
}

type CheckStage = 'design' | 'implementation' | 'ticket';
type GateReady = NonNullable<ReturnType<typeof preflight>>;

function reportDiscovery(
  argv: string[],
  deps: AdrCliDeps,
  stage: CheckStage,
  discovery: ReturnType<typeof adrDiscovery>,
  config: AdrConfig,
): number | undefined {
  if (!discovery) return undefined;
  errorOutput(deps)(`${adrDiscoveryMessage(discovery, config)}\n`);
  if (flagSet(argv, '--json')) {
    output(deps)(`${JSON.stringify({stage, at: readingDate(deps).toISOString(), discovery}, null, 2)}\n`);
  }
  return 2;
}

function reportGateOff(argv: string[], deps: AdrCliDeps, root: string, stage: CheckStage): number {
  const config = readAdrConfig(root) ?? proposeAdrConfig(root);
  if (config) {
    const discovery = adrDiscovery(join(root, config.dir), loadGateAdrs(root, config).length, config);
    const code = reportDiscovery(argv, deps, stage, discovery, config);
    if (code !== undefined) return code;
  }
  output(deps)('ADR gate off\n');
  return 0;
}

async function checkTicketStage(
  argv: string[],
  deps: AdrCliDeps,
  root: string,
  ready: GateReady,
  classify: GateClassifier,
): Promise<{gate: AdrGateResult; ticketResult?: TicketCheckResult} | number> {
  const out = output(deps);
  const ticketId = valueAfter(argv, '--ticket');
  const draft = valueAfter(argv, '--draft');
  if (!ticketId && !draft) return failure(out, 'check --stage ticket needs --ticket <id> or --draft <file>');

  let ticket: Ticket;
  if (draft) {
    ticket = ticketFromDraft(draft);
  } else {
    let adapter = deps.adapter;
    if (!adapter) {
      const config = ticketConfig(root, deps, false);
      if (!config) return failure(out, 'tickets config is required for --ticket');
      adapter = adapterFor(config, root);
    }
    ticket = await adapter.get(ticketId!);
  }
  const result = await checkTicket({
    root,
    ticket,
    config: ready.config,
    adrs: ready.adrs,
    classify,
  });
  return {gate: result.gate, ticketResult: result};
}

async function checkGateStage(
  argv: string[],
  deps: AdrCliDeps,
  root: string,
  stage: 'design' | 'implementation',
  ready: GateReady,
  classify: GateClassifier,
): Promise<{gate: AdrGateResult; ticketResult?: TicketCheckResult} | number> {
  let subjects: GateSubject[];
  const exclude = flagSet(argv, '--no-exclude') ? [] : adrExcludePatterns(ready.config);
  const isExcluded = excludeMatcher(exclude);
  if (stage === 'design') {
    if (flagSet(argv, '--all-files')) return failure(output(deps), '--all-files requires --stage implementation');
    const input = valueAfter(argv, '--input');
    if (!input) return failure(output(deps), 'check --stage design needs --input <file>');
    const text = readFileSync(input, 'utf8');
    const scopeFiles = [...new Set([...text.matchAll(/`([\w.-]+(?:\/[\w.*-]+)+\.(?:tsx?|jsx?|cs|py|go|rs|java|json|yaml|yml|sql))`/gi)].map((match) => match[1]!))];
    subjects = [{target: input, text, ...(scopeFiles.length ? {scopeFiles} : {})}];
  } else if (flagSet(argv, '--all-files')) {
    if (['--base', '--result', '--whole-change'].some((flag) => flagSet(argv, flag))) {
      return failure(output(deps), '--all-files checks the current tracked files and cannot be combined with --base, --result or --whole-change');
    }
    subjects = gitOutput(deps, ['ls-files', '-z', '--cached', '--deduplicate']).split('\0').flatMap((path) => {
      if (path === '' || isAdrCheckArtifact(path)) return [];
      if (isExcluded(path)) return [{target: path, files: [path]}];
      try {
        if (!lstatSync(join(root, path)).isFile()) return [];
        const content = readFileSync(join(root, path));
        if (content.includes(0)) return [];
        return [{target: path, files: [path], kind: 'file' as const, text: content.toString('utf8')}];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    });
  } else {
    subjects = flagSet(argv, '--whole-change')
      ? [wholeChangeSubject(argv, deps, isExcluded)]
      : implementationSubjects(argv, deps, isExcluded);
  }

  // #308: unchanged units are not judged again (`--no-cache` judges everything).
  const cache = flagSet(argv, '--no-cache') ? undefined : openJudgementCache(judgementCachePath(root));
  const contentRoot = implementationContentRoot(argv, root);
  let gate: AdrGateResult;
  try {
    gate = await runAdrGate({
      root,
      stage,
      subjects,
      config: ready.config,
      adrs: ready.adrs,
      classify,
      exclude,
      ...(flagSet(argv, '--no-prefilter') ? {prefilter: false} : {}),
      ...(flagSet(argv, '--no-relevance') ? {relevance: false} : {}),
      progress: progressReporter(deps),
      ...(deps.clock ? {clock: deps.clock} : {}),
      ...(cache ? {cache} : {}),
      readSource: (path) => {
        try {
          return readFileSync(join(contentRoot, path), 'utf8');
        } catch {
          return null;
        }
      },
    });
  } finally {
    // Answers already received are kept even when the run stops.
    cache?.flush();
  }
  return {gate};
}

/** #291: a plan of at least this many cells prints its size before judging starts. */
const PLAN_LINE_MIN_CELLS = 100;
const DEFAULT_PROGRESS_INTERVAL_MS = 10_000;

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * #291: progress for a long check, on stderr only so stdout and --json stay
 * machine-readable. The plan line names the size (and, for a large change, how
 * to narrow it); judging prints at most one line per interval with an ETA.
 */
function progressReporter(deps: AdrCliDeps): (event: GateProgress) => void {
  const err = errorOutput(deps);
  const clock = deps.clock ?? systemClock;
  const interval = deps.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
  let started = 0;
  let last = 0;
  return (event) => {
    if (event.phase === 'plan') {
      started = clock.now();
      last = started;
      const skipped = [
        ...(event.excluded > 0 ? [`${plural(event.excluded, 'generated/vendored file')} skipped`] : []),
        ...(event.prefiltered > 0 ? [`${plural(event.prefiltered, 'unrelated ADR/file pair')} pre-filtered`] : []),
      ];
      const decomposed = (event.decomposed ?? 0) > 0 ? `; ${plural(event.decomposed!, 'oversized rule/file pair')} split into symbol/hunk units (${plural(event.units ?? event.cells, 'unit')} in all)` : '';
      if (event.cells >= PLAN_LINE_MIN_CELLS || skipped.length > 0 || decomposed !== '') {
        err(`ADR check: judging ${plural(event.cells, 'cell')} (${plural(event.adrs, 'ADR')} x ${plural(event.subjects, 'subject')})${skipped.length > 0 ? `; ${skipped.join(', ')}` : ''}${decomposed}\n`);
      }
      // #308: a large check is decomposed and paced automatically; say what it will cost before it starts.
      const estimate = event.estimate;
      if (estimate && (event.cells >= PLAN_LINE_MIN_CELLS || decomposed !== '')) {
        const cost = estimate.usd === null ? 'price unknown' : `~$${estimate.usd.toFixed(estimate.usd < 0.01 ? 4 : 2)}`;
        err(`ADR check plan: ${plural(estimate.calls, 'call')} to ${estimate.provider}${estimate.model ? ` ${estimate.model}` : ''} (~${estimate.inputTokens.toLocaleString('en-US')} input tokens, ${cost})${estimate.cachedCells > 0 ? `, ${plural(estimate.cachedCells, 'cell')} from cache` : ''}; paced at ${estimate.maxConcurrency} in flight, ${estimate.minIntervalMs}ms apart; ETA ~${duration(estimate.etaSeconds * 1000)}\n`);
      }
      return;
    }
    const now = clock.now();
    if (event.cellsDone < event.cells && now - last < interval) return;
    if (event.cellsDone >= event.cells && last === started && now - started < interval) return;
    last = now;
    const elapsed = now - started;
    const percent = event.cells === 0 ? 100 : Math.floor((event.cellsDone / event.cells) * 100);
    const eta = event.cellsDone > 0 && event.cellsDone < event.cells
      ? `, ~${duration((elapsed / event.cellsDone) * (event.cells - event.cellsDone))} left`
      : event.cellsDone >= event.cells ? `, done in ${duration(elapsed)}` : '';
    err(`ADR ${event.adrIndex}/${event.adrs} (${event.adrId}), cells ${event.cellsDone}/${event.cells} (${percent}%)${eta}\n`);
  };
}

/**
 * #291: the fields an unscored finding keeps in a compact latest.json: enough
 * for `decide F-…` and a rule-level decide to find and record it, without the
 * rule text and ledger lookups repeated on every row.
 */
function slimFinding(finding: {id: string} & AdrGateFinding): Record<string, unknown> {
  return {
    id: finding.id,
    ...(finding.evidenceHash ? {evidenceHash: finding.evidenceHash} : {}),
    adrId: finding.adrId,
    ruleId: finding.ruleId,
    target: finding.target,
    verdict: finding.verdict,
    probability: finding.probability,
    confidence: finding.confidence,
    adrHash: finding.adrHash,
    stage: finding.stage,
    subject: finding.subject,
    ...(finding.deliverable !== undefined ? {deliverable: finding.deliverable} : {}),
    ...(finding.location ? {location: finding.location} : {}),
    ...(finding.evidence ? {evidence: finding.evidence} : {}),
    cleared: finding.cleared,
  };
}

/**
 * #291: an inconclusive, mostly-uncertain run keeps every finding in
 * latest.json under its original id, but slims the unscored (null-probability)
 * ones, so a large run does not write tens of megabytes of repeated rule text.
 */
export function compactDocument(
  document: {stage: CheckStage; at: string; gate: AdrGateResult; findings: ({id: string} & AdrGateFinding)[]},
): Record<string, unknown> | null {
  if (!document.gate.discrimination?.noDiscrimination) return null;
  const scored = document.findings.filter((finding) => finding.probability !== null);
  const unscored = document.findings.length - scored.length;
  if (unscored === 0) return null;
  const byAdr: Record<string, number> = {};
  for (const finding of document.findings) {
    if (finding.probability === null) byAdr[finding.adrId] = (byAdr[finding.adrId] ?? 0) + 1;
  }
  const {findings: _omitted, ...gate} = document.gate;
  return {
    stage: document.stage,
    at: document.at,
    compact: true,
    summary: {
      checked: document.gate.checked,
      findings: document.findings.length,
      scored: scored.length,
      unscored,
      unscoredByAdr: byAdr,
    },
    gate,
    findings: document.findings.map((finding) => (finding.probability === null ? slimFinding(finding) : finding)),
  };
}

function reportCheck(
  argv: string[],
  deps: AdrCliDeps,
  root: string,
  stage: CheckStage,
  {gate, ticketResult}: {gate: AdrGateResult; ticketResult?: TicketCheckResult},
): number {
  const out = output(deps);
  const findings = gate.findings.map((finding) => ({...finding, id: findingId(finding)}));
  const document = {
    stage,
    at: readingDate(deps).toISOString(),
    gate,
    findings,
  };

  mkdirSync(dirname(latestPath(root)), {recursive: true});
  for (const finding of findings) {
    const archive = findingPath(root, finding.id)!;
    mkdirSync(dirname(archive), {recursive: true});
    const temporaryArchive = `${archive}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporaryArchive, JSON.stringify(finding));
      renameSync(temporaryArchive, archive);
    } finally {
      rmSync(temporaryArchive, {force: true});
    }
  }
  const compact = compactDocument(document);
  const path = latestPath(root);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(compact ?? document, null, 2)}\n`);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, {force: true});
  }

  if (flagSet(argv, '--json')) {
    out(`${JSON.stringify(document, null, 2)}\n`);
  } else if (ticketResult) {
    out(`${renderTicketReport([ticketResult], findings.map((finding) => finding.id))}\n`);
  } else {
    out(`${renderGateMarkdown(gate, findings.map((finding) => finding.id))}\n`);
  }

  if (compact) {
    const summary = compact.summary as {scored: number; unscored: number};
    errorOutput(deps)(`${latestPath(root)}: kept ${plural(summary.scored, 'scored finding')}; ${plural(summary.unscored, 'unscored uncertain finding')} slimmed\n`);
  }
  if (gate.inconclusive && gate.inconclusiveReason) errorOutput(deps)(`${gate.inconclusiveReason}\n`);
  return gate.blocked ? 3 : gate.inconclusive ? 2 : 0;
}

export async function runCheck(argv: string[], deps: AdrCliDeps): Promise<number> {
  const root = deps.cwd ?? process.cwd();
  const out = output(deps);
  const stage = valueAfter(argv, '--stage');
  if (stage !== 'design' && stage !== 'implementation' && stage !== 'ticket') {
    return failure(out, 'check needs --stage design|implementation|ticket');
  }

  const ready = preflight(root, deps);
  if (!ready) return reportGateOff(argv, deps, root, stage);

  const discovery = adrDiscovery(join(root, ready.config.dir), ready.adrs.length, ready.config);
  const discoveryCode = reportDiscovery(argv, deps, stage, discovery, ready.config);
  if (discoveryCode !== undefined) return discoveryCode;

  const classifier = await classifierFor(deps, root);
  if ('consentRequired' in classifier) return failure(out, classifier.consentRequired);
  const classify = classifier;

  let checked: Awaited<ReturnType<typeof checkTicketStage>> | Awaited<ReturnType<typeof checkGateStage>>;
  try {
    checked = stage === 'ticket'
      ? await checkTicketStage(argv, deps, root, ready, classify)
      : await checkGateStage(argv, deps, root, stage, ready, classify);
  } catch (error) {
    // A refused or failed Jev call judged nothing. Stop without writing
    // latest.json, rather than recording every cell as an uncertain finding.
    if (error instanceof ClassifierUnavailableError) {
      return failure(errorOutput(deps), `ADR check stopped: ${error.message}. No cells were judged and latest.json was not updated; fix the Jev route and rerun.`);
    }
    throw error;
  }
  if (typeof checked === 'number') return checked;
  return reportCheck(argv, deps, root, stage, checked);
}

export async function runCheckTickets(argv: string[], deps: AdrCliDeps): Promise<number> {
  const root = deps.cwd ?? process.cwd();
  const out = output(deps);
  const state = valueAfter(argv, '--state');
  if (state !== undefined && state !== 'open' && state !== 'all') {
    return failure(out, 'check-tickets --state must be open or all');
  }
  const limitRaw = valueAfter(argv, '--limit');
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
    return failure(out, 'check-tickets --limit must be a non-negative integer');
  }

  const ready = preflight(root, deps);
  if (!ready) {
    out('ADR gate off\n');
    return 0;
  }

  let adapter = deps.adapter;
  if (!adapter) {
    const config = ticketConfig(root, deps, false);
    if (!config) return failure(out, 'tickets config is required for check-tickets');
    adapter = adapterFor(config, root);
  }

  const classifier = await classifierFor(deps, root);
  if ('consentRequired' in classifier) return failure(out, classifier.consentRequired);
  const classify = classifier;
  const query: TicketQuery = {
    ...(state !== undefined ? {state: state as TicketState} : {}),
    ...(limit !== undefined ? {limit} : {}),
  };
  const results = await checkTickets({
    root,
    adapter,
    config: ready.config,
    adrs: ready.adrs,
    classify,
    query,
  });

  const report = renderTicketReport(results);
  out(`${report}\n`);

  const markdown = valueAfter(argv, '--markdown');
  if (markdown !== undefined) {
    mkdirSync(dirname(markdown), {recursive: true});
    writeFileSync(markdown, `${report}\n`);
  }

  const configured = ticketConfig(root, deps, true);
  const post = flagSet(argv, '--post') || configured?.writeBack === true;
  if (post) {
    for (const result of results) {
      await writeBack(adapter, result, {enabled: true});
    }
  }

  return results.some((result: TicketCheckResult) => result.gate.blocked) ? 3 : 0;
}
