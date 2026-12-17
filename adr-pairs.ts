// ADR 0019: the (rule, subject) pair every calibration stage works on, and the
// judge callbacks the gate supplies. Pure types plus the pair key; no model calls.

import type { Adr, AdrRule } from './adr.ts';
import type { GateSubject } from './adr-gate.ts';

/** One rule of one ADR against one subject. `forced` pairs (cited, path-scoped, on-topic retrieval) are never dropped. */
export interface GatePair {
  adr: Adr;
  rule: AdrRule;
  subject: GateSubject;
  forced: boolean;
}

/** The stable key of a pair: `ADR-0001/R1@src/a.ts`. */
export function pairKey(adrId: string, ruleId: string, target: string): string {
  return `${adrId}/${ruleId}@${target}`;
}

/** The key of a GatePair. */
export function keyOf(pair: GatePair): string {
  return pairKey(pair.adr.id, pair.rule.id, pair.subject.target);
}

export type ExampleVerdict = 'conforms' | 'contradicts' | 'not_applicable' | 'uncertain' | 'error';

/** Judge one rule against one example text, on the conformance scale. */
export type ExampleJudge = (adr: Adr, rule: AdrRule, example: string) => Promise<{verdict: ExampleVerdict; probability: number | null}>;

/** One relevance answer per pair, by pair key; a missing key means unknown (the pair is kept). */
export type RelevanceJudge = (pairs: readonly GatePair[]) => Promise<Map<string, 'yes' | 'no' | 'unknown'>>;

/** For one subject, the keys of the candidate pairs the change touches; null when the call failed (keep all). */
export type ReverseJudge = (subject: GateSubject, candidates: readonly GatePair[]) => Promise<Set<string> | null>;

/** A conservative path-derived role hint for the judge. Mixed or unknown
 * subjects get no hint so an explicitly scoped rule remains enforceable. */
export function subjectFileRole(subject:GateSubject): 'build/test tooling'|undefined {
 const files=subject.files ?? [];
 return files.length>0 && files.every((path)=>/(?:^|\/)(?:scripts|tests?|__tests__|\.github)(?:\/|$)|(?:\.(?:test|spec|config)\.[^/]+)$/i.test(path))
  ? 'build/test tooling' : undefined;
}
