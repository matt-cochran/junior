// Behavioral tests for ADR 0019 pair selection (contract-0.24.md §1).
//
// Every scenario is offline and drives `selectPairs` through its public
// interface with fake judges. Each test states one observable outcome.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Adr, AdrRule } from './adr.ts';
import type { GateSubject } from './adr-gate.ts';
import { keyOf, type GatePair, type RelevanceJudge, type ReverseJudge } from './adr-pairs.ts';
import { selectPairs } from './adr-relevance.ts';

function makeAdr(id: string): Adr {
  return {
    id,
    number: Number.parseInt(id.slice(4), 10),
    title: `Decision ${id}`,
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

function makeRule(id: string): AdrRule {
  return {id, text: `Rule ${id} text.`};
}

function makeSubject(target: string): GateSubject {
  return {target, files: [target], text: `change to ${target}`};
}

function makePair(adrId: string, ruleId: string, target: string, forced = false): GatePair {
  return {adr: makeAdr(adrId), rule: makeRule(ruleId), subject: makeSubject(target), forced};
}

/** A relevance judge that records its calls and answers from a fixed map. */
function relevanceStub(answer: (key: string) => 'yes' | 'no' | 'unknown' | undefined): {judge: RelevanceJudge; calls: string[][]} {
  const calls: string[][] = [];
  const judge: RelevanceJudge = async (pairs) => {
    calls.push(pairs.map(keyOf));
    const answers = new Map<string, 'yes' | 'no' | 'unknown'>();
    for (const pair of pairs) {
      const value = answer(keyOf(pair));
      if (value !== undefined) answers.set(keyOf(pair), value);
    }
    return answers;
  };
  return {judge, calls};
}

/** A reverse judge that records its calls and answers from a fixed map. */
function reverseStub(
  answer: (target: string) => Set<string> | null,
): {judge: ReverseJudge; calls: {target: string; keys: string[]}[]} {
  const calls: {target: string; keys: string[]}[] = [];
  const judge: ReverseJudge = async (subject, candidates) => {
    calls.push({target: subject.target, keys: candidates.map(keyOf)});
    return answer(subject.target);
  };
  return {judge, calls};
}

function failingJudges(): {relevance: RelevanceJudge; reverse: ReverseJudge} {
  return {
    relevance: async () => {
      throw new Error('relevance down');
    },
    reverse: async () => {
      throw new Error('reverse down');
    },
  };
}

function keysOf(pairs: readonly GatePair[]): string[] {
  return pairs.map(keyOf);
}

// --- mode resolution -------------------------------------------------------

test('auto selects reverse above the reverse threshold', async () => {
  const pairs = [makePair('ADR-0001', 'R1', 'src/a.ts'), makePair('ADR-0001', 'R1', 'src/b.ts')];
  const reverse = reverseStub(() => null);
  const selection = await selectPairs(pairs, {relevance: relevanceStub(() => 'yes').judge, reverse: reverse.judge}, {mode: 'auto', reverseThreshold: 1});
  assert.equal(selection.mode, 'reverse');
});

test('auto selects relevance at or below the reverse threshold', async () => {
  const pairs = [makePair('ADR-0001', 'R1', 'src/a.ts'), makePair('ADR-0001', 'R1', 'src/b.ts')];
  const selection = await selectPairs(pairs, {relevance: relevanceStub(() => 'yes').judge, reverse: reverseStub(() => null).judge}, {mode: 'auto', reverseThreshold: 2});
  assert.equal(selection.mode, 'relevance');
});

// --- forced pairs ----------------------------------------------------------

test('forced pairs survive a relevance answer of no', async () => {
  const forced = makePair('ADR-0001', 'R1', 'src/a.ts', true);
  const unforced = makePair('ADR-0001', 'R1', 'src/b.ts');
  const relevance = relevanceStub(() => 'no');
  const selection = await selectPairs([forced, unforced], {relevance: relevance.judge, reverse: reverseStub(() => null).judge}, {mode: 'relevance', reverseThreshold: 400});
  assert.deepEqual(keysOf(selection.kept), keysOf([forced]));
});

test('forced pairs are never sent to the relevance judge', async () => {
  const forced = makePair('ADR-0001', 'R1', 'src/a.ts', true);
  const unforced = makePair('ADR-0001', 'R1', 'src/b.ts');
  const relevance = relevanceStub(() => 'yes');
  await selectPairs([forced, unforced], {relevance: relevance.judge, reverse: reverseStub(() => null).judge}, {mode: 'relevance', reverseThreshold: 400});
  assert.deepEqual(relevance.calls.flat(), keysOf([unforced]));
});

test('forced pairs survive a reverse selection', async () => {
  const forced = makePair('ADR-0001', 'R1', 'src/a.ts', true);
  const unforced = makePair('ADR-0001', 'R2', 'src/a.ts');
  const selection = await selectPairs([forced, unforced], {relevance: relevanceStub(() => 'yes').judge, reverse: reverseStub(() => new Set()).judge}, {mode: 'reverse', reverseThreshold: 400});
  assert.deepEqual(keysOf(selection.kept), keysOf([forced]));
});

// --- relevance -------------------------------------------------------------

test('relevance keeps yes, unknown and missing answers and drops only no', async () => {
  const yes = makePair('ADR-0001', 'R1', 'src/yes.ts');
  const no = makePair('ADR-0001', 'R1', 'src/no.ts');
  const unknown = makePair('ADR-0001', 'R1', 'src/unknown.ts');
  const missing = makePair('ADR-0001', 'R1', 'src/missing.ts');
  const answers = new Map<string, 'yes' | 'no' | 'unknown'>([
    [keyOf(yes), 'yes'],
    [keyOf(no), 'no'],
    [keyOf(unknown), 'unknown'],
  ]);
  const selection = await selectPairs([yes, no, unknown, missing], {relevance: async () => answers, reverse: reverseStub(() => null).judge}, {mode: 'relevance', reverseThreshold: 400});
  assert.deepEqual(keysOf(selection.kept), keysOf([yes, unknown, missing]));
});

test('relevance counts its dropped pairs as irrelevant', async () => {
  const pairs = [makePair('ADR-0001', 'R1', 'src/a.ts'), makePair('ADR-0001', 'R1', 'src/b.ts')];
  const selection = await selectPairs(pairs, {relevance: relevanceStub(() => 'no').judge, reverse: reverseStub(() => null).judge}, {mode: 'relevance', reverseThreshold: 400});
  assert.deepEqual(selection.dropped, {irrelevant: 2, reverse: 0});
});

test('a throwing relevance judge keeps every pair', async () => {
  const pairs = [makePair('ADR-0001', 'R1', 'src/a.ts'), makePair('ADR-0001', 'R1', 'src/b.ts')];
  const selection = await selectPairs(pairs, failingJudges(), {mode: 'relevance', reverseThreshold: 400});
  assert.deepEqual(keysOf(selection.kept), keysOf(pairs));
});

test('a throwing relevance judge counts one failed call', async () => {
  const pairs = [makePair('ADR-0001', 'R1', 'src/a.ts'), makePair('ADR-0001', 'R1', 'src/b.ts')];
  const selection = await selectPairs(pairs, failingJudges(), {mode: 'relevance', reverseThreshold: 400});
  assert.equal(selection.failed, 1);
});

// --- reverse ---------------------------------------------------------------

test('reverse calls once per subject with that subject\'s unforced pairs', async () => {
  const a1 = makePair('ADR-0001', 'R1', 'src/a.ts');
  const a2 = makePair('ADR-0002', 'R1', 'src/a.ts');
  const aForced = makePair('ADR-0003', 'R1', 'src/a.ts', true);
  const b1 = makePair('ADR-0001', 'R2', 'src/b.ts');
  const reverse = reverseStub(() => null);
  await selectPairs([a1, a2, aForced, b1], {relevance: relevanceStub(() => 'yes').judge, reverse: reverse.judge}, {mode: 'reverse', reverseThreshold: 400});
  assert.deepEqual(reverse.calls, [
    {target: 'src/a.ts', keys: keysOf([a1, a2])},
    {target: 'src/b.ts', keys: keysOf([b1])},
  ]);
});

test('reverse keeps only the chosen pair keys', async () => {
  const chosen = makePair('ADR-0001', 'R1', 'src/a.ts');
  const rejected = makePair('ADR-0001', 'R2', 'src/a.ts');
  const selection = await selectPairs([chosen, rejected], {relevance: relevanceStub(() => 'yes').judge, reverse: reverseStub(() => new Set([keyOf(chosen)])).judge}, {mode: 'reverse', reverseThreshold: 400});
  assert.deepEqual(keysOf(selection.kept), keysOf([chosen]));
});

test('reverse counts its dropped pairs as reverse', async () => {
  const chosen = makePair('ADR-0001', 'R1', 'src/a.ts');
  const rejected = makePair('ADR-0001', 'R2', 'src/a.ts');
  const selection = await selectPairs([chosen, rejected], {relevance: relevanceStub(() => 'yes').judge, reverse: reverseStub(() => new Set([keyOf(chosen)])).judge}, {mode: 'reverse', reverseThreshold: 400});
  assert.deepEqual(selection.dropped, {irrelevant: 0, reverse: 1});
});

test('a null reverse answer keeps all of that subject\'s pairs', async () => {
  const first = makePair('ADR-0001', 'R1', 'src/a.ts');
  const second = makePair('ADR-0001', 'R2', 'src/a.ts');
  const selection = await selectPairs([first, second], {relevance: relevanceStub(() => 'yes').judge, reverse: reverseStub(() => null).judge}, {mode: 'reverse', reverseThreshold: 400});
  assert.deepEqual(keysOf(selection.kept), keysOf([first, second]));
});

test('a null reverse answer counts one failed call', async () => {
  const first = makePair('ADR-0001', 'R1', 'src/a.ts');
  const second = makePair('ADR-0001', 'R2', 'src/a.ts');
  const selection = await selectPairs([first, second], {relevance: relevanceStub(() => 'yes').judge, reverse: reverseStub(() => null).judge}, {mode: 'reverse', reverseThreshold: 400});
  assert.equal(selection.failed, 1);
});

test('a throwing reverse judge keeps all of that subject\'s pairs', async () => {
  const first = makePair('ADR-0001', 'R1', 'src/a.ts');
  const second = makePair('ADR-0001', 'R2', 'src/a.ts');
  const selection = await selectPairs([first, second], failingJudges(), {mode: 'reverse', reverseThreshold: 400});
  assert.deepEqual(keysOf(selection.kept), keysOf([first, second]));
});

// --- ordering and off ------------------------------------------------------

test('kept pairs preserve the input order', async () => {
  const first = makePair('ADR-0001', 'R1', 'src/a.ts');
  const dropped = makePair('ADR-0001', 'R2', 'src/b.ts');
  const last = makePair('ADR-0001', 'R3', 'src/c.ts');
  const answers = new Map<string, 'yes' | 'no'>([
    [keyOf(first), 'yes'],
    [keyOf(dropped), 'no'],
    [keyOf(last), 'yes'],
  ]);
  const selection = await selectPairs([first, dropped, last], {relevance: async () => answers, reverse: reverseStub(() => null).judge}, {mode: 'relevance', reverseThreshold: 400});
  assert.deepEqual(keysOf(selection.kept), keysOf([first, last]));
});

test('mode off keeps every pair', async () => {
  const pairs = [makePair('ADR-0001', 'R1', 'src/a.ts'), makePair('ADR-0002', 'R1', 'src/b.ts', true)];
  const selection = await selectPairs(pairs, {relevance: relevanceStub(() => 'no').judge, reverse: reverseStub(() => null).judge}, {mode: 'off', reverseThreshold: 0});
  assert.deepEqual(keysOf(selection.kept), keysOf(pairs));
});

test('mode off calls no judge', async () => {
  const relevance = relevanceStub(() => 'no');
  const reverse = reverseStub(() => new Set());
  await selectPairs([makePair('ADR-0001', 'R1', 'src/a.ts')], {relevance: relevance.judge, reverse: reverse.judge}, {mode: 'off', reverseThreshold: 0});
  assert.deepEqual([relevance.calls.length, reverse.calls.length], [0, 0]);
});
