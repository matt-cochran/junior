// Behavioral tests for the layered project configuration seam (#311).
//
// Each scenario drives the public seam over a temporary checkout and asserts
// one observable outcome: the merged value, its source, a reported error, or
// the file a writer should target.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_CONFIG_FILE,
  PROJECT_CONFIG_FILE,
  configWritePath,
  readProjectConfig,
} from './project-config.ts';

function project(t: any): string {
  const root = mkdtempSync(join(tmpdir(), 'junior-project-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root: string, name: string, value: unknown): void {
  writeFileSync(join(root, name), typeof value === 'string' ? value : JSON.stringify(value));
}

test('readProjectConfig merges a local scalar over the project value', (t) => {
  const root = project(t);
  write(root, PROJECT_CONFIG_FILE, { adr: { gate: 'advisory' } });
  write(root, LOCAL_CONFIG_FILE, { adr: { gate: 'off' } });
  assert.equal((readProjectConfig(root).config.adr as any).gate, 'off');
});

test('readProjectConfig merges plain objects key by key', (t) => {
  const root = project(t);
  write(root, PROJECT_CONFIG_FILE, { adr: { dir: 'docs/adr', gate: 'enforce' } });
  write(root, LOCAL_CONFIG_FILE, { adr: { gate: 'advisory' } });
  assert.deepEqual(readProjectConfig(root).config.adr, { dir: 'docs/adr', gate: 'advisory' });
});

test('readProjectConfig replaces an array instead of merging it', (t) => {
  const root = project(t);
  write(root, PROJECT_CONFIG_FILE, { adr: { exclude: ['a/**', 'b/**'] } });
  write(root, LOCAL_CONFIG_FILE, { adr: { exclude: ['c/**'] } });
  assert.deepEqual((readProjectConfig(root).config.adr as any).exclude, ['c/**']);
});

test('readProjectConfig reports the file that supplied an overridden leaf', (t) => {
  const root = project(t);
  write(root, PROJECT_CONFIG_FILE, { adr: { gate: 'enforce' } });
  write(root, LOCAL_CONFIG_FILE, { adr: { gate: 'off' } });
  assert.equal(readProjectConfig(root).sources['adr.gate'], 'local');
});

test('readProjectConfig reports the project file for an untouched leaf', (t) => {
  const root = project(t);
  write(root, PROJECT_CONFIG_FILE, { adr: { dir: 'docs/adr', gate: 'enforce' } });
  write(root, LOCAL_CONFIG_FILE, { adr: { gate: 'off' } });
  assert.equal(readProjectConfig(root).sources['adr.dir'], 'project');
});

test('readProjectConfig reports both absolute file paths', (t) => {
  const root = project(t);
  assert.deepEqual(readProjectConfig(root).paths, {
    project: join(root, PROJECT_CONFIG_FILE),
    local: join(root, LOCAL_CONFIG_FILE),
  });
});

test('readProjectConfig reports which files were present', (t) => {
  const root = project(t);
  write(root, LOCAL_CONFIG_FILE, '{}');
  assert.deepEqual(readProjectConfig(root).present, { project: false, local: true });
});

test('readProjectConfig reports malformed JSON and contributes no values from it', (t) => {
  const root = project(t);
  write(root, PROJECT_CONFIG_FILE, '{not json');
  const result = readProjectConfig(root);
  assert.equal(result.errors[0]?.source, 'project');
  assert.deepEqual(result.config, {});
});

test('readProjectConfig reports a non-object document as an error', (t) => {
  const root = project(t);
  write(root, LOCAL_CONFIG_FILE, '[]');
  assert.match(readProjectConfig(root).errors[0]?.message ?? '', /must contain a JSON object/);
});

test('configWritePath targets the local file for a personal key when it exists', (t) => {
  const root = project(t);
  write(root, LOCAL_CONFIG_FILE, '{}');
  assert.equal(configWritePath(root, 'model'), join(root, LOCAL_CONFIG_FILE));
});

test('configWritePath keeps a personal key in the project file when no local file exists', (t) => {
  const root = project(t);
  assert.equal(configWritePath(root, 'model'), join(root, PROJECT_CONFIG_FILE));
});

test('configWritePath targets the project file for a team key even when a local file exists', (t) => {
  const root = project(t);
  write(root, LOCAL_CONFIG_FILE, '{}');
  assert.equal(configWritePath(root, 'adr'), join(root, PROJECT_CONFIG_FILE));
});

test('readProjectConfig reports no files for an empty checkout', (t) => {
  const root = project(t);
  assert.deepEqual(readProjectConfig(root).present, { project: false, local: false });
});
