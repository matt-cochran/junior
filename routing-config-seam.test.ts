import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectCallRouting, runRoutingConfig } from './routing-config.ts';

function fixture(t: { after(fn: () => void): void }, project: unknown, local?: unknown) {
  const cwd = mkdtempSync(join(tmpdir(), 'junior-routing-seam-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(cwd, { recursive: true });
  const projectPath = join(cwd, 'delivery.config.json');
  const localPath = join(cwd, 'delivery.local.json');
  writeFileSync(projectPath, `${JSON.stringify(project, null, 2)}\n`);
  if (local !== undefined) writeFileSync(localPath, `${JSON.stringify(local, null, 2)}\n`);
  const env: NodeJS.ProcessEnv = { HOME: cwd, PI_CODING_AGENT_DIR: join(cwd, 'agent') };
  return { cwd, env, projectPath, localPath };
}

async function command(cwd: string, env: NodeJS.ProcessEnv, argv: string[]) {
  let output = '';
  const code = await runRoutingConfig(['routing', ...argv], { cwd, env, stdout: (text) => { output += text; } });
  return { code, output };
}

test('inspection reads the Jev provider from the personal overlay', (t) => {
  const { cwd, env } = fixture(t, { jev: { provider: 'openrouter' } }, { jev: { provider: 'typesafe' } });
  assert.equal(inspectCallRouting(cwd, env).jev.provider, 'typesafe');
});

test('the setter writes a personal Jev provider to the existing local overlay', async (t) => {
  const { cwd, env, localPath } = fixture(t, { jev: { provider: 'auto' } }, { jev: { mode: 'enforce' } });
  await command(cwd, env, ['--jev-provider', 'typesafe']);
  assert.deepEqual(JSON.parse(readFileSync(localPath, 'utf8')), { jev: { mode: 'enforce', provider: 'typesafe' } });
});

test('the setter leaves the project configuration untouched when writing the personal overlay', async (t) => {
  const { cwd, env, projectPath } = fixture(t, { jev: { provider: 'auto' }, custom: true }, { jev: { mode: 'enforce' } });
  const before = readFileSync(projectPath, 'utf8');
  await command(cwd, env, ['--jev-provider', 'typesafe']);
  assert.equal(readFileSync(projectPath, 'utf8'), before);
});
