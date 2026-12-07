// ---------------------------------------------------------------------------
// `junior adr scope` (ADR 0018 R9).
//
// This module drafts applies_to/rules front matter for foreign ADRs. Dispatch
// and help live in adr-cli.ts.
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { proposeAdrConfig, readAdrConfig } from './adr-config.ts';
import { loadGateAdrs } from './worker-adr-gate.ts';
import { createProjectJevClassifier } from './worker-gates.ts';
import { analyze } from './matrix-analyze.ts';
import {
  draftFrontMatter,
  hasJuniorFrontMatter,
  readScopeCache,
  scopeCacheKey,
  scopeCandidates,
  scopeRequest,
  writeProposal,
  writeScopeCache,
} from './adr-foreign.ts';
import type { Adr } from './adr.ts';
import { adrContentHash } from './adr-ledger.ts';
import type { GateClassifier } from './worker.ts';
import { readExternalContextConsent } from './auth.ts';
import { output, failure, valueAfter, flagSet, type AdrCliDeps } from './adr-cli-common.ts';

function adrFlags(argv: string[]): string[] {
  const ids: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--adr' && argv[index + 1] !== undefined) {
      ids.push(argv[index + 1]!);
      index += 1;
    }
  }
  return ids;
}

export function isForeignRecord(adr: Adr): boolean {
  if (!adr.path) return false;
  try {
    return !hasJuniorFrontMatter(readFileSync(adr.path, 'utf8'));
  } catch {
    return false;
  }
}

/**
 * ADR 0018 R9: draft `applies_to` and `rules` front matter for every accepted
 * foreign ADR and write it only under `.delivery/adr-proposals/`. The original
 * ADR is never edited or committed.
 */
export async function runScope(argv: string[], deps: AdrCliDeps): Promise<number> {
  const root = deps.cwd ?? process.cwd();
  const out = output(deps);
  const config = readAdrConfig(root) ?? proposeAdrConfig(root);
  if (!config) return failure(out, 'no ADR directory found; run junior adr init');

  const options = parseScopeOptions(argv, out);
  if (typeof options === 'number') return options;
  const {requested, maxCandidates, samples, fresh, draft} = options;
  const candidatesForRepo = scopeCandidates(root, maxCandidates === undefined ? undefined : {maxCandidates});
  const adrs = loadGateAdrs(root, config)
    .filter((adr) => adr.status === 'accepted')
    .filter((adr) => requested.length === 0 || requested.includes(adr.id))
    .filter(isForeignRecord);

  const classifier = await scopeClassifier(root, deps, out);
  if (typeof classifier === 'number') return classifier;

  const run: ScopeRun = {
    root,
    samples,
    fresh,
    draft,
    model: classifier.model,
    classify: classifier.classify,
    candidatesForRepo,
    cache: readScopeCache(root),
    judged: 0,
    cached: 0,
    proposals: [],
    skipped: [],
  };

  for (const adr of adrs) await scopeAdr(run, adr);

  if (run.judged > 0) writeScopeCache(root, run.cache);
  printScope(argv, out, run);
  return 0;
}

type UncertainPath = {path: string; votes: number; samples: number};

interface ScopeProposal {
  adrId: string;
  path: string;
  appliesTo: string[];
  rules: Array<{id: string; text: string}>;
  uncertain: UncertainPath[];
  votes: Record<string, number>;
}

interface ScopeRun {
  root: string;
  samples: number;
  fresh: boolean;
  draft: boolean;
  model: string;
  classify: GateClassifier;
  candidatesForRepo: string[];
  cache: ReturnType<typeof readScopeCache>;
  judged: number;
  cached: number;
  proposals: ScopeProposal[];
  skipped: Array<{adrId: string; reason: string; uncertain?: UncertainPath[]}>;
}

interface ScopeOptions {
  requested: string[];
  maxCandidates: number | undefined;
  samples: number;
  fresh: boolean;
  draft: boolean;
}

function parseScopeOptions(argv: string[], out: (s: string) => void): ScopeOptions | number {
  const requested = adrFlags(argv);
  const maxCandidatesRaw = valueAfter(argv, '--max-candidates');
  const maxCandidates = maxCandidatesRaw === undefined ? undefined : Number(maxCandidatesRaw);
  if (maxCandidates !== undefined && (!Number.isInteger(maxCandidates) || maxCandidates < 1)) {
    return failure(out, '--max-candidates must be a positive integer');
  }
  const samplesFlag = argv.includes('--samples');
  const samplesRaw = valueAfter(argv, '--samples');
  const samples = samplesFlag && samplesRaw === undefined ? Number.NaN : samplesRaw === undefined ? 3 : Number(samplesRaw);
  if (!Number.isInteger(samples) || samples < 1 || samples > 7 || samples % 2 === 0) {
    return failure(out, '--samples must be an odd number from 1 to 7');
  }
  const fresh = flagSet(argv, '--fresh');
  const draft = flagSet(argv, '--draft');
  return {requested, maxCandidates, samples, fresh, draft};
}

async function scopeClassifier(
  root: string,
  deps: AdrCliDeps,
  out: (s: string) => void,
): Promise<{classify: GateClassifier; model: string} | number> {
  if (deps.classify) return {classify: deps.classify, model: 'injected'};
  const created = await createProjectJevClassifier(root);
  const consent = readExternalContextConsent(root, created.gateway);
  if (!consent.granted) {
    return failure(out, `external-context consent required: an ADR check sends ADR and work text to ${created.gateway}; run junior auth consent grant ${created.gateway} --project ${root} (or --scope repo to cover every worktree of this repository)${consent.reason ? ` (${consent.reason})` : ''}`);
  }
  return {classify: created.classify, model: created.model};
}

function candidateOf(questionId: string): string {
  return questionId.startsWith('cell:') && questionId.endsWith(':governs')
    ? questionId.slice('cell:'.length, -':governs'.length)
    : '';
}

function scopeCacheEntry(answer: unknown): Record<string, unknown> {
  const record = answer && typeof answer === 'object' ? (answer as Record<string, unknown>) : {};
  const choice = typeof record.choice === 'string' ? record.choice : null;
  const confidence =
    typeof record.confidence === 'number' && Number.isFinite(record.confidence) ? record.confidence : null;
  if (choice === null) return {};
  return {type: 'choice', choice, ...(confidence === null ? {} : {confidence})};
}

function depthOf(candidate: string): number {
  return candidate.replace(/\/\*\*$/, '').split('/').length;
}

function replayClassifier(run: ScopeRun, adrHash: string, sample: number): GateClassifier {
  const {cache, model} = run;
  return async ({state, questions}, options) => {
    const answers: Record<string, unknown> = {};
    const missing: Record<string, typeof questions[string]> = {};
    for (const [id, question] of Object.entries(questions)) {
      const candidate = candidateOf(id);
      const key = scopeCacheKey({adrHash, candidate, sample, model});
      if (!run.fresh && Object.prototype.hasOwnProperty.call(cache, key)) {
        answers[id] = cache[key];
        run.cached += 1;
      } else {
        missing[id] = question;
      }
    }
    if (Object.keys(missing).length > 0) {
      const result = await run.classify({state, questions: missing}, options);
      for (const id of Object.keys(missing)) {
        const candidate = candidateOf(id);
        const key = scopeCacheKey({adrHash, candidate, sample, model});
        const entry = scopeCacheEntry(result.answers?.[id]);
        cache[key] = entry;
        answers[id] = entry;
        run.judged += 1;
      }
    }
    return {answers};
  };
}

async function voteScope(
  run: ScopeRun,
  adr: Adr,
): Promise<{counts: Map<string, number>; majority: Set<string>; anyKnown: boolean}> {
  const {candidatesForRepo, samples} = run;
  const adrHash = adrContentHash(readFileSync(adr.path, 'utf8'));
  const counts = new Map<string, number>(candidatesForRepo.map((candidate) => [candidate, 0]));
  const levels = new Map<number, string[]>();
  for (const candidate of candidatesForRepo) {
    const depth = depthOf(candidate);
    levels.set(depth, [...(levels.get(depth) ?? []), candidate]);
  }
  const majority = new Set<string>();
  let anyKnown = false;

  for (const depth of [...levels.keys()].sort((a, b) => a - b)) {
    const eligible = (levels.get(depth) ?? []).filter(
      (candidate) =>
        ![...majority].some((kept) => candidate.startsWith(`${kept.replace(/\/\*\*$/, '')}/`)),
    );
    if (eligible.length === 0) continue;

    for (let sample = 0; sample < samples; sample += 1) {
      const replay = replayClassifier(run, adrHash, sample);
      const result = await analyze({input: scopeRequest(adr, eligible), classify: replay});
      for (const cell of result.cells.filter((entry) => entry.criterionId === 'governs')) {
        if (!cell.known) continue;
        anyKnown = true;
        if (cell.optionId === 'yes') counts.set(cell.itemId, (counts.get(cell.itemId) ?? 0) + 1);
      }
    }

    for (const candidate of eligible) {
      if ((counts.get(candidate) ?? 0) > samples / 2) majority.add(candidate);
    }
  }
  return {counts, majority, anyKnown};
}

async function scopeAdr(run: ScopeRun, adr: Adr): Promise<void> {
  const {candidatesForRepo, samples, skipped} = run;
  if (candidatesForRepo.length === 0) {
    skipped.push({adrId: adr.id, reason: 'no candidate path judged governed'});
    return;
  }
  const {counts, majority, anyKnown} = await voteScope(run, adr);

  const voted = candidatesForRepo.filter((candidate) => (counts.get(candidate) ?? 0) > 0);
  const majorityPaths = candidatesForRepo.filter((candidate) => majority.has(candidate));
  const uncertain: UncertainPath[] = voted
    .filter((candidate) => !majority.has(candidate))
    .map((candidate) => ({path: candidate, votes: counts.get(candidate) ?? 0, samples}));
  const votes = Object.fromEntries(voted.map((candidate) => [candidate, counts.get(candidate) ?? 0]));

  if (majorityPaths.length === 0) {
    if (uncertain.length > 0) {
      skipped.push({adrId: adr.id, reason: `only uncertain paths (${uncertain.length})`, uncertain});
    } else if (!anyKnown) {
      skipped.push({adrId: adr.id, reason: 'Jev answers were unknown'});
    } else {
      skipped.push({adrId: adr.id, reason: 'no candidate path judged governed'});
    }
    return;
  }

  const appliesTo: string[] = [];
  for (const candidate of majorityPaths) {
    if (appliesTo.some((kept) => candidate.startsWith(`${kept.replace(/\/\*\*$/, '')}/`))) continue;
    appliesTo.push(candidate);
  }
  const ruleD = adr.rules.find((rule) => rule.id === 'D');
  const rules = ruleD ? [{id: 'D', text: ruleD.text}] : [];
  const proposal = draftFrontMatter(adr, {appliesTo, rules, uncertain}, {draft: run.draft});
  writeProposal(run.root, proposal);
  run.proposals.push({adrId: adr.id, path: proposal.path, appliesTo, rules, uncertain, votes});
}

function printScope(argv: string[], out: (s: string) => void, run: ScopeRun): void {
  const {proposals, skipped, judged, cached} = run;
  if (flagSet(argv, '--json')) {
    out(`${JSON.stringify({proposals, skipped, judged, cached}, null, 2)}\n`);
  } else {
    for (const proposal of proposals) {
      const marginal = proposal.uncertain.length > 0 ? `, uncertain: ${proposal.uncertain.length}` : '';
      out(`${proposal.adrId} -> ${proposal.path} (applies_to: ${proposal.appliesTo.length} paths, rules: ${proposal.rules.length}${marginal})\n`);
    }
    for (const entry of skipped) out(`${entry.adrId} skipped: ${entry.reason}\n`);
    out(`judged: ${judged}, cached: ${cached}\n`);
  }
}
