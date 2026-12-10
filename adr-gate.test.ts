// Behavioral tests for the ADR conformance gate (ADR 0018 R3-R5, R7, R8).
//
// Every scenario is offline: a temporary project supplies the ADR files and
// ledger, and the Jev classifier is a fake that returns fixed answers. Each
// test drives one public outcome and makes exactly one behavioral assertion.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAdrs, type Adr } from './adr.ts';
import type { AdrConfig } from './adr-config.ts';
import { adrContentHash, appendDecision, readLedger, type AdrDecisionInput } from './adr-ledger.ts';
import type { GateClassifier, GateQuestion } from './worker.ts';
import {
  confirmCarried,
  findingsForRule,
  recordGateDecision,
  recordRuleDecision,
  renderGateMarkdown,
  runAdrGate,
  type GateProgress,
  type GateSubject,
} from './adr-gate.ts';

const NOW = new Date('2026-06-01T12:00:00.000Z');

function project(t: any): string {
  const root = mkdtempSync(join(tmpdir(), 'junior-adr-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function madr(options: {
  id: string;
  status?: string;
  applies_to?: string;
  rules?: string;
  decision?: string;
}): string {
  return [
    '---',
    `id: ${options.id}`,
    `title: Decision ${options.id}`,
    `status: ${options.status ?? 'accepted'}`,
    'date: 2026-01-01',
    'supersedes: []',
    `applies_to: ${options.applies_to ?? "['src/**']"}`,
    `rules:${options.rules ?? '\n  - id: R1\n    text: Keep the source tree honest.'}`,
    '---',
    '',
    '## Context',
    '',
    'Context.',
    '',
    '## Decision',
    '',
    options.decision ?? 'Decision.',
    '',
    '## Consequences',
    '',
    'Consequences.',
    '',
  ].join('\n');
}

function seed(t: any): {root: string; adrs: Adr[]; config: AdrConfig} {
  const root = project(t);
  const dir = join(root, 'docs', 'adr');
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, '0001-src.md'), madr({id: 'ADR-0001', applies_to: "['src/**']"}));
  writeFileSync(join(dir, '0002-docs.md'), madr({id: 'ADR-0002', applies_to: "['docs/**']"}));
  const config: AdrConfig = {dir: 'docs/adr', format: 'junior', gate: 'enforce'};
  return {root, adrs: loadAdrs(dir), config};
}

type Answer = {choice: string; confidence: number};

function fakeClassifier(byItem: Record<string, Answer> = {}, fallback: Answer = {choice: 'conforms', confidence: 0.95}) {
  const calls: GateQuestion[][] = [];
  const classify: GateClassifier = async ({state, questions}) => {
    calls.push(Object.values(questions));
    const items = Array.isArray(state.items) ? (state.items as Array<{id: string}>) : [];
    const criteria = Array.isArray(state.criteria) ? (state.criteria as Array<{id: string}>) : [];
    const answers: Record<string, unknown> = {};
    for (const item of items) {
      for (const criterion of criteria) {
        const answer = byItem[item.id] ?? fallback;
        answers[`cell:${item.id}:${criterion.id}`] = {
          type: 'choice',
          choice: answer.choice,
          confidence: answer.confidence,
        };
      }
    }
    // #318: a relevance (yes/no) question gets a valid "yes"; an option outside the scale is a malformed answer.
    for (const [id, question] of Object.entries(questions)) {
      const options = Object.keys(question.criteria ?? {});
      const current = answers[id] as {choice?: string} | undefined;
      if (options.includes('yes') && current && !options.includes(current.choice ?? '')) answers[id] = {type: 'choice', choice: 'yes', confidence: 0.95};
    }
    return {answers};
  };
  return {classify, calls};
}

function decision(overrides: Partial<AdrDecisionInput> = {}): AdrDecisionInput {
  return {
    by: 'reviewer',
    stage: 'design',
    adrId: 'ADR-0001',
    ruleId: 'R1',
    target: 'design: checkout',
    verdict: 'contradicts',
    probability: 0.9,
    confidence: 'high',
    decision: 'override',
    rationale: 'the migration has to land first',
    deliverable: 'D1',
    standing: false,
    ...overrides,
  };
}

const SUBJECT: GateSubject = {target: 'design: checkout', text: 'Use two stores.'};

async function run(
  root: string,
  config: AdrConfig,
  classify: GateClassifier,
  overrides: Partial<Parameters<typeof runAdrGate>[0]> = {},
) {
  return runAdrGate({
    root,
    stage: 'design',
    subjects: [SUBJECT],
    config,
    deliverable: 'D1',
    classify,
    now: NOW,
    ...overrides,
  });
}

test('an off gate reports the off outcome with no checks', async (t) => {
  const {root, adrs} = seed(t);
  const {classify, calls} = fakeClassifier();
  const result = await run(root, {dir: 'docs/adr', format: 'junior', gate: 'off'}, classify, {adrs});
  assert.deepEqual(result, {gate: 'off', blocked: false, findings: [], checked: 0, skipped: []});
});

test('off gate returns no findings', async (t) => {
  const {root, adrs} = seed(t);
  const result = await run(root, {dir: 'docs/adr', format: 'junior', gate: 'off'}, fakeClassifier().classify, {adrs});
  assert.deepEqual(result.findings, []);
});

test('off gate never calls the classifier', async (t) => {
  const {root, adrs} = seed(t);
  const {classify, calls} = fakeClassifier();
  await run(root, {dir: 'docs/adr', format: 'junior', gate: 'off'}, classify, {adrs});
  assert.equal(calls.length, 0);
});

test('an ADR is skipped for a subject whose files match none of its applies_to entries', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {
    adrs,
    subjects: [{target: 'implementation: change', files: ['src/a.ts']}],
  });
  assert.deepEqual(result.skipped, ['ADR-0002']);
});

test('a diff subject asks the classifier to judge only added or changed lines', async (t) => {
  const {root, config} = seed(t);
  const {classify, calls} = fakeClassifier();
  await run(root, config, classify, {
    subjects: [{target: 'src/a.ts', files: ['src/a.ts'], text: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n', kind: 'diff'}],
  });
  assert.match(calls.flat().map((question) => question.instructions).join('\n'), /Judge only the added or changed lines/);
});

test('a subject without files is checked against every accepted ADR', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {adrs});
  assert.equal(result.checked, 2);
});

test('a contradiction is reported as a finding', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.deepEqual(
    result.findings.map((finding) => [finding.adrId, finding.ruleId, finding.verdict]),
    [['ADR-0001', 'R1', 'contradicts']],
  );
});

test('an unknown cell is reported as an uncertain finding', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'conforms', confidence: 0.5}}).classify,
    {adrs},
  );
  assert.equal(result.findings[0]?.verdict, 'uncertain');
});

test('a probability below minConfidence is reported as an uncertain finding', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(
    root,
    {...config, minConfidence: 0.9},
    fakeClassifier({'ADR-0001/R1': {choice: 'conforms', confidence: 0.8}}).classify,
    {adrs},
  );
  assert.equal(result.findings[0]?.verdict, 'uncertain');
});

test('a conforming cell is not a finding', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {adrs});
  assert.deepEqual(result.findings, []);
});

test('an override decision clears a finding', async (t) => {
  const {root, adrs, config} = seed(t);
  appendDecision(root, decision(), {clock: () => NOW});
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.equal(result.findings[0]?.cleared, true);
});

test('an amend decision naming a proposed ADR does not clear a finding', async (t) => {
  const {root, adrs: original, config} = seed(t);
  writeFileSync(
    join(root, 'docs', 'adr', '0003-amendment.md'),
    madr({id: 'ADR-0003', status: 'proposed'}),
  );
  const adrs = loadAdrs(join(root, 'docs', 'adr'));
  appendDecision(root, decision({decision: 'amend', amendmentAdr: 'ADR-0003'}), {clock: () => NOW});
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.equal(result.findings[0]?.cleared, false);
});

test('an amend decision naming an accepted ADR clears a finding', async (t) => {
  const {root, config} = seed(t);
  writeFileSync(
    join(root, 'docs', 'adr', '0003-amendment.md'),
    madr({id: 'ADR-0003', status: 'accepted'}),
  );
  const adrs = loadAdrs(join(root, 'docs', 'adr'));
  appendDecision(root, decision({decision: 'amend', amendmentAdr: 'ADR-0003'}), {clock: () => NOW});
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.equal(result.findings[0]?.cleared, true);
});

test('a revise decision does not clear a finding', async (t) => {
  const {root, adrs, config} = seed(t);
  appendDecision(root, decision({decision: 'revise'}), {clock: () => NOW});
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.equal(result.findings[0]?.cleared, false);
});

test('an advisory gate never blocks even when a finding is unresolved', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(
    root,
    {...config, gate: 'advisory'},
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.equal(result.blocked, false);
});

test('an enforce gate blocks while a finding is unresolved', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.equal(result.blocked, true);
});

test('an override covers only its own deliverable', async (t) => {
  const {root, adrs, config} = seed(t);
  appendDecision(root, decision({deliverable: 'D1'}), {clock: () => NOW});
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs, deliverable: 'D2'},
  );
  assert.equal(result.findings[0]?.cleared, false);
});

test('a standing until-adr-change override clears while the ADR text is unchanged', async (t) => {
  const {root, adrs, config} = seed(t);
  appendDecision(
    root,
    decision({standing: true, expires: 'until-adr-change', adrHash: adrContentHash(readFileSync(adrs[0]!.path, 'utf8'))}),
    {clock: () => NOW},
  );
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.equal(result.findings[0]?.cleared, true);
});

test('a standing until-adr-change override lapses after the ADR text changes', async (t) => {
  const {root, adrs, config} = seed(t);
  appendDecision(
    root,
    decision({standing: true, expires: 'until-adr-change', adrHash: adrContentHash(readFileSync(adrs[0]!.path, 'utf8'))}),
    {clock: () => NOW},
  );
  writeFileSync(
    join(root, 'docs', 'adr', '0001-src.md'),
    madr({id: 'ADR-0001', applies_to: "['src/**']", decision: 'Changed decision.'}),
  );
  const changed = loadAdrs(join(root, 'docs', 'adr'));
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs: changed},
  );
  assert.equal(result.findings[0]?.lapsed?.standing, true);
});

test('a ticket-stage decision is carried into a design-stage finding', async (t) => {
  const {root, adrs, config} = seed(t);
  const ticket = appendDecision(root, decision({stage: 'ticket'}), {clock: () => NOW});
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.equal(result.findings[0]?.carried?.id, ticket.id);
});

test('recordGateDecision appends the finding to the ledger', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  recordGateDecision(root, result.findings[0]!, {
    by: 'reviewer',
    decision: 'override',
    rationale: 'the migration has to land first',
    stage: 'design',
    deliverable: 'D1',
    standing: false,
  });
  assert.equal(readLedger(root).length, 1);
});

test('#291: findingsForRule keeps only the findings of that ADR rule', () => {
  const findings = [
    {adrId: 'ADR-0001', ruleId: 'R1'},
    {adrId: 'ADR-0001', ruleId: 'R2'},
    {adrId: 'ADR-0002', ruleId: 'R1'},
  ];
  assert.equal(findingsForRule(findings, {adrId: 'ADR-0001', ruleId: 'R1'}).length, 1);
});

test('#291: findingsForRule without a rule keeps every rule of the ADR', () => {
  const findings = [
    {adrId: 'ADR-0001', ruleId: 'R1'},
    {adrId: 'ADR-0001', ruleId: 'R2'},
    {adrId: 'ADR-0002', ruleId: 'R1'},
  ];
  assert.equal(findingsForRule(findings, {adrId: 'ADR-0001'}).length, 2);
});

test('#291: recordRuleDecision records target * with the worst covered verdict', (t) => {
  const root = project(t);
  const entry = recordRuleDecision(
    root,
    {adrId: 'ADR-0001', ruleId: 'R1', adrHash: 'hash-a', covered: [{verdict: 'uncertain'}, {verdict: 'contradicts'}]},
    {by: 'reviewer', decision: 'override', rationale: 'accepted', stage: 'implementation'},
  );
  assert.deepEqual([entry.target, entry.ruleId, entry.verdict], ['*', 'R1', 'contradicts']);
});

test('#291: a rule-level override clears the gate for a target it never saw', async (t) => {
  const {root, adrs, config} = seed(t);
  recordRuleDecision(
    root,
    {adrId: 'ADR-0001', ruleId: 'R1', adrHash: '', covered: [{verdict: 'contradicts'}]},
    {by: 'reviewer', decision: 'override', rationale: 'accepted', stage: 'design', deliverable: 'D1'},
  );
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.equal(result.findings[0]?.cleared, true);
});

test('confirmCarried appends the carried decision at the current stage', async (t) => {
  const {root, adrs, config} = seed(t);
  appendDecision(root, decision({stage: 'ticket'}), {clock: () => NOW});
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  const stored = confirmCarried(root, result.findings[0]!, 'reviewer');
  assert.equal(stored.stage, 'design');
});

test('confirmCarried references the ticket decision in its rationale', async (t) => {
  const {root, adrs, config} = seed(t);
  const ticket = appendDecision(root, decision({stage: 'ticket'}), {clock: () => NOW});
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  const stored = confirmCarried(root, result.findings[0]!, 'reviewer');
  assert.equal(stored.rationale, `confirmed ticket-stage decision ${ticket.id}: ${ticket.rationale}`);
});

test('confirmCarried throws when there is no carried decision', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.throws(() => confirmCarried(root, result.findings[0]!, 'reviewer'), /carried/);
});

test('renderGateMarkdown ends with PASS when the gate is not blocked', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {adrs});
  assert.match(renderGateMarkdown(result), /PASS\s*$/);
});

test('renderGateMarkdown ends with BLOCKED when a finding is unresolved', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(
    root,
    config,
    fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify,
    {adrs},
  );
  assert.match(renderGateMarkdown(result), /BLOCKED\s*$/);
});


test('A file-less subject skips an ADR the relevance pass rules out', async (t) => {
  const {root, config} = seed(t);
  const {classify} = fakeClassifier({
    'ADR-0002': {choice: 'no', confidence: 0.95},
    'ADR-0002/R1': {choice: 'contradicts', confidence: 0.95},
  });
  const result = await run(root, config, classify);
  assert.equal(result.findings.some((finding) => finding.adrId === 'ADR-0002'), false);
});

test('A low-confidence contradiction is reported as uncertain', async (t) => {
  const {root, config} = seed(t);
  const {classify} = fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.02}});
  const result = await run(root, config, classify);
  assert.deepEqual(result.findings.filter((f) => f.adrId === 'ADR-0001').map((f) => f.verdict), ['uncertain']);
});

test('An uncertain finding does not block enforce by default', async (t) => {
  const {root, config} = seed(t);
  const {classify} = fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.02}});
  const result = await run(root, config, classify);
  assert.equal(result.blocked, false);
});

test('An uncertain finding blocks enforce when flagUncertain is true', async (t) => {
  const {root, config} = seed(t);
  const {classify} = fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.02}});
  const result = await run(root, {...config, flagUncertain: true}, classify);
  assert.equal(result.blocked, true);
});

// --- inconclusive implementation checks (ADR 0018 R9) ----------------------

function unscopedAdr(): Adr {
  return {
    id: 'ADR-0003',
    number: 3,
    title: 'A foreign record',
    status: 'accepted',
    date: '2024-03-04',
    supersedes: [],
    appliesTo: [],
    rules: [{id: 'D', text: 'Use one durable queue.'}],
    context: 'Work arrives in bursts.',
    decision: 'Use one durable queue.',
    consequences: '',
    path: '',
  };
}

test('a gate that checked nothing while skipping accepted ADRs is inconclusive', async (t) => {
  const {root, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {
    adrs: [unscopedAdr()],
    subjects: [{target: 'implementation: change', files: ['src/a.ts']}],
  });
  assert.equal(result.inconclusive, true);
});

test('an inconclusive gate reason points at junior adr scope', async (t) => {
  const {root, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {
    adrs: [unscopedAdr()],
    subjects: [{target: 'implementation: change', files: ['src/a.ts']}],
  });
  assert.match(result.inconclusiveReason ?? '', /junior adr scope/);
});

test('a gate that checked a rule is not inconclusive', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {adrs});
  assert.equal(result.inconclusive, false);
});

// --- NO_DISCRIMINATION (issue #276) ----------------------------------------

const ALL_UNCERTAIN_ROWS = 6153;

function fileRows(count: number): GateSubject[] {
  return Array.from({ length: count }, (_, index) => {
    const path = `src/file-${index}.ts`;
    return { target: path, files: [path] };
  });
}

test('a gate where nearly every checked row is uncertain reports NO_DISCRIMINATION', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier({}, {choice: 'conforms', confidence: 0.2}).classify, {
    adrs,
    subjects: fileRows(ALL_UNCERTAIN_ROWS),
  });
  assert.match(result.inconclusiveReason ?? '', /^NO_DISCRIMINATION: 6153 of 6153 checked cells were uncertain/);
});

test('renderGateMarkdown shows a NO_DISCRIMINATION banner for a gate with nearly every row uncertain', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier({}, {choice: 'conforms', confidence: 0.2}).classify, {
    adrs,
    subjects: fileRows(ALL_UNCERTAIN_ROWS),
  });
  assert.match(renderGateMarkdown(result), /^NO_DISCRIMINATION:/m);
});

test('a gate below the minimum checked rows does not report NO_DISCRIMINATION', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier({}, {choice: 'conforms', confidence: 0.2}).classify, {
    adrs,
    subjects: fileRows(2),
  });
  assert.equal(result.discrimination?.noDiscrimination, false);
});

test('a contradiction keeps a mostly uncertain gate decisive', async (t) => {
  const {root, adrs, config} = seed(t);
  const classify: GateClassifier = async ({state}) => {
    const items = Array.isArray(state.items) ? (state.items as Array<{id: string}>) : [];
    const criteria = Array.isArray(state.criteria) ? (state.criteria as Array<{id: string}>) : [];
    const answers: Record<string, unknown> = {};
    for (const item of items) {
      for (const criterion of criteria) {
        const decisive = criterion.id === 'src/file-0.ts';
        answers[`cell:${item.id}:${criterion.id}`] = {
          type: 'choice',
          choice: decisive ? 'contradicts' : 'conforms',
          confidence: decisive ? 0.95 : 0.2,
        };
      }
    }
    return {answers};
  };
  const result = await run(root, config, classify, {adrs, subjects: fileRows(11)});
  assert.equal(result.discrimination?.noDiscrimination, false);
});

test('a gate with mostly conforming rows still passes', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {adrs, subjects: fileRows(12)});
  assert.match(renderGateMarkdown(result), /PASS\s*$/);
});

// --- Scaling a large check (issue #291) -------------------------------------

test('a subject whose every file is generated is not judged', async (t) => {
  const {root, adrs, config} = seed(t);
  const {classify} = fakeClassifier({}, {choice: 'contradicts', confidence: 0.95});
  const result = await run(root, config, classify, {
    adrs,
    subjects: [{target: 'src/generated/api.ts', files: ['src/generated/api.ts']}, {target: 'src/real.ts', files: ['src/real.ts']}],
  });
  assert.deepEqual(result.findings.map((finding) => finding.target), ['src/real.ts']);
});

test('the gate result lists the subjects it excluded', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {
    adrs,
    subjects: [{target: 'src/Api.Generated.cs', files: ['src/Api.Generated.cs']}],
  });
  assert.deepEqual(result.excluded, ['src/Api.Generated.cs']);
});

test('an empty exclude list judges a generated file', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {
    adrs,
    exclude: [],
    subjects: [{target: 'src/generated/api.ts', files: ['src/generated/api.ts']}],
  });
  assert.equal(result.checked, 1);
});

const UNRELATED: GateSubject = {target: 'src/math.ts', files: ['src/math.ts'], text: '+ export const sum = (a, b) => a + b;'};
const RELATED: GateSubject = {target: 'src/tree.ts', files: ['src/tree.ts'], text: '+ // keep the source tree honest'};

test('above adr.prefilterCells a path-scoped file sharing no word with the ADR is not judged', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, {...config, prefilterCells: 0}, fakeClassifier().classify, {adrs, subjects: [UNRELATED, RELATED]});
  assert.equal(result.checked, 1);
});

test('the gate result counts the pairs the pre-filter dropped', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, {...config, prefilterCells: 0}, fakeClassifier().classify, {adrs, subjects: [UNRELATED, RELATED]});
  assert.deepEqual(result.prefiltered, {pairs: 1, cells: 1, threshold: 0, lexical: {pairs: 1, cells: 1}});
});

test('below adr.prefilterCells every path-scoped file is judged', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {adrs, subjects: [UNRELATED, RELATED]});
  assert.equal(result.checked, 2);
});

test('prefilter false judges every pair above adr.prefilterCells', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, {...config, prefilterCells: 0}, fakeClassifier().classify, {adrs, subjects: [UNRELATED, RELATED], prefilter: false});
  assert.equal(result.checked, 2);
});

test('the pre-filter never drops a file that cites the ADR', async (t) => {
  const {root, adrs, config} = seed(t);
  const cited: GateSubject = {target: 'src/math.ts', files: ['src/math.ts'], text: '+ // see ADR-0001\n+ export const sum = 1;'};
  const result = await run(root, {...config, prefilterCells: 0}, fakeClassifier().classify, {adrs, subjects: [cited]});
  assert.equal(result.checked, 1);
});

test('renderGateMarkdown names the pre-filtered pairs and --no-prefilter', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, {...config, prefilterCells: 0}, fakeClassifier().classify, {adrs, subjects: [UNRELATED, RELATED]});
  assert.match(renderGateMarkdown(result), /Pre-filtered: 1 ADR\/file pair .*--no-prefilter/);
});

test('the gate reports its plan and then each judged rule to progress', async (t) => {
  const {root, adrs, config} = seed(t);
  const events: unknown[] = [];
  await run(root, config, fakeClassifier().classify, {adrs, subjects: fileRows(3), progress: (event) => events.push(event.phase === 'plan' ? {phase: event.phase, adrs: event.adrs, subjects: event.subjects, cells: event.cells, excluded: event.excluded, prefiltered: event.prefiltered} : event)});
  assert.deepEqual(events, [
    {phase: 'plan', adrs: 1, subjects: 3, cells: 3, excluded: 0, prefiltered: 0},
    {phase: 'judge', adrIndex: 1, adrs: 1, adrId: 'ADR-0001', cellsDone: 3, cells: 3},
  ]);
});

/** A unified diff of `src/big.ts` far larger than the input limit, with one marked change. */
function bigDiff(): string {
  const context = Array.from({ length: 6000 }, (_, index) => ` const unchanged${index} = ${index}; // padding line`);
  return ['diff --git a/src/big.ts b/src/big.ts', '--- a/src/big.ts', '+++ b/src/big.ts', '@@ -1,6001 +1,6001 @@', ...context, '-const old = 1;', '+const relevantChangeMarker = 2;'].join('\n');
}

/** A classifier that refuses requests over `limit` serialized characters as too large, else contradicts. */
function sizeLimited(limit: number) {
  const sent: string[] = [];
  const classify: GateClassifier = async ({ state, questions }) => {
    const body = JSON.stringify({ state, questions });
    sent.push(body);
    if (body.length > limit) return { provider: 'typesafe', model: 'jev-latest', stopReason: 'error', errorMessage: 'TypeSafe Jev HTTP 400: {"detail":{"error_type":"max_tokens_exceeded"}}' };
    return { answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: 'choice', choice: 'contradicts', confidence: 0.95 }])) };
  };
  return { classify, sent };
}

test('#308: a subject larger than the request budget is judged in hunk units and the finding cites the hunk', async (t) => {
  const { root, adrs, config } = seed(t);
  const { classify } = sizeLimited(60_000);
  const result = await run(root, config, classify, {
    stage: 'implementation',
    adrs: adrs.filter((adr) => adr.id === 'ADR-0001'),
    subjects: [{ target: 'src/big.ts', files: ['src/big.ts'], text: bigDiff(), kind: 'diff' }],
  });
  assert.deepEqual(
    result.findings.map((finding) => [finding.target, finding.verdict, finding.location?.level, finding.location?.startLine]),
    [['src/big.ts', 'contradicts', 'hunk', 6001]],
  );
});

test('#308: no request of a decomposed subject exceeds the provider budget', async (t) => {
  const { root, adrs, config } = seed(t);
  const { classify, sent } = sizeLimited(Number.POSITIVE_INFINITY);
  await run(root, config, classify, {
    stage: 'implementation',
    adrs: adrs.filter((adr) => adr.id === 'ADR-0001'),
    subjects: [{ target: 'src/big.ts', files: ['src/big.ts'], text: bigDiff(), kind: 'diff' }],
  });
  assert.deepEqual(sent.filter((body) => body.length > 73_728).length, 0);
});

test('#308: a gate whose provider refuses every request reports error cells and PROVIDER_ERROR, not uncertain findings', async (t) => {
  const { root, adrs, config } = seed(t);
  const { classify } = sizeLimited(0);
  const result = await run(root, config, classify, {
    stage: 'implementation',
    adrs: adrs.filter((adr) => adr.id === 'ADR-0001'),
    subjects: [{ target: 'src/big.ts', files: ['src/big.ts'], text: bigDiff(), kind: 'diff' }],
  });
  assert.deepEqual(
    [result.findings.length, result.verdicts?.error, result.inconclusive, /^PROVIDER_ERROR: 1 of 1 cells .*1 too_large/.test(result.inconclusiveReason ?? '')],
    [0, 1, true, true],
  );
});

test('a large rule reports completed cells after each answered batch, before the rule ends', async (t) => {
  const {root, adrs, config} = seed(t);
  const events: Array<{phase: string; cellsDone?: number}> = [];
  // #308: batches run side by side up to the provider's concurrency; progress still counts each answered batch.
  const result = await run(root, config, fakeClassifier().classify, {
    adrs,
    subjects: fileRows(45),
    progress: (event) => events.push(event),
  });
  const done = events.filter((event) => event.phase === 'judge').map((event) => event.cellsDone!);
  assert.ok(done.some((count) => count > 0 && count < result.checked) && done.at(-1) === result.checked);
});

// --- #308: units, aggregation, language filter, cache, errors -----------------

/** A C# file with `count` methods; `bad` methods contain a fire-and-forget Task.Run. */
function handlerSource(count: number, bad: number[] = []): string {
  const lines = ['namespace Demo', '{', '    public class Handler', '    {'];
  for (let method = 0; method < count; method += 1) {
    lines.push(`    public async Task Handle${method}(Request request)`, '    {');
    for (let line = 0; line < 60; line += 1) lines.push(`        var step${line} = await Step${line}(request); // ${'.'.repeat(40)}`);
    lines.push(bad.includes(method) ? '        _ = Task.Run(() => Work(request));' : '        await Work(request);', '    }', '');
  }
  lines.push('    }', '}');
  return lines.join('\n');
}

/** A diff that changes the last line of every method (so every method is touched). */
function handlerDiff(path: string, count: number, after: string): string {
  const lines = after.split('\n');
  const out = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`];
  lines.forEach((line, index) => {
    if (!/Work\(request\)/.test(line)) return;
    out.push(`@@ -${index + 1},1 +${index + 1},1 @@`, '-        Work(request).Wait();', `+${line}`);
  });
  return out.join('\n');
}

/** Contradicts any question whose subject contains Task.Run, conforms otherwise; records request sizes. */
function taskRunJudge() {
  const sizes: number[] = [];
  const classify: GateClassifier = async ({state, questions}) => {
    sizes.push(JSON.stringify(state).length + JSON.stringify(questions).length);
    return {answers: Object.fromEntries(Object.entries(questions).map(([id, question]) => [id, {
      type: 'choice',
      choice: question.instructions.includes('+        _ = Task.Run') ? 'contradicts' : 'conforms',
      confidence: 0.95,
    }]))};
  };
  return {classify, sizes};
}

function bigHandlerSubject(root: string, bad: number[]): GateSubject {
  const path = 'src/Handler.cs';
  const after = handlerSource(60, bad);
  mkdirSync(join(root, 'src'), {recursive: true});
  writeFileSync(join(root, path), after);
  // Pad the diff past one request so the file cannot be judged whole.
  const text = `${handlerDiff(path, 60, after)}\n${Array.from({length: 2500}, (_, index) => ` // context ${index} ${'.'.repeat(30)}`).join('\n')}`;
  return {target: path, files: [path], kind: 'diff', text};
}

test('#308: one contradicting method makes the file a contradiction that cites the method', async (t) => {
  const {root, adrs, config} = seed(t);
  const {classify} = taskRunJudge();
  const result = await run(root, config, classify, {stage: 'implementation', adrs: adrs.filter((adr) => adr.id === 'ADR-0001'), subjects: [bigHandlerSubject(root, [17])]});
  assert.deepEqual(result.findings.map((finding) => [finding.target, finding.verdict, finding.location?.level, finding.location?.symbol]), [['src/Handler.cs', 'contradicts', 'symbol', 'Handle17']]);
});

test('#308: a file whose every method conforms is not a finding', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, taskRunJudge().classify, {stage: 'implementation', adrs: adrs.filter((adr) => adr.id === 'ADR-0001'), subjects: [bigHandlerSubject(root, [])]});
  assert.deepEqual([result.findings.length, result.verdicts?.conforms], [0, 1]);
});

test('#308: the result counts decomposed pairs and units by level', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, taskRunJudge().classify, {stage: 'implementation', adrs: adrs.filter((adr) => adr.id === 'ADR-0001'), subjects: [bigHandlerSubject(root, [])]});
  assert.deepEqual([result.units?.decomposedPairs, (result.units?.levels.symbol ?? 0) > 1], [1, true]);
});

test('#308: renderGateMarkdown cites the file lines and symbol of a contradiction', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, taskRunJudge().classify, {stage: 'implementation', adrs: adrs.filter((adr) => adr.id === 'ADR-0001'), subjects: [bigHandlerSubject(root, [3])]});
  assert.match(renderGateMarkdown(result), /\| src\/Handler\.cs:\d+-\d+ \(Handle3\) \| contradicts \|/);
});

test('#308: an error in one unit and conforming others leaves the file without a verdict', async (t) => {
  const {root, adrs, config} = seed(t);
  let calls = 0;
  const base = taskRunJudge().classify;
  const classify: GateClassifier = async (context, options) => {
    calls += 1;
    return calls === 1 ? {status: 422, errorMessage: 'TypeSafe Jev HTTP 422: unprocessable'} : base(context, options);
  };
  const result = await run(root, config, classify, {stage: 'implementation', relevance: false, adrs: adrs.filter((adr) => adr.id === 'ADR-0001'), subjects: [bigHandlerSubject(root, [])]});
  assert.deepEqual([result.verdicts?.error, result.verdicts?.conforms, result.inconclusive], [1, 0, true]);
});

test('#308: refused credentials stop the gate with ClassifierUnavailableError', async (t) => {
  const {root, adrs, config} = seed(t);
  const classify: GateClassifier = async () => ({status: 401, errorMessage: 'TypeSafe Jev HTTP 401: invalid api key'});
  await assert.rejects(run(root, config, classify, {adrs}), /classifier unavailable/);
});

test('#308: a rule specific to TypeScript is not judged against a C# file, and the pair is counted', async (t) => {
  const root = project(t);
  const dir = join(root, 'docs', 'adr');
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, '0001-fe.md'), madr({id: 'ADR-0001', applies_to: "['src/**']", rules: '\n  - id: R1\n    text: "Tool hooks import one client builder from the React apiFactory."'}));
  const config: AdrConfig = {dir: 'docs/adr', format: 'junior', gate: 'enforce'};
  const result = await run(root, config, fakeClassifier().classify, {
    stage: 'implementation',
    adrs: loadAdrs(dir),
    subjects: [{target: 'src/Handler.cs', files: ['src/Handler.cs'], text: '+ var x = 1;', kind: 'diff'}, {target: 'src/hook.ts', files: ['src/hook.ts'], text: '+ export const x = 1;', kind: 'diff'}],
  });
  assert.deepEqual([result.checked, result.prefiltered?.language], [1, {pairs: 1, cells: 1}]);
});

test('#308: a second run with the judgement cache sends no request for unchanged units', async (t) => {
  const {root, adrs, config} = seed(t);
  const store = new Map<string, {choice: string; confidence: number}>();
  const cache = {get: (key: string) => store.get(key), set: (key: string, value: {choice: string; confidence: number}) => { store.set(key, value); }};
  const subject = bigHandlerSubject(root, [5]);
  await run(root, config, taskRunJudge().classify, {stage: 'implementation', relevance: false, adrs: adrs.filter((adr) => adr.id === 'ADR-0001'), subjects: [subject], cache});
  const second = taskRunJudge();
  const result = await run(root, config, second.classify, {stage: 'implementation', relevance: false, adrs: adrs.filter((adr) => adr.id === 'ADR-0001'), subjects: [subject], cache});
  assert.deepEqual([second.sizes.length, result.findings.map((finding) => finding.verdict)], [0, ['contradicts']]);
});

test('#308: the plan event carries a call, token and ETA estimate before the first call', async (t) => {
  const {root, adrs, config} = seed(t);
  const events: GateProgress[] = [];
  const {classify, sizes} = taskRunJudge();
  let callsAtPlan = -1;
  await run(root, config, classify, {stage: 'implementation', relevance: false, adrs: adrs.filter((adr) => adr.id === 'ADR-0001'), subjects: [bigHandlerSubject(root, [])], progress: (event) => {
    if (event.phase === 'plan') callsAtPlan = sizes.length;
    events.push(event);
  }});
  const plan = events.find((event) => event.phase === 'plan');
  assert.deepEqual([callsAtPlan, plan?.phase === 'plan' && plan.estimate?.calls === sizes.length, plan?.phase === 'plan' && (plan.estimate?.inputTokens ?? 0) > 0], [0, true, true]);
});

// --- #313/#310: skipped reasons, advisory notes, evidence and scope ---------

function proposedAdr(adr: Adr, id = 'ADR-0052'): Adr {
  return {...adr, id, status: 'proposed'};
}

function symbolAdr(adr: Adr, symbols: string[]): Adr {
  return {...adr, appliesToSymbols: symbols} as Adr;
}

const SYMBOL_SOURCE = [
  'export function keep() {',
  '  return 1;',
  '}',
  'export function drop() {',
  '  return 2;',
  '}',
].join('\n');

const SYMBOL_DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,3 @@',
  ' export function keep() {',
  '-  return 1;',
  '+  return 3;',
  ' }',
].join('\n');

test('#313: a proposed ADR is listed in skippedReasons with its status', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {adrs: [proposedAdr(adrs[0]!)], subjects: [{target: 'src/a.ts', files: ['src/a.ts']}]});
  assert.deepEqual(result.skippedReasons, [{id: 'ADR-0052', reason: 'status: proposed'}]);
});

test('#313: a proposed ADR is not checked', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {adrs: [proposedAdr(adrs[0]!)], subjects: [{target: 'src/a.ts', files: ['src/a.ts']}]});
  assert.equal(result.checked, 0);
});

test('#313: a proposed ADR whose applies_to matches a subject adds an advisory note', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {adrs: [proposedAdr(adrs[0]!)], subjects: [{target: 'src/a.ts', files: ['src/a.ts']}]});
  assert.deepEqual(result.notes, ['Proposed ADR-0052 may govern this change; not enforced']);
});

test('#313: the markdown report names the status-skipped ADRs once', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {adrs: [proposedAdr(adrs[0]!)], subjects: [{target: 'src/a.ts', files: ['src/a.ts']}]});
  assert.match(renderGateMarkdown(result), /1 ADRs not checked: status not Accepted \(ADR-0052\)/);
});

test('#310.2: a finding carries the lines of the unit that produced it', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify, {
    adrs: adrs.filter((adr) => adr.id === 'ADR-0001'),
    subjects: [{target: 'src/a.ts', files: ['src/a.ts'], text: SYMBOL_DIFF, kind: 'diff'}],
  });
  assert.deepEqual(result.findings[0]?.evidence, {startLine: 2, endLine: 2});
});

test('#310.2: a finding with evidence always has a location', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify, {
    adrs: adrs.filter((adr) => adr.id === 'ADR-0001'),
    subjects: [{target: 'src/a.ts', files: ['src/a.ts'], text: SYMBOL_DIFF, kind: 'diff'}],
  });
  assert.equal(result.findings[0]?.location?.startLine, 2);
});

test('#310.2: a finding rationale is a fixed sentence naming the rule id', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify, {adrs});
  assert.equal(result.findings[0]?.rationale, 'contradicts R1 in design: checkout (lines 1-1), p 0.95');
});

test('#310.5: discrimination counts only applicable cells', async (t) => {
  const {root, adrs, config} = seed(t);
  const classify: GateClassifier = async ({state}) => {
    const items = Array.isArray(state.items) ? (state.items as Array<{id: string}>) : [];
    const criteria = Array.isArray(state.criteria) ? (state.criteria as Array<{id: string}>) : [];
    const answers: Record<string, unknown> = {};
    for (const item of items) {
      for (const criterion of criteria) {
        const index = Number(/src\/file-(\d+)\.ts$/.exec(criterion.id)?.[1] ?? 0);
        answers[`cell:${item.id}:${criterion.id}`] = index < 10
          ? {type: 'choice', choice: 'not_applicable', confidence: 0.95}
          : {type: 'choice', choice: 'conforms', confidence: 0.2};
      }
    }
    return {answers};
  };
  const result = await run(root, config, classify, {adrs: adrs.filter((adr) => adr.id === 'ADR-0001'), subjects: fileRows(20)});
  assert.equal(result.discrimination?.checked, 10);
});

test('#310.5: discrimination reports the not-applicable cells separately', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier({}, {choice: 'not_applicable', confidence: 0.95}).classify, {adrs: adrs.filter((adr) => adr.id === 'ADR-0001'), subjects: fileRows(12)});
  assert.equal(result.discrimination?.notApplicable, 12);
});

test('#310.4: a symbol-scoped ADR is not judged when no changed unit matches its symbol glob', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {
    adrs: [symbolAdr(adrs[0]!, ['Handle*'])],
    subjects: [{target: 'src/a.ts', files: ['src/a.ts'], text: SYMBOL_DIFF, kind: 'diff'}],
    readSource: () => SYMBOL_SOURCE,
  });
  assert.equal(result.checked, 0);
});

test('#310.4: a symbol-scoped ADR is judged when a changed unit matches its symbol glob', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier().classify, {
    adrs: [symbolAdr(adrs[0]!, ['keep*'])],
    subjects: [{target: 'src/a.ts', files: ['src/a.ts'], text: SYMBOL_DIFF, kind: 'diff'}],
    readSource: () => SYMBOL_SOURCE,
  });
  assert.equal(result.checked, 1);
});

test('#310.6: gate.skipped does not list an ADR that produced findings', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier({}, {choice: 'contradicts', confidence: 0.95}).classify, {
    adrs,
    subjects: [
      {target: 'src/a.ts', files: ['src/a.ts']},
      {target: 'docs/a.md', files: ['docs/a.md']},
    ],
  });
  assert.equal(result.skipped.includes('ADR-0001'), false);
});

test('#310.2: the markdown table has a lines column', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify, {
    adrs: adrs.filter((adr) => adr.id === 'ADR-0001'),
    subjects: [{target: 'src/a.ts', files: ['src/a.ts'], text: SYMBOL_DIFF, kind: 'diff'}],
  });
  assert.match(renderGateMarkdown(result), /src\/a\.ts:2 \| contradicts \| 0\.95 \| 2-2 \|/);
});

test('#313: an explicit subject is carried on every finding', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier({'ADR-0001/R1': {choice: 'contradicts', confidence: 0.95}}).classify, {adrs, subject: 'implementation: fixed'});
  assert.equal(result.findings[0]?.subject, 'implementation: fixed');
});

test('#310.5: the markdown report lists an uncertain cell inside the 0.4-0.6 band', async (t) => {
  const {root, adrs, config} = seed(t);
  const result = await run(root, config, fakeClassifier({}, {choice: 'conforms', confidence: 0.5}).classify, {adrs: adrs.filter((adr) => adr.id === 'ADR-0001'), subjects: [{target: 'src/a.ts', files: ['src/a.ts']}]});
  assert.match(renderGateMarkdown(result), /\| ADR-0001\/R1 \| src\/a\.ts:1 \| uncertain \| 0\.5 \|/);
});

test('#310.5: the markdown report rolls up uncertain cells outside the 0.4-0.6 band per ADR and file', async (t) => {
  const {root, adrs, config} = seed(t);
  const twoRules: Adr = {...adrs[0]!, rules: [{id: 'R1', text: 'Keep the source tree honest.'}, {id: 'R2', text: 'Keep the source tree clean.'}]};
  const result = await run(root, config, fakeClassifier({}, {choice: 'conforms', confidence: 0.2}).classify, {
    adrs: [twoRules],
    subjects: [{target: 'src/a.ts', files: ['src/a.ts']}],
    config: {...config, minDiscriminationCells: 100},
  });
  assert.match(renderGateMarkdown(result), /\| ADR-0001 \| src\/a\.ts \| 2 \|/);
});

test('#322: whole-change request sizing does not duplicate hundreds of paths in every unit', async (t) => {
  const {root, adrs, config} = seed(t);
  const files = Array.from({length: 382}, (_, i) => `src/module-${i}-${'nested'.repeat(16)}.ts`);
  const text = files.map((file) => [
    `diff --git a/${file} b/${file}`, '--- /dev/null', `+++ b/${file}`,
    '@@ -0,0 +1 @@', '+export const added = true;',
  ].join('\n')).join('\n');
  const {classify, calls} = fakeClassifier();
  classify.maxInputTokens = 2_500;
  const result = await runAdrGate({
    root, stage: 'implementation', adrs: [adrs[0]!], config, classify, relevance: false, prefilter: false,
    subjects: [{target: 'change', files, kind: 'diff', text}],
  });
  assert.equal(result.providerErrors, undefined);
  assert.equal(result.verdicts?.conforms, 1);
  assert.equal(result.units?.levels.file, files.length);
  assert.ok(calls.some((questions) => questions.some((question) => question.instructions?.includes(files.at(-1)!))));
});
