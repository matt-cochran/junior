// ADR 0019 items 3 and 4 (relevance, then conformance; reverse selection).
// C2 stub: keeps every pair. L-RELEVANCE implements contract-0.24.md §1.

import type { GatePair, RelevanceJudge, ReverseJudge } from './adr-pairs.ts';

export interface PairSelection {
  kept: GatePair[];
  mode: 'off' | 'relevance' | 'reverse';
  dropped: {irrelevant: number; reverse: number};
  /** Judge calls that failed; their pairs were kept. */
  failed: number;
}

export async function selectPairs(
  pairs: readonly GatePair[],
  _judges: {relevance: RelevanceJudge; reverse: ReverseJudge},
  _options: {mode: 'auto' | 'relevance' | 'reverse' | 'off'; reverseThreshold: number},
): Promise<PairSelection> {
  return {kept: [...pairs], mode: 'off', dropped: {irrelevant: 0, reverse: 0}, failed: 0};
}
