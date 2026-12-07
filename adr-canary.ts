// ADR 0019 item 1 (canary calibration). Before a rule is used to judge a
// subject, the judge must tell its conforming and contradicting examples apart.
// A rule it cannot discriminate is uncheckable and is reported, never judged.
// Results are cached by the rule's content hash; judge errors are not cached.

import { createHash } from 'node:crypto';
import type { Adr, AdrRule, AdrRuleExamples } from './adr.ts';
import type { ExampleJudge, ExampleVerdict } from './adr-pairs.ts';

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

type RuleInput = {adr: Adr; rule: AdrRule; adrHash: string};
type ExampleName = keyof AdrRuleExamples;
type ExampleCall = {index: number; example: ExampleName; text: string};
type ExampleVerdicts = {conforms?: ExampleVerdict; contradicts?: ExampleVerdict};

const EXAMPLE_CONCURRENCY = 4;

function calibrationKey(adrHash: string, ruleId: string, examples: AdrRuleExamples): string {
  return createHash('sha256')
    .update(`${adrHash}${ruleId}${examples.conforms}${examples.contradicts}`)
    .digest('hex');
}

function classify(entry: RuleInput, verdicts: ExampleVerdicts): RuleCalibration {
  const {adr, rule} = entry;
  const conforming = verdicts.conforms ?? 'error';
  const contradicting = verdicts.contradicts ?? 'error';
  if (conforming === 'error' || contradicting === 'error') {
    return {adrId: adr.id, ruleId: rule.id, state: 'error'};
  }
  if ((conforming === 'conforms' || conforming === 'not_applicable') && contradicting === 'contradicts') {
    return {adrId: adr.id, ruleId: rule.id, state: 'calibrated'};
  }
  return {
    adrId: adr.id,
    ruleId: rule.id,
    state: 'uncheckable',
    reason: `conforming example judged ${conforming}, contradicting example judged ${contradicting}`,
  };
}

async function judgeExample(judge: ExampleJudge, entry: RuleInput, text: string): Promise<ExampleVerdict> {
  try {
    const answer = await judge(entry.adr, entry.rule, text);
    return answer.verdict;
  } catch {
    return 'error';
  }
}

async function runBounded<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({length: Math.min(limit, items.length)}, async () => {
    while (next < items.length) {
      const item = items[next]!;
      next += 1;
      await run(item);
    }
  });
  await Promise.all(workers);
}

/** Calibrate every rule against the judge, in input order, with at most four example calls in flight. */
export async function calibrateRules(
  rules: readonly RuleInput[],
  judge: ExampleJudge,
  options: {cache?: CalibrationCache} = {},
): Promise<RuleCalibration[]> {
  const cache = options.cache;
  const results = new Array<RuleCalibration | undefined>(rules.length);
  const keys = new Array<string | undefined>(rules.length);
  const calls: ExampleCall[] = [];

  rules.forEach((entry, index) => {
    const {adr, rule, adrHash} = entry;
    const examples = rule.examples;
    if (!examples) {
      results[index] = {adrId: adr.id, ruleId: rule.id, state: 'uncalibrated'};
      return;
    }
    const key = calibrationKey(adrHash, rule.id, examples);
    keys[index] = key;
    const cached = cache?.get(key);
    if (cached) {
      results[index] = {...cached, adrId: adr.id, ruleId: rule.id};
      return;
    }
    calls.push({index, example: 'conforms', text: examples.conforms});
    calls.push({index, example: 'contradicts', text: examples.contradicts});
  });

  const verdicts = new Map<number, ExampleVerdicts>();
  await runBounded(calls, EXAMPLE_CONCURRENCY, async (call) => {
    const entry = rules[call.index]!;
    const verdict = await judgeExample(judge, entry, call.text);
    const found = verdicts.get(call.index) ?? {};
    found[call.example] = verdict;
    verdicts.set(call.index, found);
  });

  for (let index = 0; index < results.length; index += 1) {
    if (results[index]) continue;
    const calibrated = classify(rules[index]!, verdicts.get(index) ?? {});
    results[index] = calibrated;
    const key = keys[index];
    if (calibrated.state !== 'error' && key && cache) cache.set(key, calibrated);
  }

  return results as RuleCalibration[];
}
