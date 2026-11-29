// ---------------------------------------------------------------------------
// Behavioral tests for human approval of agent-raised policy changes.
// Each scenario asserts exactly one observable outcome through the public API.
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agentAncestor,
  agentEnvironment,
  procAncestors,
  requireHuman,
  E_HUMAN_APPROVAL_REQUIRED,
  type HumanApprovalError,
} from './human-approval.ts';

test('agentEnvironment names CLAUDECODE as the detected agent shell', () => {
  assert.equal(agentEnvironment({ CLAUDECODE: '1' }), 'CLAUDECODE');
});

test('agentEnvironment returns null for an ordinary human shell', () => {
  assert.equal(agentEnvironment({ HOME: '/home/human' }), null);
});

test('requireHuman refuses an agent budget raise without a TTY', async () => {
  await assert.rejects(
    () => requireHuman('junior auth budget approve G2 --tokens 20000000', {
      env: { CLAUDECODE: '1' },
      isTTY: false,
    }),
    (error: HumanApprovalError) => error.code === E_HUMAN_APPROVAL_REQUIRED,
  );
});

test('requireHuman accepts the six-character code typed back on a TTY', async () => {
  let shown = '';
  const token = await requireHuman('junior auth budget approve G2 --tokens 20000000', {
    env: {},
    isTTY: true,
    prompt: (question) => {
      shown = /Enter code ([A-Z0-9]{6})/.exec(question)?.[1] ?? '';
      return shown;
    },
  });
  assert.equal(token, shown);
});

test('requireHuman refuses a TTY answer that does not match the shown code', async () => {
  await assert.rejects(
    () => requireHuman('junior auth consent grant openrouter', {
      env: {},
      isTTY: true,
      prompt: () => 'WRONG1',
    }),
    (error: HumanApprovalError) => error.code === E_HUMAN_APPROVAL_REQUIRED,
  );
});

// --- strict mode (requireTerminal) for repository-wide approvals ------------

const echoCode = (question: string) => /Enter code ([A-Z0-9]{6})/.exec(question)?.[1] ?? '';
const humanAncestry = () => [{ pid: 4242, argv: ['-bash'], env: { HOME: '/home/human' } }];

test('strict mode accepts the typed-back code from a human terminal', async () => {
  const token = await requireHuman('junior auth consent grant openrouter --scope repo', {
    env: {}, isTTY: true, prompt: echoCode, requireTerminal: true, ancestors: humanAncestry, randomCode: () => 'ABC123',
  });
  assert.equal(token, 'ABC123');
});

test('strict mode refuses an agent marker even on a terminal that echoes the code', async () => {
  // A pseudo-terminal an agent allocated reads the shown code and types it back.
  await assert.rejects(
    () => requireHuman('junior auth consent grant openrouter --scope repo', {
      env: { CLAUDECODE: '1' }, isTTY: true, prompt: echoCode, requireTerminal: true, ancestors: humanAncestry,
    }),
    (error: HumanApprovalError) => error.code === E_HUMAN_APPROVAL_REQUIRED,
  );
});

test('strict mode refuses a stripped environment started under an agent process', async () => {
  await assert.rejects(
    () => requireHuman('junior auth consent grant openrouter --scope repo', {
      env: {}, isTTY: true, prompt: echoCode, requireTerminal: true,
      ancestors: () => [{ pid: 10, argv: ['bash'], env: {} }, { pid: 9, argv: ['claude', '-c'], env: {} }],
    }),
    /started under an agent \(agent process 9 \(claude\)\)/,
  );
});

test('strict mode refuses when an ancestor still carries an agent marker', async () => {
  await assert.rejects(
    () => requireHuman('junior model approve general --scope repo', {
      env: {}, isTTY: true, prompt: echoCode, requireTerminal: true,
      ancestors: () => [{ pid: 7, argv: ['/bin/bash', '-c', 'env -u CLAUDECODE junior'], env: { CLAUDECODE: '1' } }],
    }),
    /CLAUDECODE in ancestor process 7/,
  );
});

test('strict mode refuses a non-agent shell without a terminal', async () => {
  await assert.rejects(
    () => requireHuman('junior auth consent grant openrouter --scope repo', {
      env: {}, isTTY: false, requireTerminal: true, ancestors: humanAncestry,
    }),
    /no terminal is attached/,
  );
});

test('without strict mode a non-agent shell without a terminal still continues', async () => {
  const token = await requireHuman('junior auth consent grant openrouter', { env: {}, isTTY: false, randomCode: () => 'ABC123' });
  assert.equal(token, 'ABC123');
});

test('agentAncestor recognises a node-launched Claude Code script', () => {
  assert.match(agentAncestor([{ pid: 5, argv: ['node', '/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js'], env: null }]) ?? '', /agent process 5/);
});

test('agentAncestor ignores an ordinary shell and terminal ancestry', () => {
  assert.equal(agentAncestor([{ pid: 3, argv: ['-bash'], env: { TERM: 'xterm' } }, { pid: 2, argv: ['/usr/bin/gnome-terminal-server'], env: null }]), null);
});

test('procAncestors reads argv, environment and parent links from a proc tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'junior-proc-'));
  const proc = (pid: number, ppid: number, comm: string, argv: string[], env: string[]) => {
    mkdirSync(join(root, String(pid)));
    writeFileSync(join(root, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} 1 1 0`);
    writeFileSync(join(root, String(pid), 'cmdline'), `${argv.join('\0')}\0`);
    writeFileSync(join(root, String(pid), 'environ'), `${env.join('\0')}\0`);
  };
  proc(30, 20, 'node junior', ['node', 'junior.ts'], ['HOME=/h']);
  proc(20, 1, 'a) b', ['claude'], ['CLAUDECODE=1']);
  assert.deepEqual(procAncestors(30, root), [
    { pid: 30, argv: ['node', 'junior.ts'], env: { HOME: '/h' } },
    { pid: 20, argv: ['claude'], env: { CLAUDECODE: '1' } },
  ]);
});
