// ---------------------------------------------------------------------------
// ADR project configuration for Junior (ADR 0018 R1, R2).
//
// The ADR directory, document format and gate are project configuration in the
// `adr` block of `delivery.config.json`. Detection only proposes a value; the
// CLI confirms it with the user before `writeAdrConfig` records it. A default
// gate of `enforce` is proposed only when the collection already holds at least
// one accepted decision, because ADR-0003 requires an explicit opt-in before a
// Jev verdict may gate an action.
//
// This module is pure project inspection plus the one config writer. It never
// writes an ADR, a ledger entry or any other file.
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import { LEDGER_PATH } from './adr-ledger.ts';
import { join } from 'node:path';
import {
  ADR_PREFIX_FILE_PATTERN,
  adrFilePattern,
  adrIdFromFileName,
  globToRegExp,
  parseAdr,
} from './adr.ts';
import { LOCAL_CONFIG_FILE, PROJECT_CONFIG_FILE, configWritePath, readProjectConfig, type ConfigFileError } from './project-config.ts';

export { adrFilePattern, adrIdFromFileName } from './adr.ts';

export type AdrFormat = 'junior' | 'madr' | 'nygard';
export type AdrGate = 'enforce' | 'advisory' | 'off';

export interface AdrConfig {
  dir: string;
  format: AdrFormat;
  gate: AdrGate;
  /** Regular expression selecting ADR files; the `number` named group supplies the id. */
  filePattern?: string;
  minConfidence?: number;
  /** Uncertain (low-confidence) findings also block under enforce. Default false: only likely contradictions block. */
  flagUncertain?: boolean;
  /** NO_DISCRIMINATION checks at least this many cells before comparing the ratio. Default 10. */
  minDiscriminationCells?: number;
  /** NO_DISCRIMINATION fires when uncertain/checked reaches this ratio. Default 0.9. */
  maxUncertainRatio?: number;
  /** #291: extra globs whose files a check never judges, added to DEFAULT_ADR_EXCLUDE. */
  exclude?: string[];
  /** #291: false drops DEFAULT_ADR_EXCLUDE so only `exclude` applies. Default true. */
  excludeDefaults?: boolean;
  /** #291: above this many planned per-file cells, path-scoped pairs go through the lexical pre-filter. Default 500. */
  prefilterCells?: number;
  /** ADR 0019: judge each rule's examples first and skip rules the judge cannot tell apart. Default true. */
  calibrate?: boolean;
  /** ADR 0019: run a rule's deterministic checks before the judge. Default true. */
  compiled?: boolean;
  /** ADR 0019: how (rule, subject) pairs are selected before conformance. Default auto. */
  pairSelection?: AdrPairSelection;
  /** ADR 0019: above this many pairs, auto selection runs subject-major (reverse). Default 400. */
  reverseThreshold?: number;
}

export type AdrPairSelection = 'auto' | 'relevance' | 'reverse' | 'off';
const PAIR_SELECTIONS: ReadonlySet<AdrPairSelection> = new Set(['auto', 'relevance', 'reverse', 'off']);

/**
 * #291: generated, vendored, build-output and lock files. An ADR rule judged
 * against them only produces uncertain cells, so a check skips them by default.
 * Matching is case-insensitive (`Generated.cs`, `generated.cs`).
 */
export const DEFAULT_ADR_EXCLUDE: readonly string[] = [
  '**/node_modules/**',
  '**/vendor/**',
  '**/dist/**',
  '**/generated/**',
  '**/__generated__/**',
  '**/generated.*',
  '**/*.generated.*',
  '**/*.g.cs',
  '**/*.g.i.cs',
  '**/*.designer.cs',
  '**/*.min.js',
  '**/*.min.css',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/bun.lockb',
  '**/Cargo.lock',
  '**/Gemfile.lock',
  '**/poetry.lock',
  '**/Pipfile.lock',
  '**/uv.lock',
  '**/composer.lock',
  '**/go.sum',
  '**/packages.lock.json',
  '**/wwwroot/openapi*.json',
  '**/openapi-generator/**',
  '**/*.openapi-generator.*',
  '**/openapi-generated/**',
];

export const ADR_REPORT_DIR = '.delivery/adr-check';

export function isAdrCheckArtifact(path: string): boolean {
  return path === LEDGER_PATH || path === ADR_REPORT_DIR || path.startsWith(`${ADR_REPORT_DIR}/`);
}

/** The exclude globs a check applies under `config`. */
export function adrExcludePatterns(config: Pick<AdrConfig, 'exclude' | 'excludeDefaults'>): string[] {
  return [...(config.excludeDefaults === false ? [] : DEFAULT_ADR_EXCLUDE), ...(config.exclude ?? [])];
}

/** Expand `{a,b}` alternatives in a glob; unknown or malformed braces stay literal. */
function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf('{');
  if (open < 0) return [pattern];
  let depth = 0;
  let close = -1;
  for (let i = open; i < pattern.length; i += 1) {
    if (pattern[i] === '{') depth += 1;
    else if (pattern[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return [pattern];
  const choices: string[] = [];
  let start = open + 1;
  depth = 0;
  for (let i = start; i < close; i += 1) {
    if (pattern[i] === '{') depth += 1;
    else if (pattern[i] === '}') depth -= 1;
    else if (pattern[i] === ',' && depth === 0) {
      choices.push(pattern.slice(start, i));
      start = i + 1;
    }
  }
  choices.push(pattern.slice(start, close));
  if (choices.length < 2) return [pattern];
  return choices.flatMap((choice) => expandBraces(`${pattern.slice(0, open)}${choice}${pattern.slice(close + 1)}`));
}

export type ExcludeMatcher = ((path: string) => boolean) & { readonly disabled: boolean };

/** A predicate matching any of `patterns` against a repository-relative path, ignoring case. */
export function excludeMatcher(patterns: readonly string[]): ExcludeMatcher {
  const compiled = patterns.flatMap((pattern) => expandBraces(pattern)).map((pattern) => {
    const entry = pattern.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    if (entry.endsWith('/') && !/[*?[]/.test(entry)) return new RegExp(`${globToRegExp(`${entry}**`).source}`, 'i');
    return new RegExp(globToRegExp(entry).source, 'i');
  });
  const matcher = (path: string) => {
    const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    return compiled.some((pattern) => pattern.test(normalized));
  };
  return Object.assign(matcher, { disabled: patterns.length === 0 });
}

/** #310.3: generators label their output in the file head. */
export function hasGeneratedHeader(text: string): boolean {
  const head = text.split(/\r?\n/, 20).join('\n');
  return /Generated by:\s*https:\/\/openapi-generator\.tech/i.test(head)
    || /<auto-generated/i.test(head)
    || /@generated/i.test(head);
}

export interface AdrPatternConfig {
  filePattern?: string;
}

export interface AdrDirDetection {
  /** Directory relative to the project root. */
  dir: string;
  source: '.adr-dir' | 'default-path';
}

const DEFAULT_ADR_DIRS = ['docs/adr', 'docs/decisions', 'doc/architecture/decisions', 'adr', 'architecture/decisions'];
const FORMATS = new Set<AdrFormat>(['junior', 'madr', 'nygard']);
const GATES = new Set<AdrGate>(['enforce', 'advisory', 'off']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDirectory(path: string): boolean {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function normalizeRelative(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') || '.';
}

function markdownFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.md')).sort();
  } catch {
    return [];
  }
}

function adrFiles(dir: string, config?: AdrPatternConfig): string[] {
  const pattern = adrFilePattern(config);
  return markdownFiles(dir).filter((name) => adrIdFromFileName(name, pattern) !== null);
}

function readIfPresent(path: string): string | null {
  try {
    return fs.readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** The message an unreadable project or local config used to produce. */
function configErrorMessage(error: ConfigFileError): string {
  const file = error.path.endsWith(LOCAL_CONFIG_FILE) ? LOCAL_CONFIG_FILE : PROJECT_CONFIG_FILE;
  const invalid = ' is not valid JSON: ';
  const at = error.message.indexOf(invalid);
  if (at >= 0) return `${file} is not valid JSON: ${error.message.slice(at + invalid.length)}`;
  if (error.message.endsWith('must contain a JSON object')) return `${file} must contain a JSON object`;
  return error.message;
}

function nonEmptyStringField(block: Record<string, unknown>, key: string, message: string): string {
  const value = block[key];
  if (typeof value !== 'string' || value.trim() === '') throw new Error(message);
  return value;
}

function enumField<T extends string>(block: Record<string, unknown>, key: string, allowed: ReadonlySet<T>, message: string): T {
  const value = block[key];
  if (typeof value !== 'string' || !allowed.has(value as T)) throw new Error(message);
  return value as T;
}

function optionalNumberField(
  block: Record<string, unknown>,
  key: string,
  min: number,
  max: number | null,
  message: string,
): number | undefined {
  if (block[key] === undefined) return undefined;
  const value = block[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || (max !== null && value > max)) {
    throw new Error(message);
  }
  return value;
}

function optionalBooleanField(block: Record<string, unknown>, key: string, message: string): boolean | undefined {
  if (block[key] === undefined) return undefined;
  if (typeof block[key] !== 'boolean') throw new Error(message);
  return block[key];
}

function optionalStringListField(block: Record<string, unknown>, key: string, message: string): string[] | undefined {
  if (block[key] === undefined) return undefined;
  const value = block[key];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    throw new Error(message);
  }
  return [...value] as string[];
}

function optionalFilePattern(block: Record<string, unknown>): string | undefined {
  if (block.filePattern === undefined) return undefined;
  if (typeof block.filePattern !== 'string') {
    throw new Error("adr.filePattern must be a regular expression with a named group 'number'");
  }
  adrFilePattern({filePattern: block.filePattern});
  return block.filePattern;
}

/** ADR 0019: calibrate, compiled, pairSelection, reverseThreshold. */
function parseCalibrationFields(block: Record<string, unknown>, config: AdrConfig): void {
  const calibrate = optionalBooleanField(block, 'calibrate', 'adr.calibrate must be a boolean');
  if (calibrate !== undefined) config.calibrate = calibrate;
  const compiled = optionalBooleanField(block, 'compiled', 'adr.compiled must be a boolean');
  if (compiled !== undefined) config.compiled = compiled;
  if (block.pairSelection !== undefined) {
    config.pairSelection = enumField(block, 'pairSelection', PAIR_SELECTIONS, 'adr.pairSelection must be one of auto, relevance, reverse, off');
  }
  const reverseThreshold = optionalNumberField(block, 'reverseThreshold', 0, null, 'adr.reverseThreshold must be a non-negative number');
  if (reverseThreshold !== undefined) config.reverseThreshold = reverseThreshold;
}

/** Validate one `adr` block into its typed configuration. */
function parseAdrBlock(block: Record<string, unknown>): AdrConfig {
  const config: AdrConfig = {
    dir: nonEmptyStringField(block, 'dir', 'adr.dir must be a non-empty string'),
    format: enumField(block, 'format', FORMATS, 'adr.format must be one of junior, madr, nygard'),
    gate: enumField(block, 'gate', GATES, 'adr.gate must be one of enforce, advisory, off'),
  };
  const minConfidence = optionalNumberField(block, 'minConfidence', 0, 1, 'adr.minConfidence must be a number between 0 and 1');
  if (minConfidence !== undefined) config.minConfidence = minConfidence;
  const filePattern = optionalFilePattern(block);
  if (filePattern !== undefined) config.filePattern = filePattern;
  const flagUncertain = optionalBooleanField(block, 'flagUncertain', 'adr.flagUncertain must be a boolean');
  if (flagUncertain !== undefined) config.flagUncertain = flagUncertain;
  const minDiscriminationCells = optionalNumberField(block, 'minDiscriminationCells', 0, null, 'adr.minDiscriminationCells must be a non-negative number');
  if (minDiscriminationCells !== undefined) config.minDiscriminationCells = minDiscriminationCells;
  const maxUncertainRatio = optionalNumberField(block, 'maxUncertainRatio', 0, 1, 'adr.maxUncertainRatio must be a number between 0 and 1');
  if (maxUncertainRatio !== undefined) config.maxUncertainRatio = maxUncertainRatio;
  const exclude = optionalStringListField(block, 'exclude', 'adr.exclude must be an array of non-empty glob strings');
  if (exclude !== undefined) config.exclude = exclude;
  const excludeDefaults = optionalBooleanField(block, 'excludeDefaults', 'adr.excludeDefaults must be a boolean');
  if (excludeDefaults !== undefined) config.excludeDefaults = excludeDefaults;
  const prefilterCells = optionalNumberField(block, 'prefilterCells', 0, null, 'adr.prefilterCells must be a non-negative number');
  if (prefilterCells !== undefined) config.prefilterCells = prefilterCells;
  parseCalibrationFields(block, config);
  return config;
}

/** Read and validate the merged `adr` block, or `null` when it is absent. */
export function readAdrConfig(root: string): AdrConfig | null {
  const project = readProjectConfig(root);
  const error = project.errors[0];
  if (error) throw new Error(configErrorMessage(error));
  const block = project.config.adr;
  if (block === undefined || block === null) return null;
  if (!isRecord(block)) throw new Error('adr must be an object');
  return parseAdrBlock(block);
}

/** The on-disk spelling of `relative` under `root`, matched case-insensitively per segment. */
function actualDirectory(root: string, relative: string): string | null {
  const normalized = normalizeRelative(relative);
  if (normalized === '.') return isDirectory(root) ? '.' : null;
  let current = '';
  for (const part of normalized.split('/').filter((entry) => entry !== '' && entry !== '.')) {
    let entries: string[];
    try {
      entries = fs.readdirSync(current === '' ? root : join(root, current));
    } catch {
      return null;
    }
    const actual = entries.find((entry) => entry.toLowerCase() === part.toLowerCase());
    if (actual === undefined) return null;
    current = current === '' ? actual : `${current}/${actual}`;
  }
  return current !== '' && isDirectory(join(root, current)) ? current : null;
}

/**
 * Find the ADR directory. An explicit `.adr-dir` file wins when its first line
 * names an existing directory; otherwise the conventional paths are tried in
 * order. The result is relative to `root`; `null` means "no ADR directory".
 */
export function detectAdrDir(root: string): AdrDirDetection | null {
  const marker = readIfPresent(join(root, '.adr-dir'));
  if (marker !== null) {
    const firstLine = marker.split(/\r?\n/, 1)[0].trim();
    if (firstLine) {
      const dir = actualDirectory(root, firstLine);
      if (dir !== null) return { dir, source: '.adr-dir' };
    }
  }
  for (const candidate of DEFAULT_ADR_DIRS) {
    const dir = actualDirectory(root, candidate);
    if (dir !== null) return { dir, source: 'default-path' };
  }
  return null;
}

/** `junior` for Junior front matter, `madr` for MADR headings, else `nygard`. */
export function detectAdrFormat(dir: string, config?: AdrPatternConfig): AdrFormat {
  for (const name of adrFiles(dir, config)) {
    const content = readIfPresent(join(dir, name)) ?? '';
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
    if (front && /^\s*id\s*:\s*["']?ADR-\d+[a-z]?["']?\s*$/m.test(front[1])) return 'junior';
  }
  for (const name of adrFiles(dir, config)) {
    const content = readIfPresent(join(dir, name)) ?? '';
    if (/^##\s+(Decision Outcome|Considered Options)\s*$/im.test(content)) return 'madr';
  }
  return 'nygard';
}

function statusSaysAccepted(content: string): boolean {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (front) {
    const statusLine = /^\s*status\s*:\s*(.+?)\s*$/im.exec(front[1]);
    if (statusLine && /^["']?accepted["']?$/i.test(statusLine[1].trim())) return true;
  }

  const section = /^##\s+Status\s*(?::\s*(.*))?$/im.exec(content);
  if (section) {
    if (section[1] && /\baccepted\b/i.test(section[1])) return true;
    const rest = content.slice(section.index + section[0].length);
    const next = /^##\s+/m.exec(rest);
    const body = next ? rest.slice(0, next.index) : rest;
    if (/\bstatus\s*:\s*["']?accepted["']?\b/i.test(body) || /^\s*(?:\*\*)?accepted(?:\*\*)?\s*$/im.test(body)) {
      return true;
    }
  }

  return /^\s*status\s*:\s*["']?accepted["']?\s*$/im.test(content);
}

/**
 * `enforce` when the collection already contains an accepted decision, else
 * `off`. Each record is read by its own format: Junior front matter through
 * `parseAdr`, MADR/Nygard through their status line or Status section, so a
 * mixed folder never goes through the strict `loadAdrs` loader.
 */
export function defaultGate(dir: string, config?: AdrPatternConfig): AdrGate {
  return adrFiles(dir, config).some((name) => {
    const content = readIfPresent(join(dir, name));
    if (content === null) return false;
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
    if (front && /^\s*id\s*:\s*["']?ADR-\d+[a-z]?["']?\s*$/m.test(front[1])) {
      try {
        return parseAdr(content).status === 'accepted';
      } catch {
        return statusSaysAccepted(content);
      }
    }
    return statusSaysAccepted(content);
  })
    ? 'enforce'
    : 'off';
}

/** Propose a non-default pattern only when the folder uses `ADR-NNN-title` names. */
export function detectFilePattern(dir: string): string | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  const defaultPattern = adrFilePattern();
  if (names.some((name) => adrIdFromFileName(name, defaultPattern) !== null)) return undefined;
  const prefixPattern = adrFilePattern({filePattern: ADR_PREFIX_FILE_PATTERN});
  return names.some((name) => adrIdFromFileName(name, prefixPattern) !== null)
    ? ADR_PREFIX_FILE_PATTERN
    : undefined;
}

/** Combine detection, format, gate and file pattern without writing anything. */
export function proposeAdrConfig(root: string): AdrConfig | null {
  const detection = detectAdrDir(root);
  if (!detection) return null;
  const dir = join(root, detection.dir);
  const filePattern = detectFilePattern(dir);
  const config: AdrPatternConfig = filePattern === undefined ? {} : {filePattern};
  return {
    dir: detection.dir,
    format: detectAdrFormat(dir, config),
    gate: defaultGate(dir, config),
    ...(filePattern === undefined ? {} : {filePattern}),
  };
}

/**
 * Merge `{adr: config}` into `delivery.config.json`, preserving every other
 * key and the project's 2-space JSON formatting with a trailing newline.
 */
export function writeAdrConfig(root: string, config: AdrConfig): void {
  const path = configWritePath(root, 'adr');
  let document: Record<string, unknown> = {};
  const raw = readIfPresent(path);
  if (raw !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`delivery.config.json is not valid JSON: ${(error as Error).message}`);
    }
    if (!isRecord(parsed)) throw new Error('delivery.config.json must contain a JSON object');
    document = parsed;
  }
  fs.mkdirSync(root, { recursive: true });
  document.adr = config;
  fs.writeFileSync(path, JSON.stringify(document, null, 2) + '\n');
}
