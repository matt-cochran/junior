// Behavioral tests for architecture decision record (ADR) conformance
// (`junior matrix adr <new|lint|sync|check>`).
//
// Every scenario is offline. The Jev classifier is injected as a fake and the
// crossmatrix path is injected as a fake MCP-shaped `callHop`, so no Jev,
// OpenRouter or network call is ever made. Each test is atomic (one behavioral
// assertion) and drives a public interface (`adr.ts` or the CLI). This file is
// written before the implementation: it describes the required behavior and
// must fail until `adr.ts` exists.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  adrCheck,
  adrDimension,
  createAdr,
  lintAdrs,
  loadAdrs,
  matchesAppliesTo,
  parseAdr,
} from './adr.ts';
import type { GateClassifier } from './worker.ts';

const NODE = process.execPath;
const JUNIOR = join(import.meta.dirname, 'junior.ts');
const SEED_DIR = join(import.meta.dirname, 'docs', 'adr');

function workdir(): string {
  return mkdtempSync(join(tmpdir(), 'junior-adr-'));
}

function adrDir(prefix = 'junior-adr-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dir = join(root, 'docs', 'adr');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeAdr(dir: string, name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

/** A minimal valid MADR document with one accepted rule and one applies_to. */
function madr(overrides: {
  id?: string;
  status?: string;
  supersedes?: string;
  applies_to?: string;
  rules?: string;
} = {}): string {
  const id = overrides.id ?? 'ADR-0001';
  const status = overrides.status ?? 'accepted';
  const supersedes = overrides.supersedes ?? '[]';
  const appliesTo = overrides.applies_to ?? "['feature:crossmatrix']";
  const rules = overrides.rules ?? '\n  - id: R1\n    text: Store state exactly once.';
  return [
    '---',
    `id: ${id}`,
    'title: A decision',
    `status: ${status}`,
    'date: 2026-01-01',
    `supersedes: ${supersedes}`,
    `applies_to: ${appliesTo}`,
    `rules:${rules}`,
    '---',
    '',
    '## Context',
    '',
    'Because the store is mirrored.',
    '',
    '## Decision',
    '',
    'We keep one copy.',
    '',
    '## Consequences',
    '',
    'Sync mirrors it.',
    '',
  ].join('\n');
}

/** An injected choice classifier that answers every question the same way. */
function choiceClassifier(choice: string, confidence = 0.9) {
  const calls: number[] = [];
  const classify: GateClassifier = async ({ questions }) => {
    calls.push(Object.keys(questions).length);
    const answers: Record<string, unknown> = {};
    for (const id of Object.keys(questions)) answers[id] = { type: 'choice', choice, confidence };
    return { answers };
  };
  return { classify, calls };
}

/** An offline `callHop` that records every crossmatrix command request. */
function fakeDeps(writes: any[]) {
  return {
    callHop: (async (_hop: string, _tool: string, request: any) => {
      if (request?.tool === 'crossmatrix.command') writes.push(request.arguments.request);
      return { ok: true, result: { ok: true } };
    }) as any,
    loadHop: (() => ({ tools: { crossmatrix: { sourceVersion: '0.3.0' } } })) as any,
  };
}

// --- parsing and lint -------------------------------------------------------

test('parseAdr names the record path when the front matter is missing', () => {
  assert.throws(
    () => parseAdr('# No front matter', 'docs/adr/0001-broken.md'),
    /docs\/adr\/0001-broken\.md: ADR is missing YAML front matter/,
  );
});

test('parseAdr unescapes a JSON double-quoted title', () => {
  const title = 'Use "one" queue at C:\\temp';
  const markdown = madr().replace('title: A decision', `title: ${JSON.stringify(title)}`);
  assert.equal(parseAdr(markdown).title, title);
});

test('parseAdr replaces a doubled single quote in a single-quoted title', () => {
  const markdown = madr().replace('title: A decision', "title: 'It''s a decision'");
  assert.equal(parseAdr(markdown).title, "It's a decision");
});

test('parseAdr leaves an unquoted legacy title unchanged', () => {
  const markdown = madr().replace('title: A decision', 'title: Keep C:\\temp path');
  assert.equal(parseAdr(markdown).title, 'Keep C:\\temp path');
});

test('parseAdr strips the quotes when a double-quoted title is not valid JSON', () => {
  const markdown = madr().replace('title: A decision', 'title: "back\\slash"');
  assert.equal(parseAdr(markdown).title, 'back\\slash');
});

test('parseAdr reads the rules from the MADR front matter', () => {
  assert.deepEqual(parseAdr(madr()).rules, [{ id: 'R1', text: 'Store state exactly once.' }]);
});

test('parseAdr treats a list applies_to as paths with no symbols', () => {
  assert.deepEqual(parseAdr(madr({ applies_to: "['src/**']" })).appliesToSymbols, []);
});

test('parseAdr reads symbols from a mapping applies_to', () => {
  const markdown = madr({ applies_to: '\n  paths: [src/**]\n  symbols: [UserService, Order*]' });
  assert.deepEqual(parseAdr(markdown).appliesToSymbols, ['UserService', 'Order*']);
});

test('parseAdr refuses a non-string applies_to symbols entry', () => {
  const markdown = madr({ applies_to: '\n  paths: [src/**]\n  symbols:\n    - 42' });
  assert.throws(() => parseAdr(markdown), /applies_to/);
});

test('lintAdrs rejects an accepted ADR with no rules', () => {
  const adr = parseAdr(madr({ rules: ' []' }));
  assert.equal(lintAdrs([adr]).some((finding) => finding.code === 'missing-rules'), true);
});

test('lintAdrs rejects a supersedes reference to a missing ADR', () => {
  const adr = parseAdr(madr({ supersedes: '[ADR-0099]' }));
  assert.equal(lintAdrs([adr]).some((finding) => finding.code === 'missing-supersedes'), true);
});

test('lintAdrs rejects an accepted ADR that another record supersedes', () => {
  const superseded = parseAdr(madr({ id: 'ADR-0001', status: 'accepted' }));
  const successor = parseAdr(madr({ id: 'ADR-0002', status: 'accepted', supersedes: '[ADR-0001]' }));
  assert.equal(lintAdrs([superseded, successor]).some((finding) => finding.code === 'superseded-still-accepted'), true);
});

test('lintAdrs reports no error for an accepted ADR with a rule and an applies_to', () => {
  assert.equal(lintAdrs([parseAdr(madr())]).filter((finding) => finding.severity === 'error').length, 0);
});

test('lintAdrs rejects duplicate ADR ids', () => {
  const first = parseAdr(madr({ id: 'ADR-0001' }));
  const second = parseAdr(madr({ id: 'ADR-0001', supersedes: '[]' }));
  assert.equal(lintAdrs([first, second]).some((finding) => finding.code === 'duplicate-id'), true);
});

// --- adr new ----------------------------------------------------------------

test('adr new creates the next numbered file from the template', () => {
  const dir = adrDir();
  writeAdr(dir, '0001-first.md', madr({ id: 'ADR-0001' }));
  const created = createAdr(dir, 'New idea');
  assert.equal(created.path.endsWith('0002-new-idea.md'), true);
});

test('adr new writes a proposed template that parses with the requested title', () => {
  const dir = adrDir();
  const created = createAdr(dir, 'My chosen title');
  assert.equal(readFileSync(created.path, 'utf8').includes('title: My chosen title'), true);
});

// --- adr sync ---------------------------------------------------------------

test('adrDimension publishes accepted ADR rules as adr: members', () => {
  const dimension = adrDimension([parseAdr(madr())]);
  assert.deepEqual(dimension.members.map((member) => member.id), ['adr:ADR-0001/R1']);
});

test('adrDimension cuts a long rule label at a word boundary with an ellipsis', () => {
  const words = Array.from({ length: 40 }, (_, index) => `word${index}`);
  const dimension = adrDimension([parseAdr(madr({ rules: `\n  - id: R1\n    text: ${JSON.stringify(words.join(' '))}` }))]);
  assert.equal(dimension.members[0]!.label, `${words.slice(0, 18).join(' ')}…`);
});

// --- applies_to scoping -----------------------------------------------------

test('matchesAppliesTo matches a file directly below a double-star glob', () => {
  assert.equal(matchesAppliesTo('tools/_shared/**', 'tools/_shared/a.ts'), true);
});

test('matchesAppliesTo matches a file in a nested directory below a double-star glob', () => {
  assert.equal(matchesAppliesTo('tools/_shared/**', 'tools/_shared/x/y.ts'), true);
});

test('matchesAppliesTo matches zero segments for an infix double-star glob', () => {
  assert.equal(matchesAppliesTo('tools/**/hook.ts', 'tools/hook.ts'), true);
});

test('matchesAppliesTo matches everything below a directory entry', () => {
  assert.equal(matchesAppliesTo('tools/_shared/', 'tools/_shared/x/y.ts'), true);
});

test('matchesAppliesTo normalizes a dot-slash glob and a backslash path', () => {
  assert.equal(matchesAppliesTo('./tools/_shared/**', 'tools\\_shared\\a.ts'), true);
});

test('matchesAppliesTo rejects a path outside the double-star glob', () => {
  assert.equal(matchesAppliesTo('tools/_shared/**', 'tools/private/a.ts'), false);
});

// --- adr check scoping ------------------------------------------------------

test('adr check scopes a rule with applies_to tools/** only to changed files under tools/', async () => {
  const dir = adrDir();
  writeAdr(dir, '0001-tools.md', madr({ applies_to: "['tools/**']" }));
  const { classify } = choiceClassifier('conforms');
  const result = await adrCheck({
    dir,
    changedFiles: ['tools/tools.ts', 'src/other.ts'],
    classify,
    deps: fakeDeps([]),
  });
  assert.deepEqual(result.pairs.map((pair) => pair.target), ['tools/tools.ts']);
});

test('adr check without changed files scopes to code members linked by the code map', async () => {
  const dir = adrDir();
  writeAdr(dir, '0001-all.md', madr({ applies_to: "['**/*.ts']" }));
  const callHop = async (_hop: string, _tool: string, request: any) => {
    const q = request?.arguments?.request?.query ?? {};
    if (q.kind === 'describe') return { ok: true, result: { describe: { relations: [{ id: 'codemap', from: 'feature', to: 'code' }] } } };
    if (q.kind === 'slice') return { ok: true, result: { cells: [{ from: 'feature:x', to: 'loc:src/a.ts' }], nextCursor: null } };
    return { ok: true, result: {} };
  };
  const { classify } = choiceClassifier('conforms');
  const result = await adrCheck({
    dir,
    hopPath: 'hop.json',
    modelId: 'm1',
    classify,
    deps: { callHop: callHop as any, loadHop: (() => ({ tools: { crossmatrix: { sourceVersion: '0.3.0' } } })) as any },
  });
  assert.deepEqual(result.pairs.map((pair) => pair.target), ['src/a.ts']);
});

test('adr check skips a rule whose applies_to matches no changed file', async () => {
  const dir = adrDir();
  writeAdr(dir, '0001-docs.md', madr({ applies_to: "['docs/**']" }));
  const { classify } = choiceClassifier('conforms');
  const result = await adrCheck({
    dir,
    changedFiles: ['tools/tools.ts'],
    classify,
    deps: fakeDeps([]),
  });
  assert.equal(result.pairs.length, 0);
});

// --- adr check findings -----------------------------------------------------

test('a fake classifier answering contradicts yields a review-queue finding', async () => {
  const dir = adrDir();
  writeAdr(dir, '0001-tools.md', madr({ applies_to: "['tools/**']" }));
  const { classify } = choiceClassifier('contradicts');
  const result = await adrCheck({ dir, changedFiles: ['tools/tools.ts'], classify, deps: fakeDeps([]) });
  assert.equal(result.findings.some((finding) => finding.kind === 'contradiction'), true);
});

test('a low-confidence cell yields an uncertain review-queue finding', async () => {
  const dir = adrDir();
  writeAdr(dir, '0001-tools.md', madr({ applies_to: "['tools/**']" }));
  const { classify } = choiceClassifier('conforms', 0.5);
  const result = await adrCheck({ dir, changedFiles: ['tools/tools.ts'], classify, deps: fakeDeps([]) });
  assert.equal(result.findings.some((finding) => finding.kind === 'uncertain'), true);
});

test('adr check without --record sends no crossmatrix write', async () => {
  const dir = adrDir();
  writeAdr(dir, '0001-tools.md', madr({ applies_to: "['tools/**']" }));
  const writes: any[] = [];
  const { classify } = choiceClassifier('conforms');
  await adrCheck({ dir, changedFiles: ['tools/tools.ts'], classify, deps: fakeDeps(writes) });
  assert.equal(writes.length, 0);
});

test('adr check --record writes a proposed conformance observation', async () => {
  const dir = adrDir();
  writeAdr(dir, '0001-tools.md', madr({ applies_to: "['tools/**']" }));
  const writes: any[] = [];
  const { classify } = choiceClassifier('conforms');
  await adrCheck({
    dir,
    changedFiles: ['tools/tools.ts'],
    record: true,
    hopPath: 'hop.json',
    modelId: 'm1',
    classify,
    deps: fakeDeps(writes),
  });
  assert.equal(writes.some((request) => request.op?.kind === 'observe'), true);
});

// --- seed ADRs --------------------------------------------------------------

test('Every ADR file in docs/adr loads as an ADR', () => {
  assert.equal(loadAdrs(SEED_DIR).length, readdirSync(SEED_DIR).filter((name) => /^\d{4}-.*\.md$/.test(name)).length);
});

test('Junior seed ADRs lint clean', () => {
  assert.equal(lintAdrs(loadAdrs(SEED_DIR)).filter((finding) => finding.severity === 'error').length, 0);
});

test('loadAdrs selects records with a configured filePattern', () => {
  const dir = adrDir();
  writeAdr(dir, 'ADR-001-title.md', madr({ id: 'ADR-001' }));
  assert.deepEqual(loadAdrs(dir, { filePattern: '^ADR-(?<number>\\d+[a-z]?)-(?<slug>.+)\\.md$' }).map((adr) => adr.id), ['ADR-001']);
});

// --- CLI --------------------------------------------------------------------

test('junior matrix adr new creates the next numbered file', () => {
  const dir = adrDir();
  const cli = spawnSync(NODE, [JUNIOR, 'matrix', 'adr', 'new', 'Cli decision', '--dir', dir], {
    encoding: 'utf8',
  });
  assert.equal(existsSync(join(dir, '0001-cli-decision.md')), true);
});

test('junior matrix adr lint exits non-zero when an accepted ADR has no rules', () => {
  const dir = adrDir();
  writeAdr(dir, '0001-bad.md', madr({ rules: ' []' }));
  const cli = spawnSync(NODE, [JUNIOR, 'matrix', 'adr', 'lint', '--dir', dir], { encoding: 'utf8' });
  assert.notEqual(cli.status, 0);
});

// --- ADR 0019 rule schema ---------------------------------------------------

test('parseAdr reads rule examples from Junior front matter', () => {
  const markdown = madr({
    rules:
      '\n  - id: R1\n    text: Store state exactly once.\n' +
      '    examples:\n      conforms: One state store.\n      contradicts: Two state stores.',
  });
  assert.deepEqual(parseAdr(markdown).rules[0]!.examples, {
    conforms: 'One state store.',
    contradicts: 'Two state stores.',
  });
});

test('parseAdr reads compiled checks and the complete flag from Junior front matter', () => {
  const markdown = madr({
    rules:
      '\n  - id: R1\n    text: Store state exactly once.\n' +
      '    checks:\n      - kind: forbid_import\n        module: legacy-store\n        paths: [src/**]\n' +
      '    complete: true',
  });
  const rule = parseAdr(markdown).rules[0]!;
  assert.deepEqual([rule.checks, rule.complete], [
    [{kind: 'forbid_import', module: 'legacy-store', paths: ['src/**']}],
    true,
  ]);
});

test('parseAdr drops an invalid examples shape from the rule', () => {
  const markdown = madr({
    rules: '\n  - id: R1\n    text: Store state exactly once.\n    examples:\n      conforms: true',
  });
  assert.equal(parseAdr(markdown).rules[0]!.examples, undefined);
});

test('lintAdrs reports an invalid rule examples shape as an error', () => {
  const markdown = madr({
    rules: '\n  - id: R1\n    text: Store state exactly once.\n    examples: not-a-mapping',
  });
  assert.equal(lintAdrs([parseAdr(markdown)]).some((finding) => finding.severity === 'error'), true);
});

test('parseAdr drops an invalid checks shape from the rule', () => {
  const markdown = madr({
    rules: '\n  - id: R1\n    text: Store state exactly once.\n    checks: not-a-list',
  });
  assert.equal(parseAdr(markdown).rules[0]!.checks, undefined);
});

test('lintAdrs reports an invalid rule checks shape as an error', () => {
  const markdown = madr({
    rules: '\n  - id: R1\n    text: Store state exactly once.\n    checks:\n      - kind: unknown_check',
  });
  assert.equal(lintAdrs([parseAdr(markdown)]).some((finding) => finding.severity === 'error'), true);
});

test('lintAdrs warns ADR_RULE_NO_EXAMPLES for an accepted rule without examples', () => {
  const adr = parseAdr(madr());
  assert.equal(
    lintAdrs([adr]).some((finding) => finding.code === 'ADR_RULE_NO_EXAMPLES' && finding.severity === 'warning'),
    true,
  );
});

test('lintAdrs does not warn ADR_RULE_NO_EXAMPLES for a rule with examples', () => {
  const markdown = madr({
    rules:
      '\n  - id: R1\n    text: Store state exactly once.\n' +
      '    examples:\n      conforms: One state store.\n      contradicts: Two state stores.',
  });
  assert.equal(lintAdrs([parseAdr(markdown)]).some((finding) => finding.code === 'ADR_RULE_NO_EXAMPLES'), false);
});
