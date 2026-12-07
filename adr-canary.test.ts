// Behavioral tests for ADR 0019 canary calibration (contract-0.24.md §1).
// Each scenario states one observable outcome of the public calibrateRules API.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Adr, AdrRule } from './adr.ts';
import { calibrateRules, type RuleCalibration } from './adr-canary.ts';
import type { ExampleJudge, ExampleVerdict } from './adr-pairs.ts';

function adr(number = 1): Adr {
  return {
    id: `ADR-${String(number).padStart(4, '0')}`,
    number,
    title: 'Keep the event loop free',
    status: 'accepted',
    date: '2026-01-01',
    supersedes: [],
    appliesTo: ['src/**'],
    appliesToSymbols: [],
    rules: [],
    context: '',
    decision: '',
    consequences: '',
    path: '',
  };
}

function rule(id = 'R1', examples?: {conforms: string; contradicts: string}): AdrRule {
  return {id, text: 'Do not block the event loop', ...(examples ? {examples} : {})};
}

function verdictFor(verdicts: Record<string, ExampleVerdict>): {judge: ExampleJudge; calls: () => number} {
  let calls = 0;
  const judge: ExampleJudge = async (_adr, _rule, example) => {
    calls += 1;
    const verdict = verdicts[example] ?? 'uncertain';
    return {verdict, probability: verdict === 'uncertain' ? null : 1};
  };
  return {judge, calls: () => calls};
}

const examples = {conforms: 'await work()', contradicts: 'work().wait()'};
const input = (number = 1, id = 'R1', ruleExamples = examples) => ({adr: adr(number), rule: rule(id, ruleExamples), adrHash: `hash-${number}`});

test('a rule without examples is uncalibrated', async () => {
  const {judge} = verdictFor({});
  const [result] = await calibrateRules([{adr: adr(), rule: rule(), adrHash: 'hash'}], judge);
  assert.equal(result?.state, 'uncalibrated');
});

test('a rule without examples never reaches the example judge', async () => {
  const {judge, calls} = verdictFor({});
  await calibrateRules([{adr: adr(), rule: rule(), adrHash: 'hash'}], judge);
  assert.equal(calls(), 0);
});

test('a conforming example judged conforms and a contradicting example judged contradicts is calibrated', async () => {
  const {judge} = verdictFor({[examples.conforms]: 'conforms', [examples.contradicts]: 'contradicts'});
  const [result] = await calibrateRules([input()], judge);
  assert.equal(result?.state, 'calibrated');
});

test('a conforming example judged not_applicable and a contradicting example judged contradicts is calibrated', async () => {
  const {judge} = verdictFor({[examples.conforms]: 'not_applicable', [examples.contradicts]: 'contradicts'});
  const [result] = await calibrateRules([input()], judge);
  assert.equal(result?.state, 'calibrated');
});

test('examples judged the same way make the rule uncheckable with the judge verdicts in the reason', async () => {
  const {judge} = verdictFor({[examples.conforms]: 'uncertain', [examples.contradicts]: 'conforms'});
  const [result] = await calibrateRules([input()], judge);
  assert.deepEqual(
    {state: result?.state, reason: result?.reason},
    {state: 'uncheckable', reason: 'conforming example judged uncertain, contradicting example judged conforms'},
  );
});

test('a judge error on an example makes the rule an error', async () => {
  const {judge} = verdictFor({[examples.conforms]: 'error', [examples.contradicts]: 'contradicts'});
  const [result] = await calibrateRules([input()], judge);
  assert.equal(result?.state, 'error');
});

test('an error calibration is never cached', async () => {
  const cache = new Map<string, RuleCalibration>();
  const {judge} = verdictFor({[examples.conforms]: 'error', [examples.contradicts]: 'contradicts'});
  await calibrateRules([input()], judge, {cache});
  assert.equal(cache.size, 0);
});

test('a cached calibration is reused without calling the judge', async () => {
  const cache = new Map<string, RuleCalibration>();
  const first = verdictFor({[examples.conforms]: 'conforms', [examples.contradicts]: 'contradicts'});
  await calibrateRules([input()], first.judge, {cache});
  const second = verdictFor({});
  await calibrateRules([input()], second.judge, {cache});
  assert.equal(second.calls(), 0);
});

test('results are one per input rule in input order', async () => {
  const {judge} = verdictFor({[examples.conforms]: 'conforms', [examples.contradicts]: 'contradicts'});
  const results = await calibrateRules(
    [input(1, 'R1'), {adr: adr(2), rule: rule('R2'), adrHash: 'hash-2'}, input(3, 'R3')],
    judge,
  );
  assert.deepEqual(results.map((result) => `${result.adrId}/${result.ruleId}`), ['ADR-0001/R1', 'ADR-0002/R2', 'ADR-0003/R3']);
});

test('example judge calls run concurrently', async () => {
  let inFlight = 0;
  let maximum = 0;
  const judge: ExampleJudge = async (_adr, _rule, example) => {
    inFlight += 1;
    maximum = Math.max(maximum, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return {verdict: example === examples.conforms ? 'conforms' : 'contradicts', probability: 1};
  };
  await calibrateRules(Array.from({length: 4}, (_, index) => input(index + 1, `R${index + 1}`)), judge);
  assert.ok(maximum > 1);
});

test('example judge calls are bounded to four in flight', async () => {
  let inFlight = 0;
  let maximum = 0;
  const judge: ExampleJudge = async (_adr, _rule, example) => {
    inFlight += 1;
    maximum = Math.max(maximum, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return {verdict: example === examples.conforms ? 'conforms' : 'contradicts', probability: 1};
  };
  await calibrateRules(Array.from({length: 6}, (_, index) => input(index + 1, `R${index + 1}`)), judge);
  assert.ok(maximum <= 4);
});
