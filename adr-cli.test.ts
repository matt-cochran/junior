// Behavioral tests for the `junior adr` command surface (issues #220, #221, #223).
//
// Every scenario is offline: a temporary project supplies configuration and
// ADRs, git and ticket adapters are fakes, and the classifier answers with a
// fixed verdict. Each test drives one public outcome and asserts exactly one
// observable fact.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { readAdrConfig } from './adr-config.ts';
import { readLedger } from './adr-ledger.ts';
import type { GateClassifier } from './worker.ts';
import type { Ticket, TicketAdapter, TicketQuery } from './tickets.ts';
import { defaultBase, runAdrCli } from './adr-cli.ts';
import { compactDocument } from './adr-cli-check.ts';

const ADR = [
  '---',
  'id: ADR-0001',
  'title: Keep the source tree honest',
  'status: accepted',
  'date: 2026-01-01',
  'supersedes: []',
  "applies_to: ['src/**']",
  'rules:',
  '  - id: R1',
  '    text: Source changes stay within the approved tree.',
  '---',
  '',
  '## Context',
  '',
  'Context.',
  '',
  '## Decision',
  '',
  'Decision.',
  '',
  '## Consequences',
  '',
  'Consequences.',
  '',
].join('\n');

function project(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'junior-adr-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function seed(t: { after(fn: () => void): void }): string {
  const root = project(t);
  mkdirSync(join(root, 'docs', 'adr'), {recursive: true});
  writeFileSync(join(root, 'docs', 'adr', '0001-src.md'), ADR);
  writeFileSync(
    join(root, 'delivery.config.json'),
    JSON.stringify({adr: {dir: 'docs/adr', format: 'junior', gate: 'enforce'}}, null, 2) + '\n',
  );
  return root;
}

function contradicting(): GateClassifier {
  return async ({questions}) => ({
    answers: Object.fromEntries(
      Object.keys(questions).map((id) => [id, {type: 'choice', choice: 'contradicts', confidence: 0.95}]),
    ),
  });
}

function capture(): {stdout: (s: string) => void; text: () => string} {
  let text = '';
  return {
    stdout: (s) => {
      text += s;
    },
    text: () => text,
  };
}

function fakeGit(files: string[] = ['src/changed.ts']) {
  return (args: string[]) => {
    if (args[0] === 'diff') return {status: 0, stdout: files.join('\n') + (files.length ? '\n' : '')};
    if (args[0] === 'status') return {status: 0, stdout: ''};
    if (args[0] === 'config') return {status: 0, stdout: 'Test User\n'};
    return {status: 0, stdout: ''};
  };
}

async function designCheck(root: string): Promise<number> {
  const input = join(root, 'brief.md');
  writeFileSync(input, 'Change src/widget.ts to keep the tree honest.\n');
  return runAdrCli(['check', '--stage', 'design', '--input', input], {
    cwd: root,
    classify: contradicting(),
    git: fakeGit(),
  });
}

function latest(root: string): any {
  return JSON.parse(readFileSync(join(root, '.delivery', 'adr-check', 'latest.json'), 'utf8'));
}

test('an unknown adr subcommand names check-tickets in its usage', async () => {
  const root = project(test);
  const out = capture();
  await runAdrCli(['wat'], {cwd: root, stdout: out.stdout});
  assert.match(out.text(), /check-tickets/);
});

test('init without --yes leaves the project untouched', async () => {
  const root = project(test);
  await runAdrCli(['init'], {cwd: root, stdout: capture().stdout});
  assert.deepEqual(readdirSync(root), []);
});

test('init --yes records the proposed adr config', async () => {
  const root = project(test);
  await runAdrCli(['init', '--yes'], {cwd: root, stdout: capture().stdout});
  assert.equal(readAdrConfig(root)?.dir, 'docs/adr');
});

test('a contradicting design check exits 3', async () => {
  const root = seed(test);
  assert.equal(await designCheck(root), 3);
});

test('a design check stores a content-addressed finding id', async () => {
  const root = seed(test);
  await designCheck(root);
  assert.match(latest(root).findings[0].id, /^F-[a-f0-9]{24}$/);
});

test('an implementation check reads changed files from fake git', async () => {
  const root = seed(test);
  await runAdrCli(['check', '--stage', 'implementation'], {
    cwd: root,
    classify: contradicting(),
    git: fakeGit(['src/from-git.ts']),
  });
  assert.equal(latest(root).findings[0].target, 'src/from-git.ts');
});

test('an implementation check whose classifier call is refused exits 1 and names the provider error', async () => {
  const root = seed(test);
  const err = capture();
  const status = await runAdrCli(['check', '--stage', 'implementation'], {
    cwd: root,
    classify: async () => ({answers: {}, stopReason: 'error', errorMessage: 'System One API error (403): data region refused'}),
    git: fakeGit(['src/changed.ts']),
    stdout: capture().stdout,
    stderr: err.stdout,
  });
  assert.deepEqual([status, /data region refused/.test(err.text()), existsSync(join(root, '.delivery', 'adr-check', 'latest.json'))], [1, true, false]);
});

function gitProject(t: {after(fn: () => void): void}): {root: string; git: (args: string[]) => any} {
  const root = seed(t);
  const git = (args: string[]) => spawnSync('git', args, {cwd: root, encoding: 'utf8'});
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.test']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'commit.gpgsign', 'false']);
  return {root, git};
}

function recordingClassifier(choice: string): {classify: GateClassifier; questions: () => string} {
  const seen: string[] = [];
  return {
    questions: () => seen.join('\n'),
    classify: async ({questions}) => {
      seen.push(...Object.values(questions).map((question) => question.instructions));
      // #318: a relevance (yes/no) question gets "yes"; an option outside the scale is a malformed answer.
      return {answers: Object.fromEntries(Object.entries(questions).map(([id, question]) => {
        const options = Object.keys(question.criteria ?? {});
        if (options.includes('yes') && !options.includes(choice)) return [id, {type: 'choice', choice: 'yes', confidence: 0.95}];
        // A real uncertain judgement is a valid option given with low confidence.
        return [id, choice === 'uncertain' ? {type: 'choice', choice: 'conforms', confidence: 0.3} : {type: 'choice', choice, confidence: 0.95}];
      }))};
    },
  };
}

test('an implementation check diffs against the merge base so committed and uncommitted changes are both judged', async (t) => {
  const {root, git} = gitProject(t);
  mkdirSync(join(root, 'src'), {recursive: true});
  writeFileSync(join(root, 'src', 'app.ts'), 'export const base = true;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  const base = git(['rev-parse', 'HEAD']).stdout.trim();
  writeFileSync(join(root, 'src', 'app.ts'), 'export const committedMarker = true;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'committed change']);
  writeFileSync(join(root, 'src', 'app.ts'), 'export const committedMarker = true;\nexport const uncommittedMarker = true;\n');
  const recorder = recordingClassifier('conforms');
  await runAdrCli(['check', '--stage', 'implementation', '--base', base], {
    cwd: root,
    classify: recorder.classify,
    stdout: capture().stdout,
  });
  assert.match(recorder.questions(), /committedMarker[\s\S]*uncommittedMarker/);
});

test('an implementation check with --result diffs against HEAD in the recorded worktree', async (t) => {
  const {root} = gitProject(t);
  const worktree = project(t);
  const git = (args: string[]) => spawnSync('git', args, {cwd: worktree, encoding: 'utf8'});
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.test']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'commit.gpgsign', 'false']);
  mkdirSync(join(worktree, 'src'), {recursive: true});
  writeFileSync(join(worktree, 'src', 'app.ts'), 'export const base = true;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  writeFileSync(join(worktree, 'src', 'app.ts'), 'export const resultWorktreeMarker = true;\n');
  const result = join(root, 'result.json');
  writeFileSync(result, JSON.stringify({
    isolation: {mode: 'worktree', worktree},
    executionCwd: worktree,
    evidence: {runChangedFiles: [{path: 'src/app.ts'}]},
  }));
  const recorder = recordingClassifier('conforms');
  await runAdrCli(['check', '--stage', 'implementation', '--result', result], {
    cwd: root,
    classify: recorder.classify,
    stdout: capture().stdout,
  });
  assert.match(recorder.questions(), /resultWorktreeMarker/);
});

test('an implementation check with --whole-change sends one change subject to the classifier', async (t) => {
  const {root, git} = gitProject(t);
  mkdirSync(join(root, 'src'), {recursive: true});
  writeFileSync(join(root, 'src', 'app.ts'), 'export const base = true;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  const base = git(['rev-parse', 'HEAD']).stdout.trim();
  writeFileSync(join(root, 'src', 'app.ts'), 'export const wholeChangeMarker = true;\n');
  const recorder = recordingClassifier('conforms');
  await runAdrCli(['check', '--stage', 'implementation', '--base', base, '--whole-change'], {
    cwd: root,
    classify: recorder.classify,
    stdout: capture().stdout,
  });
  assert.match(recorder.questions(), /"target":"change"/);
});

test('an implementation check without --whole-change keeps one subject per changed file', async (t) => {
  const {root, git} = gitProject(t);
  mkdirSync(join(root, 'src'), {recursive: true});
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = true;\n');
  writeFileSync(join(root, 'src', 'b.ts'), 'export const b = true;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  const base = git(['rev-parse', 'HEAD']).stdout.trim();
  writeFileSync(join(root, 'src', 'a.ts'), 'export const changedA = true;\n');
  writeFileSync(join(root, 'src', 'b.ts'), 'export const changedB = true;\n');
  const recorder = recordingClassifier('conforms');
  await runAdrCli(['check', '--stage', 'implementation', '--base', base, '--no-relevance'], {
    cwd: root,
    classify: recorder.classify,
    stdout: capture().stdout,
  });
  assert.equal((recorder.questions().match(/"target":"src\//g) ?? []).length, 2);
});

function crossToolProject(t: {after(fn: () => void): void}): {root: string; git: (args: string[]) => any; base: string} {
  const {root, git} = gitProject(t);
  mkdirSync(join(root, 'docs', 'adr'), {recursive: true});
  writeFileSync(
    join(root, 'docs', 'adr', '0002-tools.md'),
    ADR.replace('id: ADR-0001', 'id: ADR-0002').replace("applies_to: ['src/**']", "applies_to: ['tools/**']"),
  );
  mkdirSync(join(root, 'tools', '_shared'), {recursive: true});
  writeFileSync(join(root, 'tools', '_shared', 'hook.ts'), 'export function useHook(): boolean {\n  return true;\n}\n');
  for (const app of ['app-a', 'app-b', 'app-c']) {
    mkdirSync(join(root, 'tools', app, 'src'), {recursive: true});
    writeFileSync(join(root, 'tools', app, 'src', 'index.ts'), `import {useHook} from '../../_shared/hook.ts';\n\nexport const value = useHook();\n`);
  }
  mkdirSync(join(root, 'tools', 'app-a'), {recursive: true});
  mkdirSync(join(root, 'tools', 'app-b'), {recursive: true});
  writeFileSync(join(root, 'tools', 'app-a', 'openapi.yaml'), 'components:\n  schemas:\n    User:\n      $ref: "../app-b/openapi.yaml#/components/schemas/User"\n');
  writeFileSync(join(root, 'tools', 'app-b', 'openapi.yaml'), 'components:\n  schemas:\n    User:\n      type: object\n');
  git(['add', '.']);
  git(['commit', '-qm', 'tools base']);
  const base = git(['rev-parse', 'HEAD']).stdout.trim();
  for (const app of ['app-a', 'app-b', 'app-c']) {
    writeFileSync(join(root, 'tools', app, 'src', 'index.ts'), `import {useHook} from '../../_shared/hook.ts';\n\nexport const changed${app.replace('-', '')} = useHook();\n`);
  }
  writeFileSync(join(root, 'tools', 'app-a', 'openapi.yaml'), 'components:\n  schemas:\n    User:\n      $ref: "../app-b/openapi.yaml#/components/schemas/User"\n      description: changed\n');
  return {root, git, base};
}

test('an implementation check with --whole-change shows a shared hook imported by three tools', async (t) => {
  const {root, base} = crossToolProject(t);
  const recorder = recordingClassifier('conforms');
  await runAdrCli(['check', '--stage', 'implementation', '--base', base, '--whole-change'], {
    cwd: root,
    classify: recorder.classify,
    stdout: capture().stdout,
  });
  assert.match(recorder.questions(), /tools\/_shared\/hook\.ts is imported by 3 tools: app-a, app-b, app-c/);
});

test('an implementation check with --whole-change shows a cross-spec $ref', async (t) => {
  const {root, base} = crossToolProject(t);
  const recorder = recordingClassifier('conforms');
  await runAdrCli(['check', '--stage', 'implementation', '--base', base, '--whole-change'], {
    cwd: root,
    classify: recorder.classify,
    stdout: capture().stdout,
  });
  assert.match(recorder.questions(), /tools\/app-a\/openapi\.yaml references tools\/app-b\/openapi\.yaml/);
});

test('a ticket draft check stores a ticket-stage finding', async () => {
  const root = seed(test);
  const draft = join(root, 'draft.md');
  writeFileSync(draft, 'Fix the widget\n\n## Acceptance\n\n- [ ] the widget stays fixed\n');
  await runAdrCli(['check', '--stage', 'ticket', '--draft', draft], {
    cwd: root,
    classify: contradicting(),
    git: fakeGit(),
  });
  assert.equal(latest(root).findings[0].target, 'ticket:draft');
});

test('decide --override --reason appends one ledger line', async () => {
  const root = seed(test);
  await designCheck(root);
  await runAdrCli(['decide', latest(root).findings[0].id, '--override', '--reason', 'accepted risk'], {
    cwd: root,
    classify: contradicting(),
    git: fakeGit(),
    stdout: capture().stdout,
  });
  assert.equal(readLedger(root).length, 1);
});

test('decide --override without --reason exits 1', async () => {
  const root = seed(test);
  await designCheck(root);
  const status = await runAdrCli(['decide', latest(root).findings[0].id, '--override'], {
    cwd: root,
    git: fakeGit(),
    stdout: capture().stdout,
  });
  assert.equal(status, 1);
});

test('decide with an unknown finding id exits 1', async () => {
  const root = seed(test);
  await designCheck(root);
  const status = await runAdrCli(['decide', 'F9', '--override', '--reason', 'accepted risk'], {
    cwd: root,
    git: fakeGit(),
    stdout: capture().stdout,
  });
  assert.equal(status, 1);
});

const TWO_RULE_ADR = ADR.replace(
  "    text: Source changes stay within the approved tree.\n",
  "    text: Source changes stay within the approved tree.\n  - id: R2\n    text: Source files keep their headers.\n",
);

async function implementationCheck(root: string, files: string[]): Promise<number> {
  return runAdrCli(['check', '--stage', 'implementation'], {
    cwd: root,
    classify: contradicting(),
    git: fakeGit(files),
    stdout: capture().stdout,
    stderr: capture().stdout,
  });
}

async function decide(root: string, args: string[]): Promise<{status: number; text: string}> {
  const out = capture();
  const status = await runAdrCli(['decide', ...args], {cwd: root, git: fakeGit(), stdout: out.stdout});
  return {status, text: out.text()};
}

test('#291: decide --adr --rule records one ledger line for every finding of the rule', async () => {
  const root = seed(test);
  await implementationCheck(root, ['src/a.ts', 'src/b.ts', 'src/c.ts']);
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  assert.deepEqual(
    readLedger(root).map((entry) => [entry.adrId, entry.ruleId, entry.target]),
    [['ADR-0001', 'R1', '*']],
  );
});

test('#291: decide --adr --rule reports how many findings it covers', async () => {
  const root = seed(test);
  await implementationCheck(root, ['src/a.ts', 'src/b.ts', 'src/c.ts']);
  const {text} = await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  assert.match(text, /ADR-0001\/R1: covers 3 findings/);
});

test('#312: a rule-level override clears every finding of the same check re-run', async () => {
  const root = seed(test);
  await implementationCheck(root, ['src/a.ts', 'src/b.ts']);
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  assert.equal(await implementationCheck(root, ['src/a.ts', 'src/b.ts']), 0);
});

test('#291: a rule-level decision leaves the other rules of the ADR blocked', async () => {
  const root = seed(test);
  writeFileSync(join(root, 'docs', 'adr', '0001-src.md'), TWO_RULE_ADR);
  await implementationCheck(root, ['src/a.ts']);
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  assert.equal(await implementationCheck(root, ['src/a.ts']), 3);
});

test('#291: decide --adr without --rule covers every rule of the ADR', async () => {
  const root = seed(test);
  writeFileSync(join(root, 'docs', 'adr', '0001-src.md'), TWO_RULE_ADR);
  await implementationCheck(root, ['src/a.ts']);
  await decide(root, ['--adr', 'ADR-0001', '--override', '--reason', 'accepted risk']);
  assert.equal(await implementationCheck(root, ['src/a.ts']), 0);
});

test('#291: a rule-level amendment records the --amendment ADR', async () => {
  const root = seed(test);
  await implementationCheck(root, ['src/a.ts']);
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--amend', '--amendment', 'ADR-0002']);
  assert.equal(readLedger(root)[0]?.amendmentAdr, 'ADR-0002');
});

test('#291: a rule-level amendment without --amendment exits 1', async () => {
  const root = seed(test);
  await implementationCheck(root, ['src/a.ts']);
  const {status} = await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--amend']);
  assert.equal(status, 1);
});

test('#291: a rule-level decision for an unknown rule exits 1 and records nothing', async () => {
  const root = seed(test);
  await implementationCheck(root, ['src/a.ts']);
  const {status} = await decide(root, ['--adr', 'ADR-0001', '--rule', 'R9', '--revise']);
  assert.deepEqual([status, readLedger(root).length], [1, 0]);
});

test('#291: a rule-level decision for an unknown ADR exits 1', async () => {
  const root = seed(test);
  await implementationCheck(root, ['src/a.ts']);
  const {status} = await decide(root, ['--adr', 'ADR-0999', '--revise']);
  assert.equal(status, 1);
});

test('#291: a rule-level decision that matches no finding needs --standing', async () => {
  const root = seed(test);
  const {status, text} = await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'r', '--stage', 'implementation']);
  assert.deepEqual([status, /no finding .* add --standing/.test(text)], [1, true]);
});

test('#291: a standing rule-level decision recorded before any finding clears a later uncertain finding', async () => {
  const root = seed(test);
  await decide(root, [
    '--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'r',
    '--standing', '--expires', 'until-adr-change', '--stage', 'implementation',
  ]);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  assert.equal(latest(root).findings[0]?.cleared, true);
});

test('#291: a standing until-adr-change rule-level decision lapses when the ADR changes', async () => {
  const root = seed(test);
  await implementationCheck(root, ['src/a.ts']);
  await decide(root, [
    '--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'r',
    '--standing', '--expires', 'until-adr-change',
  ]);
  writeFileSync(join(root, 'docs', 'adr', '0001-src.md'), ADR.replace('Decision.', 'Decision, revised.'));
  assert.equal(await implementationCheck(root, ['src/a.ts']), 3);
});

test('#291: a standing rule-level decision without --expires exits 1', async () => {
  const root = seed(test);
  await implementationCheck(root, ['src/a.ts']);
  const {status, text} = await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'r', '--standing']);
  assert.deepEqual([status, /needs expires/.test(text)], [1, true]);
});

test('#291: decide rejects a finding id together with --rule', async () => {
  const root = seed(test);
  await implementationCheck(root, ['src/a.ts']);
  const {status} = await decide(root, [latest(root).findings[0].id, '--rule', 'R1', '--revise']);
  assert.equal(status, 1);
});

test('#291: per-finding decide --amend --adr still names the amendment ADR', async () => {
  const root = seed(test);
  await implementationCheck(root, ['src/a.ts', 'src/b.ts']);
  await decide(root, [latest(root).findings[1].id, '--amend', '--adr', 'ADR-0002']);
  const [entry] = readLedger(root);
  assert.deepEqual([entry?.target, entry?.amendmentAdr], ['src/b.ts', 'ADR-0002']);
});

test('#291: decide --help shows the rule-level form', async () => {
  const root = seed(test);
  const out = capture();
  await runAdrCli(['decide', '--help'], {cwd: root, git: fakeGit(), stdout: out.stdout});
  assert.match(out.text(), /decide --adr <ADR-id> \[--rule <rule-id>\]/);
});

async function implementationCheckWith(root: string, files: string[], choice: string): Promise<number> {
  return runAdrCli(['check', '--stage', 'implementation'], {
    cwd: root,
    classify: recordingClassifier(choice).classify,
    git: fakeGit(files),
    stdout: capture().stdout,
    stderr: capture().stdout,
  });
}

async function designCheckWith(root: string, choice: string): Promise<number> {
  const input = join(root, 'brief.md');
  writeFileSync(input, 'Change src/widget.ts to keep the tree honest.\n');
  return runAdrCli(['check', '--stage', 'design', '--input', input], {
    cwd: root,
    classify: recordingClassifier(choice).classify,
    git: fakeGit(),
    stdout: capture().stdout,
    stderr: capture().stdout,
  });
}

test('#312: an implementation-stage uncertain override clears the same check re-run', async () => {
  const root = seed(test);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  assert.equal(latest(root).findings[0]?.cleared, true);
});

test('#312: an uncertain override does not clear a later design-stage finding', async () => {
  const root = seed(test);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  await designCheckWith(root, 'uncertain');
  assert.equal(latest(root).findings[0]?.cleared, false);
});

test('#312: an uncertain override does not clear a contradicts finding', async () => {
  const root = seed(test);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  // A fresh judgement: the cache would replay the first run's low-confidence answer.
  await runAdrCli(['check', '--stage', 'implementation', '--no-cache'], {
    cwd: root, classify: recordingClassifier('contradicts').classify, git: fakeGit(['src/a.ts']), stdout: capture().stdout, stderr: capture().stdout,
  });
  assert.equal(latest(root).findings[0]?.cleared, false);
});

test('#312: an uncertain override does not clear a finding from another subject', async () => {
  const root = seed(test);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  await implementationCheckWith(root, ['src/b.ts'], 'uncertain');
  assert.equal(latest(root).findings[0]?.cleared, false);
});

test('#312: a rule-level decision records the check subject and verdict', async () => {
  const root = seed(test);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  assert.deepEqual(
    [readLedger(root)[0]?.subject, readLedger(root)[0]?.verdict],
    [latest(root).findings[0]?.subject, 'uncertain'],
  );
});

test('#312: a per-finding decision records the check subject', async () => {
  const root = seed(test);
  await designCheck(root);
  await decide(root, [latest(root).findings[0].id, '--override', '--reason', 'accepted risk']);
  assert.equal(readLedger(root)[0]?.subject, latest(root).findings[0]?.subject);
});

test('#312: decide --revoke appends a revoke entry', async () => {
  const root = seed(test);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  const id = readLedger(root)[0]?.id as string;
  await decide(root, ['--revoke', id, '--by', 'Alice', '--reason', 'no longer needed']);
  assert.equal(readLedger(root).at(-1)?.decision, 'revoke');
});

test('#312: decide --revoke reports the revoked decision and its replacement', async () => {
  const root = seed(test);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  const id = readLedger(root)[0]?.id as string;
  const { text } = await decide(root, ['--revoke', id, '--by', 'Alice', '--reason', 'no longer needed']);
  assert.match(text, /revoked adrd-[0-9a-f]{12} \(ADR-0001\/R1 \*\) as adrd-[0-9a-f]{12}/);
});

test('#312: a revoked override no longer clears the same check re-run', async () => {
  const root = seed(test);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  const id = readLedger(root)[0]?.id as string;
  await decide(root, ['--revoke', id, '--by', 'Alice', '--reason', 'no longer needed']);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  assert.equal(latest(root).findings[0]?.cleared, false);
});

test('#312: decide --revoke refuses an unknown decision id', async () => {
  const root = seed(test);
  const { status } = await decide(root, ['--revoke', 'adrd-000000000000', '--by', 'Alice', '--reason', 'gone']);
  assert.equal(status, 1);
});

test('#312: decide --revoke refuses an already revoked decision', async () => {
  const root = seed(test);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  const id = readLedger(root)[0]?.id as string;
  await decide(root, ['--revoke', id, '--by', 'Alice', '--reason', 'no longer needed']);
  const { status } = await decide(root, ['--revoke', id, '--by', 'Alice', '--reason', 'again']);
  assert.equal(status, 1);
});

test('#312: decide --revoke without --by exits 1', async () => {
  const root = seed(test);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  const id = readLedger(root)[0]?.id as string;
  const { status } = await decide(root, ['--revoke', id, '--reason', 'no longer needed']);
  assert.equal(status, 1);
});

test('#312: decide --revoke without --reason exits 1', async () => {
  const root = seed(test);
  await implementationCheckWith(root, ['src/a.ts'], 'uncertain');
  await decide(root, ['--adr', 'ADR-0001', '--rule', 'R1', '--override', '--reason', 'accepted risk']);
  const id = readLedger(root)[0]?.id as string;
  const { status } = await decide(root, ['--revoke', id, '--by', 'Alice']);
  assert.equal(status, 1);
});

test('check-tickets without --post does not comment on the adapter', async () => {
  const root = seed(test);
  let comments = 0;
  const ticket: Ticket = {
    id: '42',
    url: 'https://example.test/issues/42',
    title: 'Fix the widget',
    body: 'Make the widget safe.',
    labels: [],
    acceptance: [],
    updatedAt: '2026-11-14T12:00:00Z',
  };
  const adapter: TicketAdapter = {
    async list(_query?: TicketQuery) {
      return [ticket];
    },
    async get() {
      return ticket;
    },
    async comment() {
      comments += 1;
      return {id: '1'};
    },
  };
  await runAdrCli(['check-tickets'], {
    cwd: root,
    adapter,
    classify: contradicting(),
    git: fakeGit(),
    stdout: capture().stdout,
  });
  assert.equal(comments, 0);
});

test('lint delegates to the existing adr lint command', async () => {
  const root = seed(test);
  const status = await runAdrCli(['lint'], {cwd: root, stdout: capture().stdout});
  assert.equal(status, 0);
});

const JUNIOR_WITHOUT_RULES = [
  '---',
  'id: ADR-001',
  'title: A Junior record',
  'status: accepted',
  'date: 2026-01-01',
  'supersedes: []',
  'applies_to: []',
  'rules: []',
  '---',
  '',
  '## Decision',
  '',
  'Keep it.',
  '',
].join('\n');

const FOREIGN_WITHOUT_DECISION = [
  '# 2. A foreign record',
  '',
  'Status: Accepted',
  '',
  '## Context',
  '',
  'Context.',
  '',
].join('\n');

function mixedPrefixProject(t: { after(fn: () => void): void }): string {
  const root = project(t);
  mkdirSync(join(root, 'docs', 'adr'), {recursive: true});
  writeFileSync(join(root, 'docs', 'adr', 'ADR-001-junior.md'), JUNIOR_WITHOUT_RULES);
  writeFileSync(join(root, 'docs', 'adr', 'ADR-002-foreign.md'), FOREIGN_WITHOUT_DECISION);
  return root;
}

test('lint reports both records in a mixed ADR-NNN folder without adr config', async (t) => {
  const root = mixedPrefixProject(test);
  const out = capture();
  await runAdrCli(['lint', '--json'], {cwd: root, stdout: out.stdout, stderr: () => {}});
  assert.deepEqual(
    [...new Set(JSON.parse(out.text()).findings.map((finding: {adrId: string}) => finding.adrId))].sort(),
    ['ADR-001', 'ADR-002'],
  );
});

test('init preview proposes enforce for a mixed folder without adr config', async (t) => {
  const root = mixedPrefixProject(test);
  const out = capture();
  await runAdrCli(['init'], {cwd: root, stdout: out.stdout});
  assert.match(out.text(), /"gate": "enforce"/);
});

test('init --yes with --record-decision writes the config file', async () => {
  const root = project(test);
  await runAdrCli(['init', '--yes', '--record-decision'], {cwd: root, stdout: capture().stdout});
  assert.equal(existsSync(join(root, 'delivery.config.json')), true);
});

const ADR_PREFIX_PATTERN = '^ADR-(?<number>\\d+[a-z]?)-(?<slug>.+)\\.md$';

function withFilePattern(t: { after(fn: () => void): void }): string {
  const root = project(t);
  mkdirSync(join(root, 'docs', 'adr'), {recursive: true});
  writeFileSync(join(root, 'docs', 'adr', 'ADR-001-src.md'), ADR.replace('id: ADR-0001', 'id: ADR-001'));
  writeFileSync(
    join(root, 'delivery.config.json'),
    JSON.stringify({adr: {dir: 'docs/adr', format: 'junior', gate: 'enforce', filePattern: ADR_PREFIX_PATTERN}}, null, 2) + '\n',
  );
  return root;
}

// --- scope: draft front matter for foreign ADRs (ADR 0018 R9) --------------

const FOREIGN = [
  '# 2. Use a queue',
  '',
  'Status: Accepted',
  '',
  '## Context',
  '',
  'Work arrives in bursts.',
  '',
  '## Decision',
  '',
  'We will put work on one durable queue.',
  '',
].join('\n');

function foreignProject(
  t: { after(fn: () => void): void },
  names: string[] = ['0002-queue.md'],
  tracked: string[] = ['src/app.ts'],
): string {
  const root = project(t);
  mkdirSync(join(root, 'docs', 'adr'), {recursive: true});
  for (const name of names) writeFileSync(join(root, 'docs', 'adr', name), FOREIGN.replace(/^# 2\./, `# ${name.slice(0, 4)}.`));
  writeFileSync(
    join(root, 'delivery.config.json'),
    JSON.stringify({adr: {dir: 'docs/adr', format: 'nygard', gate: 'enforce'}}, null, 2) + '\n',
  );
  for (const name of tracked) {
    mkdirSync(join(root, name, '..'), {recursive: true});
    writeFileSync(join(root, name), 'tracked\n');
  }
  const init = spawnSync('git', ['init', '-q'], {cwd: root, encoding: 'utf8'});
  if (init.status !== 0) throw new Error(init.stderr);
  const add = spawnSync('git', ['add', '.'], {cwd: root, encoding: 'utf8'});
  if (add.status !== 0) throw new Error(add.stderr);
  return root;
}

test('a design check loads ADR-named records through adr.filePattern', async () => {
  const root = withFilePattern(test);
  await designCheck(root);
  assert.equal(latest(root).findings[0].adrId, 'ADR-001');
});

test('a check exits 2 when Markdown files hold no parsed ADRs', async () => {
  const root = project(test);
  mkdirSync(join(root, 'docs', 'adr'), {recursive: true});
  writeFileSync(join(root, 'docs', 'adr', 'notes.md'), 'Project notes.\n');
  writeFileSync(
    join(root, 'delivery.config.json'),
    JSON.stringify({adr: {dir: 'docs/adr', format: 'junior', gate: 'enforce'}}, null, 2) + '\n',
  );
  assert.equal(await designCheck(root), 2);
});

test('a check --json includes the discovery for an unparsed ADR folder', async () => {
  const root = project(test);
  const out = capture();
  mkdirSync(join(root, 'docs', 'adr'), {recursive: true});
  writeFileSync(join(root, 'docs', 'adr', 'notes.md'), 'Project notes.\n');
  writeFileSync(
    join(root, 'delivery.config.json'),
    JSON.stringify({adr: {dir: 'docs/adr', format: 'junior', gate: 'enforce'}}, null, 2) + '\n',
  );
  const input = join(root, 'brief.md');
  writeFileSync(input, 'Change src/widget.ts.\n');
  await runAdrCli(['check', '--stage', 'design', '--input', input, '--json'], {
    cwd: root,
    classify: contradicting(),
    git: fakeGit(),
    stdout: out.stdout,
  });
  assert.equal(JSON.parse(out.text()).discovery.parsed, 0);
});

test('lint includes the discovery when Markdown files hold no ADRs', async () => {
  const root = project(test);
  const out = capture();
  mkdirSync(join(root, 'docs', 'adr'), {recursive: true});
  writeFileSync(join(root, 'docs', 'adr', 'notes.md'), 'Project notes.\n');
  writeFileSync(
    join(root, 'delivery.config.json'),
    JSON.stringify({adr: {dir: 'docs/adr', format: 'junior', gate: 'enforce'}}, null, 2) + '\n',
  );
  await runAdrCli(['lint'], {cwd: root, stdout: out.stdout, stderr: () => {}});
  assert.equal(JSON.parse(out.text()).discovery.markdownFiles, 1);
});

const NYGARD_ADR = [
  '# 1. Use a queue',
  '',
  'Status: Accepted',
  '',
  '## Context',
  '',
  'Work arrives in bursts.',
  '',
  '## Decision',
  '',
  'We will put work on one durable queue.',
  '',
  '## Consequences',
  '',
  'Work waits instead of failing.',
  '',
].join('\n');

function nygardLintProject(
  t: { after(fn: () => void): void },
  records: Array<{name: string; content: string}>,
): string {
  const root = project(t);
  mkdirSync(join(root, 'docs', 'adr'), {recursive: true});
  for (const record of records) writeFileSync(join(root, 'docs', 'adr', record.name), record.content);
  writeFileSync(
    join(root, 'delivery.config.json'),
    JSON.stringify(
      {adr: {dir: 'docs/adr', format: 'nygard', gate: 'enforce', filePattern: ADR_PREFIX_PATTERN}},
      null,
      2,
    ) + '\n',
  );
  return root;
}

test('lint exits 0 for a well-formed Nygard ADR- collection', async () => {
  const root = nygardLintProject(test, [{name: 'ADR-001-queue.md', content: NYGARD_ADR}]);
  const status = await runAdrCli(['lint'], {cwd: root, stdout: capture().stdout, stderr: () => {}});
  assert.equal(status, 0);
});

test('lint --json reports no error findings for a well-formed Nygard ADR- collection', async () => {
  const root = nygardLintProject(test, [{name: 'ADR-001-queue.md', content: NYGARD_ADR}]);
  const out = capture();
  await runAdrCli(['lint', '--json'], {cwd: root, stdout: out.stdout, stderr: () => {}});
  assert.equal(JSON.parse(out.text()).findings.filter((finding: {severity: string}) => finding.severity === 'error').length, 0);
});

test('lint reports a duplicate id across foreign records', async () => {
  const root = nygardLintProject(test, [
    {name: 'ADR-001-queue.md', content: NYGARD_ADR},
    {name: 'ADR-001-topics.md', content: NYGARD_ADR.replace('# 1. Use a queue', '# 1. Use topics')},
  ]);
  const out = capture();
  await runAdrCli(['lint', '--json'], {cwd: root, stdout: out.stdout, stderr: () => {}});
  assert.equal(JSON.parse(out.text()).findings.some((finding: {code: string}) => finding.code === 'duplicate-id'), true);
});

test('lint reports missing rules for an accepted foreign record with no Decision section', async () => {
  const root = nygardLintProject(test, [
    {
      name: 'ADR-002-empty.md',
      content: [
        '# 2. Leave it unspecified',
        '',
        'Status: Accepted',
        '',
        '## Context',
        '',
        'The team has not decided.',
        '',
        '## Consequences',
        '',
        'Nothing changes yet.',
        '',
      ].join('\n'),
    },
  ]);
  const out = capture();
  await runAdrCli(['lint', '--json'], {cwd: root, stdout: out.stdout, stderr: () => {}});
  assert.equal(
    JSON.parse(out.text()).findings.find((finding: {code: string}) => finding.code === 'missing-rules')?.adrId,
    'ADR-002',
  );
});

function scopeJudge(governed: readonly string[], confidence = 0.95): GateClassifier {
  return async ({questions}) => {
    const answers: Record<string, unknown> = {};
    for (const id of Object.keys(questions)) {
      const candidate = /^cell:(.+):governs$/.exec(id)?.[1] ?? '';
      answers[id] = {
        type: 'choice',
        choice: governed.includes(candidate) ? 'yes' : 'no',
        confidence,
      };
    }
    return {answers};
  };
}

test('scope writes a proposal file for a foreign ADR', async () => {
  const root = foreignProject(test);
  await runAdrCli(['scope'], {cwd: root, classify: scopeJudge(['src/**']), stdout: capture().stdout});
  assert.equal(existsSync(join(root, '.delivery', 'adr-proposals', '0002-front-matter.md')), true);
});

test('scope leaves the original foreign ADR byte-identical', async () => {
  const root = foreignProject(test);
  const path = join(root, 'docs', 'adr', '0002-queue.md');
  const before = readFileSync(path, 'utf8');
  await runAdrCli(['scope'], {cwd: root, classify: scopeJudge(['src/**']), stdout: capture().stdout});
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('scope turns a confident yes on src/** into the proposal applies_to', async () => {
  const root = foreignProject(test);
  const out = capture();
  await runAdrCli(['scope', '--json'], {cwd: root, classify: scopeJudge(['src/**']), stdout: out.stdout});
  assert.deepEqual(JSON.parse(out.text()).proposals[0].appliesTo, ['src/**']);
});

test('scope drops a nested yes under its kept parent glob', async () => {
  const root = foreignProject(test, ['0002-queue.md'], ['src/app.ts', 'src/nested/app.ts']);
  const out = capture();
  await runAdrCli(['scope', '--json'], {
    cwd: root,
    classify: scopeJudge(['src/**', 'src/nested/**']),
    stdout: out.stdout,
  });
  assert.deepEqual(JSON.parse(out.text()).proposals[0].appliesTo, ['src/**']);
});

test('scope does not use low-confidence judgments', async () => {
  const root = foreignProject(test);
  await runAdrCli(['scope'], {cwd: root, classify: scopeJudge(['src/**'], 0.5), stdout: capture().stdout});
  assert.equal(existsSync(join(root, '.delivery', 'adr-proposals', '0002-front-matter.md')), false);
});

test('scope skips an ADR with only no answers and reports its reason', async () => {
  const root = foreignProject(test);
  const out = capture();
  await runAdrCli(['scope', '--json'], {cwd: root, classify: scopeJudge([]), stdout: out.stdout});
  assert.equal(JSON.parse(out.text()).skipped[0].reason, 'no candidate path judged governed');
});

test('scope skips an ADR whose answers are all unknown and reports its reason', async () => {
  const root = foreignProject(test);
  const out = capture();
  await runAdrCli(['scope', '--json'], {cwd: root, classify: scopeJudge(['src/**'], 0.5), stdout: out.stdout});
  assert.equal(JSON.parse(out.text()).skipped[0].reason, 'Jev answers were unknown');
});

test('scope --adr limits the run to the named ADR', async () => {
  const root = foreignProject(test, ['0001-queue.md', '0002-queue.md']);
  await runAdrCli(['scope', '--adr', 'ADR-0001'], {cwd: root, classify: scopeJudge(['src/**']), stdout: capture().stdout});
  assert.equal(existsSync(join(root, '.delivery', 'adr-proposals', '0002-front-matter.md')), false);
});

test('scope --json reports the proposal path for an answered ADR', async () => {
  const root = foreignProject(test);
  const out = capture();
  await runAdrCli(['scope', '--json'], {cwd: root, classify: scopeJudge(['src/**']), stdout: out.stdout});
  assert.equal(JSON.parse(out.text()).proposals[0].path, '.delivery/adr-proposals/0002-front-matter.md');
});

test('scope --max-candidates passes the limit to candidate selection', async () => {
  const root = foreignProject(test, ['0002-queue.md'], ['a/app.ts', 'b/app.ts']);
  const out = capture();
  await runAdrCli(['scope', '--json', '--max-candidates', '1'], {
    cwd: root,
    classify: scopeJudge(['a/**', 'b/**']),
    stdout: out.stdout,
  });
  assert.deepEqual(JSON.parse(out.text()).proposals[0].appliesTo, ['a/**']);
});

test('scope prints one review line per answered ADR', async () => {
  const root = foreignProject(test);
  const out = capture();
  await runAdrCli(['scope'], {cwd: root, classify: scopeJudge(['src/**']), stdout: out.stdout});
  assert.match(out.text(), /ADR-0002 -> \.delivery\/adr-proposals\/0002-front-matter\.md \(applies_to: 1 paths, rules: 1\)/);
});

function scopeSequence(samples: ReadonlyArray<readonly string[]>, confidence = 0.95): GateClassifier {
  let call = 0;
  return async ({questions}) => {
    const governed = samples[call] ?? [];
    call += 1;
    const answers: Record<string, unknown> = {};
    for (const id of Object.keys(questions)) {
      const candidate = /^cell:(.+):governs$/.exec(id)?.[1] ?? '';
      answers[id] = {
        type: 'choice',
        choice: governed.includes(candidate) ? 'yes' : 'no',
        confidence,
      };
    }
    return {answers};
  };
}

test('scope keeps a path that a majority of samples judge governed', async () => {
  const root = foreignProject(test);
  const out = capture();
  await runAdrCli(['scope', '--json'], {
    cwd: root,
    classify: scopeSequence([['src/**'], [], ['src/**']]),
    stdout: out.stdout,
  });
  assert.deepEqual(JSON.parse(out.text()).proposals[0].appliesTo, ['src/**']);
});

test('scope reports a minority path as uncertain with its vote count', async () => {
  const root = foreignProject(test, ['0002-queue.md'], ['src/app.ts', 'docs/guide.md']);
  const out = capture();
  await runAdrCli(['scope', '--json'], {
    cwd: root,
    classify: scopeSequence([['src/**', 'docs/**'], ['src/**'], ['src/**']]),
    stdout: out.stdout,
  });
  assert.deepEqual(JSON.parse(out.text()).proposals[0].uncertain, [{path: 'docs/**', votes: 1, samples: 3}]);
});

test('scope leaves a minority path out of applies_to', async () => {
  const root = foreignProject(test, ['0002-queue.md'], ['src/app.ts', 'docs/guide.md']);
  const out = capture();
  await runAdrCli(['scope', '--json'], {
    cwd: root,
    classify: scopeSequence([['src/**', 'docs/**'], ['src/**'], ['src/**']]),
    stdout: out.stdout,
  });
  assert.deepEqual(JSON.parse(out.text()).proposals[0].appliesTo, ['src/**']);
});

test('scope includes the vote count for every path that got a vote', async () => {
  const root = foreignProject(test, ['0002-queue.md'], ['src/app.ts', 'docs/guide.md']);
  const out = capture();
  await runAdrCli(['scope', '--json'], {
    cwd: root,
    classify: scopeSequence([['src/**', 'docs/**'], ['src/**'], ['src/**']]),
    stdout: out.stdout,
  });
  assert.deepEqual(JSON.parse(out.text()).proposals[0].votes, {'src/**': 3, 'docs/**': 1});
});

test('scope text output appends its uncertain path count', async () => {
  const root = foreignProject(test, ['0002-queue.md'], ['src/app.ts', 'docs/guide.md']);
  const out = capture();
  await runAdrCli(['scope'], {
    cwd: root,
    classify: scopeSequence([['src/**', 'docs/**'], ['src/**'], ['src/**']]),
    stdout: out.stdout,
  });
  assert.match(out.text(), /, uncertain: 1/);
});

test('scope --samples 1 takes one judgment per candidate', async () => {
  const root = foreignProject(test);
  const out = capture();
  let calls = 0;
  const classifier: GateClassifier = async ({questions}) => {
    calls += 1;
    const choice = calls === 1 ? 'yes' : 'no';
    return {
      answers: Object.fromEntries(
        Object.keys(questions).map((id) => [id, {type: 'choice', choice, confidence: 0.95}]),
      ),
    };
  };
  await runAdrCli(['scope', '--json', '--samples', '1'], {cwd: root, classify: classifier, stdout: out.stdout});
  assert.deepEqual(JSON.parse(out.text()).proposals[0].appliesTo, ['src/**']);
});

test('scope rejects an even --samples value', async () => {
  const root = foreignProject(test);
  const out = capture();
  await runAdrCli(['scope', '--samples', '2'], {cwd: root, classify: scopeJudge(['src/**']), stdout: out.stdout});
  assert.match(out.text(), /--samples must be an odd number from 1 to 7/);
});

test('scope rejects an out-of-range --samples value', async () => {
  const root = foreignProject(test);
  const out = capture();
  await runAdrCli(['scope', '--samples', '9'], {cwd: root, classify: scopeJudge(['src/**']), stdout: out.stdout});
  assert.match(out.text(), /--samples must be an odd number from 1 to 7/);
});

test('scope skips an ADR with only uncertain paths and reports them', async () => {
  const root = foreignProject(test);
  const out = capture();
  await runAdrCli(['scope', '--json'], {
    cwd: root,
    classify: scopeSequence([['src/**'], [], []]),
    stdout: out.stdout,
  });
  assert.deepEqual(JSON.parse(out.text()).skipped[0], {
    adrId: 'ADR-0002',
    reason: 'only uncertain paths (1)',
    uncertain: [{path: 'src/**', votes: 1, samples: 3}],
  });
});

test('scope replays an identical sample sequence to an identical proposal file', async () => {
  const root = foreignProject(test);
  const samples = [['src/**'], [], ['src/**']];
  await runAdrCli(['scope'], {cwd: root, classify: scopeSequence(samples), stdout: capture().stdout});
  const first = readFileSync(join(root, '.delivery', 'adr-proposals', '0002-front-matter.md'), 'utf8');
  await runAdrCli(['scope'], {cwd: root, classify: scopeSequence(samples), stdout: capture().stdout});
  assert.equal(
    readFileSync(join(root, '.delivery', 'adr-proposals', '0002-front-matter.md'), 'utf8'),
    first,
  );
});

function scopeByCandidate(
  choiceFor: (candidate: string, call: number) => 'yes' | 'no',
  asked: string[] = [],
): GateClassifier {
  let call = 0;
  return async ({questions}) => {
    call += 1;
    const answers: Record<string, unknown> = {};
    for (const id of Object.keys(questions)) {
      const candidate = /^cell:(.+):governs$/.exec(id)?.[1] ?? '';
      if (!asked.includes(candidate)) asked.push(candidate);
      answers[id] = {type: 'choice', choice: choiceFor(candidate, call), confidence: 0.95};
    }
    return {answers};
  };
}

test('scope does not ask the classifier about children of a majority parent', async () => {
  const root = foreignProject(test, ['0002-queue.md'], ['src/app.ts', 'src/nested/app.ts']);
  const asked: string[] = [];
  await runAdrCli(['scope'], {
    cwd: root,
    classify: scopeByCandidate(() => 'yes', asked),
    stdout: capture().stdout,
  });
  assert.equal(asked.includes('src/nested/**'), false);
});

test('scope asks the classifier about children of an uncertain parent', async () => {
  const root = foreignProject(test, ['0002-queue.md'], ['src/app.ts', 'src/nested/app.ts']);
  const asked: string[] = [];
  await runAdrCli(['scope'], {
    cwd: root,
    classify: scopeByCandidate(
      (candidate, call) => (candidate === 'src/**' ? (call === 1 ? 'yes' : 'no') : 'yes'),
      asked,
    ),
    stdout: capture().stdout,
  });
  assert.equal(asked.includes('src/nested/**'), true);
});

test('scope reproduces the first proposal when a later classifier answers the opposite', async () => {
  const root = foreignProject(test);
  const first = capture();
  await runAdrCli(['scope', '--json'], {cwd: root, classify: scopeJudge(['src/**']), stdout: first.stdout});
  const second = capture();
  await runAdrCli(['scope', '--json'], {cwd: root, classify: scopeJudge([]), stdout: second.stdout});
  assert.deepEqual(JSON.parse(second.text()).proposals, JSON.parse(first.text()).proposals);
});

test('scope reproduces the first skipped reason when a later classifier answers the opposite', async () => {
  const root = foreignProject(test);
  const first = capture();
  await runAdrCli(['scope', '--json'], {cwd: root, classify: scopeJudge([]), stdout: first.stdout});
  const second = capture();
  await runAdrCli(['scope', '--json'], {cwd: root, classify: scopeJudge(['src/**']), stdout: second.stdout});
  assert.deepEqual(JSON.parse(second.text()).skipped, JSON.parse(first.text()).skipped);
});

test('scope re-judges an ADR whose text changed', async () => {
  const root = foreignProject(test);
  const path = join(root, 'docs', 'adr', '0002-queue.md');
  await runAdrCli(['scope', '--samples', '1'], {cwd: root, classify: scopeJudge(['src/**']), stdout: capture().stdout});
  writeFileSync(path, `${FOREIGN}\nA revised decision.\n`);
  const asked: string[] = [];
  await runAdrCli(['scope', '--samples', '1'], {
    cwd: root,
    classify: scopeByCandidate(() => 'yes', asked),
    stdout: capture().stdout,
  });
  assert.deepEqual(asked, ['src/**']);
});

test('scope --fresh re-judges a cached answer', async () => {
  const root = foreignProject(test);
  await runAdrCli(['scope', '--samples', '1'], {cwd: root, classify: scopeJudge(['src/**']), stdout: capture().stdout});
  const asked: string[] = [];
  await runAdrCli(['scope', '--samples', '1', '--fresh'], {
    cwd: root,
    classify: scopeByCandidate(() => 'yes', asked),
    stdout: capture().stdout,
  });
  assert.deepEqual(asked, ['src/**']);
});

test('scope reports how many sample answers came from the judgment cache', async () => {
  const root = foreignProject(test);
  await runAdrCli(['scope', '--samples', '1'], {cwd: root, classify: scopeJudge(['src/**']), stdout: capture().stdout});
  const out = capture();
  await runAdrCli(['scope', '--samples', '1', '--json'], {cwd: root, classify: scopeJudge([]), stdout: out.stdout});
  assert.deepEqual(
    {judged: JSON.parse(out.text()).judged, cached: JSON.parse(out.text()).cached},
    {judged: 0, cached: 1},
  );
});

test('scope writes the judgment cache with sorted JSON keys', async () => {
  const root = foreignProject(test, ['0002-queue.md'], ['src/app.ts', 'docs/guide.md']);
  await runAdrCli(['scope', '--samples', '1'], {
    cwd: root,
    classify: scopeJudge(['src/**', 'docs/**']),
    stdout: capture().stdout,
  });
  const keys = Object.keys(JSON.parse(readFileSync(join(root, '.delivery', 'adr-scope-cache.json'), 'utf8')));
  assert.deepEqual(keys, [...keys].sort());
});

function scoping(confidence = 0.95): GateClassifier {
  return async ({questions}) => {
    const answers: Record<string, unknown> = {};
    for (const id of Object.keys(questions)) {
      answers[id] = {type: 'choice', choice: 'complete', confidence};
    }
    return {answers};
  };
}

test('an implementation check exits 2 when it checked nothing but skipped accepted ADRs', async () => {
  const root = foreignProject(test);
  const status = await runAdrCli(['check', '--stage', 'implementation'], {
    cwd: root,
    classify: scoping(),
    git: fakeGit(['src/changed.ts']),
    stdout: capture().stdout,
  });
  assert.equal(status, 2);
});

test('an inconclusive implementation check names junior adr scope on stderr', async () => {
  const root = foreignProject(test);
  let stderr = '';
  await runAdrCli(['check', '--stage', 'implementation'], {
    cwd: root,
    classify: scoping(),
    git: fakeGit(['src/changed.ts']),
    stdout: capture().stdout,
    stderr: (s) => {
      stderr += s;
    },
  });
  assert.match(stderr, /junior adr scope/);
});

test('#252: --help on an adr subcommand prints its usage and writes nothing', async () => {
  const root = seed(test);
  for (const command of ['new', 'lint', 'sync', 'init', 'check', 'decide', 'scope', 'check-tickets']) {
    for (const flag of ['--help', '-h']) {
      const out = capture();
      const before = existsSync(join(root, 'docs', 'adr')) ? readdirSync(join(root, 'docs', 'adr')).sort() : [];
      const status = await runAdrCli([command, flag], {cwd: root, git: fakeGit(), stdout: out.stdout});
      assert.equal(status, 0, `${command} ${flag}`);
      assert.match(out.text(), /^Usage: junior adr/);
      assert.match(out.text(), new RegExp(`^  (?:\\S+\\|)*${command}[\\s|]`, 'm'), `${command} ${flag} names its own usage`);
      const after = existsSync(join(root, 'docs', 'adr')) ? readdirSync(join(root, 'docs', 'adr')).sort() : [];
      assert.deepEqual(after, before, `${command} ${flag} wrote no ADR`);
    }
  }
});

test('#252: decide --help keeps its continuation line', async () => {
  const root = seed(test);
  const out = capture();
  await runAdrCli(['decide', '--help'], {cwd: root, git: fakeGit(), stdout: out.stdout});
  assert.match(out.text(), /--standing --expires/);
  assert.doesNotMatch(out.text(), /check-tickets/);
});

test('#249: the default base is the remote default branch, then origin/main, then origin/master', () => {
  const git = (refs: Record<string, string>, head?: string) => (args: string[]) => {
    if (args[0] === 'symbolic-ref') return head === undefined ? {status: 1, stdout: ''} : {status: 0, stdout: `${head}\n`};
    if (args[0] === 'rev-parse') return {status: refs[args[3]!.replace('^{commit}', '')] ? 0 : 1, stdout: ''};
    return {status: 0, stdout: ''};
  };
  assert.equal(defaultBase({git: git({}, 'refs/remotes/origin/dev')}), 'origin/dev');
  assert.equal(defaultBase({git: git({'origin/main': 'x'})}), 'origin/main');
  assert.equal(defaultBase({git: git({'origin/master': 'x'})}), 'origin/master');
  assert.throws(() => defaultBase({git: git({})}), /pass --base <ref>/);
});

test('#249: an implementation check with no --base diffs against origin/HEAD on a dev-only repository', async (t) => {
  const {root, git} = gitProject(t);
  const remote = project(t);
  spawnSync('git', ['init', '-q', '--bare', '-b', 'dev', remote]);
  mkdirSync(join(root, 'src'), {recursive: true});
  writeFileSync(join(root, 'src', 'app.ts'), 'export const base = true;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  git(['branch', '-M', 'dev']);
  git(['remote', 'add', 'origin', remote]);
  git(['push', '-q', 'origin', 'dev']);
  git(['remote', 'set-head', 'origin', 'dev']);
  writeFileSync(join(root, 'src', 'app.ts'), 'export const devOnlyMarker = true;\n');
  git(['commit', '-qam', 'change']);
  const recorder = recordingClassifier('conforms');
  let stderr = '';
  const status = await runAdrCli(['check', '--stage', 'implementation'], {
    cwd: root,
    classify: recorder.classify,
    stdout: capture().stdout,
    stderr: (s) => {
      stderr += s;
    },
  });
  assert.doesNotMatch(stderr, /origin\/main/);
  assert.notEqual(status, 1, stderr);
  assert.match(recorder.questions(), /devOnlyMarker/);
});

// --- Scaling a large check (issue #291) -------------------------------------

function mostlyUnscored(): GateClassifier {
  // Exactly six subjects have a usable response, even after retry.
  return async ({questions}) => ({
    answers: Object.fromEntries(Object.entries(questions)
      .filter(([, question]) => /src\/file-(?:0|20|40|60|80|100)\.ts/.test(question.instructions))
      .map(([id]) => [id, {type: 'choice', choice: 'conforms', confidence: 0.3}])),
  });
}

function manyFiles(count: number): string[] {
  return Array.from({length: count}, (_, index) => `src/file-${index}.ts`);
}

async function largeCheck(root: string, extra: Partial<NonNullable<Parameters<typeof runAdrCli>[1]>> = {}, argv: string[] = []) {
  const out = capture();
  const err = capture();
  const code = await runAdrCli(['check', '--stage', 'implementation', ...argv], {
    cwd: root,
    classify: mostlyUnscored(),
    git: fakeGit(manyFiles(120)),
    stdout: out.stdout,
    stderr: err.stdout,
    ...extra,
  });
  return {code, out: out.text(), err: err.text()};
}

test('a large implementation check prints its plan size on stderr before judging', async () => {
  const root = seed(test);
  const {err} = await largeCheck(root);
  assert.match(err, /^ADR check: judging 120 cells \(1 ADR x 120 subjects\)/m);
});

test('an implementation check prints ADR and cell progress on stderr', async () => {
  const root = seed(test);
  const {err} = await largeCheck(root, {progressIntervalMs: 0});
  assert.match(err, /^ADR 1\/1 \(ADR-0001\), cells 120\/120 \(100%\), done in /m);
});

test('progress output keeps --json stdout parseable', async () => {
  const root = seed(test);
  const {out} = await largeCheck(root, {progressIntervalMs: 0}, ['--json']);
  assert.equal(JSON.parse(out).gate.providerErrors.cells, 114);
});

test('#318: a mostly-unanswered check is inconclusive for malformed answers, not NO_DISCRIMINATION', async () => {
  const root = seed(test);
  const {err} = await largeCheck(root);
  assert.match(err, /malformed/);
});

test('#318: a mostly-unanswered check reports only its answered cells as findings', async () => {
  const root = seed(test);
  await largeCheck(root);
  assert.deepEqual(latest(root).findings.map((finding: any) => finding.probability), [0.3, 0.3, 0.3, 0.3, 0.3, 0.3]);
});

/** #291: a gate document with `unscored` null-probability findings after `scored` low-confidence ones. */
function syntheticDocument(scored: number, unscored: number) {
  const finding = (index: number, probability: number | null) => ({
    id: `F${index + 1}`, adrId: 'ADR-0001', ruleId: 'R1', rule: 'Source changes stay within the approved tree.',
    target: `src/file-${index}.ts`, verdict: 'uncertain' as const, probability, confidence: null, adrHash: 'sha256:abc',
    decision: null, lapsed: null, carried: null, cleared: false, stage: 'implementation' as const, subject: 'HEAD',
    rationale: 'x'.repeat(400), evidence: {startLine: 1, endLine: 2},
  });
  const findings = [
    ...Array.from({length: scored}, (_, index) => finding(index, 0.3)),
    ...Array.from({length: unscored}, (_, index) => finding(scored + index, null)),
  ];
  const gate = {gate: 'enforce', blocked: false, findings, checked: findings.length, skipped: [], inconclusive: true,
    discrimination: {checked: findings.length, uncertain: findings.length, ratio: 1, noDiscrimination: true, notApplicable: 0}} as any;
  return {stage: 'implementation' as const, at: '2026-06-01T12:00:00.000Z', gate, findings};
}

test('#291: a compacted document keeps every finding under its original id', () => {
  assert.equal((compactDocument(syntheticDocument(6, 114))!.findings as any[])[20].id, 'F21');
});

test('#291: a compacted document slims unscored findings to the decide fields', () => {
  assert.deepEqual(Object.keys((compactDocument(syntheticDocument(6, 114))!.findings as any[])[10]).sort(), [
    'adrHash', 'adrId', 'cleared', 'confidence', 'evidence', 'id', 'probability', 'ruleId', 'stage', 'subject', 'target', 'verdict',
  ]);
});

test('#291: a compacted document keeps the rule text of a scored finding', () => {
  assert.equal((compactDocument(syntheticDocument(6, 114))!.findings as any[])[0].rule, 'Source changes stay within the approved tree.');
});

test('#291: a compact document is less than half the size of the full document for a large run', () => {
  const document = syntheticDocument(6, 194);
  const full = Buffer.byteLength(JSON.stringify(document, null, 2));
  const compact = Buffer.byteLength(JSON.stringify(compactDocument(document), null, 2));
  assert.ok(compact < full / 2, `compact ${compact} bytes vs full ${full} bytes`);
});

test('#291: decide records a ledger line for a slimmed unscored finding of a compacted latest.json', async () => {
  const root = seed(test);
  mkdirSync(join(root, '.delivery', 'adr-check'), {recursive: true});
  const document = syntheticDocument(1, 3);
  document.findings[1]!.id = 'F-000000000000000000000002';
  writeFileSync(join(root, '.delivery', 'adr-check', 'latest.json'), JSON.stringify(compactDocument(document)));
  const code = await runAdrCli(['decide', 'F-000000000000000000000002', '--override', '--reason', 'generated scaffolding'], {cwd: root, git: fakeGit(), stdout: capture().stdout});
  const entry = readLedger(root)[0];
  assert.deepEqual(
    {code, adrId: entry?.adrId, ruleId: entry?.ruleId, target: entry?.target, verdict: entry?.verdict, probability: entry?.probability},
    {code: 0, adrId: 'ADR-0001', ruleId: 'R1', target: 'src/file-1.ts', verdict: 'uncertain', probability: null},
  );
});

test('an implementation check skips a generated file by default', async () => {
  const root = seed(test);
  await runAdrCli(['check', '--stage', 'implementation'], {
    cwd: root,
    classify: contradicting(),
    git: fakeGit(['src/generated/client.ts', 'src/Api.Generated.cs', 'src/real.ts']),
    stdout: capture().stdout,
    stderr: capture().stdout,
  });
  assert.deepEqual(latest(root).findings.map((finding: any) => finding.target), ['src/real.ts']);
});

test('an implementation check with --no-exclude judges generated files too', async () => {
  const root = seed(test);
  await runAdrCli(['check', '--stage', 'implementation', '--no-exclude'], {
    cwd: root,
    classify: contradicting(),
    git: fakeGit(['src/generated/client.ts', 'src/real.ts']),
    stdout: capture().stdout,
    stderr: capture().stdout,
  });
  assert.equal(latest(root).findings.length, 2);
});

test('#308: a check of a very large change prints its call count, token, cost and ETA estimate before judging', async () => {
  const root = seed(test);
  const {err} = await largeCheck(root, {git: fakeGit(manyFiles(2000))}, ['--no-prefilter']);
  assert.match(err, /ADR check plan: \d+ calls? to injected \(~[\d,]+ input tokens, ~\$[\d.]+\); paced at 4 in flight, \d+ms apart; ETA ~/);
});

test('an implementation check with --whole-change leaves generated files out of the diff', async (t) => {
  const {root, git} = gitProject(t);
  mkdirSync(join(root, 'src', 'generated'), {recursive: true});
  writeFileSync(join(root, 'src', 'app.ts'), 'export const base = true;\n');
  writeFileSync(join(root, 'src', 'generated', 'api.ts'), 'export const gen = 0;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  const base = git(['rev-parse', 'HEAD']).stdout.trim();
  writeFileSync(join(root, 'src', 'app.ts'), 'export const wholeChangeMarker = true;\n');
  writeFileSync(join(root, 'src', 'generated', 'api.ts'), 'export const generatedMarker = 1;\n');
  const recorder = recordingClassifier('conforms');
  await runAdrCli(['check', '--stage', 'implementation', '--base', base, '--whole-change'], {
    cwd: root,
    classify: recorder.classify,
    stdout: capture().stdout,
    stderr: capture().stdout,
  });
  assert.doesNotMatch(recorder.questions(), /generatedMarker/);
});

test('#324: a visible finding ID identifies its row after uncertain findings are folded up', async (t) => {
  const root = seed(t);
  const out = capture();
  const classify: GateClassifier = async ({questions}) => ({
    answers: Object.fromEntries(Object.entries(questions).map(([id, question]) => {
      const hidden = question.instructions.includes('src/a.ts');
      const relevance = Object.hasOwn(question.criteria ?? {}, 'yes');
      return [id, {type: 'choice', choice: relevance ? 'yes' : hidden ? 'conforms' : 'contradicts', confidence: relevance || !hidden ? 0.95 : 0.3}];
    })),
  });
  await runAdrCli(['check', '--stage', 'implementation'], {
    cwd: root, git: fakeGit(['src/a.ts', 'src/b.ts']), classify, stdout: out.stdout, stderr: capture().stdout,
  });
  const id = /\| (F-[a-f0-9]+) ADR-0001\/R1 \| src\/b\.ts/.exec(out.text())?.[1];
  assert.ok(id);
  assert.equal((await decide(root, [id, '--override', '--reason', 'reviewed B'])).status, 0);
  assert.equal(readLedger(root)[0]?.target, 'src/b.ts');

  await implementationCheck(root, ['src/c.ts']);
  assert.equal((await decide(root, [id, '--override', '--reason', 'stale report'])).status, 1);
  assert.equal(readLedger(root).length, 1);
});

test('#324: appending the ledger leaves the implementation decision bound', async (t) => {
  const root = seed(t);
  await implementationCheck(root, ['src/a.ts']);
  const before = latest(root).findings[0];
  assert.equal((await decide(root, [before.id, '--override', '--reason', 'reviewed'])).status, 0);
  await implementationCheck(root, ['src/a.ts', '.junior/adr-decisions.jsonl']);
  const after = latest(root).findings[0];
  assert.deepEqual([after.id, after.subject, after.cleared], [before.id, before.subject, true]);
});

test('#322/#323: partial answers recover all 120 file verdicts and preserve the terminal violation', async (t) => {
  const root = seed(t);
  const classify: GateClassifier = async ({questions}) => ({
    answers: Object.fromEntries(Object.entries(questions).slice(0, 10).map(([id, question]) => [
      id, {type: 'choice', confidence: 0.95, choice: Object.hasOwn(question.criteria ?? {}, 'yes')
        ? 'yes' : question.instructions.includes('src/file-119.ts') ? 'contradicts' : 'conforms'},
    ])),
  });
  const result = await largeCheck(root, {classify}, ['--json']);
  const {gate} = JSON.parse(result.out);
  assert.deepEqual([result.code, gate.checked, gate.providerErrors, gate.findings[0]?.target], [3, 120, undefined, 'src/file-119.ts']);
  assert.deepEqual(gate.coverage[0], {adrId: 'ADR-0001', ruleId: 'R1', scoped: 120, compiled: 0, planned: 120, judged: 120});
});

test('--all-files supplies clean tracked files to the gate without a Git diff', async (t) => {
  const {root, git} = gitProject(t);
  mkdirSync(join(root, 'src'), {recursive: true});
  writeFileSync(join(root, 'src', 'tracked.ts'), 'export const snapshotEvidence = true;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'snapshot']);
  const recorder = recordingClassifier('contradicts');
  const status = await runAdrCli(['check', '--stage', 'implementation', '--all-files'], {
    cwd: root, git, classify: recorder.classify, stdout: capture().stdout, stderr: capture().stdout,
  });
  assert.equal(status, 3);
  assert.match(recorder.questions(), /snapshotEvidence/);
});

test('#322: whole-change judging reaches a violation beyond the former diff cut-off', async (t) => {
  const {root, git} = gitProject(t);
  mkdirSync(join(root, 'src'), {recursive: true});
  writeFileSync(join(root, 'src', 'a.ts'), 'export const initial = 1;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  const base = git(['rev-parse', 'HEAD']).stdout.trim();
  const lines = Array.from({length: 4000}, (_, index) => `export const padding${index} = ${index};`);
  writeFileSync(join(root, 'src', 'a.ts'), `${lines.join('\n')}\n`);
  writeFileSync(join(root, 'src', 'z.ts'), 'export const finalViolation = true;\n');
  const classify: GateClassifier = async ({questions}) => ({
    answers: Object.fromEntries(Object.entries(questions).map(([id, question]) => [
      id, {type: 'choice', confidence: 0.95, choice: Object.hasOwn(question.criteria ?? {}, 'yes')
        ? 'no' : question.instructions.includes('finalViolation') ? 'contradicts' : 'conforms'},
    ])),
  });
  const code = await runAdrCli(['check', '--stage', 'implementation', '--base', base, '--whole-change'], {
    cwd: root, git, classify, stdout: capture().stdout, stderr: capture().stdout,
  });
  const {gate, findings} = latest(root);
  assert.deepEqual([code, gate.units.decomposedPairs, findings[0]?.location?.file], [3, 1, 'src/z.ts']);
});

test('#324: changing the checked evidence invalidates a finding-level override', async (t) => {
  const {root, git} = gitProject(t);
  mkdirSync(join(root, 'src'), {recursive: true});
  const path = join(root, 'src', 'a.ts');
  writeFileSync(path, 'export const initial = 1;\n');
  git(['add', '.']);
  git(['commit', '-qm', 'base']);
  const base = git(['rev-parse', 'HEAD']).stdout.trim();
  const run = () => runAdrCli(['check', '--stage', 'implementation', '--base', base], {
    cwd: root, git, classify: recordingClassifier('contradicts').classify, stdout: capture().stdout, stderr: capture().stdout,
  });
  writeFileSync(path, 'export const initial = 2;\n');
  assert.equal(await run(), 3);
  const original = latest(root).findings[0];
  assert.equal((await decide(root, [original.id, '--override', '--reason', 'reviewed value 2'])).status, 0);
  assert.equal(await run(), 0);
  writeFileSync(path, 'export const initial = 3;\n');
  assert.equal(await run(), 3);
  assert.notEqual(latest(root).findings[0].id, original.id);
});

test('#366: a finding from a prior check remains decidable', async () => {
  const root = seed(test);
  await designCheck(root);
  const id = latest(root).findings[0].id;
  await implementationCheck(root, ['src/index.ts']);
  assert.notEqual(latest(root).findings[0]?.id, id);
  const status = await runAdrCli(['decide', id, '--override', '--reason', 'accepted historical evidence'], {
    cwd: root, git: fakeGit(), stdout: capture().stdout,
  });
  assert.equal(status, 0);
  assert.equal(readLedger(root)[0].stage, 'design');
});

test('#349: explicitly named design paths exclude an unrelated scoped ADR', async (t) => {
 const root=seed(t);
 const input=join(root,'other.md');
 writeFileSync(input,'Change `outside/widget.ts` to keep the tree honest.\n');
 const out=capture();
 await runAdrCli(['check','--stage','design','--input',input,'--json'],{cwd:root,classify:contradicting(),git:fakeGit(),stdout:out.stdout});
 assert.equal(JSON.parse(out.text()).findings.length,0);
});
test('#367: repeated unchanged ticket draft uses the same cached findings', async (t) => {
 const root=seed(t);
 const input=join(root,'draft.md');writeFileSync(input,'Title\nChange the source tree.\n');
 let calls=0;
 const classify:GateClassifier=async({questions})=>{
  calls++;
  return {answers:Object.fromEntries(Object.entries(questions).map(([id,q])=>[id,{type:'choice',choice:Object.hasOwn(q.criteria??{},'yes')?'yes':'contradicts',confidence:0.95}]))};
 };
 const run=async()=>{const out=capture();await runAdrCli(['check','--stage','ticket','--draft',input,'--json'],{cwd:root,classify,git:fakeGit(),stdout:out.stdout});return JSON.parse(out.text()).findings;};
 const first=await run();const called=calls;const second=await run();
 assert.ok(first.length);
 assert.deepEqual(second,first);assert.equal(calls,called);
});
