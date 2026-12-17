// ---------------------------------------------------------------------------
// Public behavioral tests for the clarification loop (`clarify.ts`).
//
// Every scenario is offline: the elicitation hop is an injected fake, the Jev
// readiness gate is a fake classifier, and each test asserts exactly one
// observable outcome through a public interface. No Jev, Pi or network call is
// made and no real tool binary is started.
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLARIFY_FILENAME,
  clarityGateApplies,
  MAX_QUESTION_CONTEXT_CHARS,
  clarificationApplies,
  clarifyPath,
  discoverEvidenceFromReport,
  questionBatch,
  resolveDiscoverReport,
  readLatestClarify,
  startClarification,
  applyAnswers,
} from './clarify.ts';
import { run } from './worker.ts';
import { initHop } from './tools/tools.ts';

const FAKE = join(import.meta.dirname, 'tools', 'test-fixtures', 'fake-mcp.mjs');
const fixturesRoot = join(import.meta.dirname, 'tools', 'test-fixtures', 'companions');
function elicitFixture(name: string): unknown {
  return JSON.parse(readFileSync(join(fixturesRoot, 'elicitation@0.1.0', `${name}.json`), 'utf8'));
}

// --- fixtures --------------------------------------------------------------

function workdir(): string {
  return mkdtempSync(join(tmpdir(), 'junior-clarify-'));
}

function taskFixture(dir: string, extra: Record<string, unknown> = {}): any {
  return {
    id: 'clar',
    deliverable: 'Add a widget',
    cwd: dir,
    isolation: 'none',
    acceptance: ['Widget works'],
    assumptions: ['The widget API is stable'],
    checks: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }],
    externalContextConsent: true,
    ...extra,
  };
}

const bool = (p: number) => ({ type: 'bool', probability: p });
const JEVPASS = { requires_frontier: bool(0.05), contract_clear: bool(0.95), blocking_assumptions: bool(0.05) };
const unclearClassifier: any = async ({ questions }: any) => {
  const answers: Record<string, unknown> = {};
  for (const id of Object.keys(questions)) {
    answers[id] = id === 'contract_clear' ? bool(0.2) : id === 'blocking_assumptions' ? bool(0.05) : id === 'requires_frontier' ? bool(0.05) : bool(0.9);
  }
  return { stopReason: 'stop', answers };
};

interface FakeOptions {
  signals?: Array<Record<string, unknown>>;
  claims?: Array<Record<string, unknown>>;
  topSignal?: Record<string, unknown>;
  ready?: boolean;
  blockers?: string[];
  spec?: unknown;
}

function fakeHop(options: FakeOptions = {}) {
  const calls: Array<{ tool: string; name: string; args: any }> = [];
  const signals = options.signals ?? [];
  const claims = options.claims ?? [];
  const callHop = async (_hop: string, tool: string, request: any) => {
    calls.push({ tool, name: request.tool, args: request.arguments });
    const ok = (result: unknown) => ({ ok: true, tool, toolName: request.tool, revision: 1, kind: 'command', isError: false, unsupported: false, note: null, result });
    if (request.tool === 'question.next') return ok({ question: options.topSignal ?? signals[0] ?? null });
    if (request.tool === 'state.get') return ok({ signals, claims });
    if (request.tool === 'readiness.assess') return ok({ ready: options.ready ?? false, blockers: options.blockers ?? [] });
    if (request.tool === 'spec.export') return ok({ spec: options.spec ?? { session_id: 'clarify:clar', ready: true, requirements: [] } });
    return ok({ ok: true });
  };
  return { callHop, calls };
}

/** A hop serving recorded elicitation results verbatim for `question.next`/`state.get`. */
function fixtureHop(question: unknown, state: unknown) {
  const callHop = async (_hop: string, tool: string, request: any) => {
    const ok = (result: unknown) => ({ ok: true, tool, toolName: request.tool, result });
    if (request.tool === 'question.next') return ok(question);
    if (request.tool === 'state.get') return ok(state);
    return ok({ ok: true });
  };
  return { callHop };
}

/** The real `coverage_gap` signal captured from a live elicitation session. */
const COVERAGE_GAP: Record<string, unknown> = {
  claims: [],
  code: 'coverage_gap',
  dimension: 'acceptance',
  kind: 'clarify',
  message: "Coverage dimension 'acceptance' has no withstood hypothesis.",
  suggested_question: "The acceptance hypothesis isn't settled yet — can you confirm or refute it?",
};

/** A real `open_hypothesis` signal for one claim. */
function openHypothesis(claimId: string, dimension = 'acceptance'): Record<string, unknown> {
  return {
    claims: [claimId],
    code: 'open_hypothesis',
    dimension,
    kind: 'clarify',
    message: `Hypothesis '${claimId}' has no evidence yet; seek user assent or refutation.`,
    suggested_question: `Can you confirm: ${claimId}?`,
  };
}

/** A distinct real-shaped signal for cap/dedup/ranking scenarios. */
function coverageSignal(n: number): Record<string, unknown> {
  return {
    claims: [],
    code: 'coverage_gap',
    dimension: `dimension-${n}`,
    kind: 'clarify',
    message: `Coverage dimension ${n} is not settled.`,
    suggested_question: `Question ${n}?`,
  };
}

const REAL_CLAIMS: Array<Record<string, unknown>> = [
  { id: 'clarify:live-clarify/acceptance:0', subject: { id: 'clarify:live-clarify', label: 'Add a widget' }, object: { kind: 'value', value: 'Widget works' }, dimensions: ['acceptance'] },
  { id: 'clarify:live-clarify/acceptance:1', subject: { id: 'clarify:live-clarify', label: 'Add a widget' }, object: { kind: 'value', value: 'Widget is fast' }, dimensions: ['acceptance'] },
  { id: 'clarify:live-clarify/assumption:0', subject: { id: 'clarify:live-clarify', label: 'Add a widget' }, object: { kind: 'value', value: 'The API is stable' }, dimensions: ['assumptions'] },
];

const REAL_SIGNALS: Array<Record<string, unknown>> = [
  COVERAGE_GAP,
  openHypothesis('clarify:live-clarify/acceptance:0'),
  openHypothesis('clarify:live-clarify/acceptance:1'),
  openHypothesis('clarify:live-clarify/assumption:0', 'assumptions'),
];

function writeClarify(dir: string, batch: Record<string, unknown>): void {
  const artifactDir = join(dir, '.delivery', 'clar', '1');
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(join(artifactDir, CLARIFY_FILENAME), JSON.stringify({ sessionId: 'clarify:clar', round: 1, playbooks: [], artifactDir, ...batch }));
}

const READY_SPEC = {
  session_id: 'clarify:clar',
  ready: true,
  requirements: [
    { id: 'r-widget', statement: 'add a widget', capability: 'widget', acceptance_criteria: ['widget works'], priority: 'must' },
  ],
  blockers: [],
};

// --- applicability ---------------------------------------------------------

test('clarificationApplies is true for an unclear contract', () => {
  assert.equal(clarificationApplies({ decision: 'clarify', trigger: 'contract_clear' }, null), true);
});

test('clarificationApplies is true for a blocking assumption', () => {
  assert.equal(clarificationApplies({ decision: 'clarify', trigger: 'blocking_assumptions' }, null), true);
});

test('clarificationApplies is true for a vague-feature routing', () => {
  assert.equal(clarificationApplies(null, { playbooks: [{ id: 'vague-feature' }] } as any), true);
});

test('clarificationApplies is false for a plain-change routing', () => {
  assert.equal(clarificationApplies(null, { playbooks: [{ id: 'plain-change' }] } as any), false);
});

test('clarificationApplies is false without a clarifying signal', () => {
  assert.equal(clarificationApplies({ decision: 'delegate', trigger: 'requires_frontier' }, null), false);
});

test('clarificationApplies is false for an advisory blocking assumption', () => {
  assert.equal(clarificationApplies({ decision: 'advisory', trigger: 'blocking_assumptions' }, null), false);
});

// --- clarityGateApplies ----------------------------------------------------

test('clarityGateApplies is true for an explicit workflow with an unclear contract', () => {
  assert.equal(clarityGateApplies({ attention: { decision: 'clarify', trigger: 'contract_clear' }, workflow: 'test_first' }), true);
});

test('clarityGateApplies is false for an explicit workflow with only a blocking assumption', () => {
  assert.equal(clarityGateApplies({ attention: { decision: 'clarify', trigger: 'blocking_assumptions' }, workflow: 'test_first' }), false);
});

test('clarityGateApplies keeps the auto rule for a blocking assumption', () => {
  assert.equal(clarityGateApplies({ attention: { decision: 'clarify', trigger: 'blocking_assumptions' }, workflow: 'auto' }), true);
});

test('clarityGateApplies is false when check-back is off', () => {
  assert.equal(clarityGateApplies({ attention: { decision: 'clarify', trigger: 'contract_clear' }, workflow: 'auto', checkBack: 'off' }), false);
});

test('clarityGateApplies is false for a task prepared from a brief', () => {
  assert.equal(clarityGateApplies({ attention: { decision: 'clarify', trigger: 'contract_clear' }, workflow: 'auto', preparedFrom: 'brief.json' }), false);
});

test('clarityGateApplies is false for a task already clarified', () => {
  assert.equal(clarityGateApplies({ attention: { decision: 'clarify', trigger: 'contract_clear' }, workflow: 'test_first', clarifiedFrom: 'clarified-contract.json' }), false);
});

test('clarityGateApplies keeps the auto vague-feature routing', () => {
  assert.equal(clarityGateApplies({ attention: null, workflow: 'auto', playbooks: [{ id: 'vague-feature' }] }), true);
});

test('clarityGateApplies ignores the vague-feature routing for an explicit workflow', () => {
  assert.equal(clarityGateApplies({ attention: null, workflow: 'test_first', playbooks: [{ id: 'vague-feature' }] }), false);
});

// --- startClarification ----------------------------------------------------

test('startClarification reports needs_answers', async () => {
  const { callHop } = fakeHop({ signals: [COVERAGE_GAP] });
  const batch = await startClarification(taskFixture(workdir()), { dir: workdir(), hopPath: 'hop.json', callHop: callHop as any });
  assert.equal(batch.outcome, 'needs_answers');
  assert.deepEqual(batch.answersTemplate, { Q1: { stance: 'assent', answer: 'Your answer here' } });
  assert.deepEqual(batch.answersSchema.additionalProperties.required, ['stance', 'answer']);
});

test('startClarification opens the session under clarify:<contract id>', async () => {
  const { callHop, calls } = fakeHop({ signals: [COVERAGE_GAP] });
  await startClarification(taskFixture(workdir()), { dir: workdir(), hopPath: 'hop.json', callHop: callHop as any });
  assert.equal(calls.find((c) => c.name === 'session.open')?.args.session_id, 'clarify:clar');
});

test('startClarification asks at most seven questions', async () => {
  const { callHop } = fakeHop({ signals: Array.from({ length: 10 }, (_v, i) => coverageSignal(i + 1)) });
  const batch = await startClarification(taskFixture(workdir()), { dir: workdir(), hopPath: 'hop.json', callHop: callHop as any });
  assert.equal(batch.questions.length, 7);
});

test('startClarification deduplicates a repeated question', async () => {
  const { callHop } = fakeHop({ signals: [coverageSignal(1), coverageSignal(1), coverageSignal(1)] });
  const batch = await startClarification(taskFixture(workdir()), { dir: workdir(), hopPath: 'hop.json', callHop: callHop as any });
  assert.equal(batch.questions.length, 1);
});

test('each clarification question carries a why signal', async () => {
  const { callHop } = fakeHop({ signals: [COVERAGE_GAP, openHypothesis('clarify:clar/acceptance:0')] });
  const batch = await startClarification(taskFixture(workdir()), { dir: workdir(), hopPath: 'hop.json', callHop: callHop as any });
  assert.ok(batch.questions.every((q) => typeof q.why === 'string' && q.why.length > 0));
});

test('each clarification question carries a suggestedAnswer or null', async () => {
  const { callHop } = fakeHop({ signals: [COVERAGE_GAP, openHypothesis('clarify:clar/acceptance:0')] });
  const batch = await startClarification(taskFixture(workdir()), { dir: workdir(), hopPath: 'hop.json', callHop: callHop as any });
  assert.ok(batch.questions.every((q) => q.suggestedAnswer === null || typeof q.suggestedAnswer === 'string'));
});

test('startClarification seeds one claim per acceptance criterion', async () => {
  const { callHop, calls } = fakeHop({});
  await startClarification(taskFixture(workdir()), { dir: workdir(), hopPath: 'hop.json', callHop: callHop as any });
  const acceptanceClaims = calls.filter((c) => c.name === 'append' && c.args?.claim?.category === 'requirement');
  assert.equal(acceptanceClaims.length, 1);
});

test('startClarification seeds one claim per stated assumption', async () => {
  const { callHop, calls } = fakeHop({});
  await startClarification(taskFixture(workdir()), { dir: workdir(), hopPath: 'hop.json', callHop: callHop as any });
  const assumptionClaims = calls.filter((c) => c.name === 'append' && c.args?.claim?.modality === 'assumption');
  assert.equal(assumptionClaims.length, 1);
});

test('startClarification seeds from the named job when the contract carries one', async () => {
  const { callHop, calls } = fakeHop({});
  const task = taskFixture(workdir(), { job: { id: 'j1', trigger: 't', motivation: 'm', outcome: 'o', desiredOutcomes: [] } });
  await startClarification(task, { dir: workdir(), hopPath: 'hop.json', callHop: callHop as any });
  assert.ok(calls.some((c) => c.name === 'append' && c.args?.claim?.id === 'job:j1/story'));
});

test('startClarification writes clarify.json to the artifact directory', async () => {
  const dir = workdir();
  const { callHop } = fakeHop({ signals: [COVERAGE_GAP] });
  await startClarification(taskFixture(dir), { dir, hopPath: 'hop.json', callHop: callHop as any });
  assert.equal(existsSync(clarifyPath(dir)), true);
});

test('startClarification writes a clarify.md with the ranked questions', async () => {
  const dir = workdir();
  const { callHop } = fakeHop({ signals: [COVERAGE_GAP, openHypothesis('clarify:clar/acceptance:0')] });
  await startClarification(taskFixture(dir), { dir, hopPath: 'hop.json', callHop: callHop as any });
  const markdown = readFileSync(join(dir, 'clarify.md'), 'utf8');
  assert.ok(markdown.includes('Q1') && markdown.includes('Q2'));
});

/** A hop whose elicitation tool is the fake MCP fixture serving real shapes. */
function elicitationHop(dir: string): string {
  const hop = join(dir, 'hop.json');
  initHop(hop, {
    managedStatePath: join(dir, 'no-managed-tools.json'),
    tools: {
      elicitation: { command: process.execPath, args: [FAKE], env: { FAKE_MCP_MODE: 'elicitation' }, sourceVersion: '1.0.0', sourceSha: '0'.repeat(64) },
    },
  });
  return hop;
}

/** The contract that seeds the two acceptance claims and one assumption the
 * captured real signals reference. */
function realTask(dir: string): any {
  return taskFixture(dir, { id: 'live-clarify', acceptance: ['Widget works', 'Widget is fast'], assumptions: ['The API is stable'] });
}

test('startClarification records the session through the fake MCP elicitation fixture', async () => {
  const dir = workdir();
  const hop = elicitationHop(dir);
  await startClarification(taskFixture(dir), { dir, hopPath: hop });
  const evidence = JSON.parse(readFileSync(hop, 'utf8')).evidence ?? [];
  assert.ok(evidence.some((entry: any) => entry.toolName === 'session.open'));
});

test('the real elicitation signals produce one coverage gap and three open hypotheses', async () => {
  const dir = workdir();
  const batch = await startClarification(realTask(dir), { dir, hopPath: elicitationHop(dir) });
  assert.deepEqual(batch.questions.map((q) => (q.why.includes('coverage_gap') ? 'gap' : 'hypothesis')), ['gap', 'hypothesis', 'hypothesis', 'hypothesis']);
});

test('the coverage gap question uses the signal suggested question', async () => {
  const dir = workdir();
  const batch = await startClarification(realTask(dir), { dir, hopPath: elicitationHop(dir) });
  assert.equal(batch.questions[0].question, COVERAGE_GAP.suggested_question);
});

test('an open hypothesis question names the claim value', async () => {
  const dir = workdir();
  const batch = await startClarification(realTask(dir), { dir, hopPath: elicitationHop(dir) });
  assert.ok(batch.questions[1].question.includes('Widget works'));
});

test("question.next's signal is ranked before the other signals", async () => {
  const top = coverageSignal(9);
  const other = coverageSignal(1);
  const { callHop } = fakeHop({ topSignal: top, signals: [other, top] });
  const batch = await startClarification(taskFixture(workdir()), { dir: workdir(), hopPath: 'hop.json', callHop: callHop as any });
  assert.equal(batch.questions[0].question, 'Question 9?');
});

// --- recorded elicitation fixtures ------------------------------------------

test('questionBatch ranks the signal from the elicitation question.next fixture first', async () => {
  const { callHop } = fixtureHop(elicitFixture('question.next'), elicitFixture('state.get'));
  const batch = await questionBatch('fixture-elicit-20261020b', { callHop: callHop as any });
  assert.match(batch.questions[0].why, /resolve_intra_spec_contradiction/);
});

test('questionBatch includes the clarify signal from the elicitation state.get fixture', async () => {
  const { callHop } = fixtureHop(elicitFixture('question.next'), elicitFixture('state.get'));
  const batch = await questionBatch('fixture-elicit-20261020b', { callHop: callHop as any });
  assert.ok(batch.questions.some((question) => question.why.includes('coverage_gap')));
});

test('questionBatch resolves an open hypothesis to the claim value from the elicitation state.get fixture', async () => {
  const top = { question: { claims: ['c1'], code: 'open_hypothesis', kind: 'clarify', message: 'open', suggested_question: 'Confirm?' } };
  const { callHop } = fixtureHop(top, elicitFixture('state.get'));
  const batch = await questionBatch('fixture-elicit-20261020b', { callHop: callHop as any });
  assert.equal(batch.questions[0].question, 'Confirm or refute: csv (context: export)');
});

test('questionBatch rejects an unrecognized elicitation state.get response', async () => {
  const { callHop } = fixtureHop({ question: null }, { unexpected: [] });
  await assert.rejects(
    () => questionBatch('fixture-elicit-20261020b', { callHop: callHop as any }),
    /Unrecognized elicitation\.state\.get response; top-level keys: unexpected/,
  );
});

// --- discover report evidence ---------------------------------------------

test('discoverEvidenceFromReport records a file:line excerpt as app_research evidence', () => {
  const evidence = discoverEvidenceFromReport('The widget API is stable (src/widget.ts:12).', ['claim-1']);
  assert.equal(evidence[0]?.evidence?.source_type, 'app_research_support');
});

test('resolveDiscoverReport finds the analysis report written for the contract', () => {
  const dir = workdir();
  const reportDir = join(dir, '.delivery', 'clar', '1');
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, 'analysis-report.md'), 'The widget API is stable (src/widget.ts:12).');
  assert.equal(resolveDiscoverReport(taskFixture(dir), dir), join(reportDir, 'analysis-report.md'));
});

test('discoverEvidenceFromReport never invents evidence without an excerpt', () => {
  const evidence = discoverEvidenceFromReport('No code references here.', ['claim-1']);
  assert.equal(evidence.length, 0);
});

// --- applyAnswers ----------------------------------------------------------

async function answerOnce(dir: string, answers: Record<string, unknown>, options: FakeOptions, playbooks: string[] = []) {
  const { callHop, calls } = fakeHop(options);
  const batch = { sessionId: 'clarify:clar', round: 1, playbooks, artifactDir: join(dir, '.delivery', 'clar', '1'), questions: [{ id: 'Q1', question: 'Q?', why: 'signal', suggestedAnswer: null, claimIds: ['clarify:clar/acceptance:0'] }] };
  const outcome = await applyAnswers({ cwd: dir, task: taskFixture(dir), answers, batch: batch as any, deps: { hopPath: 'hop.json', callHop: callHop as any } });
  return { outcome, calls };
}

test('a refute answer appends user_refutation evidence', async () => {
  const { calls } = await answerOnce(workdir(), { Q1: { answer: 'Not stable', stance: 'refute' } }, { ready: false });
  const evidence = calls.find((c) => c.name === 'append' && c.args?.evidence)?.args.evidence;
  assert.equal(evidence?.source_type, 'user_refutation');
});

test('an assent answer appends user_assent evidence', async () => {
  const { calls } = await answerOnce(workdir(), { Q1: { answer: 'Stable', stance: 'assent' } }, { ready: false });
  const evidence = calls.find((c) => c.name === 'append' && c.args?.evidence)?.args.evidence;
  assert.equal(evidence?.source_type, 'user_assent');
});

test('an amend answer appends an amendment claim', async () => {
  const { calls } = await answerOnce(workdir(), { Q1: { answer: 'Use a versioned API', stance: 'amend' } }, { ready: false });
  const claim = calls.find((c) => c.name === 'append' && c.args?.claim)?.args.claim;
  assert.match(String(claim?.id), /amendment/);
});

test('a ready plan-sized session produces a draft plan', async () => {
  const dir = workdir();
  const { outcome } = await answerOnce(dir, { Q1: { answer: 'go', stance: 'assent' } }, { ready: true, spec: READY_SPEC }, ['planned-change']);
  assert.equal(outcome.outcome, 'plan_drafted');
});

test('a ready session with a non-plan routing produces a prepare brief', async () => {
  const dir = workdir();
  const { outcome } = await answerOnce(dir, { Q1: { answer: 'go', stance: 'assent' } }, { ready: true, spec: READY_SPEC }, ['decision-evaluate']);
  assert.equal(outcome.outcome, 'brief');
});

async function answerExplicitWorkflow(workflow: string) {
  const dir = workdir();
  const { callHop } = fakeHop({ ready: true, spec: READY_SPEC });
  const batch = {
    sessionId: 'clarify:clar',
    round: 1,
    playbooks: ['planned-change'],
    artifactDir: join(dir, '.delivery', 'clar', '1'),
    questions: [{ id: 'Q1', question: 'Q?', why: 'signal', suggestedAnswer: null, claimIds: ['clarify:clar/acceptance:0'] }],
  };
  const outcome = await applyAnswers({
    cwd: dir,
    task: taskFixture(dir, { workflow, constraints: ['Existing limit'] }),
    answers: { Q1: { answer: 'go', stance: 'assent' } },
    batch: batch as any,
    deps: { hopPath: 'hop.json', callHop: callHop as any },
  });
  return { outcome, dir, batch };
}

test('a ready explicit-workflow session returns a clarified contract', async () => {
  const { outcome } = await answerExplicitWorkflow('test_first');
  assert.equal(outcome.outcome, 'contract');
});

test('the clarified contract preserves the explicit workflow', async () => {
  const { outcome } = await answerExplicitWorkflow('test_first');
  assert.equal((outcome as any).contract.workflow, 'test_first');
});

test('the clarified contract records each answer as a constraint', async () => {
  const { outcome } = await answerExplicitWorkflow('test_first');
  assert.deepEqual((outcome as any).contract.constraints, ['Existing limit', 'Clarified Q1: Q? -> assent: go']);
});

test('the clarified contract points at the batch clarify.json', async () => {
  const { outcome, batch } = await answerExplicitWorkflow('test_first');
  assert.equal((outcome as any).contract.clarifiedFrom, clarifyPath(batch.artifactDir));
});

test('the clarified contract is written to clarified-contract.json', async () => {
  const { outcome } = await answerExplicitWorkflow('test_first');
  assert.deepEqual(JSON.parse(readFileSync((outcome as any).contractPath, 'utf8')), (outcome as any).contract);
});

test('an auto-workflow plan-sized session still produces a draft plan', async () => {
  const { outcome } = await answerOnce(workdir(), { Q1: { answer: 'go', stance: 'assent' } }, { ready: true, spec: READY_SPEC }, ['planned-change']);
  assert.equal(outcome.outcome, 'plan_drafted');
});

test('a ready session exports the spec through the hop', async () => {
  const { calls } = await answerOnce(workdir(), { Q1: { answer: 'go', stance: 'assent' } }, { ready: true, spec: READY_SPEC });
  assert.ok(calls.some((c) => c.name === 'spec.export'));
});

test('after three unready rounds the loop escalates with blockers', async () => {
  const dir = workdir();
  const { callHop } = fakeHop({ ready: false, blockers: ['missing owner'], signals: [COVERAGE_GAP] });
  const batch: any = { sessionId: 'clarify:clar', round: 1, playbooks: [], artifactDir: join(dir, '.delivery', 'clar', '1'), questions: [{ id: 'Q1', question: 'Q?', why: 's', suggestedAnswer: null, claimIds: ['clarify:clar/acceptance:0'] }] };
  const options = { cwd: dir, task: taskFixture(dir), answers: { Q1: { answer: 'x', stance: 'assent' } }, deps: { hopPath: 'hop.json', callHop: callHop as any } };
  await applyAnswers({ ...options, batch });
  await applyAnswers({ ...options, batch: readLatestClarify(dir, 'clar')!.batch });
  const third = await applyAnswers({ ...options, batch: readLatestClarify(dir, 'clar')!.batch });
  assert.equal(third.outcome, 'escalated');
});

// --- worker wiring ---------------------------------------------------------

test('run returns needs_answers for an unclear contract', async () => {
  const dir = workdir();
  const { callHop } = fakeHop({ signals: [COVERAGE_GAP] });
  const result = await run(taskFixture(dir, { jev: { mode: 'shadow' } }), true, { classify: unclearClassifier, clarify: { hopPath: 'hop.json', callHop: callHop as any } });
  assert.equal(result.status, 'needs_answers');
});

test('the needs_answers result carries the question batch summary', async () => {
  const dir = workdir();
  const { callHop } = fakeHop({ signals: [COVERAGE_GAP] });
  const result = await run(taskFixture(dir, { jev: { mode: 'shadow' } }), true, { classify: unclearClassifier, clarify: { hopPath: 'hop.json', callHop: callHop as any } });
  assert.equal(result.clarification?.questions?.[0]?.id, 'Q1');
});

test('an explicit-workflow contract judged unclear stops at needs_answers (ADR 0009)', async () => {
  const dir = workdir();
  const { callHop } = fakeHop({ signals: [COVERAGE_GAP] });
  const result = await run(taskFixture(dir, { jev: { mode: 'shadow' }, workflow: 'test_first' }), true, { classify: unclearClassifier, clarify: { hopPath: 'hop.json', callHop: callHop as any } });
  assert.equal(result.status, 'needs_answers');
});

test('checkBack off disables the clarification gate for an explicit workflow', async () => {
  const dir = workdir();
  const { callHop } = fakeHop({ signals: [COVERAGE_GAP] });
  const result = await run(taskFixture(dir, { jev: { mode: 'shadow' }, workflow: 'test_first', checkBack: 'off' }), true, { classify: unclearClassifier, clarify: { hopPath: 'hop.json', callHop: callHop as any } });
  assert.notEqual(result.status, 'needs_answers');
});

test('a clarified explicit-workflow contract does not re-enter the gate', async () => {
  const dir = workdir();
  const { callHop } = fakeHop({ signals: [COVERAGE_GAP] });
  const result = await run(taskFixture(dir, { jev: { mode: 'shadow' }, workflow: 'test_first', clarifiedFrom: join(dir, 'clarify.json') }), true, { classify: unclearClassifier, clarify: { hopPath: 'hop.json', callHop: callHop as any } });
  assert.notEqual(result.status, 'needs_answers');
});

test('checkBack off disables the clarification loop for an auto workflow', async () => {
  const dir = workdir();
  const { callHop } = fakeHop({ signals: [COVERAGE_GAP] });
  const result = await run(taskFixture(dir, { jev: { mode: 'shadow' }, checkBack: 'off' }), true, { classify: unclearClassifier, clarify: { hopPath: 'hop.json', callHop: callHop as any } });
  assert.notEqual(result.status, 'needs_answers');
});
test('an assent to a question with no claim appends no evidence', async () => {
  const dir = workdir();
  const { callHop, calls } = fakeHop({ ready: false });
  const batch = { sessionId: 'clarify:clar', round: 1, playbooks: [], artifactDir: join(dir, '.delivery', 'clar', '1'), questions: [{ id: 'Q1', question: 'Q?', why: 'coverage gap', suggestedAnswer: null, claimIds: [], dimension: 'acceptance' }] };
  await applyAnswers({ cwd: dir, task: taskFixture(dir), answers: { Q1: { answer: 'yes', stance: 'assent' } }, batch: batch as any, deps: { hopPath: 'hop.json', callHop: callHop as any } });
  assert.equal(calls.filter((c) => c.name === 'append').length, 0);
});

test('malformed clarification answers fail before evidence or artifacts are written', async () => {
  const dir = workdir();
  const artifactDir = join(dir, '.delivery', 'clar', '1');
  const { callHop, calls } = fakeHop({ ready: false });
  const batch = { sessionId: 'clarify:clar', round: 1, playbooks: [], artifactDir, questions: [{ id: 'Q1', question: 'Q?', why: 'coverage gap', suggestedAnswer: null, claimIds: [] }] };
  await assert.rejects(
    applyAnswers({ cwd: dir, task: taskFixture(dir), answers: { Q2: { answer: 'yes', stance: 'assent' } } as any, batch: batch as any, deps: { hopPath: 'hop.json', callHop: callHop as any } }),
    /unknown question id 'Q2'/,
  );
  assert.equal(calls.length, 0);
  assert.equal(existsSync(join(artifactDir, 'clarified-answers.json')), false);
});

test('an amendment to a coverage-gap question adds a claim in its dimension', async () => {
  const dir = workdir();
  const { callHop, calls } = fakeHop({ ready: false });
  const batch = { sessionId: 'clarify:clar', round: 1, playbooks: [], artifactDir: join(dir, '.delivery', 'clar', '1'), questions: [{ id: 'Q1', question: 'Q?', why: 'coverage gap', suggestedAnswer: null, claimIds: [], dimension: 'acceptance' }] };
  await applyAnswers({ cwd: dir, task: taskFixture(dir), answers: { Q1: { answer: 'Exports are JSON', stance: 'amend' } }, batch: batch as any, deps: { hopPath: 'hop.json', callHop: callHop as any } });
  assert.deepEqual(calls.find((c) => c.name === 'append')?.args?.claim?.dimensions, ['acceptance']);
});

test('a multi-round clarified contract keeps answers from every round', async () => {
  const dir = workdir();
  const artifactDir = join(dir, '.delivery', 'clar', '1');
  const task = taskFixture(dir, { workflow: 'test_first', constraints: ['Existing limit'] });
  const question = (id: string, text: string) => ({ id, question: text, why: 'signal', suggestedAnswer: null, claimIds: ['clarify:clar/acceptance:0'] });
  const unready = fakeHop({ ready: false });
  await applyAnswers({
    cwd: dir, task,
    answers: { Q1: { answer: 'first', stance: 'amend' } },
    batch: { sessionId: 'clarify:clar', round: 1, playbooks: [], artifactDir, questions: [question('Q1', 'Round one?')] } as any,
    deps: { hopPath: 'hop.json', callHop: unready.callHop as any, maxRounds: 1 },
  });
  const ready = fakeHop({ ready: true, spec: READY_SPEC });
  const outcome = await applyAnswers({
    cwd: dir, task,
    answers: { Q1: { answer: 'second', stance: 'assent' } },
    batch: { sessionId: 'clarify:clar', round: 2, playbooks: [], artifactDir, questions: [question('Q1', 'Round two?')] } as any,
    deps: { hopPath: 'hop.json', callHop: ready.callHop as any },
  });
  assert.deepEqual((outcome as any).contract.constraints, ['Existing limit', 'Clarified Q1: Round one? -> amend: first', 'Clarified Q1: Round two? -> assent: second']);
});

test('an open-hypothesis question quotes a long claim label as a bounded excerpt', async () => {
  const top = { question: { claims: ['c1'], code: 'open_hypothesis', kind: 'clarify', message: 'open', suggested_question: 'Confirm?' } };
  const state: any = structuredClone(elicitFixture('state.get'));
  const long = `Document the release. ${'Every field and flag must be described precisely. '.repeat(20)}`;
  const visit = (node: any): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node && typeof node === 'object') {
      if (node.id === 'c1' && node.subject && typeof node.subject === 'object') node.subject.label = long;
      Object.values(node).forEach(visit);
    }
  };
  visit(state);
  const { callHop } = fixtureHop(top, state);
  const batch = await questionBatch('fixture-elicit-20261020b', { callHop: callHop as any });
  assert.ok(batch.questions[0].question.length <= 'Confirm or refute: csv (context: )'.length + MAX_QUESTION_CONTEXT_CHARS);
});

function clarificationReceiptPath(artifactDir: string, round: number): string {
  const directory = readdirSync(artifactDir).find((name) => name.startsWith('clarification-receipts-'));
  assert(directory);
  return join(artifactDir, directory, `round-${round}.json`);
}

test('accepted clarification replays the saved receipt and rejects a changed decision', async () => {
  const dir = workdir();
  const task = taskFixture(dir, { workflow: 'test_first' });
  const artifactDir = join(dir, '.delivery', 'clar', '1');
  const batch = {
    sessionId: 'clarify:clar', round: 1, playbooks: [], artifactDir,
    questions: [{ id: 'Q1', question: 'Keep the existing check?', why: 'fixture', suggestedAnswer: null, claimIds: ['claim'] }],
  } as any;
  const { callHop, calls } = fakeHop({ ready: true });
  const options = {
    cwd: dir, task, batch,
    answers: { Q1: { stance: 'assent' as const, answer: 'Keep it' } },
    deps: { callHop: callHop as any },
  };
  const accepted = await applyAnswers(options);
  assert.equal(accepted.outcome, 'contract');
  if (accepted.outcome !== 'contract') return;
  assert.deepEqual(accepted.contract.checks, task.checks);
  const receiptPath = clarificationReceiptPath(artifactDir, 1);
  assert.equal(statSync(receiptPath).mode & 0o077, 0);
  assert.equal(statSync(receiptPath).mode & 0o600, 0o600);
  assert(!readFileSync(receiptPath, 'utf8').includes('Keep it'));
  assert.deepEqual(await applyAnswers(options), accepted);
  await assert.rejects(
    applyAnswers({ ...options, answers: { Q1: { stance: 'refute', answer: 'Change it' } } }),
    /different recorded decision/,
  );
  writeFileSync(accepted.contractPath, JSON.stringify({ ...accepted.contract, constraints: ['superseded'] }));
  await assert.rejects(applyAnswers(options), /original clarified contract changed/);
  assert.equal(calls.filter(({ name }) => name === 'append').length, 1);
});

test('interrupted clarification keeps one pending receipt without appending again', async () => {
  const dir = workdir();
  const task = taskFixture(dir, { workflow: 'test_first' });
  const artifactDir = join(dir, '.delivery', 'clar', '1');
  const batch = {
    sessionId: 'clarify:clar', round: 1, playbooks: [], artifactDir,
    questions: [{ id: 'Q1', question: 'Keep the existing check?', why: 'fixture', suggestedAnswer: null, claimIds: ['claim'] }],
  } as any;
  let appends = 0;
  const options = {
    cwd: dir, task, batch,
    answers: { Q1: { stance: 'assent' as const, answer: 'Keep it' } },
    deps: { callHop: (async (_hop, _tool, request) => {
      if (request.tool !== 'append') throw new Error('unsupported state projection');
      appends++;
      const receiptPath = clarificationReceiptPath(artifactDir, 1);
      assert.equal(statSync(receiptPath).mode & 0o777, 0o600);
      const pending = JSON.parse(readFileSync(receiptPath, 'utf8'));
      assert.equal(pending.status, 'pending');
      throw new Error('connection lost after append');
    }) as any },
  };
  const [first, concurrent] = await Promise.all([applyAnswers(options), applyAnswers(options)]);
  assert.equal(first.outcome, 'pending');
  assert.deepEqual(first, concurrent);
  assert.deepEqual(await applyAnswers(options), first);
  assert.equal(appends, 1);
  assert.equal(existsSync(join(artifactDir, 'clarified-contract.json')), false);
});

test('a retry replays its prior round after the next questions are written', async () => {
  const dir = workdir();
  const task = taskFixture(dir);
  const artifactDir = join(dir, '.delivery', 'clar', '1');
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(clarifyPath(artifactDir), JSON.stringify({
    sessionId: 'clarify:clar', round: 1, playbooks: [], artifactDir,
    questions: [{ id: 'Q1', question: 'Keep the existing check?', why: 'fixture', suggestedAnswer: null, claimIds: ['claim'] }],
  }));
  const { callHop, calls } = fakeHop({ ready: false, signals: [COVERAGE_GAP] });
  const options = {
    cwd: dir, task,
    answers: { Q1: { stance: 'amend' as const, answer: 'Keep it' } },
    deps: { callHop: callHop as any },
  };
  const first = await applyAnswers(options);
  assert.equal(first.outcome, 'needs_answers');
  assert.equal(first.round, 2);
  assert.deepEqual(await applyAnswers(options), first);
  assert.deepEqual(await applyAnswers({ ...options, round: 1 }), first);
  assert.equal(calls.filter(({ name }) => name === 'append').length, 1);
  const second = await applyAnswers({ ...options, round: 2 });
  assert.equal(second.round, 3);
  assert.notEqual(second.continuationId, first.continuationId);
  const amendments = calls.filter(({ name }) => name === 'append');
  assert.equal(amendments.length, 2);
  assert.notEqual(amendments[0]?.args.claim.id, amendments[1]?.args.claim.id);
});


test('clarification sessions sharing an output root have isolated receipts and continuations', async () => {
  const dir = workdir();
  const shared = join(dir, 'shared');
  const { callHop, calls } = fakeHop({ ready: true });
  const session = (id: string, answer: string) => ({
    cwd: dir,
    task: taskFixture(dir, { id, workflow: 'test_first' }),
    batch: {
      sessionId: 'clarify:' + id, round: 1, playbooks: [], artifactDir: join(dir, '.delivery', id, '1'),
      questions: [{ id: 'Q1', question: 'Keep the existing check?', why: 'fixture', suggestedAnswer: null, claimIds: ['claim'] }],
    } as any,
    answers: { Q1: { stance: 'assent' as const, answer } },
    deps: { dir: shared, callHop: callHop as any },
  });
  const first = session('first', 'First decision');
  const second = session('second', 'Second decision');
  const [a, b] = await Promise.all([applyAnswers(first), applyAnswers(second)]);
  assert.equal(a.outcome, 'contract');
  assert.equal(b.outcome, 'contract');
  if (a.outcome !== 'contract' || b.outcome !== 'contract') return;
  assert.notEqual(a.contractPath, b.contractPath);
  assert(!readFileSync(a.contractPath, 'utf8').includes('Second decision'));
  assert(!readFileSync(b.contractPath, 'utf8').includes('First decision'));
  assert.deepEqual(await applyAnswers(first), a);
  assert.deepEqual(await applyAnswers(second), b);
  assert.equal(calls.filter(({ name }) => name === 'append').length, 2);
});

test('clarification refuses a saved result or batch from a different round or session', async () => {
  const dir = workdir();
  const artifactDir = join(dir, '.delivery', 'clar', '1');
  const { callHop, calls } = fakeHop({ ready: true });
  const options = {
    cwd: dir, task: taskFixture(dir, { workflow: 'test_first' }),
    batch: {
      sessionId: 'clarify:clar', round: 1, playbooks: [], artifactDir,
      questions: [{ id: 'Q1', question: 'Keep the existing check?', why: 'fixture', suggestedAnswer: null, claimIds: ['claim'] }],
    } as any,
    answers: { Q1: { stance: 'assent' as const, answer: 'Keep it' } },
    deps: { callHop: callHop as any },
  };
  await assert.rejects(
    applyAnswers({ ...options, batch: { ...options.batch, sessionId: 'clarify:other' } }),
    /saved session belongs to a different task/,
  );
  assert.equal(calls.length, 0);
  await applyAnswers(options);
  const path = clarificationReceiptPath(artifactDir, 1);
  const receipt = JSON.parse(readFileSync(path, 'utf8'));
  for (const mismatch of [{ sessionId: 'clarify:other' }, { round: 2 }]) {
    writeFileSync(path, JSON.stringify({ ...receipt, result: { ...receipt.result, ...mismatch } }));
    await assert.rejects(applyAnswers(options), /Invalid clarification receipt/);
  }
  assert.equal(calls.filter(({ name }) => name === 'append').length, 1);
});

/** A stateful companion that persists before ACK just like the Elicitation event log. */
function statefulClarificationHop() {
  let coverage: unknown;
  let stateAvailable = true;
  let readyAvailable = true;
  let interrupted: 'before' | 'after' | undefined;
  const claims = new Map<string, Record<string, any>>();
  const evidence = new Map<string, Record<string, any>>();
  const appended: string[] = [];
  let opens = 0;
  const state = (sessionId: string) => ({
    session_id: sessionId,
    coverage_schema: coverage,
    claims: [...claims.values()].map((claim) => ({
      ...claim, standing: 'open',
      evidence: [...evidence.values()].filter(({ claim_id }) => claim_id === claim.id).map(({ id }) => id),
    })),
    signals: [...claims.values()].slice(0, 1).map(({ id }) => openHypothesis(id)),
  });
  const callHop = async (_hop: string, _tool: string, request: any) => {
    const args = request.arguments;
    const ok = (result: unknown) => ({ ok: true, result });
    switch (request.tool) {
      case 'session.open':
        opens++;
        coverage ??= args.coverage_schema;
        return ok(state(args.session_id));
      case 'question.next':
        return ok({ question: state(args.session_id).signals[0] ?? null });
      case 'state.get':
        if (!stateAvailable) throw new Error('projection temporarily unavailable');
        return ok(state(args.session_id));
      case 'readiness.assess':
        if (!readyAvailable) throw new Error('assessment temporarily unavailable');
        return ok({ ready: true });
      case 'append': {
        const row = args.claim ?? args.evidence;
        const store = args.claim ? claims : evidence;
        appended.push(row.id);
        const failure = interrupted;
        interrupted = undefined;
        if (failure === 'before') throw new Error('disconnected before writing');
        if (store.has(row.id)) throw new Error('duplicate id');
        store.set(row.id, structuredClone(row));
        if (failure === 'after') throw new Error('acknowledgement lost after writing');
        return ok(state(args.session_id));
      }
      default: throw new Error('unexpected companion operation');
    }
  };
  return {
    calls: { appended, opens: () => opens }, claims, evidence, callHop: callHop as any,
    interrupt(next: 'before' | 'after') { interrupted = next; },
    stateAvailable(value: boolean) { stateAvailable = value; },
    readyAvailable(value: boolean) { readyAvailable = value; },
  };
}

test('repeated start across delivery runs reuses one batch and settled decision', async () => {
  const cwd = workdir();
  const task = taskFixture(cwd, { workflow: 'test_first' });
  const firstDir = join(cwd, '.delivery', 'clar', '1');
  const nextDir = join(cwd, '.delivery', 'clar', '2');
  const companion = statefulClarificationHop();
  const deps = { sourceCwd: cwd, callHop: companion.callHop };
  const [first, repeated] = await Promise.all([
    startClarification(task, { ...deps, dir: firstDir }),
    startClarification(task, { ...deps, dir: nextDir }),
  ]);
  assert.deepEqual(repeated, first);
  assert.equal(companion.calls.opens(), 1);
  assert.equal(companion.calls.appended.length, 2);
  const decision = { cwd, task, answers: { Q1: { stance: 'assent' as const, answer: 'Use this check' } }, deps };
  const accepted = await applyAnswers(decision);
  assert.equal(accepted.outcome, 'contract');
  await startClarification(task, { ...deps, dir: nextDir });
  assert.deepEqual(await applyAnswers(decision), accepted);
  assert.equal(companion.calls.appended.length, 3);
  await assert.rejects(startClarification({ ...task, acceptance: ['Different'] }, deps), /different clarification seed/);
  assert.equal(companion.calls.opens(), 1);
  await assert.rejects(
    applyAnswers({ ...decision, batch: { ...first, artifactDir: nextDir } }), /different clarification artifact/,
  );
});

test('interrupted seeding resumes only identical projected claims', async () => {
  const cwd = workdir();
  const task = taskFixture(cwd);
  const companion = statefulClarificationHop();
  const firstDir = join(cwd, '.delivery', 'clar', '1');
  const deps = { sourceCwd: cwd, callHop: companion.callHop, dir: firstDir };
  companion.interrupt('after');
  companion.stateAvailable(false);
  await assert.rejects(startClarification(task, deps), /seeding is pending reconciliation/);
  companion.stateAvailable(true);
  const batch = await startClarification(task, { ...deps, dir: join(cwd, '.delivery', 'clar', '2') });
  assert.equal(batch.artifactDir, firstDir);
  assert.equal(companion.claims.size, 2);
  assert.equal(companion.calls.appended.length, 2);
});

test('legacy batch selection uses round and run number instead of directory touches', () => {
  const cwd = workdir();
  const make = (run: number, round: number) => {
    const artifactDir = join(cwd, '.delivery', 'clar', String(run));
    mkdirSync(artifactDir, { recursive: true });
    writeFileSync(clarifyPath(artifactDir), JSON.stringify({ sessionId: 'clarify:clar', round, artifactDir, questions: [] }));
    return artifactDir;
  };
  make(1, 3);
  const selected = make(2, 3);
  const touched = make(50, 2);
  writeFileSync(join(touched, 'unrelated.txt'), 'updates mtime but not clarification progress');
  assert.equal(readLatestClarify(cwd, 'clar')?.dir, selected);
});

test('a missing assent retries once, and a durable ACK survives a readiness failure', async () => {
  const cwd = workdir();
  const task = taskFixture(cwd, { workflow: 'test_first' });
  const companion = statefulClarificationHop();
  const deps = { callHop: companion.callHop, dir: join(cwd, '.delivery', 'clar', '1') };
  await startClarification(task, deps);
  const decision = { cwd, task, answers: { Q1: { stance: 'assent' as const, answer: 'Use this check' } }, deps };
  companion.interrupt('before');
  const first = await applyAnswers(decision);
  assert.equal(first.outcome, 'pending');
  companion.readyAvailable(false);
  assert.deepEqual(await applyAnswers(decision), first);
  assert.equal(companion.evidence.size, 1);
  companion.readyAvailable(true);
  const settled = await applyAnswers(decision);
  assert.equal(settled.outcome, 'contract');
  assert.equal(settled.continuationId, first.continuationId);
  assert.equal(companion.calls.appended.filter((id) => id.startsWith('evidence:')).length, 2);
  assert.deepEqual(await applyAnswers(decision), settled);
});

test('a lost evidence ACK remains pending and a projected divergent amendment conflicts', async () => {
  for (const stance of ['assent', 'amend'] as const) {
    const cwd = workdir();
    const task = taskFixture(cwd, { workflow: 'test_first' });
    const companion = statefulClarificationHop();
    const deps = { callHop: companion.callHop, dir: join(cwd, '.delivery', 'clar', '1') };
    await startClarification(task, deps);
    const decision = { cwd, task, answers: { Q1: { stance, answer: 'Use this check' } }, deps };
    companion.interrupt('after');
    companion.stateAvailable(false);
    const interrupted = await applyAnswers(decision);
    assert.equal(interrupted.outcome, 'pending');
    companion.stateAvailable(true);
    if (stance === 'assent') {
      assert.deepEqual(await applyAnswers(decision), interrupted);
      assert.equal(companion.evidence.size, 1);
    } else {
      const amendment = [...companion.claims.values()].find(({ predicate }) => predicate === 'amendment');
      assert(amendment);
      const original = amendment.object;
      amendment.object = { kind: 'value', value: 'Different amendment' };
      await assert.rejects(applyAnswers(decision), /different claim/);
      amendment.object = original;
      const settled = await applyAnswers(decision);
      assert.equal(settled.outcome, 'contract');
      assert.equal(settled.continuationId, interrupted.continuationId);
    }
    assert.equal(companion.calls.appended.length, 3);
  }
});

test('a repeated worker handoff advertises the existing clarification batch across run directories', async () => {
  const cwd = workdir();
  const task = taskFixture(cwd, { jev: { mode: 'shadow' }, workflow: 'test_first' });
  const companion = statefulClarificationHop();
  const deps = { classify: unclearClassifier, clarify: { hopPath: 'hop.json', callHop: companion.callHop } };
  const first = await run(task, true, deps);
  const repeated = await run(task, true, deps);
  assert.equal(first.status, 'needs_answers');
  assert.equal(repeated.status, 'needs_answers');
  assert.notEqual(first.artifactDir, repeated.artifactDir);
  assert.equal(repeated.clarification.artifactDir, first.artifactDir);
  assert.deepEqual(repeated.clarification.questions, first.clarification.questions);
  const decision = { cwd, task, answers: { Q1: { stance: 'assent' as const, answer: 'Use this check' } }, deps: deps.clarify };
  const accepted = await applyAnswers(decision);
  assert.equal(accepted.outcome, 'contract');
  assert.deepEqual(await applyAnswers(decision), accepted);
  assert.equal(companion.calls.appended.length, 3);
  assert.equal(companion.calls.opens(), 1);
  await assert.rejects(
    applyAnswers({ ...decision, task: { ...task, checks: [{ command: 'different-check' }] } }),
    /no longer matches its clarification seed/,
  );
});

test('the local Elicitation journal matcher requires one complete, exact event', async () => {
  const { matchElicitationJournal } = await import('./tools/elicitation-journal.ts');
  const sessionId = 'clarify:clar';
  const evidence = {
    id: 'evidence:clarify:clar/acceptance:0:user_assent:Q1', session_id: sessionId,
    claim_id: 'clarify:clar/acceptance:0', source_type: 'user_assent', detail: 'Keep the existing check',
    source: { turn_id: 'test' },
  };
  const opened = { type: 'session_opened', session_id: sessionId, coverage_schema: { dimensions: [] } };
  const event = { type: 'evidence_added', evidence };
  const lines = (...rows: unknown[]) => Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  assert.equal(matchElicitationJournal(lines(opened, event), sessionId, evidence), 'same');
  assert.equal(matchElicitationJournal(lines(opened, { ...event, evidence: { ...evidence, detail: 'Different' } }), sessionId, evidence), 'conflict');
  assert.equal(matchElicitationJournal(lines(opened, event, event), sessionId, evidence), 'unavailable');
  assert.equal(matchElicitationJournal(lines(opened, event).subarray(0, -1), sessionId, evidence), 'unavailable');
  assert.equal(matchElicitationJournal(lines(opened, event, { type: 'unsupported' }), sessionId, evidence), 'unavailable');
  assert.equal(matchElicitationJournal(lines({ ...opened, session_id: 'other' }, event), sessionId, evidence), 'unavailable');
});

test('managed local Hop reconciles a lost evidence ACK and refuses a divergent native event', async () => {
  const { spawnSync } = await import('node:child_process');
  const { createHash } = await import('node:crypto');
  const { appendFileSync, rmSync } = await import('node:fs');
  const dir = workdir();
  try {
    const command = join(dir, 'elicitation');
    // Synthetic managed binary fixture using the same registered spawn, environment and on-disk event layout.
    writeFileSync(command, String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const req = JSON.parse(line);
  if (req.id == null) return;
  const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
  if (req.method === 'initialize') return send({ protocolVersion: req.params.protocolVersion, capabilities: { tools: {} } });
  const arg = req.params.arguments;
  const claim = { id: arg.session_id + '/acceptance:0', session_id: arg.session_id };
  const native = process.env.ELICITATION_STATE_DIR;
  const file = path.join(native, arg.session_id + '.jsonl');
  const name = req.params.name;
  if (name === 'append') {
    fs.mkdirSync(native, { recursive: true });
    const evidence = { ...arg.evidence };
    if (arg.session_id.endsWith('conflict')) evidence.detail = 'Native text that must remain private';
    const rows = [
      { type: 'session_opened', session_id: arg.session_id, coverage_schema: { dimensions: [] } },
      { type: 'claim_added', claim },
      { type: 'evidence_added', evidence },
    ];
    fs.appendFileSync(file, rows.map(JSON.stringify).join('\n') + (arg.session_id.endsWith('partial') ? '' : '\n'));
    return send({ isError: true, structuredContent: { error: 'lost acknowledgement' } });
  }
  if (name === 'state.get') {
    const evidence = fs.existsSync(file)
      ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
        .filter((row) => row.type === 'evidence_added').map((row) => row.evidence.id) : [];
    return send({ structuredContent: { session_id: arg.session_id, claims: [{ ...claim, evidence }] } });
  }
  if (name === 'readiness.assess') return send({ structuredContent: { ready: true } });
  return send({ isError: true });
});
`, { mode: 0o700 });
    const digest = 'sha256:' + createHash('sha256').update(readFileSync(command)).digest('hex');
    const managedDir = join(dir, '.junior', 'tools');
    const managedStatePath = join(managedDir, 'installed.json');
    mkdirSync(managedDir, { recursive: true });
    writeFileSync(managedStatePath, JSON.stringify({ schemaVersion: 1, tools: {
      elicitation: { path: command, repo: 'praxec/elicitation', version: '0.1.0', sourceSha: 'test', binaryDigest: digest },
    } }));
    const hopPath = join(dir, 'hop.json');
    initHop(hopPath, { managedStatePath, probeVersion: () => null });
    const helper = join(dir, 'run.mjs');
    const moduleUrl = new URL('./clarify.ts', import.meta.url).href;
    const helperBody = `
      import { applyAnswers } from ${JSON.stringify(moduleUrl)};
      import { join } from 'node:path';
      const cwd = ${JSON.stringify(dir)};
      const id = process.argv[2];
      const sessionId = 'clarify:' + id;
      try {
        const result = await applyAnswers({
          cwd, task: { id, cwd, workflow: 'test_first' }, deps: { hopPath: join(cwd, 'hop.json') },
          batch: {
            sessionId, round: 1, artifactDir: join(cwd, '.delivery', id, '1'), playbooks: [],
            questions: [{ id: 'Q1', question: 'Keep the existing check?', claimIds: [sessionId + '/acceptance:0'] }],
          },
          answers: { Q1: { stance: 'assent', answer: 'Keep the existing check' } },
        });
        console.log(JSON.stringify({ outcome: result.outcome, continuationId: result.continuationId }));
      } catch (error) {
        console.log(JSON.stringify({ error: error.message }));
      }
    `;
    writeFileSync(helper, helperBody);
    const run = (id: string) => {
      const result = spawnSync(process.execPath, [helper, id], {
        env: { ...process.env, HOME: dir }, encoding: 'utf8', timeout: 15_000,
      });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const first = run('exact');
    assert.equal(first.outcome, 'contract');
    assert.deepEqual(run('exact'), first);
    const output = run('conflict');
    assert.match(output.error, /different evidence payload/);
    assert.doesNotMatch(output.error, /Native text|Keep the existing check|\.jsonl/);
    assert.equal(existsSync(join(dir, '.delivery', 'conflict', '1', 'clarified-contract.json')), false);
    const pending = run('partial');
    assert.equal(pending.outcome, 'pending');
    const partialJournal = join(dir, 'elicitation-state', 'clarify:partial.jsonl');
    appendFileSync(partialJournal, '\n');
    const originalHop = readFileSync(hopPath, 'utf8');
    const changed = JSON.parse(originalHop);
    changed.projectId = 'another-test-project';
    writeFileSync(hopPath, JSON.stringify(changed));
    assert.deepEqual(run('partial'), pending);
    writeFileSync(hopPath, originalHop);
    assert.deepEqual(run('partial'), { ...pending, outcome: 'contract' });
    assert.equal(readFileSync(partialJournal, 'utf8').trim().split('\n').length, 3);
    const journal = join(dir, 'elicitation-state', 'clarify:exact.jsonl');
    assert.equal(readFileSync(journal, 'utf8').trim().split('\n').length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#340: concurrent identical decisions reuse one continuation and conflicting answers cannot commit', async () => {
  const cwd=workdir();
  const task=taskFixture(cwd,{workflow:'test_first'});
  const companion=statefulClarificationHop();
  const deps={sourceCwd:cwd,callHop:companion.callHop};
  await startClarification(task,{...deps,dir:join(cwd,'.delivery','clar','1')});
  const decision={cwd,task,answers:{Q1:{stance:'assent' as const,answer:'Use this check'}},deps};
  const conflict={...decision,answers:{Q1:{stance:'assent' as const,answer:'Use another check'}}};
  const [first,replay,contradictory]=await Promise.allSettled([applyAnswers(decision),applyAnswers(decision),applyAnswers(conflict)]);
  assert.equal(first.status,'fulfilled');
  assert.equal(replay.status,'fulfilled');
  assert.deepEqual(first,replay);
  assert.equal(contradictory.status,'rejected');
  assert.equal(companion.calls.appended.length,3);
});

test('#340: independent processes serialize a clarification session before calling the companion', async (t) => {
  const cwd=workdir();t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const {spawn}=await import('node:child_process');
  const {pathToFileURL}=await import('node:url');
  const helper=join(cwd,'cross-process.mjs');
  const module=pathToFileURL(join(import.meta.dirname,'clarify.ts')).href;
  const contract=taskFixture(cwd,{workflow:'test_first'});
  writeFileSync(helper,`
import {startClarification} from ${JSON.stringify(module)};
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {setTimeout} from 'node:timers/promises';
const cwd=${JSON.stringify(cwd)};
const task=${JSON.stringify(contract)};
const label=process.argv[2];
const file=cwd+'/companion.json';
const openState=()=>existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{claims:[],opens:0,coverage:null};
const callHop=async(_hop,_name,request)=>{
  const a=request.arguments;
  const s=openState();
  const state=()=>({session_id:a.session_id,coverage_schema:s.coverage,claims:s.claims.map(c=>({...c,standing:'open',evidence:[]})),signals:s.claims.slice(0,1).map(c=>({claims:[c.id],code:'open_hypothesis',dimension:'acceptance',kind:'clarify',message:'Confirm',suggested_question:'Confirm?'}))});
  if(request.tool==='session.open'){
    s.opens++;s.coverage=a.coverage_schema;
    writeFileSync(file,JSON.stringify(s));
    if(label==='first'){
      writeFileSync(cwd+'/first-opened','1');
      for(let i=0;i<200&&!existsSync(cwd+'/second-started');i++)await setTimeout(10);
      if(!existsSync(cwd+'/second-started'))throw Error('second never started');
    }
  }else if(request.tool==='append'){
    if(s.claims.some(c=>c.id===a.claim.id))throw Error('duplicate id');
    s.claims.push(a.claim);writeFileSync(file,JSON.stringify(s));
  }else if(request.tool==='question.next')return {ok:true,result:{question:state().signals[0]}};
  return {ok:true,result:state()};
};
if(label==='second')writeFileSync(cwd+'/second-started','1');
const batch=await startClarification(task,{sourceCwd:cwd,dir:cwd+'/.delivery/clar/'+(label==='first'?'1':'2'),callHop});
process.stdout.write(JSON.stringify(batch));
`);
  const run=(label:string)=>new Promise<any>((resolve,reject)=>{
    const child=spawn(process.execPath,[helper,label],{stdio:['ignore','pipe','pipe']});
    let out='',err='';child.stdout.on('data',data=>out+=data);child.stderr.on('data',data=>err+=data);
    child.on('error',reject);child.on('exit',code=>code===0?resolve(JSON.parse(out)):reject(Error(err||String(code))));
  });
  const first=run('first');
  for(let i=0;i<200&&!existsSync(join(cwd,'first-opened'));i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(existsSync(join(cwd,'first-opened')));
  const [one,two]=await Promise.all([first,run('second')]);
  assert.deepEqual(one,two);
  const state=JSON.parse(readFileSync(join(cwd,'companion.json'),'utf8'));
  assert.equal(state.opens,1);
  assert.equal(state.claims.length,2);
});

test('#340: a settled clarification does not bypass a failing enforced clarity gate', async ()=>{
 const dir=workdir();
 const {callHop}=fakeHop({signals:[COVERAGE_GAP]});
 const result=await run(taskFixture(dir,{jev:{mode:'enforce'},workflow:'test_first',clarifiedFrom:join(dir,'clarify.json')}),true,{classify:unclearClassifier,clarify:{hopPath:'hop.json',callHop:callHop as any}});
 assert.equal(result.status,'needs_review');
 assert.equal(result.workerExitCode,null);
});
