// #318: a design check whose scorer returns no usable answers reports a
// provider error, never NO_DISCRIMINATION over unscored cells; an ADR the
// relevance pre-filter drops says so instead of "no applies_to matched".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAdrs } from './adr.ts';
import type { AdrConfig } from './adr-config.ts';
import type { GateClassifier } from './worker.ts';
import { runAdrGate } from './adr-gate.ts';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const CONFIG: AdrConfig = {dir: 'docs/adr', format: 'junior', gate: 'enforce', minDiscriminationCells: 1};

function adr(id: string, title: string): string {
  return ['---', `id: ${id}`, `title: ${title}`, 'status: accepted', 'date: 2026-01-01', 'supersedes: []', 'applies_to: []',
    'rules:', '  - id: R1', `    text: ${title} is required.`, '---', '', '## Decision', '', `${title}.`, ''].join('\n');
}

function project(t: any): string {
  const root = mkdtempSync(join(tmpdir(), 'junior-adr-318-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  mkdirSync(join(root, 'docs', 'adr'), {recursive: true});
  writeFileSync(join(root, 'docs', 'adr', '0001-store.md'), adr('ADR-0001', 'One state store'));
  writeFileSync(join(root, 'docs', 'adr', '0002-queue.md'), adr('ADR-0002', 'Durable message queue'));
  return root;
}

async function designCheck(root: string, classify: GateClassifier) {
  return runAdrGate({
    root,
    stage: 'design',
    subjects: [{target: 'design.md', text: 'The design keeps state in one store.'}],
    config: CONFIG,
    classify,
    now: NOW,
    adrs: loadAdrs(join(root, 'docs', 'adr')),
  });
}

/** Answers relevance yes/no questions with `relevance`; leaves every other question unanswered. */
function unanswering(relevance = 'yes'): GateClassifier {
  return async ({questions}) => ({
    stopReason: 'stop',
    answers: Object.fromEntries(Object.entries(questions)
      .filter(([, question]) => Object.keys(question.criteria ?? {}).includes('yes'))
      .map(([id]) => [id, {type: 'choice', choice: relevance, confidence: 0.95}])),
  });
}

test('#318: unanswered conformance questions make the run inconclusive for a provider error', async (t) => {
  const result = await designCheck(project(t), unanswering());
  assert.match(result.inconclusiveReason ?? '', /malformed/);
});

test('#318: unanswered conformance questions are not reported as uncertain findings', async (t) => {
  const result = await designCheck(project(t), unanswering());
  assert.equal(result.findings.filter((finding) => finding.verdict === 'uncertain').length, 0);
});

test('#318: an ADR the relevance pre-filter drops is reported with that reason', async (t) => {
  const result = await designCheck(project(t), unanswering('no'));
  assert.match(result.skippedReasons?.find((entry) => entry.id === 'ADR-0002')?.reason ?? '', /relevance/);
});

test('#318: cited rules past the 43rd rule get scored even when relevance rejects other ADRs', async (t) => {
  const root = project(t);
  const dir = join(root, 'docs', 'adr');
  const later = adr('ADR-0053', 'Required request boundary').replace('  - id: R1\n    text: Required request boundary is required.', Array.from({length: 48}, (_, i) =>
    `  - id: R${i + 1}\n    text: Required request boundary condition ${i + 1}.`).join('\n'));
  writeFileSync(join(dir, '0053-boundary.md'), later);
  const design = ['# Design', ...Array.from({length: 640}, () => 'Ordinary design prose.'), 'The design explicitly uses ADR-0053.'].join('\n');
  const classify: GateClassifier = async ({questions}) => ({
    stopReason: 'stop',
    answers: Object.fromEntries(Object.entries(questions).map(([id, question]) => [
      id, {type: 'choice', confidence: 0.95, choice: Object.hasOwn(question.criteria ?? {}, 'yes')
        ? 'no' : question.instructions.includes('Rule R48:') ? 'contradicts' : 'conforms'},
    ])),
  });
  const result = await runAdrGate({
    root, stage: 'design', subjects: [{target: 'design.md', text: design}],
    config: CONFIG, classify, now: NOW, adrs: loadAdrs(dir),
  });
  assert.ok(result.blocked);
  assert.equal(result.providerErrors, undefined);
  assert.deepEqual(result.findings.map((entry) => [entry.adrId, entry.ruleId]), [['ADR-0053', 'R48']]);
});

test('#325: historical passages are context and only proposed behavior can produce a contradiction', async (t) => {
  const root = project(t);
  const dir = join(root, 'docs', 'adr');
  const adrs = loadAdrs(dir).slice(0, 1);
  const checked: string[] = [];
  const classify: GateClassifier = async ({questions}) => ({
    answers: Object.fromEntries(Object.entries(questions).map(([id, question]) => {
      const instruction = question.instructions ?? '';
      const payload = JSON.parse(/<<<ADR-GATE-SUBJECT\n([^\n]+)/.exec(instruction)![1]!) as {text: string};
      const excerpt = payload.text.split('Section excerpt:\n').at(-1)!;
      checked.push(excerpt);
      const violates = excerpt.includes('BYPASS-THE-STORE') || excerpt.includes('RETAIN-THE-BYPASS');
      return [id, {type: 'choice', choice: violates ? 'contradicts' : 'conforms', confidence: 0.95}];
    })),
  });
  const check = (proposal: string) => runAdrGate({
    root, stage: 'design', config: CONFIG, classify, adrs, relevance: false,
    subjects: [{target: 'design.md', text: `# Design\n## Current state\nBYPASS-THE-STORE\n## Design decisions\n${proposal}`}],
  });
  assert.equal((await check('Route all writes through the approved store.')).blocked, false);
  assert.equal((await check('RETAIN-THE-BYPASS in the new implementation.')).blocked, true);
  assert.ok(checked.includes('## Design decisions\nRETAIN-THE-BYPASS in the new implementation.'));
  assert.ok(checked.every((excerpt) => !excerpt.includes('BYPASS-THE-STORE')));
});
