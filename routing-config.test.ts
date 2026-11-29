import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {inspectCallRouting, renderCallRouting, runRoutingConfig} from './routing-config.ts';

function fixture(t: {after(fn: () => void): void}, config?: unknown) {
  const cwd = mkdtempSync(join(tmpdir(), 'junior-routing-config-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const path = join(cwd, 'delivery.config.json');
  if (config !== undefined) writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
  const env: NodeJS.ProcessEnv = {HOME: cwd, PI_CODING_AGENT_DIR: join(cwd, 'agent')};
  return {cwd, path, env};
}

async function command(cwd: string, env: NodeJS.ProcessEnv, argv: string[] = []) {
  let output = '';
  const code = await runRoutingConfig(['routing', ...argv], {cwd, env, stdout: (text) => { output += text; }});
  return {code, output};
}

test('inspection separates the OpenRouter coding default from direct Typesafe Jev', (t) => {
  const {cwd, env} = fixture(t, {provider: 'openrouter', model: 'deepseek/example', jev: {provider: 'typesafe'}});
  const snapshot = inspectCallRouting(cwd, {...env, TYPESAFE_JEV_API_KEY: 'private-typesafe-key'});
  assert.deepEqual([snapshot.coding.via, snapshot.jev.resolved, snapshot.jev.endpoint], ['openrouter', 'typesafe', 'https://api.typesafe.ai/v1/systemone']);
});

test('a pinned Typesafe route is blocked without its key even when OpenRouter is available', (t) => {
  const {cwd, env} = fixture(t, {jev: {provider: 'typesafe'}});
  const snapshot = inspectCallRouting(cwd, {...env, OPENROUTER_API_KEY: 'private-openrouter-key'});
  assert.deepEqual([snapshot.jev.status, snapshot.jev.resolved, snapshot.jev.fallbackAllowed, snapshot.jev.error?.code], ['blocked', null, false, 'jev_provider_key_missing']);
});

test('auto reports OpenRouter fallback when only that key is available', (t) => {
  const {cwd, env} = fixture(t);
  const snapshot = inspectCallRouting(cwd, {...env, OPENROUTER_API_KEY: 'private-openrouter-key'});
  assert.deepEqual([snapshot.jev.resolved, snapshot.jev.fallbackAllowed], ['openrouter', true]);
  assert.ok(snapshot.warnings.some((warning) => warning.includes('pin a provider')));
});

test('auto prefers direct Typesafe when both keys are available', (t) => {
  const {cwd, env} = fixture(t);
  assert.equal(inspectCallRouting(cwd, {...env, OPENROUTER_API_KEY: 'or-secret', TYPESAFE_JEV_API_KEY: 'ts-secret'}).jev.resolved, 'typesafe');
});

test('OpenRouter Jev uses System One while coding uses chat completions', (t) => {
  const {cwd, env} = fixture(t, {jev: {provider: 'openrouter'}});
  const snapshot = inspectCallRouting(cwd, {...env, OPENROUTER_API_KEY: 'private-openrouter-key'});
  assert.deepEqual([snapshot.jev.endpoint, snapshot.coding.endpoint], ['https://openrouter.ai/api/v1/systemone', 'https://openrouter.ai/api/v1/chat/completions']);
});

test('the Typesafe alias is accepted and its name is reported', (t) => {
  const {cwd, env} = fixture(t, {jev: {provider: 'typesafe'}});
  const snapshot = inspectCallRouting(cwd, {...env, TYPESAFE_API_KEY: 'alias-secret'});
  assert.deepEqual([snapshot.jev.resolved, snapshot.jev.keySource.name], ['typesafe', 'TYPESAFE_API_KEY']);
});

test('the canonical Typesafe key name takes precedence over its alias', (t) => {
  const {cwd, env} = fixture(t);
  const snapshot = inspectCallRouting(cwd, {...env, TYPESAFE_JEV_API_KEY: 'canonical-secret', TYPESAFE_API_KEY: 'alias-secret'});
  assert.equal(snapshot.jev.keySource.name, 'TYPESAFE_JEV_API_KEY');
});

test('stored credentials report only the auth entry name', (t) => {
  const {cwd, env} = fixture(t);
  mkdirSync(env.PI_CODING_AGENT_DIR!, {recursive: true});
  writeFileSync(join(env.PI_CODING_AGENT_DIR!, 'auth.json'), JSON.stringify({typesafe: {type: 'api_key', key: 'stored-private-key'}}));
  const snapshot = inspectCallRouting(cwd, env);
  assert.deepEqual(snapshot.jev.keySource, {configured: true, source: 'auth', name: 'auth.json:typesafe'});
  assert.ok(!JSON.stringify(snapshot).includes('stored-private-key'));
});

test('a project data policy blocks direct Typesafe unless explicitly covered', (t) => {
  const {cwd, env} = fixture(t, {jev: {provider: 'typesafe'}, models: {dataPolicy: {zdr: true}}});
  const snapshot = inspectCallRouting(cwd, {...env, TYPESAFE_JEV_API_KEY: 'private-key'});
  assert.deepEqual([snapshot.jev.status, snapshot.jev.error?.code], ['blocked', 'data_policy_unsatisfied']);
});

test('the direct route reports its explicit uncovered-policy exception', (t) => {
  const {cwd, env} = fixture(t, {jev: {provider: 'typesafe'}, models: {dataPolicy: {zdr: true, allowUncovered: ['typesafe']}}});
  const snapshot = inspectCallRouting(cwd, {...env, TYPESAFE_JEV_API_KEY: 'private-key'});
  assert.equal(snapshot.jev.status, 'resolved');
  assert.deepEqual(snapshot.projectDataPolicy?.allowUncovered, ['typesafe']);
});

test('non-OpenRouter coding is described as a Pi provider without guessing its endpoint', (t) => {
  const {cwd, env} = fixture(t, {provider: 'litellm', model: 'local-deepseek'});
  const snapshot = inspectCallRouting(cwd, env);
  assert.deepEqual([snapshot.coding.provider, snapshot.coding.via, snapshot.coding.endpoint], ['litellm', 'pi-provider', null]);
});

test('read-only inspection creates no project configuration', async (t) => {
  const {cwd, env, path} = fixture(t);
  assert.equal((await command(cwd, env)).code, 0);
  assert.equal(existsSync(path), false);
});

test('the setter preserves coding, policy, Jev mode and unrelated settings', async (t) => {
  const before = {provider: 'openrouter', model: 'deepseek/example', jev: {mode: 'enforce', timeout: 3000}, models: {routing: 'shadow', dataPolicy: {zdr: true}}, custom: {important: 42}};
  const {cwd, env, path} = fixture(t, before);
  const result = await command(cwd, env, ['--jev-provider', 'typesafe']);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {...before, jev: {...before.jev, provider: 'typesafe'}});
});

test('the setter can create a missing project configuration without writing credentials', async (t) => {
  const {cwd, env, path} = fixture(t);
  await command(cwd, {...env, TYPESAFE_JEV_API_KEY: 'never-write-this-secret'}, ['--jev-provider', 'typesafe']);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {jev: {provider: 'typesafe'}});
});

test('dry-run previews the desired route while preserving the exact original bytes', async (t) => {
  const {cwd, env, path} = fixture(t, {jev: {provider: 'auto'}, custom: true});
  const before = readFileSync(path, 'utf8');
  const {output} = await command(cwd, env, ['--jev-provider', 'typesafe', '--dry-run', '--json']);
  const result = JSON.parse(output);
  assert.deepEqual([result.jev.provider, result.change.applied], ['typesafe', false]);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('dry-run does not create a missing configuration', async (t) => {
  const {cwd, env, path} = fixture(t);
  assert.equal((await command(cwd, env, ['--jev-provider', 'typesafe', '--dry-run'])).code, 0);
  assert.equal(existsSync(path), false);
});

test('setting a missing-key route succeeds as configuration and reports the remaining blocker', async (t) => {
  const {cwd, env} = fixture(t);
  const result = await command(cwd, env, ['--jev-provider', 'typesafe', '--json']);
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.output).jev.status, 'blocked');
});

test('provider-control priority recommends direct Typesafe without changing configuration', async (t) => {
  const {cwd, env, path} = fixture(t, {jev: {provider: 'openrouter'}});
  const before = readFileSync(path, 'utf8');
  const {output} = await command(cwd, env, ['--priority', 'provider-control', '--json']);
  const result = JSON.parse(output);
  assert.deepEqual([result.jev.provider, result.recommendation.jevProvider, result.recommendation.command], ['openrouter', 'typesafe', 'junior config routing --jev-provider typesafe']);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('one-key priority names the account-policy tradeoff without changing configuration', async (t) => {
  const {cwd, env, path} = fixture(t);
  const {output} = await command(cwd, env, ['--priority', 'one-key', '--json']);
  const recommendation = JSON.parse(output).recommendation;
  assert.equal(recommendation.jevProvider, 'openrouter');
  assert.ok(recommendation.tradeoffs.some((text: string) => text.includes('may be blocked')));
  assert.equal(existsSync(path), false);
});

test('human output distinguishes account-wide policy, direct trust, and unchanged coding route', (t) => {
  const {cwd, env} = fixture(t, {jev: {provider: 'typesafe'}});
  const output = renderCallRouting(inspectCallRouting(cwd, env));
  assert.match(output, /unverified offline/);
  assert.match(output, /all OpenRouter usage/);
  assert.match(output, /coding calls still use OpenRouter/);
  assert.match(output, /not a privacy guarantee/);
});

test('the report names task-level Jev overrides and uninspected Pi endpoint overrides', (t) => {
  const {cwd, env} = fixture(t, {jev: {provider: 'typesafe'}});
  const output = renderCallRouting(inspectCallRouting(cwd, env));
  assert.match(output, /project default; an explicit handoff task jev.provider may override/);
  assert.match(output, /Pi provider endpoint overrides are not inspected/);
  assert.match(output, /Coding default endpoint:/);
});

test('JSON and human output never expose environment credentials', async (t) => {
  const {cwd, env} = fixture(t);
  const secrets = {TYPESAFE_JEV_API_KEY: 'typesafe-super-secret', OPENROUTER_API_KEY: 'openrouter-super-secret'};
  for (const argv of [[], ['--json'], ['--priority', 'one-key']]) {
    const {output} = await command(cwd, {...env, ...secrets}, argv);
    for (const secret of Object.values(secrets)) assert.ok(!output.includes(secret));
  }
});

for (const argv of [['--jev-provider', 'invalid'], ['--jev-provider'], ['--priority', 'invalid'], ['--priority'], ['--secret', 'value'], ['--json', '--json'], ['--dry-run']]) {
  test(`invalid options are rejected without writing: ${argv.join(' ')}`, async (t) => {
    const {cwd, env, path} = fixture(t);
    assert.equal((await command(cwd, env, argv)).code, 1);
    assert.equal(existsSync(path), false);
  });
}

for (const malformed of ['{invalid json', '[]', '{"jev":null}', '{"models":[]}', '{"provider":42}', '{"jev":{"provider":"invalid"}}', '{"models":{"dataPolicy":{"zdr":"true"}}}']) {
  test(`malformed configuration is never overwritten: ${malformed}`, async (t) => {
    const {cwd, env, path} = fixture(t);
    writeFileSync(path, malformed);
    assert.equal((await command(cwd, env, ['--jev-provider', 'typesafe'])).code, 1);
    assert.equal(readFileSync(path, 'utf8'), malformed);
  });
}

test('help describes the mutation boundary and writes no configuration', async (t) => {
  const {cwd, env, path} = fixture(t);
  const {code, output} = await command(cwd, env, ['--help']);
  assert.equal(code, 0);
  assert.match(output, /only project jev.provider/);
  assert.equal(existsSync(path), false);
});

for (const flag of ['--help', '-h']) {
  test(`config ${flag} discovers the routing command without reading invalid configuration`, async (t) => {
    const {cwd, env, path} = fixture(t);
    writeFileSync(path, 'invalid JSON');
    let output = '';
    const code = await runRoutingConfig([flag], {cwd, env, stdout: (text) => { output += text; }});
    assert.equal(code, 0);
    assert.match(output, /junior config routing/);
    assert.equal(readFileSync(path, 'utf8'), 'invalid JSON');
  });
}

test('invalid provider and positional argument errors never echo a supplied credential', async (t) => {
  const {cwd, env} = fixture(t);
  for (const argv of [['--jev-provider', 'accidentally-pasted-secret'], ['accidentally-pasted-secret']]) {
    const {code, output} = await command(cwd, env, argv);
    assert.equal(code, 1);
    assert.ok(!output.includes('accidentally-pasted-secret'));
  }
});
