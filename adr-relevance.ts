// ADR 0019 items 3 and 4 (relevance, then conformance; reverse selection).
// Pure pair selection: no model calls of its own, the gate supplies the judges.
//
// `auto` picks subject-major reverse selection for big changes and rule-major
// relevance otherwise. Forced pairs (cited, path-scoped, on-topic retrieval)
// are never dropped and never sent to a judge. A failed judge keeps its pairs.

import { keyOf, type GatePair, type RelevanceJudge, type ReverseJudge } from './adr-pairs.ts';

export interface PairSelection {
  kept: GatePair[];
  mode: 'off' | 'relevance' | 'reverse';
  dropped: {irrelevant: number; reverse: number};
  /** Judge calls that failed; their pairs were kept. */
  failed: number;
}

type SelectionMode = 'auto' | 'relevance' | 'reverse' | 'off';
type Judges = {relevance: RelevanceJudge; reverse: ReverseJudge};

const REVERSE_CONCURRENCY = 4;

export async function selectPairs(
  pairs: readonly GatePair[],
  judges: Judges,
  options: {mode: SelectionMode; reverseThreshold: number},
): Promise<PairSelection> {
  const mode = resolveMode(options.mode, pairs.length, options.reverseThreshold);
  const kept: PairSelection = {kept: [...pairs], mode, dropped: {irrelevant: 0, reverse: 0}, failed: 0};
  if (mode === 'off') return kept;
  const unforced = pairs.filter((pair) => !pair.forced);
  if (unforced.length === 0) return kept;
  return mode === 'relevance' ? byRelevance(pairs, unforced, judges.relevance) : byReverse(pairs, unforced, judges.reverse);
}

/** `auto` turns into `reverse` above the threshold, otherwise into `relevance`. */
function resolveMode(mode: SelectionMode, count: number, reverseThreshold: number): PairSelection['mode'] {
  if (mode !== 'auto') return mode;
  return count > reverseThreshold ? 'reverse' : 'relevance';
}

/** Rule-major selection: one relevance call for the unforced pairs, drop only on `no`. */
async function byRelevance(pairs: readonly GatePair[], unforced: readonly GatePair[], judge: RelevanceJudge): Promise<PairSelection> {
  let answers: Map<string, 'yes' | 'no' | 'unknown'>;
  try {
    answers = await judge(unforced);
  } catch {
    return {kept: [...pairs], mode: 'relevance', dropped: {irrelevant: 0, reverse: 0}, failed: 1};
  }
  const droppedKeys = new Set(unforced.filter((pair) => answers.get(keyOf(pair)) === 'no').map(keyOf));
  const kept = pairs.filter((pair) => pair.forced || !droppedKeys.has(keyOf(pair)));
  return {kept, mode: 'relevance', dropped: {irrelevant: droppedKeys.size, reverse: 0}, failed: 0};
}

/** Subject-major selection: one call per subject, keep the chosen keys, keep all on null. */
async function byReverse(pairs: readonly GatePair[], unforced: readonly GatePair[], judge: ReverseJudge): Promise<PairSelection> {
  const chosen = new Set<string>();
  let failed = 0;
  const groups = groupBySubject(unforced);
  let next = 0;
  // Subjects are independent; a few run side by side (the transport paces requests).
  const worker = async (): Promise<void> => {
    while (next < groups.length) {
      const group = groups[next]!;
      next += 1;
      const answer = await reverseAnswer(judge, group);
      if (answer === null) failed += 1;
      for (const key of answer ?? group.map(keyOf)) chosen.add(key);
    }
  };
  await Promise.all(Array.from({length: Math.min(REVERSE_CONCURRENCY, groups.length)}, worker));
  const kept = pairs.filter((pair) => pair.forced || chosen.has(keyOf(pair)));
  return {kept, mode: 'reverse', dropped: {irrelevant: 0, reverse: unforced.length - chosen.size}, failed};
}

/** One subject's chosen candidate keys, or null when the call failed or threw. */
async function reverseAnswer(judge: ReverseJudge, group: readonly GatePair[]): Promise<string[] | null> {
  const candidateKeys = new Set(group.map(keyOf));
  try {
    const answer = await judge(group[0]!.subject, group);
    return answer === null ? null : [...answer].filter((key) => candidateKeys.has(key));
  } catch {
    return null;
  }
}

/** Group pairs by subject target, preserving each group's input order. */
function groupBySubject(pairs: readonly GatePair[]): GatePair[][] {
  const groups = new Map<string, GatePair[]>();
  for (const pair of pairs) {
    const group = groups.get(pair.subject.target);
    if (group) group.push(pair);
    else groups.set(pair.subject.target, [pair]);
  }
  return [...groups.values()];
}
