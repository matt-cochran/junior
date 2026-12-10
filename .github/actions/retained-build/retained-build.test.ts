import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { validate, waitForStaging, type Evidence, type Run } from './retained-build.ts';

function fakeClock() {
  let time = 0;
  const sleeps: number[] = [];
  return {sleeps, now: () => time, sleep: async (ms: number) => { sleeps.push(ms); time += ms; }};
}

test('production waits for an exact staging push that is not yet listed or is still building', async () => {
  const clock = fakeClock();
  const polls = [{pending: true}, {pending: true}, {pending: false, source: 52}];
  const result = await waitForStaging(() => polls.shift()!, 45, 10, clock.now, clock.sleep);
  assert.equal(result, 52);
  assert.deepEqual(clock.sleeps, [10, 10]);
});

test('production stops waiting when staging is terminal without verified evidence', async () => {
  const clock = fakeClock();
  const result = await waitForStaging(() => ({pending: false}), 45, 10, clock.now, clock.sleep);
  assert.equal(result, undefined);
  assert.deepEqual(clock.sleeps, []);
});

test('production never waits beyond the configured deadline for missing staging evidence', async () => {
  const clock = fakeClock();
  assert.equal(await waitForStaging(() => ({pending: true}), 25, 10, clock.now, clock.sleep), undefined);
  assert.deepEqual(clock.sleeps, [10, 10, 5]);
});

test('only a successful staging attempt with the exact tree can supply retained evidence', () => {
  const repository = 'example/project';
  const workflow = 'test.yml';
  const head = 'a'.repeat(40);
  const tree = 'b'.repeat(40);
  const run: Run = {
    id: 52, run_attempt: 2, head_sha: head, head_branch: 'staging', head_repository: {full_name: repository},
    path: `.github/workflows/${workflow}`, event: 'push', status: 'completed', conclusion: 'success', pull_requests: [],
  };
  const evidence: Evidence = {schema: 2, repository, workflow, run_id: 52, run_attempt: 2, head_sha: head, built_sha: head, tree};
  assert.doesNotThrow(() => validate(evidence, run, repository, workflow, tree));
  assert.throws(() => validate(evidence, {...run, status: 'in_progress'}, repository, workflow, tree), /Untrusted/);
  assert.throws(() => validate(evidence, {...run, conclusion: 'failure'}, repository, workflow, tree), /Untrusted/);
  assert.throws(() => validate(evidence, {...run, run_attempt: 3}, repository, workflow, tree), /does not match/);
  assert.throws(() => validate(evidence, run, repository, workflow, 'c'.repeat(40)), /does not match/);
});
