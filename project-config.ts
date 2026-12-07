// #311: one reader for the project configuration.
//
// `delivery.config.json` is the committed team configuration; `delivery.local.json`
// is an untracked personal overlay (gitignored by `junior init`). The overlay is
// merged over the project file key by key: plain objects merge recursively, any
// other value (array, string, number, boolean, null) replaces the project value.
// `sources` names the file that supplied every leaf, by dotted path, so
// `junior doctor` can show where a value came from.
//
// Readers never throw: an unreadable or malformed file is listed in `errors` and
// contributes nothing. A caller that used to refuse malformed JSON keeps doing so
// by checking `errors` for its own key.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PROJECT_CONFIG_FILE = 'delivery.config.json';
export const LOCAL_CONFIG_FILE = 'delivery.local.json';

export type ConfigSource = 'project' | 'local';

export interface ConfigFileError {
  source: ConfigSource;
  path: string;
  message: string;
}

export interface ProjectConfig {
  /** The merged configuration (local over project). */
  config: Record<string, unknown>;
  /** Dotted path of every leaf value to the file that supplied it. */
  sources: Record<string, ConfigSource>;
  /** Absolute paths of both files, whether or not they exist. */
  paths: { project: string; local: string };
  /** Which files were present. */
  present: { project: boolean; local: boolean };
  /** Unreadable or malformed files; they contribute nothing to `config`. */
  errors: ConfigFileError[];
}

/**
 * Top-level keys that are personal or machine settings. A writer of one of these
 * keys targets `delivery.local.json` when that file exists (see `configWritePath`).
 * Every other key is team policy and belongs in `delivery.config.json`.
 */
export const PERSONAL_CONFIG_KEYS: ReadonlySet<string> = new Set(['provider', 'model', 'pi', 'jev', 'machine']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readConfigFile(path: string, source: ConfigSource, errors: ConfigFileError[]): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    errors.push({ source, path, message: `could not read ${path}: ${(error as Error).message}` });
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    errors.push({ source, path, message: `${path} is not valid JSON: ${(error as Error).message}` });
    return null;
  }
  if (!isPlainObject(parsed)) {
    errors.push({ source, path, message: `${path} must contain a JSON object` });
    return null;
  }
  return parsed;
}

function recordSources(value: unknown, prefix: string, source: ConfigSource, sources: Record<string, ConfigSource>): void {
  if (isPlainObject(value) && Object.keys(value).length > 0) {
    for (const [key, child] of Object.entries(value)) recordSources(child, prefix ? `${prefix}.${key}` : key, source, sources);
    return;
  }
  for (const existing of Object.keys(sources)) {
    if (existing === prefix || existing.startsWith(`${prefix}.`)) delete sources[existing];
  }
  sources[prefix] = source;
}

function mergeInto(target: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(overlay)) {
    const base = merged[key];
    merged[key] = isPlainObject(base) && isPlainObject(value) ? mergeInto(base, value) : value;
  }
  return merged;
}

/**
 * Merge an already-parsed project document with an already-parsed local overlay
 * using the same rules as `readProjectConfig`, for callers that read files
 * through their own injected file system.
 */
export function mergeProjectConfig(project: Record<string, unknown> | null, local: Record<string, unknown> | null): Record<string, unknown> {
  return mergeInto(project ?? {}, local ?? {});
}

/** Read and merge `delivery.config.json` and `delivery.local.json` under `root`. */
export function readProjectConfig(root: string): ProjectConfig {
  const paths = { project: join(root, PROJECT_CONFIG_FILE), local: join(root, LOCAL_CONFIG_FILE) };
  const errors: ConfigFileError[] = [];
  const project = readConfigFile(paths.project, 'project', errors);
  const local = readConfigFile(paths.local, 'local', errors);
  const sources: Record<string, ConfigSource> = {};
  for (const [key, value] of Object.entries(project ?? {})) recordSources(value, key, 'project', sources);
  for (const [key, value] of Object.entries(local ?? {})) recordSources(value, key, 'local', sources);
  return {
    config: mergeInto(project ?? {}, local ?? {}),
    sources,
    paths,
    present: { project: existsSync(paths.project), local: existsSync(paths.local) },
    errors,
  };
}

/** The merged value of one top-level key, or undefined. */
export function projectConfigValue(root: string, key: string): unknown {
  return readProjectConfig(root).config[key];
}

/**
 * The file a writer of top-level `key` should update: `delivery.local.json` for a
 * personal key when that file exists, otherwise `delivery.config.json` (the
 * behaviour before #311, so projects without an overlay are unchanged).
 */
export function configWritePath(root: string, key: string): string {
  const local = join(root, LOCAL_CONFIG_FILE);
  return PERSONAL_CONFIG_KEYS.has(key) && existsSync(local) ? local : join(root, PROJECT_CONFIG_FILE);
}
