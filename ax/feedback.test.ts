import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FeedbackOutbox,
  createFileFeedbackStore,
  createMemoryFeedbackStore,
  sanitizeFeedbackEvent,
  type FeedbackEventInput,
  type FeedbackPrincipal,
  type FeedbackTransport,
} from './feedback.ts';
import { runFeedbackCommand } from './feedback-cli.ts';
import { journeezeFeedbackTransport, journeezeMcpFeedbackTransport } from './journeeze-feedback.ts';

function principal(overrides: Partial<FeedbackPrincipal> = {}): FeedbackPrincipal {
  return {
    tenantId: 'tenant-a',
    principalKind: 'user',
    actorId: 'actor-1',
    grantId: 'grant-1',
    scopes: ['feedback:write'],
    allowedProjectIds: ['product-1'],
    ...overrides,
  };
}

function input(overrides: Partial<FeedbackEventInput> = {}): FeedbackEventInput {
  return {
    tenantId: 'tenant-a',
    productId: 'product-1',
    jobId: 'job-1',
    outcomeId: 'outcome-1',
    operationId: 'op-1',
    runId: 'run-1',
    actorKind: 'agent',
    surface: 'cli',
    sourceKind: 'real',
    eventKind: 'outcome',
    attributes: { status: 'success', doneCheckRef: 'check-1' },
    idempotencyKey: 'key-1',
    ...overrides,
  };
}

function acceptingTransport(): FeedbackTransport {
  return {
    send: async (events) => events.map((event) => ({ eventId: event.eventId, status: 'accepted' as const })),
  };
}

// --- allowlist and capture policy -----------------------------------------

test('An outcome event records only its allowlisted structured attributes', () => {
  const outbox = new FeedbackOutbox();
  outbox.record(input({ attributes: { status: 'success', doneCheckRef: 'check-1', note: 'free text' } }), principal());
  assert.deepEqual(outbox.entries()[0].event.attributes, { status: 'success', doneCheckRef: 'check-1' });
});

test('A raw prompt attribute is rejected before anything is stored', () => {
  const outbox = new FeedbackOutbox();
  try {
    outbox.record(input({ attributes: { prompt: 'do the secret thing' } }), principal());
  } catch {
    // expected
  }
  assert.equal(outbox.entries().length, 0);
});

test('A raw prompt attribute reports a stable forbidden_attribute reason', () => {
  const outbox = new FeedbackOutbox();
  assert.throws(
    () => outbox.record(input({ attributes: { prompt: 'do the secret thing' } }), principal()),
    (err: any) => err?.code === 'forbidden_attribute',
  );
});

test('A credential-looking attribute value is redacted before storage', () => {
  const outbox = new FeedbackOutbox();
  outbox.record(
    input({ eventKind: 'resistance', attributes: { observation: 'Bearer abc.def.ghi' } }),
    principal(),
  );
  assert.equal(outbox.entries()[0].event.attributes.observation, '[REDACTED]');
});

test('An unsupported event kind reports a stable invalid_event reason', () => {
  assert.throws(
    () => sanitizeFeedbackEvent(input({ eventKind: 'bogus' as any })),
    (err: any) => err?.code === 'invalid_event',
  );
});

test('An event without a journey records its absence explicitly', () => {
  assert.equal(sanitizeFeedbackEvent(input()).journeyId, null);
});

test('Project-scoped acknowledgements cannot clear another project with the same event ID', async () => {
  const outbox = new FeedbackOutbox();
  const writer = principal({ allowedProjectIds: ['product-1', 'product-2'] });
  outbox.record(input({ eventId: 'same-event' }), writer);
  outbox.record(input({ productId: 'product-2', eventId: 'same-event' }), writer);
  const batches: string[][] = [];
  const result = await outbox.drain({
    send: async (events) => {
      batches.push(events.map((event) => event.productId));
      if (events[0].productId === 'product-2') throw new Error('offline');
      return [{ eventId: 'same-event', status: 'accepted' }];
    },
  }, writer);
  assert.deepEqual(batches, [['product-1'], ['product-2']]);
  assert.equal(result.delivered, 1);
  assert.deepEqual(outbox.pending().map(({ event }) => event.productId), ['product-2']);
});

test('Different local submissions cannot share a queued event ID in one project', () => {
  const outbox = new FeedbackOutbox();
  outbox.record(input({ eventId: 'same-event' }), principal());
  assert.throws(
    () => outbox.record(input({ eventId: 'same-event', idempotencyKey: 'other' }), principal()),
    { code: 'idempotency_conflict' },
  );
});

test('Journeeze delivery separates consent cohorts and treats local success as an observation', async () => {
  const outbox = new FeedbackOutbox();
  outbox.record(input({ eventId: 'real-event' }), principal());
  outbox.record(input({
    eventId: 'synthetic-event', idempotencyKey: 'synthetic', sourceKind: 'synthetic',
    eventKind: 'resistance', attributes: { observation: 'retry', sampleContext: 'local detail' },
  }), principal());
  const seen: { source: string; kind: string }[] = [];
  const delivery = journeezeFeedbackTransport(async (project, source, events) => {
    assert.equal(project, 'product-1');
    assert.equal(events.length, 1);
    const [event] = events;
    assert.equal('attributes' in event, false);
    assert.equal(event.source_kind, source);
    seen.push({ source, kind: event.event_kind });
    return [{ eventId: event.event_id, status: 'accepted' }];
  });
  assert.equal((await outbox.drain(delivery, principal())).delivered, 2);
  assert.deepEqual(seen, [{ source: 'real', kind: 'success' }, { source: 'synthetic', kind: 'retry' }]);
});

test('Journeeze delivery preserves unsupported observations in the local outbox', async () => {
  const outbox = new FeedbackOutbox();
  outbox.record(input({
    eventKind: 'resistance', attributes: { observation: 'outcome-verified' },
  }), principal());
  const transport = journeezeFeedbackTransport(async () => {
    assert.fail('Unverified claims must remain local.');
  });
  assert.equal((await outbox.drain(transport, principal())).blocked, 1);
  assert.equal(outbox.entries()[0].lastError, 'unsupported_observation');
});

test('Junior submits through MCP and keeps events with mismatched receipt coordinates queued', async () => {
  const outbox = new FeedbackOutbox();
  outbox.record(input({ eventId: 'event-a' }), principal());
  outbox.record(input({ eventId: 'event-b', idempotencyKey: 'key-b' }), principal());
  const transport = journeezeMcpFeedbackTransport({
    async call(calls) {
      assert.equal(calls[0].name, 'submit_resistance_observations');
      assert.match(JSON.stringify(calls[0].arguments), /"project_id":"product-1"/);
      return {
        isError: false,
        stderr: '',
        value: { acknowledgments: [
          { index: 0, eventId: 'event-a', status: 'accepted' },
          { index: 0, eventId: 'event-b', status: 'accepted' },
        ] },
      };
    },
  });
  assert.equal((await outbox.drain(transport, principal())).delivered, 1);
  assert.deepEqual(outbox.pending().map(({ event }) => event.eventId), ['event-b']);
});

test('Junior feedback drain selects one project and persists its acknowledged delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'junior-feedback-cli-'));
  try {
    const path = join(dir, 'outbox.json');
    const store = createFileFeedbackStore(path);
    const writer = principal({ allowedProjectIds: ['product-1', 'product-2'] });
    const outbox = new FeedbackOutbox({ store });
    outbox.record(input({ eventId: 'event-a' }), writer);
    outbox.record(input({ eventId: 'event-b', productId: 'product-2' }), writer);
    let closed = false;
    const output: string[] = [];
    const exit = await runFeedbackCommand(
      ['drain', path, 'tenant-a', 'product-1', '--', 'configured-bridge'],
      { out: (line) => output.push(line), err: (line) => assert.fail(line) },
      async ({ command }) => {
        assert.equal(command, 'configured-bridge');
        return {
          call: async () => ({
            isError: false, stderr: '',
            value: { acknowledgments: [{ index: 0, eventId: 'event-a', status: 'accepted' }] },
          }),
          close: async () => { closed = true; },
        };
      },
    );
    assert.equal(exit, 0);
    assert.equal(JSON.parse(output[0]).delivered, 1);
    assert.equal(closed, true);
    assert.deepEqual(new FeedbackOutbox({ store }).pending().map(({ event }) => event.eventId), ['event-b']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A file-backed acknowledgement preserves records appended during delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'junior-feedback-overlap-'));
  try {
    const path = join(dir, 'outbox.json');
    const producer = new FeedbackOutbox({ store: createFileFeedbackStore(path) });
    const consumer = new FeedbackOutbox({ store: createFileFeedbackStore(path) });
    const first = producer.record(input(), principal());
    const result = await consumer.drain({
      async send(events) {
        assert.deepEqual(events.map((event) => event.eventId), [first.eventId]);
        producer.record(input({ idempotencyKey: 'key-2' }), principal());
        return [{ eventId: first.eventId, status: 'accepted' }];
      },
    }, principal());
    assert.equal(result.delivered, 1);
    assert.equal(producer.pending().length, 1);
    assert.notEqual(producer.pending()[0]?.event.eventId, first.eventId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A failed overlapping drain cannot restore an acknowledged event', async () => {
  const store = createMemoryFeedbackStore();
  const producer = new FeedbackOutbox({ store });
  const consumer = new FeedbackOutbox({ store });
  producer.record(input(), principal());
  await producer.drain({
    async send() {
      assert.equal((await consumer.drain(acceptingTransport(), principal())).delivered, 1);
      return [];
    },
  }, principal());
  assert.deepEqual(producer.pending(), []);
});

test('Junior records only authorized project observations and replays local receipts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'junior-feedback-record-'));
  try {
    const queue = join(dir, 'outbox.json');
    const observations = join(dir, 'observations.json');
    writeFileSync(observations, JSON.stringify([input(), input({ productId: 'other-product' })]));
    const output: string[] = [];
    const io = { out: (line: string) => { output.push(line); }, err: assert.fail };
    const argv = ['record', queue, 'tenant-a', 'product-1', observations];
    assert.equal(await runFeedbackCommand(argv, io), 1);
    assert.equal(await runFeedbackCommand(argv, io), 1);
    const first = JSON.parse(output[0] ?? '').results;
    const retry = JSON.parse(output[1] ?? '').results;
    assert.equal(first[0].status, 'accepted');
    assert.equal(retry[0].status, 'duplicate');
    assert.equal(first[0].eventId, retry[0].eventId);
    assert.equal(first[1].status, 'rejected');
    assert.equal(new FeedbackOutbox({ store: createFileFeedbackStore(queue) }).pending().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#341: a blocked observation can be explicitly retried after consent is restored', async ()=>{
 const outbox=new FeedbackOutbox();
 const {eventId}=outbox.record(input({eventId:'retry-me'}),principal());
 await outbox.drain({send:async()=>[{eventId,status:'rejected',reason:'consent_required',retryable:false}]},principal());
 assert.equal(outbox.entries()[0].state,'blocked');
 assert.throws(()=>outbox.retryBlocked(eventId,'wrong-project',principal()));
 assert.equal(outbox.retryBlocked(eventId,'product-1',principal()),true);
 assert.equal(outbox.entries()[0].event.eventId,eventId);
 assert.equal((await outbox.drain(acceptingTransport(),principal())).delivered,1);
 assert.equal(outbox.entries().length,0);
});

test('#341: a batch-level consent refusal is preserved and can be explicitly retried', async ()=>{
 const outbox=new FeedbackOutbox();
 outbox.record(input({eventId:'blocked-batch'}),principal());
 const transport=journeezeMcpFeedbackTransport({call:async()=>({isError:true,stderr:'',value:{code:'consent_required',retryable:false}})});
 assert.equal((await outbox.drain(transport,principal())).blocked,1);
 assert.equal(outbox.entries()[0].lastError,'consent_required');
 assert.equal(outbox.retryBlocked('blocked-batch','product-1',principal()),true);
 assert.equal((await outbox.drain(acceptingTransport(),principal())).delivered,1);
});
