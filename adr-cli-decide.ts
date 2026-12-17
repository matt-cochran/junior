// Human ADR decisions: finding-level and rule/ADR-level command handlers.

import { readFileSync } from 'node:fs';
import type { Adr } from './adr.ts';
import { readAdrConfig, proposeAdrConfig } from './adr-config.ts';
import { loadGateAdrs, resolveGateConfig } from './worker-adr-gate.ts';
import { adrContentHash, appendDecision, isRevoke, readLedger } from './adr-ledger.ts';
import {
  findingsForRule, recordGateDecision, recordRuleDecision,
  type AdrGateFinding, type GateDecisionInput,
} from './adr-gate.ts';
import {
  output, failure, valueAfter, flagSet, latestPath, currentNow, readFinding,
  type AdrCliDeps,
} from './adr-cli-common.ts';

export async function runDecide(argv: string[], deps: AdrCliDeps): Promise<number> {
  const root = deps.cwd ?? process.cwd();
  const out = output(deps);
  if (flagSet(argv, '--revoke')) return runRevoke(argv, deps);
  const id = argv.find((arg) => !arg.startsWith('--') && !argv[argv.indexOf(arg) - 1]?.startsWith('--'));
  const ruleLevel = !id && (flagSet(argv, '--adr') || flagSet(argv, '--rule'));
  if (!id && !ruleLevel) {
    return failure(out, 'decide needs a finding id from the current check, or --adr <ADR-id> [--rule <rule-id>] for every finding of an ADR rule');
  }
  if (id && flagSet(argv, '--rule')) return failure(out, 'decide takes a finding id or --adr/--rule, not both');

  const override = flagSet(argv, '--override');
  const amend = flagSet(argv, '--amend');
  const revise = flagSet(argv, '--revise');
  const chosen = [override, amend, revise].filter(Boolean).length;
  if (chosen !== 1) return failure(out, 'decide needs exactly one of --override, --amend or --revise');

  const reason = valueAfter(argv, '--reason');
  if (override && reason === undefined) return failure(out, 'an override needs --reason');

  if (!id) return runRuleDecide(argv, deps, {override, amend, reason});

  const amendmentAdr = valueAfter(argv, '--adr');
  if (amend && !amendmentAdr) return failure(out, 'an amendment needs --adr <ADR-NNNN>');

  if (/^F\d+$/.test(id)) {
    return failure(out, 'positional finding IDs are unsafe after another check; rerun adr check and use its F-… ID');
  }

  const finding = readFinding(root, id) as AdrGateFinding | undefined;
  if (!finding) return failure(out, `unknown finding ${id}; searched ${latestPath(root)} and its findings archive`);
  let current = false;
  try {
    current = JSON.parse(readFileSync(latestPath(root), 'utf8')).findings?.some((entry: any) => entry.id === id) === true;
  } catch {}
  if (!current && readLedger(root).some((entry) => !isRevoke(entry) && entry.stage === finding.stage
    && entry.subject === finding.subject && entry.adrId === finding.adrId && entry.ruleId === finding.ruleId
    && entry.target === finding.target && entry.evidenceHash === finding.evidenceHash)) {
    return failure(out, `finding ${id} has already been decided; rerun its check before revising the decision`);
  }


  let by = 'unknown';
  if (deps.git) {
    const result = deps.git(['config', 'user.name']);
    const name = result.stdout.trim();
    if (result.status === 0 && name !== '') by = name;
  }
  by = valueAfter(argv, '--by') ?? by;

  const expires = valueAfter(argv, '--expires');
  const input: GateDecisionInput = {
    by,
    decision: override ? 'override' : amend ? 'amend' : 'revise',
    rationale: reason ?? '',
    stage: finding.stage,
    ...(finding.deliverable !== undefined ? {deliverable: finding.deliverable} : {}),
    ...(amendmentAdr !== undefined ? {amendmentAdr} : {}),
    ...(flagSet(argv, '--standing') ? {standing: true} : {}),
    ...(expires !== undefined ? {expires} : {}),
  };
  const decision = recordGateDecision(root, finding, input);
  out(`${decision.id}\n`);
  return 0;
}

/** #312: append a revoke that invalidates one recorded decision. */
function runRevoke(argv: string[], deps: AdrCliDeps): number {
  const root = deps.cwd ?? process.cwd();
  const out = output(deps);
  const id = valueAfter(argv, '--revoke');
  if (id === undefined || id.startsWith('--')) {
    return failure(out, '--revoke needs a decision id such as adrd-0123456789ab');
  }
  const conflicting = ['--override', '--amend', '--revise'].find((flag) => flagSet(argv, flag));
  if (conflicting) return failure(out, `--revoke cannot be combined with ${conflicting}`);
  const by = valueAfter(argv, '--by');
  if (by === undefined || by.startsWith('--') || by.trim() === '') {
    return failure(out, 'a revoke needs --by <who>');
  }
  const reason = valueAfter(argv, '--reason');
  if (reason === undefined || reason.startsWith('--') || reason.trim() === '') {
    return failure(out, 'a revoke needs --reason <text>');
  }

  const entries = readLedger(root);
  const revoked = entries.find((entry) => entry.id === id);
  if (!revoked) return failure(out, `unknown decision ${id}`);
  if (isRevoke(revoked)) return failure(out, `${id} is a revoke and cannot be revoked`);
  if (entries.some((entry) => entry.supersedes === id)) {
    return failure(out, `${id} is already revoked or superseded`);
  }

  const revoke = appendDecision(root, {
    by: by.trim(),
    stage: revoked.stage,
    adrId: revoked.adrId,
    ruleId: revoked.ruleId,
    target: revoked.target,
    verdict: revoked.verdict,
    decision: 'revoke',
    rationale: reason,
    supersedes: revoked.id,
    standing: false,
    ...(revoked.subject !== undefined ? {subject: revoked.subject} : {}),
  }, {now: currentNow(deps)});
  out(`revoked ${revoked.id} (${revoked.adrId}/${revoked.ruleId} ${revoked.target}) as ${revoke.id}\n`);
  return 0;
}

const DECISION_STAGES = new Set<string>(['design', 'implementation', 'ticket']);

/** A flag's value; null when the flag is present without one. */
function flagValue(argv: string[], flag: string): string | undefined | null {
  if (!flagSet(argv, flag)) return undefined;
  const value = valueAfter(argv, flag);
  return value === undefined || value.startsWith('--') ? null : value;
}

function decidedBy(argv: string[], deps: AdrCliDeps): string {
  let by = 'unknown';
  if (deps.git) {
    const result = deps.git(['config', 'user.name']);
    const name = result.stdout.trim();
    if (result.status === 0 && name !== '') by = name;
  }
  return valueAfter(argv, '--by') ?? by;
}

/**
 * #291: `decide --adr <ADR-id> [--rule <rule-id>]` records one decision for
 * every finding of that ADR rule (or of every rule of the ADR) as a single
 * ledger entry whose target is '*', so it also covers targets later checks
 * flag. Here --adr names the ADR being decided, so an amendment names its
 * proposed ADR with --amendment. Like every decision, only a human records it.
 */
function runRuleDecide(
  argv: string[],
  deps: AdrCliDeps,
  kind: {override: boolean; amend: boolean; reason: string | undefined},
): number {
  const root = deps.cwd ?? process.cwd();
  const out = output(deps);

  const adrId = flagValue(argv, '--adr');
  if (!adrId) return failure(out, 'a rule-level decision needs --adr <ADR-id>');
  const ruleId = flagValue(argv, '--rule');
  if (ruleId === null) return failure(out, '--rule needs a rule id such as R1');
  const amendmentAdr = flagValue(argv, '--amendment');
  if (amendmentAdr === null || (kind.amend && amendmentAdr === undefined)) {
    return failure(out, 'a rule-level amendment needs --amendment <ADR-NNNN> (--adr names the ADR being decided)');
  }

  const config = resolveGateConfig(root)?.config ?? readAdrConfig(root) ?? proposeAdrConfig(root);
  if (!config) return failure(out, 'no ADR directory found');
  let adrs: Adr[];
  try {
    adrs = loadGateAdrs(root, config);
  } catch (error) {
    return failure(out, `cannot read ADRs: ${(error as Error).message}`);
  }
  const adr = adrs.find((entry) => entry.id === adrId);
  if (!adr) return failure(out, `unknown ADR ${adrId}`);
  if (ruleId !== undefined && !adr.rules.some((rule) => rule.id === ruleId)) {
    return failure(out, `unknown rule ${ruleId} in ${adrId}`);
  }
  let adrHash = '';
  try {
    if (adr.path) adrHash = adrContentHash(readFileSync(adr.path, 'utf8'));
  } catch {
    adrHash = '';
  }

  let document: any;
  try {
    document = JSON.parse(readFileSync(latestPath(root), 'utf8'));
  } catch {
    document = undefined;
  }
  const findings: AdrGateFinding[] = Array.isArray(document?.findings) ? document.findings : [];
  const covered = findingsForRule(findings, {adrId, ...(ruleId !== undefined ? {ruleId} : {})});
  const checkSubject = covered[0]?.subject ?? findings[0]?.subject;
  const scope = {
    adrId,
    ...(ruleId !== undefined ? {ruleId} : {}),
    ...(checkSubject !== undefined ? {subject: checkSubject} : {}),
  };
  const label = ruleId === undefined ? `${adrId} (every rule)` : `${adrId}/${ruleId}`;
  const standing = flagSet(argv, '--standing');
  if (covered.length === 0 && !standing) {
    return failure(
      out,
      `no finding of the last ADR check matches ${label}; add --standing --expires <date|until-adr-change> to decide for future findings`,
    );
  }

  const stage = valueAfter(argv, '--stage') ?? covered[0]?.stage ?? document?.stage;
  if (typeof stage !== 'string' || !DECISION_STAGES.has(stage)) {
    return failure(out, 'a rule-level decision needs --stage design|implementation|ticket when no ADR check names one');
  }
  const deliverable = covered[0]?.deliverable ?? findings[0]?.deliverable;

  const expires = valueAfter(argv, '--expires');
  const input: GateDecisionInput = {
    by: decidedBy(argv, deps),
    decision: kind.override ? 'override' : kind.amend ? 'amend' : 'revise',
    rationale: kind.reason ?? '',
    stage: stage as GateDecisionInput['stage'],
    ...(deliverable !== undefined ? {deliverable} : {}),
    ...(amendmentAdr !== undefined ? {amendmentAdr} : {}),
    ...(standing ? {standing: true} : {}),
    ...(expires !== undefined ? {expires} : {}),
  };
  let decision: ReturnType<typeof recordRuleDecision>;
  try {
    decision = recordRuleDecision(root, {...scope, adrHash, covered}, input);
  } catch (error) {
    return failure(out, (error as Error).message);
  }
  const plural = covered.length === 1 ? '' : 's';
  out(`${decision.id}\n`);
  out(`${label}: covers ${covered.length} finding${plural} of the last ADR check and later findings on any target${standing ? ' until it lapses' : ''}\n`);
  return 0;
}

