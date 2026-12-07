// ADR 0019: the `rules:` block of Junior ADR front matter, with examples, checks and complete (split out of adr.ts).

import { parseScalar, splitFlowEntries, type AdrRule, type AdrRuleExamples, type CompiledCheck } from './adr.ts';

export interface ParsedRuleIssue {
  ruleId: string;
  field: string;
  reason: string;
}

export interface ParsedRules {
  rules: AdrRule[];
  issues: ParsedRuleIssue[];
}

/** A scalar in the rules subset: flow collections stay structured, YAML
 * booleans/null/numbers keep their type so invalid shapes can be rejected. */
function parseRuleValue(raw: string): unknown {
  const value = raw.trim();
  if (value.startsWith('[')) return splitFlowEntries(value).map((entry) => parseRuleValue(entry));
  if (value.startsWith('{')) {
    const record: Record<string, unknown> = {};
    for (const part of splitFlowEntries(value)) {
      const colon = part.indexOf(':');
      if (colon === -1) continue;
      record[part.slice(0, colon).trim()] = parseRuleValue(part.slice(colon + 1));
    }
    return record;
  }
  if (/^(?:true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  if (/^(?:null|~)$/i.test(value)) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  return parseScalar(value);
}

function ruleKeyValue(line: string): {key: string; value: string} | null {
  const colon = line.indexOf(':');
  return colon === -1 ? null : {key: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim()};
}

function ruleChildValue(rule: Record<string, unknown>, key: 'examples' | 'checks', value: string): void {
  if (value !== '') {
    rule[key] = parseRuleValue(value);
    return;
  }
  rule[key] = key === 'checks' ? [] : {};
}

/** Parse the indented `rules:` block into raw rule records. */
export function parseRuleBlock(lines: readonly string[]): Record<string, unknown>[] {
  const rules: Record<string, unknown>[] = [];
  let current: Record<string, unknown> | null = null;
  let ruleIndent = 0;
  let child: 'examples' | 'checks' | null = null;
  let childIndent = 0;
  let check: Record<string, unknown> | null = null;
  let checkChild: 'paths' | null = null;
  let checkChildIndent = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (line.startsWith('-')) {
      const rest = line.replace(/^-\s*/, '');
      if (current && child === 'examples' && indent > childIndent) {
        current.examples = null;
        child = null;
        continue;
      }
      if (current && child === 'checks' && check && checkChild === 'paths' && indent >= checkChildIndent) {
        (check.paths as unknown[]).push(parseRuleValue(rest));
        continue;
      }
      if (current && child === 'checks' && indent > childIndent) {
        check = {};
        checkChild = null;
        (current.checks as Record<string, unknown>[]).push(check);
        const field = ruleKeyValue(rest);
        if (field) check[field.key] = parseRuleValue(field.value);
        continue;
      }
      current = {};
      rules.push(current);
      ruleIndent = indent;
      child = null;
      check = null;
      checkChild = null;
      const field = ruleKeyValue(rest);
      if (field) current[field.key] = parseRuleValue(field.value);
      continue;
    }

    const field = ruleKeyValue(line);
    if (!field || !current || indent <= ruleIndent) continue;
    if (child === 'checks' && check === null && indent > childIndent) {
      current.checks = null;
      child = null;
      continue;
    }
    if (child === 'checks' && check && indent > childIndent) {
      if (field.key === 'paths' && field.value === '') {
        check.paths = [];
        checkChild = 'paths';
        checkChildIndent = indent;
      } else {
        checkChild = null;
        check[field.key] = parseRuleValue(field.value);
      }
      continue;
    }
    if (child === 'examples' && indent > childIndent) {
      const examples = current.examples;
      const record = examples && typeof examples === 'object' && !Array.isArray(examples)
        ? examples as Record<string, unknown>
        : {};
      record[field.key] = parseRuleValue(field.value);
      current.examples = record;
      continue;
    }
    child = null;
    check = null;
    checkChild = null;
    if (field.key === 'examples' || field.key === 'checks') {
      ruleChildValue(current, field.key, field.value);
      if (field.value === '') {
        child = field.key;
        childIndent = indent;
      }
      continue;
    }
    current[field.key] = parseRuleValue(field.value);
  }
  return rules;
}

function ruleText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function validExamples(value: unknown): value is AdrRuleExamples {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return ruleText(record.conforms) !== '' && ruleText(record.contradicts) !== '';
}

function validPaths(value: unknown): value is string[] | undefined {
  return value === undefined || (Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.trim() !== ''));
}

function validCheck(value: unknown): value is CompiledCheck {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (kind === 'forbid_import' || kind === 'require_import') {
    return ruleText(record.module) !== '' && validPaths(record.paths);
  }
  if (kind === 'forbid_pattern' || kind === 'require_pattern') {
    return ruleText(record.pattern) !== '' && validPaths(record.paths) &&
      (record.flags === undefined || typeof record.flags === 'string');
  }
  if (kind === 'name_pattern') {
    return ['file', 'function', 'class'].includes(String(record.target)) && ruleText(record.pattern) !== '' &&
      validPaths(record.paths);
  }
  return false;
}

function normalizedCheck(value: CompiledCheck): CompiledCheck {
  const paths = value.paths === undefined ? {} : {paths: value.paths.map((entry) => entry.trim())};
  if (value.kind === 'name_pattern') {
    return {kind: value.kind, target: value.target, pattern: value.pattern.trim(), ...paths};
  }
  if (value.kind === 'forbid_pattern' || value.kind === 'require_pattern') {
    const flags = value.flags === undefined ? {} : {flags: value.flags};
    return {kind: value.kind, pattern: value.pattern.trim(), ...flags, ...paths};
  }
  return {kind: value.kind, module: value.module.trim(), ...paths};
}

function ruleIssues(record: Record<string, unknown>, index: number): ParsedRuleIssue[] {
  const issues: ParsedRuleIssue[] = [];
  const id = String(record.id ?? '').trim() || `R${index + 1}`;
  if ('examples' in record && !validExamples(record.examples)) {
    issues.push({ruleId: id, field: 'examples', reason: 'expected conforms and contradicts strings'});
  }
  if ('checks' in record && (!Array.isArray(record.checks) || !record.checks.every(validCheck))) {
    issues.push({ruleId: id, field: 'checks', reason: 'expected a list of known checks'});
  }
  if ('complete' in record && typeof record.complete !== 'boolean') {
    issues.push({ruleId: id, field: 'complete', reason: 'expected true or false'});
  }
  return issues;
}

/** Turn raw rule records into AdrRules; invalid fields are dropped and reported. */
export function parseRuleList(records: readonly Record<string, unknown>[]): ParsedRules {
  const rules: AdrRule[] = [];
  const issues: ParsedRuleIssue[] = [];
  records.forEach((record, index) => {
    issues.push(...ruleIssues(record, index));
    const rule: AdrRule = {
      id: String(record.id ?? '').trim(),
      text: String(record.text ?? '').trim(),
    };
    if (validExamples(record.examples)) rule.examples = {...record.examples};
    if (Array.isArray(record.checks) && record.checks.every(validCheck)) {
      rule.checks = record.checks.map(normalizedCheck);
    }
    if (typeof record.complete === 'boolean') rule.complete = record.complete;
    rules.push(rule);
  });
  return {rules, issues};
}
