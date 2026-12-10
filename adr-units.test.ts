// Behavioral tests for the ADR subject granularity ladder (#308):
// change set -> file -> changed symbol -> hunk (-> line fragment). Offline and
// deterministic; `fits` is a plain character budget so each test states the
// budget it decomposes against. Each test asserts one observable outcome.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countLevels, decomposeSubject, locateSymbols, type JudgeUnit } from './adr-units.ts';
import type { GateSubject } from './adr-gate.ts';

const fitsUnder = (limit: number) => (text: string) => text.length <= limit;
/** A budget the whole file diff never fits (as for a large real file), with `limit` for every smaller unit. */
const notWholeFile = (limit: number) => (text: string) => text.length <= limit && !text.startsWith('diff --git');

/** A C# file with `count` methods of `bodyLines` lines each. */
function csharpSource(count: number, bodyLines: number, marker?: {method: number; text: string}): string {
  const lines = ['using System;', '', 'namespace Demo', '{', '    public class Handler', '    {'];
  for (let method = 0; method < count; method += 1) {
    lines.push(`    public async Task Method${method}(int value)`, '    {');
    for (let line = 0; line < bodyLines; line += 1) {
      lines.push(marker && marker.method === method && line === Math.floor(bodyLines / 2) ? `        ${marker.text}` : `        var x${line} = value + ${line};`);
    }
    lines.push('    }', '');
  }
  lines.push('    }', '}');
  return lines.join('\n');
}

/** A unified diff from `before` to `after` with one hunk per changed line (3 lines of context). */
function diffOf(path: string, before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');
  const out = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`];
  for (let index = 0; index < b.length; index += 1) {
    if (a[index] === b[index]) continue;
    const from = Math.max(0, index - 3);
    const to = Math.min(b.length - 1, index + 3);
    out.push(`@@ -${from + 1},${to - from + 1} +${from + 1},${to - from + 1} @@`);
    for (let at = from; at <= to; at += 1) {
      if (at === index) out.push(`-${a[at]}`, `+${b[at]}`);
      else out.push(` ${b[at]}`);
    }
  }
  return out.join('\n');
}

function subjectFor(path: string, before: string, after: string): GateSubject {
  return {target: path, files: [path], kind: 'diff', text: diffOf(path, before, after)};
}

test('a subject that fits is one file unit with its original text', () => {
  const subject: GateSubject = {target: 'src/a.cs', files: ['src/a.cs'], kind: 'diff', text: '@@ -1 +1 @@\n-a\n+b'};
  assert.deepEqual(decomposeSubject(subject, {fits: fitsUnder(10_000)}).map((unit) => [unit.level, unit.text]), [['file', subject.text]]);
});

test('a whole-change subject that fits is one change unit', () => {
  const subject: GateSubject = {target: 'change', files: ['a.ts', 'b.ts'], kind: 'diff', text: 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b'};
  assert.equal(decomposeSubject(subject, {fits: fitsUnder(10_000)})[0]?.level, 'change');
});

test('a file too large to judge whole is judged per changed method, with the whole method body', () => {
  const before = csharpSource(40, 20);
  const after = csharpSource(40, 20, {method: 7, text: '_ = Task.Run(() => Work());'});
  const units = decomposeSubject(subjectFor('src/Handler.cs', before, after), {fits: notWholeFile(3_000), readSource: () => after});
  assert.deepEqual(units.map((unit) => [unit.level, unit.symbol, unit.text.split('\n').filter((line) => line.startsWith('+')).length]), [['symbol', 'Method7', 1]]);
});

test('a symbol unit marks the changed line in scope and keeps the rest as context', () => {
  const before = csharpSource(40, 20);
  const after = csharpSource(40, 20, {method: 7, text: '_ = Task.Run(() => Work());'});
  const [unit] = decomposeSubject(subjectFor('src/Handler.cs', before, after), {fits: notWholeFile(3_000), readSource: () => after});
  assert.ok(unit!.text.includes('+        _ = Task.Run(() => Work());') && unit!.text.includes('-        var x10 = value + 10;'));
});

test('a symbol unit cites the method lines in the current file', () => {
  const before = csharpSource(40, 20);
  const after = csharpSource(40, 20, {method: 7, text: '_ = Task.Run(() => Work());'});
  const [unit] = decomposeSubject(subjectFor('src/Handler.cs', before, after), {fits: notWholeFile(3_000), readSource: () => after});
  const lines = after.split('\n');
  assert.deepEqual([lines[unit!.startLine! - 1]!.trim(), lines[unit!.endLine! - 1]!.trim()], ['public async Task Method7(int value)', '}']);
});

test('the outermost symbol that fits is chosen (a small namespace is judged whole)', () => {
  const before = csharpSource(3, 4);
  const after = csharpSource(3, 4, {method: 1, text: 'Changed();'});
  const units = decomposeSubject(subjectFor('src/Handler.cs', before, after), {fits: (text) => text.length <= 900 && !text.startsWith('diff --git'), readSource: () => after});
  assert.deepEqual(units.map((unit) => unit.symbol), ['Demo']);
});

test('a method too large on its own drops to hunk units inside it', () => {
  const before = csharpSource(2, 400);
  const after = csharpSource(2, 400, {method: 1, text: 'Changed();'});
  const units = decomposeSubject(subjectFor('src/Handler.cs', before, after), {fits: notWholeFile(2_000), readSource: () => after});
  assert.deepEqual(units.map((unit) => [unit.level, unit.symbol]), [['hunk', 'Method1']]);
});

test('without the current source a large diff is judged per hunk', () => {
  const before = csharpSource(40, 20);
  const after = csharpSource(40, 20, {method: 3, text: 'A();'}).replace('var x5 = value + 5;\n        var x6', 'var x5 = value + 5;\n        var x6');
  const units = decomposeSubject(subjectFor('src/Handler.cs', before, after), {fits: notWholeFile(1_000), readSource: () => null});
  assert.deepEqual(countLevels(units).hunk, 1);
});

test('a single line longer than the budget is split into fragments, never dropped', () => {
  const line = `const data = '${'x'.repeat(5_000)}';`;
  const subject: GateSubject = {target: 'dist/app.min.js', files: ['dist/app.min.js'], kind: 'diff', text: `diff --git a/dist/app.min.js b/dist/app.min.js\n@@ -1 +1 @@\n-old\n+${line}`};
  const units = decomposeSubject(subject, {fits: fitsUnder(1_200), readSource: () => null});
  assert.equal(units.filter((unit) => unit.level === 'fragment').map((unit) => unit.text.split('\n').at(-1)).join('').length >= line.length, true);
});

test('a Python file is decomposed by def blocks', () => {
  const body = (name: string, marker = 'pass') => [`def ${name}():`, ...Array.from({length: 30}, (_, i) => `    v${i} = ${i}`), `    ${marker}`, ''];
  const before = [...body('a'), ...body('b'), ...body('c')].join('\n');
  const after = [...body('a'), ...body('b', 'return 1'), ...body('c')].join('\n');
  const units = decomposeSubject(subjectFor('svc/app.py', before, after), {fits: notWholeFile(900), readSource: () => after});
  assert.deepEqual(units.map((unit) => unit.symbol), ['b']);
});

test('a design document too large for one request is judged per heading section', () => {
  const section = (title: string) => [`## ${title}`, ...Array.from({length: 40}, (_, i) => `Line ${i} of ${title}.`)].join('\n');
  const text = ['# Design', section('Storage'), section('Queues'), section('UI')].join('\n');
  const units = decomposeSubject({target: 'design.md', text}, {fits: fitsUnder(1_200)});
  assert.deepEqual(units.map((unit) => unit.symbol ?? unit.level), ['hunk', 'Storage', 'Queues', 'UI']);
});

test('the brace locator ignores braces inside strings and comments', () => {
  const source = ['class A {', '  m() {', '    const s = "{ not a block";', '    // } nor this', '  }', '}'].join('\n');
  assert.deepEqual(locateSymbols('a.ts', source).map((symbol) => [symbol.name, symbol.start, symbol.end, symbol.children.map((child) => child.name)]), [['A', 1, 6, ['m']]]);
});

test('control-flow blocks are not symbols', () => {
  const source = ['function run() {', '  if (x) {', '    y();', '  }', '}'].join('\n');
  assert.deepEqual(locateSymbols('a.ts', source)[0]?.children, []);
});

test('a long Markdown heading label is cut at a word boundary with an ellipsis', () => {
  const words = Array.from({ length: 20 }, (_, index) => `word${index}`);
  assert.equal(locateSymbols('design.md', `# ${words.join(' ')}`)[0]?.name, `${words.slice(0, 12).join(' ')}…`);
});

test('the C# locator recognises a class, a brace property and an expression-bodied method', () => {
  const source = [
    'namespace Demo',
    '{',
    '    public class Handler',
    '    {',
    '        [Required]',
    '        public string Name { get; set; }',
    '',
    '        public int Count => _items.Count;',
    '',
    '        public void Save(int value) => _items.Add(value);',
    '    }',
    '}',
  ].join('\n');
  assert.deepEqual(
    locateSymbols('src/Handler.cs', source).map((symbol) => [symbol.name, symbol.children.map((child) => child.name)]),
    [['Demo', ['Handler']]],
  );
});

// --- property: no unit exceeds the budget, and every changed line is covered ---

/** Deterministic pseudo-random numbers (mulberry32). */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomSource(random: () => number): string {
  const lines: string[] = ['namespace N {'];
  const classes = 1 + Math.floor(random() * 4);
  for (let c = 0; c < classes; c += 1) {
    lines.push(`  public class C${c} {`);
    const methods = 1 + Math.floor(random() * 25);
    for (let m = 0; m < methods; m += 1) {
      lines.push(`    public void M${c}_${m}(int a) {`);
      const body = Math.floor(random() * 120);
      for (let l = 0; l < body; l += 1) {
        const width = random() < 0.02 ? 3_000 : 10 + Math.floor(random() * 80);
        lines.push(`      var v${l} = "${'y'.repeat(width)}";`);
        if (random() < 0.05) lines.push('      if (a > 0) {', '        a--;', '      }');
      }
      lines.push('    }');
    }
    lines.push('  }');
  }
  lines.push('}');
  return lines.join('\n');
}

function mutate(source: string, random: () => number): string {
  return source.split('\n').map((line) => (random() < 0.03 && line.includes('var') ? line.replace('var', 'int') : line)).join('\n');
}

test('property: for random large inputs no unit exceeds the budget and every changed line lands in a unit', () => {
  const failures: string[] = [];
  for (let seed = 1; seed <= 40; seed += 1) {
    const random = rng(seed);
    const before = randomSource(random);
    const after = mutate(before, random);
    if (before === after) continue;
    const budget = 600 + Math.floor(random() * 6_000);
    const subject = subjectFor('src/Random.cs', before, after);
    let units: JudgeUnit[];
    try {
      units = decomposeSubject(subject, {fits: fitsUnder(budget), readSource: random() < 0.2 ? () => null : () => after});
    } catch (error) {
      failures.push(`seed ${seed}: ${String(error)}`);
      continue;
    }
    if (units.some((unit) => unit.text.length > budget)) failures.push(`seed ${seed}: a unit exceeds ${budget}`);
    const joined = units.map((unit) => unit.text).join('\n');
    const changed = after.split('\n').filter((line, index) => line !== before.split('\n')[index]);
    for (const line of changed) {
      // A fragmented line is covered when its pieces are; check the line's head.
      if (!joined.includes(line.slice(0, Math.min(line.length, 40)))) failures.push(`seed ${seed}: changed line not covered: ${line.slice(0, 40)}`);
    }
  }
  assert.deepEqual(failures, []);
});

test('whole-change decomposition keeps a direct relationship alongside each relevant diff unit', () => {
  const first = diffOf('src/a.ts', 'const a = 0;', 'const a = 1;');
  const second = diffOf('src/b.ts', 'const b = 0;', 'const b = 1;');
  const edge = 'src/a.ts imports src/b.ts (cross-tool: a -> b)';
  const subject: GateSubject = {
    target: 'change', kind: 'diff', files: ['src/a.ts', 'src/b.ts'],
    text: [first, second, '', 'Relationships', edge].join('\n'),
  };
  const units = decomposeSubject(subject, {fits: fitsUnder(185)});
  assert.deepEqual(units.filter((unit) => unit.kind === 'diff').map((unit) => [unit.file, unit.text.includes(edge)]),
    [['src/a.ts', true], ['src/b.ts', true]]);
  assert.ok(units.every((unit) => unit.text.length <= 185));
});

test('#325: design chunks retain heading roles, relevant proposal excerpts, and inherited test commitments', () => {
  const padding = Array.from({length: 25}, (_, index) => `Acceptance checklist row ${index} with example data.`).join('\n');
  const text = [
    '# Quote design',
    '## §2 Current state and why it fails',
    'The frontend decides amount visibility by account type.',
    '## 3. Proposal',
    'Adopt the replacement API.',
    '',
    'The replacement API decides amount visibility on the server by account type.',
    '## 10. Test plan',
    'Every acceptance test carries a JTBD story and an EARS requirement.',
    '### Quote controls',
    padding,
    '## 11. Legacy notes',
    '<!-- adr:descriptive -->',
    'Legacy portal behavior for reference.',
  ].join('\n');
  const units = decomposeSubject({target: 'design.md', text}, {design: true, fits: fitsUnder(600)});
  const current = units.find((unit) => unit.symbol === '§2 Current state and why it fails');
  assert.match(current?.text ?? '', /Role: descriptive/);
  assert.match(current?.text ?? '', /Proposal excerpt .*replacement API decides amount visibility/);
  const cases = units.filter((unit) => unit.symbol === 'Quote controls');
  assert.ok(cases.length > 1);
  for (const unit of cases) {
    assert.match(unit.text, /Quote design › 10\. Test plan › Quote controls/);
    assert.match(unit.text, /Role: test plan/);
    assert.match(unit.text, /Enclosing section opening: Every acceptance test carries a JTBD story and an EARS requirement/);
    const excerpt = unit.text.split('Section excerpt:\n')[1];
    assert.equal(excerpt, text.split('\n').slice(unit.startLine! - 1, unit.endLine!).join('\n'));
  }
  assert.match(units.find((unit) => unit.symbol === '11. Legacy notes')?.text ?? '', /Role: descriptive/);
  assert.ok(units.every((unit) => unit.text.length <= 600));
});
