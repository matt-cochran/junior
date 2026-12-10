// ADR 0018 R5/R6: recording human decisions on gate findings (split out of adr-gate.ts).

import {
  ANY_RULE,
  ANY_TARGET,
  appendDecision,
  type AdrDecision,
  type AdrDecisionInput,
  type AdrDecisionVerdict,
} from './adr-ledger.ts';
import type { AdrGateFinding, GateDecisionInput } from './adr-gate.ts';

/**
 * ADR 0018 R5/R6: record the human decision for one finding. The ledger owns
 * the id and timestamp; the finding supplies the checked verdict and hash.
 */
export function recordGateDecision(
  root: string,
  finding: AdrGateFinding,
  input: GateDecisionInput,
): AdrDecision {
  const entry: AdrDecisionInput = {
    by: input.by,
    stage: input.stage,
    adrId: finding.adrId,
    ruleId: finding.ruleId,
    target: finding.target,
    verdict: finding.verdict,
    probability: finding.probability,
    confidence: finding.confidence,
    decision: input.decision,
    rationale: input.rationale,
    ...((input.subject ?? finding.subject) ? {subject: input.subject ?? finding.subject} : {}),
    ...(input.deliverable !== undefined ? {deliverable: input.deliverable} : {}),
    ...(input.pr !== undefined ? {pr: input.pr} : {}),
    ...(input.ticket !== undefined ? {ticket: input.ticket} : {}),
    ...(input.amendmentAdr !== undefined ? {amendmentAdr: input.amendmentAdr} : {}),
    ...(input.standing !== undefined ? {standing: input.standing} : {}),
    ...(input.expires !== undefined ? {expires: input.expires} : {}),
    ...(finding.adrHash ? {adrHash: finding.adrHash} : {}),
    ...(!input.standing && finding.evidenceHash ? {evidenceHash: finding.evidenceHash} : {}),
  };
  return appendDecision(root, entry);
}

/** #291: the ADR (and optionally one rule) a rule-level decision covers. */
export interface GateRuleScope {
  adrId: string;
  /** Omitted: every rule of the ADR. */
  ruleId?: string;
  /** #313: the check subject the covered findings belong to. */
  subject?: string;
}

/** #291: the findings of a check that a rule- or ADR-level decision covers. */
export function findingsForRule<T extends Pick<AdrGateFinding, 'adrId' | 'ruleId'>>(
  findings: readonly T[],
  scope: GateRuleScope,
): T[] {
  return findings.filter(
    (finding) => finding.adrId === scope.adrId && (scope.ruleId === undefined || finding.ruleId === scope.ruleId),
  );
}

/**
 * #291: record one decision for every target of an ADR rule (or of every rule
 * of the ADR) as a single ledger entry with target '*'. It covers each matching
 * finding of the last check and, like a per-finding decision, later findings:
 * a standing one across deliverables until it lapses, otherwise for the same
 * deliverable. The verdict is the worst among the covered findings.
 */
export function recordRuleDecision(
  root: string,
  scope: GateRuleScope & {adrHash: string; covered: readonly Pick<AdrGateFinding, 'verdict'>[]},
  input: GateDecisionInput,
): AdrDecision {
  const verdict: AdrDecisionVerdict = scope.covered.some((finding) => finding.verdict === 'contradicts')
    ? 'contradicts'
    : 'uncertain';
  const entry: AdrDecisionInput = {
    by: input.by,
    stage: input.stage,
    adrId: scope.adrId,
    ruleId: scope.ruleId ?? ANY_RULE,
    target: ANY_TARGET,
    verdict,
    probability: null,
    confidence: null,
    decision: input.decision,
    rationale: input.rationale,
    ...((input.subject ?? scope.subject) ? {subject: input.subject ?? scope.subject} : {}),
    ...(input.deliverable !== undefined ? {deliverable: input.deliverable} : {}),
    ...(input.pr !== undefined ? {pr: input.pr} : {}),
    ...(input.ticket !== undefined ? {ticket: input.ticket} : {}),
    ...(input.amendmentAdr !== undefined ? {amendmentAdr: input.amendmentAdr} : {}),
    ...(input.standing !== undefined ? {standing: input.standing} : {}),
    ...(input.expires !== undefined ? {expires: input.expires} : {}),
    ...(scope.adrHash ? {adrHash: scope.adrHash} : {}),
  };
  return appendDecision(root, entry);
}

/**
 * ADR 0018 R8: confirm the earlier ticket-stage decision in one step by
 * appending a new entry for the current stage that references the carried id.
 */
export function confirmCarried(root: string, finding: AdrGateFinding, by: string): AdrDecision {
  const carried = finding.carried;
  if (!carried) throw new Error('confirmCarried requires a finding with a carried decision');
  const entry: AdrDecisionInput = {
    by,
    stage: finding.stage,
    adrId: finding.adrId,
    ruleId: finding.ruleId,
    target: finding.target,
    verdict: carried.verdict as AdrDecisionVerdict,
    probability: carried.probability,
    confidence: carried.confidence,
    decision: carried.decision,
    rationale: `confirmed ticket-stage decision ${carried.id}: ${carried.rationale}`,
    ...((carried as AdrDecision & {subject?: string}).subject ? {subject: (carried as AdrDecision & {subject?: string}).subject} : {}),
    ...(carried.deliverable !== undefined ? {deliverable: carried.deliverable} : {}),
    ...(carried.pr !== undefined ? {pr: carried.pr} : {}),
    ...(carried.ticket !== undefined ? {ticket: carried.ticket} : {}),
    ...(carried.amendmentAdr !== undefined ? {amendmentAdr: carried.amendmentAdr} : {}),
    ...(carried.expires !== undefined ? {expires: carried.expires} : {}),
    ...(carried.adrHash !== undefined ? {adrHash: carried.adrHash} : {}),
    standing: carried.standing,
  };
  return appendDecision(root, entry);
}
