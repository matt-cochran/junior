// Behavioral tests for ADR 0019 compiled checks (contract-0.24.md §1).
// Every test asserts one observable outcome of runCompiledChecks; no model and
// no filesystem access are involved.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCompiledChecks, type CompiledOutcome } from './adr-compiled.ts';
import type { AdrRule, CompiledCheck } from './adr.ts';
import type { GateSubject } from './adr-gate.ts';

function subjectFor(sources: Record<string, string>): GateSubject {
  return {target: 'change', files: Object.keys(sources)};
}

function readFrom(sources: Record<string, string>): (path: string) => string | null {
  return (path) => sources[path] ?? null;
}

function ruleWith(checks: CompiledCheck[], complete = false): AdrRule {
  return {id: 'R1', text: 'A rule', checks, complete};
}

function run(checks: CompiledCheck[], sources: Record<string, string>, complete = false): CompiledOutcome {
  return runCompiledChecks(ruleWith(checks, complete), subjectFor(sources), readFrom(sources));
}

function violationOf(outcome: CompiledOutcome): {verdict: string; file: string; startLine: number; endLine: number} {
  if (outcome === null || outcome.verdict !== 'contradicts') throw new Error('expected a contradiction');
  return outcome;
}

test('a forbidden ES import is reported at its line', () => {
  const outcome = run([{kind: 'forbid_import', module: 'lodash'}], {'src/a.ts': "const x = 1;\nimport { y } from 'lodash';\n"});
  const violation = violationOf(outcome);
  assert.deepEqual([violation.file, violation.startLine], ['src/a.ts', 2]);
});

test('a forbidden ES export-from module is reported at its line', () => {
  const outcome = run([{kind: 'forbid_import', module: 'lodash'}], {'src/a.ts': "export { y } from 'lodash';\n"});
  assert.equal(violationOf(outcome).startLine, 1);
});

test('a forbidden require call is reported at its line', () => {
  const outcome = run([{kind: 'forbid_import', module: 'lodash'}], {'src/a.js': "const x = 1;\nconst y = require('lodash');\n"});
  assert.equal(violationOf(outcome).startLine, 2);
});

test('a forbidden dynamic import is reported at its line', () => {
  const outcome = run([{kind: 'forbid_import', module: 'lodash'}], {'src/a.ts': "const x = 1;\nconst y = await import('lodash');\n"});
  assert.equal(violationOf(outcome).startLine, 2);
});

test('a forbidden C# using is reported at its line', () => {
  const outcome = run([{kind: 'forbid_import', module: 'System.Net.Http'}], {'src/a.cs': "using System;\nusing System.Net.Http;\n"});
  assert.equal(violationOf(outcome).startLine, 2);
});

test('a forbidden Python import is reported at its line', () => {
  const outcome = run([{kind: 'forbid_import', module: 'requests'}], {'src/a.py': "import os\nimport requests\n"});
  assert.equal(violationOf(outcome).startLine, 2);
});

test('a forbidden Python from-import is reported at its line', () => {
  const outcome = run([{kind: 'forbid_import', module: 'requests'}], {'src/a.py': "from requests import get\n"});
  assert.equal(violationOf(outcome).startLine, 1);
});

test('a module ending in a slash-star matches imports by prefix', () => {
  const outcome = run([{kind: 'forbid_import', module: '@scope/*'}], {'src/a.ts': "import { y } from '@scope/package/sub';\n"});
  assert.equal(violationOf(outcome).file, 'src/a.ts');
});

test('a required import missing from an applicable file is reported at line one', () => {
  const outcome = run([{kind: 'require_import', module: 'lodash'}], {'src/a.ts': "import { x } from 'other';\n"});
  assert.deepEqual([violationOf(outcome).file, violationOf(outcome).startLine], ['src/a.ts', 1]);
});

test('complete checks that all pass conform', () => {
  const outcome = run([{kind: 'require_import', module: 'lodash'}], {'src/a.ts': "import { x } from 'lodash';\n"}, true);
  assert.equal(outcome?.verdict, 'conforms');
});

test('an incomplete rule whose checks all pass is left undecided', () => {
  const outcome = run([{kind: 'require_import', module: 'lodash'}], {'src/a.ts': "import { x } from 'lodash';\n"});
  assert.equal(outcome, null);
});

test('forbid_pattern honours its flags', () => {
  const outcome = run([{kind: 'forbid_pattern', pattern: 'SECRET', flags: 'i'}], {'src/a.ts': 'const hidden = "secret";\n'});
  assert.equal(violationOf(outcome).startLine, 1);
});

test('forbid_pattern ignores the global flag so the first match line is reported', () => {
  const outcome = run([{kind: 'forbid_pattern', pattern: 'needle', flags: 'g'}], {'src/a.ts': 'const a = "needle";\nconst b = "needle";\n'});
  assert.equal(violationOf(outcome).startLine, 1);
});

test('require_pattern missing from an applicable file is reported at line one', () => {
  const outcome = run([{kind: 'require_pattern', pattern: '^export '}], {'src/a.ts': 'const x = 1;\n'});
  assert.equal(violationOf(outcome).startLine, 1);
});

test('an invalid regex skips the check and leaves the outcome undecided', () => {
  const outcome = run([{kind: 'forbid_pattern', pattern: '('}], {'src/a.ts': 'const x = 1;\n'});
  assert.equal(outcome, null);
});

test('name_pattern tests the file basename', () => {
  const outcome = run([{kind: 'name_pattern', target: 'file', pattern: '^[A-Z][A-Za-z]*\\.ts$'}], {'src/component.ts': 'export const x = 1;\n'});
  assert.equal(violationOf(outcome).startLine, 1);
});

test('name_pattern accepts a conforming file basename', () => {
  const outcome = run([{kind: 'name_pattern', target: 'file', pattern: '^[A-Z][A-Za-z]*\\.ts$'}], {'src/Component.ts': 'export const x = 1;\n'}, true);
  assert.equal(outcome?.verdict, 'conforms');
});

test('name_pattern tests declared function names', () => {
  const outcome = run([{kind: 'name_pattern', target: 'function', pattern: '^[a-z][A-Za-z0-9]*$'}], {'src/a.ts': 'function goodName() {}\nfunction Bad_Name() {}\n'});
  assert.equal(violationOf(outcome).startLine, 2);
});

test('name_pattern tests declared class names', () => {
  const outcome = run([{kind: 'name_pattern', target: 'class', pattern: '^[A-Z][A-Za-z0-9]*$'}], {'src/a.ts': 'class good_class {}\n'});
  assert.equal(violationOf(outcome).startLine, 1);
});

test('paths globs limit a check to the files they cover', () => {
  const outcome = run([{kind: 'forbid_import', module: 'lodash', paths: ['src/**']}], {'test/a.ts': "import { y } from 'lodash';\n"});
  assert.equal(outcome, null);
});

test('a check whose paths glob matches reports the violation', () => {
  const outcome = run([{kind: 'forbid_import', module: 'lodash', paths: ['src/**']}], {'src/a.ts': "import { y } from 'lodash';\n"});
  assert.equal(violationOf(outcome).file, 'src/a.ts');
});

test('a subject without files is undecided', () => {
  const outcome = runCompiledChecks(ruleWith([{kind: 'forbid_import', module: 'lodash'}]), {target: 'change'}, () => "import 'lodash';");
  assert.equal(outcome, null);
});

test('the first violation follows check order', () => {
  const outcome = run([
    {kind: 'forbid_import', module: 'first'},
    {kind: 'forbid_import', module: 'second'},
  ], {'src/a.ts': "import 'second';\nimport 'first';\n"});
  assert.equal(violationOf(outcome).startLine, 2);
});

test('the first violation follows file order when several files violate', () => {
  const outcome = run([{kind: 'forbid_import', module: 'lodash'}], {
    'src/a.ts': "import 'lodash';\n",
    'src/b.ts': "import 'lodash';\n",
  });
  assert.equal(violationOf(outcome).file, 'src/a.ts');
});

test('complete checks with no applicable file are undecided', () => {
  const outcome = run([{kind: 'forbid_import', module: 'lodash', paths: ['src/**']}], {'test/a.ts': "import 'other';\n"}, true);
  assert.equal(outcome, null);
});

test('a rule without compiled checks is undecided', () => {
  const outcome = run([], {'src/a.ts': "import 'lodash';\n"}, true);
  assert.equal(outcome, null);
});
