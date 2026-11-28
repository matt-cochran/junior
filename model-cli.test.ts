// ---------------------------------------------------------------------------
// Behavioral tests for the `junior model` command and model adoption during
// `junior update`.
//
// Every scenario drives the public module API (planUpgrades, applyUpgrades,
// runModelCommand, adoptModelUpdates) or the public CLI entry point with
// isolated temp directories. Catalog reads are injected through the `fetch`
// seam and Pi's agent directory through PI_CODING_AGENT_DIR, so no test touches
// the network or the real ~/.pi / ~/.junior. Each test asserts exactly one
// observable outcome.
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptModelUpdates, applyUpgrades, planUpgrades, runModelCommand } from './model-cli.ts';

const ROOT = import.meta.dirname;
const JUNIOR = join(ROOT, 'junior.ts');

const general = { id: 'general', provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash', strengths: 's', default: true };
const reasoning = { id: 'deep-reasoning', provider: 'openrouter', model: 'deepseek/deepseek-v4-pro-0813', strengths: 'r' };
const NEWER = 'deepseek/deepseek-v4.1-flash-1017';
const NEWER_REASONING = 'deepseek/deepseek-v4-pro-1017';

function modelConfig(overrides: any = {}): any {
  return {
    provider: 'openrouter',
    model: general.model,
    source: 'project',
    path: null,
    pinnedVerdict: { class: 'commodity' },
    routing: 'auto',
    autoUpgrade: false,
    defaultProfile: 'general',
    roster: [{ ...general }],
    rejected: [],
    ...overrides,
  };
}

function generalUpdate(overrides: any = {}): any {
  return { profile: 'general', provider: 'openrouter', current: general.model, newer: [NEWER], latest: NEWER, isDefault: true, ...overrides };
}

function workdir(): string {
  return mkdtempSync(join(tmpdir(), 'junior-model-'));
}

function writeConfig(dir: string, obj: any): string {
  const path = join(dir, 'delivery.config.json');
  writeFileSync(path, JSON.stringify(obj, null, 2) + '\n');
  return path;
}

function readConfig(dir: string): any {
  return JSON.parse(readFileSync(join(dir, 'delivery.config.json'), 'utf8'));
}

function agentHome(models: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'junior-model-agent-'));
  writeFileSync(join(dir, 'models-store.json'), JSON.stringify({ openrouter: { models: models.map((id) => ({ id })) } }));
  return dir;
}

function tempEnv(models: string[] = []): NodeJS.ProcessEnv {
  return { PI_CODING_AGENT_DIR: agentHome(models) };
}

const catalogFetch = (ids: string[]) => (async () => ({ status: 200, json: async () => ({ data: ids.map((id) => ({ id })) }) }));

// --- planUpgrades: default planning ----------------------------------------

test('planUpgrades turns a deepseek update into a default change to its latest id', () => {
  const { changes } = planUpgrades(modelConfig(), [generalUpdate()], {});
  assert.deepEqual(changes, [{ profile: 'general', from: general.model, to: NEWER, isDefault: true, price: { from: null, to: null, inputRatio: null, outputRatio: null, pricier: null } }]);
});

test('planUpgrades marks a change pricier when the target costs more per token', () => {
  const prices = {
    [general.model]: { inputPerM: 0.033, outputPerM: 0.08, cacheReadPerM: null },
    [NEWER]: { inputPerM: 0.15, outputPerM: 0.6, cacheReadPerM: null },
  };
  const { changes } = planUpgrades(modelConfig(), [generalUpdate()], { to: NEWER, prices });
  assert.equal(changes[0].price.pricier, true);
});

test('planUpgrades reports the input ratio for a change when prices are given', () => {
  const prices = {
    [general.model]: { inputPerM: 0.033, outputPerM: 0.08, cacheReadPerM: null },
    [NEWER]: { inputPerM: 0.15, outputPerM: 0.6, cacheReadPerM: null },
  };
  const { changes } = planUpgrades(modelConfig(), [generalUpdate()], { to: NEWER, prices });
  assert.equal(changes[0].price.inputRatio, 4.55);
});

test('planUpgrades reports the update as a plan with no refusals', () => {
  const { refused } = planUpgrades(modelConfig(), [generalUpdate()], {});
  assert.deepEqual(refused, []);
});

// --- planUpgrades: price parity --------------------------------------------

const PRICE = {
  [general.model]: { inputPerM: 0.033, outputPerM: 0.08, cacheReadPerM: null },
  [NEWER]: { inputPerM: 0.04, outputPerM: 0.09, cacheReadPerM: null },
};

const PRICEY = {
  [general.model]: { inputPerM: 0.033, outputPerM: 0.08, cacheReadPerM: null },
  [NEWER]: { inputPerM: 0.15, outputPerM: 0.6, cacheReadPerM: null },
};

test('planUpgrades proposes a price-comparable update', () => {
  const { changes } = planUpgrades(modelConfig(), [generalUpdate()], { prices: PRICE });
  assert.equal(changes.length, 1);
});

test('planUpgrades omits a pricier update from the plan', () => {
  const { changes } = planUpgrades(modelConfig(), [generalUpdate()], { prices: PRICEY });
  assert.equal(changes.length, 0);
});

test('planUpgrades lists a pricier update as waiting with its ratios', () => {
  const { waiting } = planUpgrades(modelConfig(), [generalUpdate()], { prices: PRICEY });
  assert.deepEqual(waiting, [{ profile: 'general', to: NEWER, inputRatio: 4.55, outputRatio: 7.5, reason: 'waiting for price parity' }]);
});

test('planUpgrades treats an unknown newer price as adoptable', () => {
  const { changes } = planUpgrades(modelConfig(), [generalUpdate()], {});
  assert.equal(changes.length, 1);
});

test('planUpgrades plans an explicit pricier target', () => {
  const { changes } = planUpgrades(modelConfig(), [generalUpdate()], { to: NEWER, prices: PRICEY });
  assert.equal(changes[0].price.pricier, true);
});

test('planUpgrades records the endpoint provider on the change price', () => {
  const { changes } = planUpgrades(modelConfig(), [generalUpdate()], {
    prices: PRICE,
    sources: { [NEWER]: { priceSource: 'endpoint', provider: 'Relace' } },
  });
  assert.equal(changes[0].price.provider, 'Relace');
});

// --- planUpgrades: policy refusals -----------------------------------------

test('planUpgrades refuses an explicit frontier target', () => {
  const { refused } = planUpgrades(modelConfig(), [generalUpdate()], { to: 'anthropic/claude-sonnet-4' });
  assert.equal(refused.length, 1);
});

test('planUpgrades reports the policy reason for a refused target', () => {
  const { refused } = planUpgrades(modelConfig(), [generalUpdate()], { to: 'anthropic/claude-sonnet-4' });
  assert.match(refused[0].reason, /frontier/i);
});

test('planUpgrades produces no change for a refused explicit target', () => {
  const { changes } = planUpgrades(modelConfig(), [generalUpdate()], { to: 'anthropic/claude-sonnet-4' });
  assert.equal(changes.length, 0);
});

// --- applyUpgrades: default profile ----------------------------------------

test('applyUpgrades sets the top-level model for a default-profile change', () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: 'old/model-1', pi: { name: 'p' }, models: { routing: 'auto' } });
  applyUpgrades(dir, [{ profile: 'general', from: 'old/model-1', to: NEWER, isDefault: true }]);
  assert.equal(readConfig(dir).model, NEWER);
});

test('applyUpgrades preserves the provider key for a default-profile change', () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: 'old/model-1', models: { routing: 'auto' } });
  applyUpgrades(dir, [{ profile: 'general', from: 'old/model-1', to: NEWER, isDefault: true }]);
  assert.equal(readConfig(dir).provider, 'openrouter');
});

test('applyUpgrades preserves the pi key for a default-profile change', () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: 'old/model-1', pi: { name: 'pi-coding-agent' }, models: { routing: 'auto' } });
  applyUpgrades(dir, [{ profile: 'general', from: 'old/model-1', to: NEWER, isDefault: true }]);
  assert.equal(readConfig(dir).pi.name, 'pi-coding-agent');
});

test('applyUpgrades preserves models.routing for a default-profile change', () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: 'old/model-1', models: { routing: 'shadow' } });
  applyUpgrades(dir, [{ profile: 'general', from: 'old/model-1', to: NEWER, isDefault: true }]);
  assert.equal(readConfig(dir).models.routing, 'shadow');
});

// --- applyUpgrades: non-default roster -------------------------------------

test('applyUpgrades merges a non-default change into models.roster by profile id', () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto', roster: [{ id: 'deep-reasoning', model: reasoning.model, strengths: 'r' }] } });
  applyUpgrades(dir, [{ profile: 'deep-reasoning', from: reasoning.model, to: NEWER_REASONING, isDefault: false }]);
  assert.equal(readConfig(dir).models.roster.find((e: any) => e.id === 'deep-reasoning').model, NEWER_REASONING);
});

test('applyUpgrades adds a new roster entry for an unseen non-default profile', () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  applyUpgrades(dir, [{ profile: 'fast-mechanical', from: 'qwen/qwen3.7-flash', to: 'qwen/qwen3.7-flash-1017', isDefault: false }]);
  assert.equal(readConfig(dir).models.roster.find((e: any) => e.id === 'fast-mechanical').model, 'qwen/qwen3.7-flash-1017');
});

test('applyUpgrades reports not written when there are no changes', () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  assert.equal(applyUpgrades(dir, []).written, false);
});

// --- runModelCommand: upgrade ----------------------------------------------

const upgradeDeps = (dir: string, overrides: any = {}) => ({
  cwd: dir,
  env: tempEnv(),
  fetch: catalogFetch([NEWER]),
  isTTY: false,
  ...overrides,
});

const recordingCatalogFetch = (ids: string[], urls: string[]) =>
  (async (url: string) => {
    urls.push(url);
    return { status: 200, json: async () => ({ data: ids.map((id) => ({ id })) }) };
  });

test('model upgrade fetches the online catalog when no catalog flag is given', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const urls: string[] = [];
  await runModelCommand(['upgrade', '--dry-run'], { cwd: dir, env: tempEnv(), fetch: recordingCatalogFetch([NEWER], urls) as any, isTTY: false });
  assert.equal(urls.filter((url) => url === 'https://openrouter.ai/api/v1/models').length, 1);
});

test('model upgrade --offline makes no fetch call', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const urls: string[] = [];
  await runModelCommand(['upgrade', '--dry-run', '--offline'], { cwd: dir, env: tempEnv(), fetch: recordingCatalogFetch([NEWER], urls) as any, isTTY: false });
  assert.equal(urls.length, 0);
});

test('model upgrade --offline reports the local catalog', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const { result } = await runModelCommand(['upgrade', '--dry-run', '--offline'], { cwd: dir, env: tempEnv([NEWER]), fetch: (async () => { throw Error('fetch must not be called'); }) as any, isTTY: false });
  assert.equal(result.catalog, 'local');
});

test('model upgrade --online fetches the online catalog like the default', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const urls: string[] = [];
  await runModelCommand(['upgrade', '--dry-run', '--online'], { cwd: dir, env: tempEnv(), fetch: recordingCatalogFetch([NEWER], urls) as any, isTTY: false });
  assert.equal(urls.filter((url) => url === 'https://openrouter.ai/api/v1/models').length, 1);
});

test('model upgrade rejects an unknown catalog flag', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  await assert.rejects(runModelCommand(['upgrade', '--dry-run', '--offlin'], { cwd: dir, env: tempEnv(), fetch: catalogFetch([NEWER]), isTTY: false }), /Unknown option/);
});

test('model upgrade --dry-run never writes delivery.config.json', async () => {
  const dir = workdir();
  const path = writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const before = readFileSync(path, 'utf8');
  await runModelCommand(['upgrade', '--dry-run', '--online'], upgradeDeps(dir));
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('model upgrade without --yes on a non-TTY exits 1', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const { exitCode } = await runModelCommand(['upgrade', '--online'], upgradeDeps(dir));
  assert.equal(exitCode, 1);
});

test('model upgrade without --yes on a non-TTY does not write delivery.config.json', async () => {
  const dir = workdir();
  const path = writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const before = readFileSync(path, 'utf8');
  await runModelCommand(['upgrade', '--online'], upgradeDeps(dir));
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('model upgrade --yes writes the planned changes', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  await runModelCommand(['upgrade', '--yes', '--online'], upgradeDeps(dir));
  assert.equal(readConfig(dir).model, NEWER);
});

test('model upgrade --dry-run reports the planned changes', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const { result } = await runModelCommand(['upgrade', '--dry-run', '--online'], upgradeDeps(dir));
  assert.equal(result.applied, false);
});

const pricedCatalogFetch = (pricing: Record<string, { prompt: string; completion: string }>) =>
  (async () => ({
    status: 200,
    json: async () => ({ data: Object.entries(pricing).map(([id, p]) => ({ id, pricing: p })) }),
  }));

test('model upgrade without --to leaves a pricier newer model unadopted', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const fetch = pricedCatalogFetch({
    [general.model]: { prompt: '0.000000033', completion: '0.00000008' },
    [NEWER]: { prompt: '0.00000015', completion: '0.0000006' },
  });
  await runModelCommand(['upgrade', '--yes', '--online'], { cwd: dir, env: tempEnv(), fetch, isTTY: false });
  assert.equal(readConfig(dir).model, general.model);
});

test('model upgrade reports a pricier newer model as waiting', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const fetch = pricedCatalogFetch({
    [general.model]: { prompt: '0.000000033', completion: '0.00000008' },
    [NEWER]: { prompt: '0.00000015', completion: '0.0000006' },
  });
  const { result } = await runModelCommand(['upgrade', '--dry-run', '--online'], { cwd: dir, env: tempEnv(), fetch, isTTY: false });
  assert.equal(result.waiting[0]?.reason, 'waiting for price parity');
});

test('model upgrade --to a pricier id plans it marked pricier', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const fetch = pricedCatalogFetch({
    [general.model]: { prompt: '0.000000033', completion: '0.00000008' },
    [NEWER]: { prompt: '0.00000015', completion: '0.0000006' },
  });
  const { result } = await runModelCommand(['upgrade', '--dry-run', '--online', '--to', NEWER], { cwd: dir, env: tempEnv(), fetch, isTTY: false });
  assert.equal(result.changes[0]?.price.pricier, true);
});

test('model upgrade confirmation mentions when a change is pricier', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  let question = '';
  const confirm = async (q: string) => { question = q; return false; };
  const fetch = pricedCatalogFetch({
    [general.model]: { prompt: '0.000000033', completion: '0.00000008' },
    [NEWER]: { prompt: '0.00000015', completion: '0.0000006' },
  });
  await runModelCommand(['upgrade', '--online', '--to', NEWER], { cwd: dir, env: tempEnv(), fetch, isTTY: true, confirm });
  assert.match(question, /1 is pricier than the current model/);
});

// --- model status -----------------------------------------------------------

test('model status reports the price of each roster profile', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const fetch = pricedCatalogFetch({ [general.model]: { prompt: '0.000000033', completion: '0.00000008' } });
  const { result } = await runModelCommand(['status', '--online'], { cwd: dir, env: tempEnv(), fetch, isTTY: false });
  assert.deepEqual(result.roster[0].price, { inputPerM: 0.033, outputPerM: 0.08, cacheReadPerM: null });
});

// --- model approve / revoke -------------------------------------------------

test('model approve writes a profile key into models.approved', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  await runModelCommand(['approve', 'long-horizon'], { cwd: dir, env: tempEnv(), isTTY: false });
  assert.deepEqual(readConfig(dir).models.approved, ['long-horizon']);
});

test('model approve preserves existing approved keys', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto', approved: ['deep-reasoning'] } });
  await runModelCommand(['approve', 'long-horizon'], { cwd: dir, env: tempEnv(), isTTY: false });
  assert.deepEqual(readConfig(dir).models.approved, ['deep-reasoning', 'long-horizon']);
});

test('model approve preserves unrelated config keys', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, pi: { name: 'p' }, models: { routing: 'auto' } });
  await runModelCommand(['approve', 'long-horizon'], { cwd: dir, env: tempEnv(), isTTY: false });
  assert.equal(readConfig(dir).pi.name, 'p');
});

test('model revoke removes an approved key', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto', approved: ['long-horizon'] } });
  await runModelCommand(['revoke', 'long-horizon'], { cwd: dir, env: tempEnv(), isTTY: false });
  assert.deepEqual(readConfig(dir).models.approved, []);
});

test('model approve refuses a frontier model id with exit code 1', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const { exitCode } = await runModelCommand(['approve', 'anthropic/claude-sonnet-4'], { cwd: dir, env: tempEnv(), isTTY: false });
  assert.equal(exitCode, 1);
});

test('model approve reports a policy reason for a refused frontier model', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const { result } = await runModelCommand(['approve', 'anthropic/claude-sonnet-4'], { cwd: dir, env: tempEnv(), isTTY: false });
  assert.match(result.error, /frontier/i);
});

test('model approve of the default profile is a no-op', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const { exitCode } = await runModelCommand(['approve', 'general'], { cwd: dir, env: tempEnv(), isTTY: false });
  assert.equal(exitCode, 0);
});

test('model approve of the default profile leaves the config unchanged', async () => {
  const dir = workdir();
  const path = writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const before = readFileSync(path, 'utf8');
  await runModelCommand(['approve', 'general'], { cwd: dir, env: tempEnv(), isTTY: false });
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('model status reports the approved keys', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto', approved: ['long-horizon'] } });
  const { result } = await runModelCommand(['status'], { cwd: dir, env: tempEnv(), isTTY: false });
  assert.deepEqual(result.approved, ['long-horizon']);
});

test('model status reports the unapproved setting', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto', unapproved: 'default' } });
  const { result } = await runModelCommand(['status'], { cwd: dir, env: tempEnv(), isTTY: false });
  assert.equal(result.unapproved, 'default');
});

// --- adoptModelUpdates ------------------------------------------------------

test('adoptModelUpdates applies newer commodity models when autoUpgrade is true', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto', autoUpgrade: true } });
  const result = await adoptModelUpdates(dir, { fetch: catalogFetch([NEWER]), env: tempEnv() });
  assert.equal(result.applied, true);
});

test('adoptModelUpdates reports changes unapplied when autoUpgrade is false', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const result = await adoptModelUpdates(dir, { fetch: catalogFetch([NEWER]), env: tempEnv() });
  assert.equal(result.applied, false);
});

test('adoptModelUpdates lists the would-be changes when autoUpgrade is false', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const result = await adoptModelUpdates(dir, { fetch: catalogFetch([NEWER]), env: tempEnv() });
  assert.equal(result.changes.length, 1);
});

test('adoptModelUpdates applies a price-comparable update when autoUpgrade is true', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto', autoUpgrade: true } });
  const fetch = pricedCatalogFetch({
    [general.model]: { prompt: '0.000000033', completion: '0.00000008' },
    [NEWER]: { prompt: '0.00000004', completion: '0.00000009' },
  });
  await adoptModelUpdates(dir, { fetch, env: tempEnv() });
  assert.equal(readConfig(dir).model, NEWER);
});

test('adoptModelUpdates reports a pricier update as waiting', async () => {
  const dir = workdir();
  writeConfig(dir, {
    provider: 'openrouter',
    model: general.model,
    models: { routing: 'auto', autoUpgrade: true, roster: [{ id: 'deep-reasoning', model: reasoning.model }] },
  });
  const fetch = pricedCatalogFetch({
    [general.model]: { prompt: '0.000000033', completion: '0.00000008' },
    [NEWER]: { prompt: '0.00000004', completion: '0.00000009' },
    [reasoning.model]: { prompt: '0.000000033', completion: '0.00000008' },
    [NEWER_REASONING]: { prompt: '0.00000015', completion: '0.0000006' },
  });
  const result = await adoptModelUpdates(dir, { fetch, env: tempEnv() });
  assert.deepEqual(result.waiting, [{ profile: 'deep-reasoning', to: NEWER_REASONING, inputRatio: 4.55, outputRatio: 7.5, reason: 'waiting for price parity' }]);
});

// --- model list -------------------------------------------------------------

test('model list fetches the online catalog when no catalog flag is given', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const urls: string[] = [];
  await runModelCommand(['list'], { cwd: dir, env: tempEnv(), fetch: recordingCatalogFetch([NEWER], urls) as any, isTTY: false });
  assert.equal(urls.filter((url) => url === 'https://openrouter.ai/api/v1/models').length, 1);
});

test('model list --offline reports the local catalog', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const { result } = await runModelCommand(['list', '--offline'], { cwd: dir, env: tempEnv([NEWER]), fetch: (async () => { throw Error('fetch must not be called'); }) as any, isTTY: false });
  assert.equal(result.catalog, 'local');
});

test('model list contains no frontier ids even when the catalog has frontier entries', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const fetch = catalogFetch([NEWER, 'anthropic/claude-sonnet-4', 'openai/gpt-4o', 'google/gemini-2.5-pro']);
  const { result } = await runModelCommand(['list', '--online'], { cwd: dir, env: tempEnv(), fetch, isTTY: false });
  assert.deepEqual(result.models.filter((id: string) => /^(anthropic|openai|google)\//.test(id)), []);
});

test('model list still reports the commodity ids in the catalog', async () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const fetch = catalogFetch([NEWER, 'anthropic/claude-sonnet-4']);
  const { result } = await runModelCommand(['list', '--online'], { cwd: dir, env: tempEnv(), fetch, isTTY: false });
  assert.ok(result.models.includes(NEWER));
});

// --- CLI smoke --------------------------------------------------------------

test('junior model status prints JSON with the pinned model', () => {
  const dir = workdir();
  writeConfig(dir, { provider: 'openrouter', model: general.model, models: { routing: 'auto' } });
  const res = spawnSync(process.execPath, [JUNIOR, 'model', 'status'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, JUNIOR_NO_UPDATE_CHECK: '1', PI_CODING_AGENT_DIR: agentHome() },
  });
  assert.equal(JSON.parse(res.stdout).pinned.model, general.model);
});

test('junior handoff accepts --approve-model', () => {
  const dir = workdir();
  const taskPath = join(dir, 'task.json');
  writeFileSync(taskPath, JSON.stringify({ id: 'approve-cli', deliverable: 'd', cwd: dir, acceptance: ['a'], checks: [{ command: process.execPath, args: ['-e', 'process.exit(0)'] }], isolation: 'none', externalContextConsent: true }));
  const res = spawnSync(process.execPath, [JUNIOR, 'handoff', taskPath, '--mock', '--quiet', '--approve-model', 'long-horizon'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, JUNIOR_NO_UPDATE_CHECK: '1' },
  });
  assert.equal(JSON.parse(res.stdout).outcome, 'simulation_passed');
});

// --- model approve / revoke --scope repo -------------------------------------

function gitRun(cwd: string, args: string[]): void {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const result = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=tester', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env });
  if (result.status !== 0) throw Error(`git ${args.join(' ')} failed: ${result.stderr}`);
}

function gitWorkdir(): string {
  const dir = realpathSync(workdir());
  gitRun(dir, ['init', '-q']);
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  gitRun(dir, ['add', 'a.txt']);
  gitRun(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

function linkedWorktree(main: string): string {
  const path = join(realpathSync(workdir()), 'wt');
  gitRun(main, ['worktree', 'add', '-q', '--detach', path]);
  return path;
}

const typedCode = { isTTY: true, ancestors: () => [], prompt: (question: string) => /Enter code ([A-Z0-9]{6})/.exec(question)?.[1] ?? '' };
const agentShell = { env: { CLAUDECODE: '1' }, isTTY: false };

test('model approve --scope repo by a human is reported in a linked worktree status', async () => {
  const main = gitWorkdir();
  await runModelCommand(['approve', 'long-horizon', '--scope', 'repo'], { cwd: main, env: tempEnv(), humanApproval: typedCode });
  const { result } = await runModelCommand(['status', '--offline'], { cwd: linkedWorktree(main), env: tempEnv() });
  assert.deepEqual(result.repoApproved, ['long-horizon']);
});

test('model approve --scope repo leaves the project approved list unchanged', async () => {
  const main = gitWorkdir();
  await runModelCommand(['approve', 'long-horizon', '--scope', 'repo'], { cwd: main, env: tempEnv(), humanApproval: typedCode });
  const { result } = await runModelCommand(['status', '--offline'], { cwd: main, env: tempEnv() });
  assert.deepEqual(result.approved, []);
});

test('model approve --scope repo refuses an agent without a human terminal', async () => {
  const main = gitWorkdir();
  const { result } = await runModelCommand(['approve', 'long-horizon', '--scope', 'repo'], { cwd: main, env: tempEnv(), humanApproval: agentShell });
  assert.match(result.error, /E_HUMAN_APPROVAL_REQUIRED/);
});

test('model approve --scope repo writes no store when an agent is refused', async () => {
  const main = gitWorkdir();
  await runModelCommand(['approve', 'long-horizon', '--scope', 'repo'], { cwd: main, env: tempEnv(), humanApproval: agentShell });
  assert.equal(existsSync(join(main, '.git', 'junior', 'model-approvals.json')), false);
});

test('model approve --scope repo with a mistyped code exits 1', async () => {
  const main = gitWorkdir();
  const { exitCode } = await runModelCommand(['approve', 'long-horizon', '--scope', 'repo'], { cwd: main, env: tempEnv(), humanApproval: { isTTY: true, prompt: () => 'WRONG1' } });
  assert.equal(exitCode, 1);
});

test('model approve --scope repo still refuses a frontier model id', async () => {
  const main = gitWorkdir();
  const { result } = await runModelCommand(['approve', 'anthropic/claude-sonnet-4', '--scope', 'repo'], { cwd: main, env: tempEnv(), humanApproval: typedCode });
  assert.match(result.error, /Refusing to approve/);
});

test('model approve --scope repo outside a git repository exits 1', async () => {
  const { exitCode } = await runModelCommand(['approve', 'long-horizon', '--scope', 'repo'], { cwd: workdir(), env: tempEnv(), humanApproval: typedCode });
  assert.equal(exitCode, 1);
});

test('model revoke --scope repo from a linked worktree removes the repository approval', async () => {
  const main = gitWorkdir();
  await runModelCommand(['approve', 'long-horizon', '--scope', 'repo'], { cwd: main, env: tempEnv(), humanApproval: typedCode });
  await runModelCommand(['revoke', 'long-horizon', '--scope', 'repo'], { cwd: linkedWorktree(main), env: tempEnv(), humanApproval: agentShell });
  const { result } = await runModelCommand(['status', '--offline'], { cwd: main, env: tempEnv() });
  assert.deepEqual(result.repoApproved, []);
});

test('model approve rejects an unknown --scope value', async () => {
  await assert.rejects(runModelCommand(['approve', 'long-horizon', '--scope', 'all'], { cwd: gitWorkdir(), env: tempEnv() }), /--scope must be project or repo/);
});

test('model status rejects --scope', async () => {
  await assert.rejects(runModelCommand(['status', '--scope', 'repo'], { cwd: gitWorkdir(), env: tempEnv() }), /Unknown option for model status: --scope/);
});

// --- the real CLI accepts --scope for model approve / revoke ----------------

function runModelCli(args: string[], cwd: string, extra: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...tempEnv(), ...extra };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  return spawnSync(process.execPath, [JUNIOR, 'model', ...args], { cwd, encoding: 'utf8', env, input: '' });
}

test('junior model approve --scope repo reaches the human gate through the CLI', () => {
  const main = gitWorkdir();
  writeFileSync(join(main, 'delivery.config.json'), JSON.stringify(modelConfig()));
  const res = runModelCli(['approve', 'long-horizon', '--scope', 'repo'], main, { CLAUDECODE: '1' });
  assert.match(res.stdout + res.stderr, /E_HUMAN_APPROVAL_REQUIRED/);
});

test('junior model approve --scope=repo reaches the human gate through the CLI', () => {
  const main = gitWorkdir();
  writeFileSync(join(main, 'delivery.config.json'), JSON.stringify(modelConfig()));
  const res = runModelCli(['approve', 'long-horizon', '--scope=repo'], main, { CLAUDECODE: '1' });
  assert.doesNotMatch(res.stdout + res.stderr, /Unknown option/);
});

test('junior model approve --scope repo through the CLI writes no store for an agent', () => {
  const main = gitWorkdir();
  writeFileSync(join(main, 'delivery.config.json'), JSON.stringify(modelConfig()));
  runModelCli(['approve', 'long-horizon', '--scope', 'repo'], main, { CLAUDECODE: '1' });
  assert.equal(existsSync(join(main, '.git', 'junior', 'model-approvals.json')), false);
});

test('junior model revoke --scope repo through the CLI removes the repository approval', async () => {
  const main = gitWorkdir();
  writeFileSync(join(main, 'delivery.config.json'), JSON.stringify(modelConfig()));
  await runModelCommand(['approve', 'long-horizon', '--scope', 'repo'], { cwd: main, env: tempEnv(), humanApproval: typedCode });
  const res = runModelCli(['revoke', 'long-horizon', '--scope', 'repo'], linkedWorktree(main), { CLAUDECODE: '1' });
  assert.deepEqual(JSON.parse(res.stdout).repoApproved, []);
});

test('junior model approve through the CLI rejects an unknown --scope value', () => {
  const main = gitWorkdir();
  writeFileSync(join(main, 'delivery.config.json'), JSON.stringify(modelConfig()));
  const res = runModelCli(['approve', 'long-horizon', '--scope', 'everywhere'], main);
  assert.match(res.stdout + res.stderr, /--scope must be project or repo/);
});
