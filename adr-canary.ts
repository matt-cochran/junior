// ADR 0019 item 1 (canary calibration). C2 stub: every rule is uncalibrated.
// L-CANARY implements the contract in contract-0.24.md §1.

import type { Adr, AdrRule } from './adr.ts';
import type { ExampleJudge } from './adr-pairs.ts';

export type CalibrationState = 'calibrated' | 'uncheckable' | 'uncalibrated' | 'error';

export interface RuleCalibration {
  adrId: string;
  ruleId: string;
  state: CalibrationState;
  reason?: string;
}

export interface CalibrationCache {
  get(key: string): RuleCalibration | undefined;
  set(key: string, value: RuleCalibration): void;
}

export async function calibrateRules(
  rules: readonly {adr: Adr; rule: AdrRule; adrHash: string}[],
  _judge: ExampleJudge,
  _options: {cache?: CalibrationCache} = {},
): Promise<RuleCalibration[]> {
  return rules.map(({adr, rule}) => ({adrId: adr.id, ruleId: rule.id, state: 'uncalibrated'}));
}
