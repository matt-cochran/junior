// End-to-end tests of the ADR 0019 stages inside the gate: canary calibration,
// compiled checks and pair selection, with a fake classifier that answers by
// reading each question. Offline; one behavioural assertion per test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAdrs } from './adr.ts';
import type { AdrConfig } from './adr-config.ts';
import type { GateClassifier, GateQuestion } from './worker.ts';
import { renderGateMarkdown, runAdrGate } from './adr-gate.ts';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const CONFIG: AdrConfig = {dir: 'docs/adr', format: 'junior', gate: 'enforce'};
const SOURCE = 'import {store} from "legacy-store";\nexport function load() { return store; }\n';

function adrWith(rules: string): string {
  return [
    '---',
    'id: ADR-0001',
    'title: One state store',
    'status: accepted',
    'date: 2026-01-01',
    'supersedes: []',
    "applies_to: ['src/**']",
    `rules:${rules}`,
    '---',
    '',
    '## Decision',
    '',
    'State lives in one store.',
    '',
  ].join('\n');
}

function project(t: any, rules: string): string {
  const root = mkdtempSync(join(tmpdir(), 'junior-adr-calibration-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(join(root, 'docs', 'adr'), {recursive: true});
  writeFileSync(join(root, 'docs', 'adr', '0001-store.md'), adrWith(rules));
  return root;
}

const EXAMPLE_RULE = [
  '',
  '  - id: R1',
  '    text: State lives in one store.',
  '    examples:',
  '      conforms: GOOD-EXAMPLE one store',
  '      contradicts: BAD-EXAMPLE two stores',
].join('\n');

const COMPILED_RULE = [
  '',
  '  - id: R1',
  '    text: Never import the legacy store.',
  '    checks:',
  '      - kind: forbid_import',
  '        module: legacy-store',
].join('\n');

/** Answers each question from its text: `relevance` answers yes/no questions, `example` the canaries, `conformance` the rest. */
function classifier(policy: {relevance?: string; example?: (text: string) => string; conformance?: string}): {classify: GateClassifier; asked: GateQuestion[]} {
  const asked: GateQuestion[] = [];
  const classify: GateClassifier = async ({questions}) => {
    const answers: Record<string, unknown> = {};
    for (const [id, question] of Object.entries(questions)) {
      asked.push(question);
      const options = Object.keys(question.criteria ?? {});
      const text = question.instructions ?? '';
      const choice = options.includes('yes')
        ? policy.relevance ?? 'yes'
        : /EXAMPLE/.test(text) && policy.example
          ? policy.example(text)
          : policy.conformance ?? 'conforms';
      answers[id] = {type: 'choice', choice, confidence: 0.95};
    }
    return {answers};
  };
  return {classify, asked};
}

async function check(root: string, classify: GateClassifier) {
  return runAdrGate({
    root,
    stage: 'implementation',
    subjects: [{target: 'src/a.ts', files: ['src/a.ts']}],
    config: CONFIG,
    classify,
    now: NOW,
    adrs: loadAdrs(join(root, 'docs', 'adr')),
    readSource: () => SOURCE,
  });
}

test('a rule whose examples the judge cannot tell apart is reported not checkable', async (t) => {
  const root = project(t, EXAMPLE_RULE);
  const result = await check(root, classifier({example: () => 'conforms'}).classify);
  assert.deepEqual(result.calibration?.uncheckable.map((entry) => `${entry.adrId}/${entry.ruleId}`), ['ADR-0001/R1']);
});

test('an uncheckable rule is not judged against the subject', async (t) => {
  const root = project(t, EXAMPLE_RULE);
  const result = await check(root, classifier({example: () => 'conforms', conformance: 'contradicts'}).classify);
  assert.equal(result.findings.length, 0);
});

test('an uncheckable rule does not make the run inconclusive', async (t) => {
  const root = project(t, EXAMPLE_RULE);
  const result = await check(root, classifier({example: () => 'conforms'}).classify);
  assert.equal(result.inconclusive, false);
});

test('a calibrated rule is judged against the subject', async (t) => {
  const root = project(t, EXAMPLE_RULE);
  const example = (text: string) => (/BAD-EXAMPLE/.test(text) ? 'contradicts' : 'conforms');
  const result = await check(root, classifier({example, conformance: 'contradicts'}).classify);
  assert.equal(result.findings[0]?.verdict, 'contradicts');
});

test('the report names a not-checkable rule', async (t) => {
  const root = project(t, EXAMPLE_RULE);
  const result = await check(root, classifier({example: () => 'conforms'}).classify);
  assert.match(renderGateMarkdown(result), /Not checkable as written[\s\S]*ADR-0001\/R1/);
});

test('a compiled check violation is a certain contradiction without a conformance question', async (t) => {
  const root = project(t, COMPILED_RULE);
  const result = await check(root, classifier({}).classify);
  assert.deepEqual([result.findings[0]?.verdict, result.findings[0]?.probability, result.findings[0]?.evidence], ['contradicts', 1, {startLine: 1, endLine: 1}]);
});

test('a compiled violation asks the classifier nothing about that pair', async (t) => {
  const root = project(t, COMPILED_RULE);
  const {classify, asked} = classifier({});
  await check(root, classify);
  assert.equal(asked.length, 0);
});

test('a pair the relevance judge answers no is not judged for conformance', async (t) => {
  const root = project(t, '\n  - id: R1\n    text: State lives in one store.');
  const result = await check(root, classifier({relevance: 'no', conformance: 'contradicts'}).classify);
  assert.deepEqual([result.pairSelection?.irrelevant, result.findings.length], [1, 0]);
});

test('accepted ADR boundary checks catch three source mutations through the gate', async (t) => {
  const root = project(t, COMPILED_RULE);
  const cases = [
    {adrId: 'ADR-0002', ruleId: 'R1', file: 'worker.ts',
      mutate: (body: string) => `import {spawn} from 'node:child_process';\n${body}`},
    {adrId: 'ADR-0002', ruleId: 'R2', file: 'worker.ts',
      mutate: (body: string) => `import {Client} from '@modelcontextprotocol/sdk/client';\n${body}`},
    {adrId: 'ADR-0016', ruleId: 'R3', file: 'installer.ts',
      mutate: (body: string) => body.replace('if (isDirectEntry(import.meta.url))', 'if (false)')},
  ];
  const adrs = loadAdrs(join(import.meta.dirname, 'docs', 'adr'));
  for (const {adrId, ruleId, file, mutate} of cases) {
    const adr = adrs.find((entry) => entry.id === adrId)!;
    const source = readFileSync(join(import.meta.dirname, file), 'utf8');
    const mutation = mutate(source);
    assert.notEqual(mutation, source);
    const run = (body: string) => runAdrGate({
      root, stage: 'implementation', config: {...CONFIG, prefilterCells: 1},
      adrs: [{...adr, rules: adr.rules.filter((rule) => rule.id === ruleId)}],
      subjects: [{target: file, files: [file], kind: 'diff', text: '+const zzq = 1;'}],
      classify: classifier({relevance: 'no'}).classify,
      readSource: (path) => path === file ? body : null,
    });
    assert.equal((await run(source)).blocked, false, `${adrId}/${ruleId} clean`);
    const changed = await run(mutation);
    assert.deepEqual([changed.blocked, changed.compiled?.contradicts, changed.findings[0]?.probability],
      [true, 1, 1], `${adrId}/${ruleId} mutation`);
  }
});
