// ADR 0019 item 2 (compiled checks): deterministic, model-free checks over a
// subject's files. A contradiction is decisive; a complete rule whose checks
// all pass conforms; everything else is left to the judge.

import type { AdrRule, CompiledCheck } from './adr.ts';
import type { GateSubject } from './adr-gate.ts';
import { excludeMatcher } from './adr-config.ts';
import { locateSymbols, type SymbolSpan } from './adr-units.ts';

export type CompiledOutcome =
  | {verdict: 'contradicts'; file: string; startLine: number; endLine: number; check: CompiledCheck; message: string}
  | {verdict: 'conforms'}
  | null;

interface Violation {
  file: string;
  startLine: number;
  endLine: number;
  message: string;
}

interface FileEvaluation {
  violation?: Violation;
  invalid?: boolean;
}

interface ImportReference {
  module: string;
  line: number;
}

const JS_IMPORT = /\bimport\s+(?:type\s+)?(?:[^'"();]*?\bfrom\s+)?['"]([^'"]+)['"]/g;
const JS_EXPORT_FROM = /\bexport\s+(?:type\s+)?(?:[^'"]*?\bfrom\s+)['"]([^'"]+)['"]/g;
const JS_REQUIRE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const JS_DYNAMIC_IMPORT = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const CSHARP_USING = /\busing\s+(?:static\s+)?([A-Za-z_][\w.]*)\s*;/g;
const PYTHON_IMPORT = /^\s*import\s+([A-Za-z_][\w.]*)/g;
const PYTHON_FROM = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\b/g;

/** Every module a line references through the syntax of `patterns`. */
function modulesOnLine(line: string, patterns: readonly RegExp[]): string[] {
  const modules: string[] = [];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match = pattern.exec(line);
    while (match !== null) {
      if (match[1] !== undefined) modules.push(match[1]);
      if (match[0] === '') pattern.lastIndex += 1;
      match = pattern.exec(line);
    }
  }
  return modules;
}

function languagePatterns(file: string): readonly RegExp[] {
  const extension = file.toLowerCase().split('.').pop() ?? '';
  if (extension === 'py' || extension === 'pyi') return [PYTHON_FROM, PYTHON_IMPORT];
  if (extension === 'cs') return [CSHARP_USING];
  return [JS_IMPORT, JS_EXPORT_FROM, JS_REQUIRE, JS_DYNAMIC_IMPORT];
}

/** Imports of `source`, with the line each occurs on, in source order. */
function importsOf(file: string, source: string): ImportReference[] {
  const patterns = languagePatterns(file);
  const references: ImportReference[] = [];
  source.split(/\r?\n/).forEach((line, index) => {
    for (const module of modulesOnLine(line, patterns)) references.push({module, line: index + 1});
  });
  return references;
}

function moduleMatches(imported: string, module: string): boolean {
  if (module.endsWith('/*')) return imported.startsWith(module.slice(0, -1));
  return imported === module;
}

/** The first import of `module`, or null. A module ending in `/*` matches by prefix. */
function findImport(references: readonly ImportReference[], module: string): ImportReference | null {
  return references.find((reference) => moduleMatches(reference.module, module)) ?? null;
}

/** A regex from a check, or null when its source or flags are invalid. `g` is ignored. */
function compileCheckPattern(pattern: string, flags = ''): RegExp | null {
  try {
    return new RegExp(pattern, flags.replace(/g/g, ''));
  } catch {
    return null;
  }
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let at = 0; at < index && at < text.length; at += 1) {
    if (text.charCodeAt(at) === 10) line += 1;
  }
  return line;
}

function baseName(file: string): string {
  const normalized = file.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  return slash < 0 ? normalized : normalized.slice(slash + 1);
}

function flattenSymbols(spans: readonly SymbolSpan[], out: SymbolSpan[] = []): SymbolSpan[] {
  for (const span of spans) {
    out.push(span);
    flattenSymbols(span.children, out);
  }
  return out;
}

function importEvaluation(check: CompiledCheck, references: readonly ImportReference[], file: string): FileEvaluation {
  if (check.kind === 'forbid_import') {
    const found = findImport(references, check.module);
    if (found === null) return {};
    return {violation: {file, startLine: found.line, endLine: found.line, message: `forbidden import "${check.module}"`}};
  }
  if (check.kind !== 'require_import') return {};
  if (findImport(references, check.module) !== null) return {};
  return {violation: {file, startLine: 1, endLine: 1, message: `missing required import "${check.module}"`}};
}

function patternEvaluation(check: CompiledCheck, source: string, file: string): FileEvaluation {
  if (check.kind !== 'forbid_pattern' && check.kind !== 'require_pattern') return {};
  const pattern = compileCheckPattern(check.pattern, check.flags);
  if (pattern === null) return {invalid: true};
  pattern.lastIndex = 0;
  const match = pattern.exec(source);
  if (check.kind === 'forbid_pattern') {
    if (match === null) return {};
    const line = lineAt(source, match.index);
    return {violation: {file, startLine: line, endLine: line, message: `forbidden pattern /${check.pattern}/`}};
  }
  if (match !== null) return {};
  return {violation: {file, startLine: 1, endLine: 1, message: `missing required pattern /${check.pattern}/`}};
}

function nameEvaluation(check: CompiledCheck, source: string, file: string): FileEvaluation {
  if (check.kind !== 'name_pattern') return {};
  const pattern = compileCheckPattern(check.pattern);
  if (pattern === null) return {invalid: true};
  pattern.lastIndex = 0;
  if (check.target === 'file') {
    if (pattern.test(baseName(file))) return {};
    return {violation: {file, startLine: 1, endLine: 1, message: `file name "${baseName(file)}" does not match /${check.pattern}/`}};
  }
  for (const symbol of flattenSymbols(locateSymbols(file, source))) {
    pattern.lastIndex = 0;
    if (pattern.test(symbol.name)) continue;
    return {violation: {file, startLine: symbol.start, endLine: symbol.end, message: `name "${symbol.name}" does not match /${check.pattern}/`}};
  }
  return {};
}

function evaluateFile(check: CompiledCheck, file: string, source: string): FileEvaluation {
  if (check.kind === 'forbid_import' || check.kind === 'require_import') {
    return importEvaluation(check, importsOf(file, source), file);
  }
  if (check.kind === 'forbid_pattern' || check.kind === 'require_pattern') {
    return patternEvaluation(check, source, file);
  }
  return nameEvaluation(check, source, file);
}

export function runCompiledChecks(
  rule: AdrRule,
  subject: GateSubject,
  readSource: (path: string) => string | null,
): CompiledOutcome {
  const files = subject.files ?? [];
  if (files.length === 0) return null;
  let applied = false;
  for (const check of rule.checks ?? []) {
    const matcher = excludeMatcher(check.paths ?? []);
    for (const file of files) {
      if (!matcher.disabled && !matcher(file)) continue;
      const source = readSource(file);
      if (source === null) continue;
      applied = true;
      const evaluation = evaluateFile(check, file, source);
      if (evaluation.invalid === true) return null;
      if (evaluation.violation !== undefined) {
        return {verdict: 'contradicts', ...evaluation.violation, check};
      }
    }
  }
  if (rule.complete === true && applied) return {verdict: 'conforms'};
  return null;
}
