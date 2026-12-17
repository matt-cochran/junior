// Behavioral tests for the append-only ADR decision ledger (ADR 0018 R6, R7,
// R8). Every scenario uses a fresh temporary root; no network or real project
// state is touched. Each test makes one behavioral assertion through the public
// exports of `adr-ledger.ts`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join , dirname} from 'node:path';
import {
  ANY_RULE,
  ANY_TARGET,
  LEDGER_PATH,
  activeDecision,
  adrContentHash,
  appendDecision,
  carriedForward,
  previousEvidenceDecision,
  lapsedStanding,
  readLedger,
  toObservation,
  type AdrDecisionInput,
} from './adr-ledger.ts';
import { createManualClock } from './clock.ts';

const NOW = new Date('2026-06-01T12:00:00.000Z');

function rootDir(): string {
  return mkdtempSync(join(tmpdir(), 'junior-adr-ledger-'));
}

function decision(overrides: Partial<AdrDecisionInput> = {}): AdrDecisionInput {
  return {
    by: 'reviewer',
    stage: 'design',
    adrId: 'ADR-0001',
    ruleId: 'R1',
    target: 'src/store.ts',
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

function key(overrides: Record<string, unknown> = {}) {
  return {
    adrId: 'ADR-0001',
    ruleId: 'R1',
    target: 'src/store.ts',
    deliverable: 'D1',
    stage: 'design',
    verdict: 'contradicts',
    ...overrides,
  } as {
    adrId: string;
    ruleId: string;
    target: string;
    deliverable?: string;
    stage: 'design' | 'implementation' | 'ticket';
    verdict: 'contradicts' | 'uncertain' | 'conforms' | 'not_applicable';
    subject?: string;
  };
}

const ctx = (adrHash = 'hash-a') => ({now: NOW, adrHash});

test('LEDGER_PATH is the committed ledger location', () => {
  assert.equal(LEDGER_PATH, '.junior/adr-decisions.jsonl');
});

test('appendDecision stores schemaVersion 1', () => {
  const stored = appendDecision(rootDir(), decision(), {clock: () => NOW});
  assert.equal(stored.schemaVersion, 1);
});

test('appendDecision generates an adrd- id with twelve hexadecimal characters', () => {
  const stored = appendDecision(rootDir(), decision(), {clock: () => NOW});
  assert.match(stored.id, /^adrd-[0-9a-f]{12}$/);
});

test('appendDecision records the injected clock time as an RFC 3339 timestamp', () => {
  const stored = appendDecision(rootDir(), decision(), {clock: () => NOW});
  assert.equal(stored.at, '2026-06-01T12:00:00.000Z');
});

test('appendDecision rejects an override with an empty rationale', () => {
  assert.throws(
    () => appendDecision(rootDir(), decision({rationale: '   '}), {clock: () => NOW}),
    /rationale/,
  );
});

test('appendDecision rejects a standing decision without expires', () => {
  assert.throws(
    () => appendDecision(rootDir(), decision({standing: true}), {clock: () => NOW}),
    /expires/,
  );
});

test('appendDecision rejects a standing decision with a non-RFC-3339 expires', () => {
  assert.throws(
    () =>
      appendDecision(rootDir(), decision({standing: true, expires: 'next quarter'}), {
        clock: () => NOW,
      }),
    /expires/,
  );
});

test('appendDecision rejects an amend decision without amendmentAdr', () => {
  assert.throws(
    () => appendDecision(rootDir(), decision({decision: 'amend'}), {clock: () => NOW}),
    /amendmentAdr/,
  );
});

test('appendDecision rejects an unknown stage', () => {
  assert.throws(
    () =>
      appendDecision(rootDir(), decision({stage: 'release' as never}), {clock: () => NOW}),
    /stage/,
  );
});

test('appendDecision rejects an unknown decision kind', () => {
  assert.throws(
    () =>
      appendDecision(rootDir(), decision({decision: 'ignore' as never}), {clock: () => NOW}),
    /decision/,
  );
});

test('two appends produce exactly two ledger lines', () => {
  const root = rootDir();
  appendDecision(root, decision(), {clock: () => NOW});
  appendDecision(root, decision({deliverable: 'D2'}), {clock: () => NOW});
  const lines = readFileSync(join(root, LEDGER_PATH), 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, 2);
});

test('a second append leaves the first line byte-for-byte unchanged', () => {
  const root = rootDir();
  appendDecision(root, decision(), {clock: () => NOW});
  const first = readFileSync(join(root, LEDGER_PATH), 'utf8');
  appendDecision(root, decision({deliverable: 'D2'}), {clock: () => NOW});
  const after = readFileSync(join(root, LEDGER_PATH), 'utf8');
  assert.ok(after.startsWith(first));
});

test('readLedger returns an empty list when the ledger file is absent', () => {
  assert.deepEqual(readLedger(rootDir()), []);
});

test('readLedger names the malformed line number', () => {
  const root = rootDir();
  const path = join(root, LEDGER_PATH);
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, `${JSON.stringify({id: 'adrd-000000000001'})}\n{not json}\n`, {
    encoding: 'utf8',
    flag: 'w+',
  });
  assert.throws(() => readLedger(root), /line 2/);
});

test('activeDecision ignores a non-standing entry for another deliverable', () => {
  const root = rootDir();
  appendDecision(root, decision({deliverable: 'D1'}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key({deliverable: 'D2'}), ctx()), null);
});

test('activeDecision applies a non-standing entry to its own deliverable', () => {
  const root = rootDir();
  const stored = appendDecision(root, decision({deliverable: 'D1'}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key({deliverable: 'D1'}), ctx())?.id, stored.id);
});

test('activeDecision drops a standing entry whose expiry date has passed', () => {
  const root = rootDir();
  appendDecision(root, decision({standing: true, expires: '2026-05-31'}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key(), ctx()), null);
});

test('activeDecision keeps a standing until-adr-change entry while the ADR hash matches', () => {
  const root = rootDir();
  const stored = appendDecision(
    root,
    decision({standing: true, expires: 'until-adr-change', adrHash: 'hash-a'}),
    {clock: () => NOW},
  );
  assert.equal(activeDecision(readLedger(root), key(), ctx('hash-a'))?.id, stored.id);
});

test('activeDecision drops a standing until-adr-change entry when the ADR hash changes', () => {
  const root = rootDir();
  appendDecision(
    root,
    decision({standing: true, expires: 'until-adr-change', adrHash: 'hash-a'}),
    {clock: () => NOW},
  );
  assert.equal(activeDecision(readLedger(root), key(), ctx('hash-b')), null);
});

test('activeDecision returns the later entry that supersedes an earlier one', () => {
  const root = rootDir();
  const first = appendDecision(root, decision(), {clock: () => NOW});
  const second = appendDecision(root, decision({supersedes: first.id}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key(), ctx())?.id, second.id);
});

test('lapsedStanding returns the expired standing entry for citation', () => {
  const root = rootDir();
  const stored = appendDecision(
    root,
    decision({standing: true, expires: '2026-05-31'}),
    {clock: () => NOW},
  );
  assert.equal(lapsedStanding(readLedger(root), key(), ctx())?.id, stored.id);
});

test('lapsedStanding returns null while the standing entry still applies', () => {
  const root = rootDir();
  appendDecision(root, decision({standing: true, expires: '2026-12-31'}), {clock: () => NOW});
  assert.equal(lapsedStanding(readLedger(root), key(), ctx()), null);
});

test('carriedForward returns the latest ticket-stage entry for the deliverable', () => {
  const root = rootDir();
  appendDecision(root, decision({stage: 'ticket', deliverable: 'D1'}), {clock: () => NOW});
  const later = appendDecision(
    root,
    decision({stage: 'ticket', deliverable: 'D1', rationale: 'confirmed at ticket stage'}),
    {clock: () => NOW},
  );
  assert.equal(carriedForward(readLedger(root), {adrId: 'ADR-0001', ruleId: 'R1', deliverable: 'D1'})?.id, later.id);
});

test('carriedForward ignores a design-stage entry for the same deliverable', () => {
  const root = rootDir();
  appendDecision(root, decision({stage: 'design', deliverable: 'D1'}), {clock: () => NOW});
  assert.equal(carriedForward(readLedger(root), {adrId: 'ADR-0001', ruleId: 'R1', deliverable: 'D1'}), null);
});

test('adrContentHash is unchanged by CRLF line endings', () => {
  assert.equal(adrContentHash('line one\r\nline two\r\n'), adrContentHash('line one\nline two\n'));
});

test('toObservation maps an entry to an adr-conformance observation', () => {
  const stored = appendDecision(rootDir(), decision(), {clock: () => NOW});
  assert.deepEqual(toObservation(stored), {
    relation: 'adr-conformance',
    from: 'adr:ADR-0001/R1',
    to: 'src/store.ts',
    token: 'override',
    evidence: stored.id,
  });
});

test('appendDecision accepts a Clock as its clock', () => {
  const stored = appendDecision(rootDir(), decision(), {clock: createManualClock(NOW)});
  assert.equal(stored.at, '2026-06-01T12:00:00.000Z');
});

test('an explicit now wins over a Clock', () => {
  const stored = appendDecision(rootDir(), decision(), {clock: createManualClock(0), now: NOW});
  assert.equal(stored.at, '2026-06-01T12:00:00.000Z');
});

test('#291: a rule-level entry (target *) applies to any target of that rule', () => {
  const root = rootDir();
  const stored = appendDecision(root, decision({target: ANY_TARGET}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key({target: 'src/other.ts'}), ctx())?.id, stored.id);
});

test('#291: a rule-level entry does not apply to another rule of the ADR', () => {
  const root = rootDir();
  appendDecision(root, decision({target: ANY_TARGET}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key({ruleId: 'R2'}), ctx()), null);
});

test('#291: an ADR-level entry (rule * and target *) applies to every rule of the ADR', () => {
  const root = rootDir();
  const stored = appendDecision(root, decision({ruleId: ANY_RULE, target: ANY_TARGET}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key({ruleId: 'R2', target: 'src/x.ts'}), ctx())?.id, stored.id);
});

test('#291: an ADR-level entry does not apply to another ADR', () => {
  const root = rootDir();
  appendDecision(root, decision({ruleId: ANY_RULE, target: ANY_TARGET}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key({adrId: 'ADR-0002'}), ctx()), null);
});

test('#291: a later per-target entry wins over an earlier rule-level entry', () => {
  const root = rootDir();
  appendDecision(root, decision({target: ANY_TARGET}), {clock: () => NOW});
  const later = appendDecision(root, decision({decision: 'revise', rationale: ''}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key(), ctx())?.id, later.id);
});

test('#291: a lapsed standing rule-level entry is cited for any target', () => {
  const root = rootDir();
  const stored = appendDecision(
    root,
    decision({target: ANY_TARGET, standing: true, expires: 'until-adr-change', adrHash: 'hash-a'}),
    {clock: () => NOW},
  );
  assert.equal(lapsedStanding(readLedger(root), key({target: 'src/new.ts'}), ctx('hash-b'))?.id, stored.id);
});

test('#291: a ticket-stage ADR-level entry is carried forward for any rule', () => {
  const root = rootDir();
  const stored = appendDecision(root, decision({stage: 'ticket', ruleId: ANY_RULE, target: ANY_TARGET}), {clock: () => NOW});
  assert.equal(carriedForward(readLedger(root), {adrId: 'ADR-0001', ruleId: 'R2', deliverable: 'D1'})?.id, stored.id);
});

test('#291: appendDecision rejects an ADR-level rule with a specific target', () => {
  assert.throws(() => appendDecision(rootDir(), decision({ruleId: ANY_RULE})), /target \*/);
});

test('#312: a non-standing wildcard override clears the same check re-run', () => {
  const root = rootDir();
  const stored = appendDecision(
    root,
    decision({deliverable: undefined, stage: 'implementation', verdict: 'uncertain', subject: 'implementation:abc', target: ANY_TARGET}),
    {clock: () => NOW},
  );
  const later = key({deliverable: undefined, stage: 'implementation', verdict: 'uncertain', subject: 'implementation:abc', target: 'src/other.ts'});
  assert.equal(activeDecision(readLedger(root), later, ctx())?.id, stored.id);
});

test('#312: a non-standing override does not clear a finding from another stage', () => {
  const root = rootDir();
  appendDecision(
    root,
    decision({deliverable: undefined, stage: 'implementation', verdict: 'uncertain', subject: 'implementation:abc', target: ANY_TARGET}),
    {clock: () => NOW},
  );
  const design = key({deliverable: undefined, stage: 'design', verdict: 'uncertain', subject: 'implementation:abc'});
  assert.equal(activeDecision(readLedger(root), design, ctx()), null);
});

test('#312: a non-standing uncertain override does not clear a contradicts finding', () => {
  const root = rootDir();
  appendDecision(
    root,
    decision({deliverable: undefined, stage: 'implementation', verdict: 'uncertain', subject: 'implementation:abc', target: ANY_TARGET}),
    {clock: () => NOW},
  );
  const contradicting = key({deliverable: undefined, stage: 'implementation', verdict: 'contradicts', subject: 'implementation:abc'});
  assert.equal(activeDecision(readLedger(root), contradicting, ctx()), null);
});

test('#312: a non-standing override does not clear a finding from another subject', () => {
  const root = rootDir();
  appendDecision(
    root,
    decision({deliverable: undefined, stage: 'implementation', verdict: 'uncertain', subject: 'implementation:abc', target: ANY_TARGET}),
    {clock: () => NOW},
  );
  const otherSubject = key({deliverable: undefined, stage: 'implementation', verdict: 'uncertain', subject: 'implementation:def'});
  assert.equal(activeDecision(readLedger(root), otherSubject, ctx()), null);
});

test('#312: a non-standing entry with neither deliverable nor subject clears nothing', () => {
  const root = rootDir();
  appendDecision(root, decision({deliverable: undefined}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key({deliverable: undefined}), ctx()), null);
});

test('#312: a contradicts decision covers an uncertain finding', () => {
  const root = rootDir();
  const stored = appendDecision(root, decision({verdict: 'contradicts'}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key({verdict: 'uncertain'}), ctx())?.id, stored.id);
});

test('#312: appending a revoke requires supersedes', () => {
  assert.throws(
    () => appendDecision(rootDir(), decision({decision: 'revoke'}), {clock: () => NOW}),
    /supersedes/,
  );
});

test('#312: appending a revoke requires a rationale', () => {
  assert.throws(
    () => appendDecision(rootDir(), decision({decision: 'revoke', supersedes: 'adrd-000000000001', rationale: '   '}), {clock: () => NOW}),
    /rationale/,
  );
});

test('#312: a revoke entry supersedes the decision it names', () => {
  const root = rootDir();
  const original = appendDecision(root, decision(), {clock: () => NOW});
  appendDecision(root, decision({decision: 'revoke', supersedes: original.id}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key(), ctx()), null);
});

test('#312: a revoked ticket decision is not carried forward', () => {
  const root = rootDir();
  const original = appendDecision(root, decision({stage: 'ticket'}), {clock: () => NOW});
  appendDecision(root, decision({stage: 'ticket', decision: 'revoke', supersedes: original.id}), {clock: () => NOW});
  assert.equal(carriedForward(readLedger(root), {adrId: 'ADR-0001', ruleId: 'R1', deliverable: 'D1'}), null);
});

test('#312: toObservation refuses a revoke entry', () => {
  const root = rootDir();
  const original = appendDecision(root, decision(), {clock: () => NOW});
  const revoke = appendDecision(root, decision({decision: 'revoke', supersedes: original.id}), {clock: () => NOW});
  assert.throws(() => toObservation(revoke), /revoke/);
});

test('#343: absent deliverable IDs cannot carry ticket decisions across subjects', () => {
  const root = rootDir();
  appendDecision(root, decision({stage: 'ticket', deliverable: undefined, subject: 'ticket:123'}), {clock: () => NOW});
  assert.equal(carriedForward(readLedger(root), {adrId: 'ADR-0001', ruleId: 'R1'}), null);
});

test('#365: standing overrides remain scoped to their stage and subject', () => {
  const root = rootDir();
  const stored = appendDecision(root, decision({standing: true, expires: '2027-01-31', target: ANY_TARGET, deliverable: undefined, subject: 'design:one.md'}), {clock: () => NOW});
  assert.equal(activeDecision(readLedger(root), key({deliverable: undefined, subject: 'design:one.md'}), ctx())?.id, stored.id);
  assert.equal(activeDecision(readLedger(root), key({deliverable: undefined, subject: 'design:two.md'}), ctx()), null);
  assert.equal(activeDecision(readLedger(root), key({deliverable: undefined, stage: 'ticket', subject: 'ticket:12'}), ctx()), null);
});

test('#364: changed evidence points to a past decision but stays unresolved', () => {
  const root = rootDir();
  const old = appendDecision(root, decision({evidenceHash: 'earlier', adrHash: 'hash-a'}), {clock: () => NOW});
  const changed = {...key(), evidenceHash: 'changed'};
  assert.equal(activeDecision(readLedger(root), changed, ctx()), null);
  assert.equal(previousEvidenceDecision(readLedger(root), changed, ctx())?.id, old.id);
  assert.equal(previousEvidenceDecision(readLedger(root), {...changed, deliverable: 'D2'}, ctx()), null);
});
