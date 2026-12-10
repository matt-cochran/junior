// ---------------------------------------------------------------------------
// #308: subject decomposition for the ADR gate (the granularity ladder).
//
// A subject is judged as the largest unit whose question fits the active
// provider's request budget:
//
//   change set  ->  file  ->  changed symbol (method, class member)  ->  hunk
//
// A file diff too large to judge whole is mapped onto the file's current
// source: each changed line belongs to its enclosing symbols (found by a
// language-agnostic locator: brace blocks for C-family languages, indentation
// for Python, headings for Markdown), and the outermost symbol that fits is
// judged with its whole body, the changed lines marked `+` (in scope) and the
// rest marked ` ` (context). A symbol too large on its own descends to its
// member symbols; changed lines no symbol that fits covers are judged as hunk
// chunks (and, for a pathological single line, as fragments). Every changed
// line lands in at least one unit; nothing is truncated or dropped, and the
// caller reports how many units each level produced.
//
// Design and ticket text (no diff) descends the same way: document -> heading
// section -> line window, reported as file / symbol / hunk.
//
// The `fits` predicate is the caller's exact budget check, so every returned
// unit fits by construction; `decomposeSubject` never sizes anything itself.
// ---------------------------------------------------------------------------

import type { GateSubject } from './adr-gate.ts';
import { cutLabel } from './adr.ts';

export type UnitLevel = 'change' | 'file' | 'symbol' | 'hunk' | 'fragment';

export const UNIT_LEVELS: readonly UnitLevel[] = ['change', 'file', 'symbol', 'hunk', 'fragment'];

export interface JudgeUnit {
  level: UnitLevel;
  /** The subject this unit belongs to; findings are reported against it. */
  target: string;
  /** Label sent in the question: path plus symbol or hunk, without line numbers (so cache keys survive unrelated edits). */
  label: string;
  file?: string;
  /** 1-based lines of the unit in the file's current text, when known. */
  startLine?: number;
  endLine?: number;
  symbol?: string;
  text: string;
  kind?: 'diff' | 'file';
  designRole?: DesignRole;
}

export interface DecomposeOptions {
  /** Design documents need section context when split. */
  design?: boolean;
  /** True when a unit with this text (and kind) fits the request budget. */
  fits: (text: string, kind: 'diff' | 'file' | undefined) => boolean;
  /** Current text of a changed file, or null when deleted or unreadable. */
  readSource?: (path: string) => string | null;
}

// ---------------------------------------------------------------------------
// Unified diff parsing
// ---------------------------------------------------------------------------

interface DiffLine {
  op: '+' | '-' | ' ';
  text: string;
  /** New-file line number for '+' and ' ' lines; for '-' the new line it precedes. */
  newLine: number;
}

interface Hunk {
  header: string;
  lines: DiffLine[];
}

interface FileDiff {
  path: string;
  header: string[];
  hunks: Hunk[];
  /** The text of this file's section, as given. */
  text: string;
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseHunks(lines: readonly string[]): { header: string[]; hunks: Hunk[] } {
  const header: string[] = [];
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  let next = 0;
  for (const line of lines) {
    const match = HUNK_HEADER.exec(line);
    if (match) {
      current = { header: line, lines: [] };
      hunks.push(current);
      next = Number(match[1]);
      continue;
    }
    if (!current) {
      header.push(line);
      continue;
    }
    if (line.startsWith('\\')) continue; // "\ No newline at end of file"
    const op = line[0] === '+' || line[0] === '-' ? line[0] : ' ';
    const text = line.length > 0 ? line.slice(1) : '';
    if (op === '-') current.lines.push({ op, text, newLine: next });
    else {
      current.lines.push({ op, text, newLine: next });
      next += 1;
    }
  }
  return { header, hunks };
}

function pathOf(header: readonly string[], fallback: string): string {
  for (const line of header) {
    const plus = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (plus && plus[1] !== '/dev/null') return plus[1]!.trim();
  }
  for (const line of header) {
    const git = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (git) return git[2]!.trim();
  }
  return fallback;
}

/** Split a (possibly multi-file) unified diff into file sections. */
function parseDiff(text: string, fallbackPath: string): FileDiff[] {
  const lines = text.split('\n');
  const starts: number[] = [];
  lines.forEach((line, index) => { if (line.startsWith('diff --git ')) starts.push(index); });
  if (starts.length === 0) starts.push(0);
  else if (starts[0] !== 0) starts.unshift(0);
  const files: FileDiff[] = [];
  for (let index = 0; index < starts.length; index += 1) {
    const section = lines.slice(starts[index], starts[index + 1] ?? lines.length);
    if (section.every((line) => line.trim() === '')) continue;
    const parsed = parseHunks(section);
    files.push({ path: pathOf(parsed.header, fallbackPath), header: parsed.header, hunks: parsed.hunks, text: section.join('\n') });
  }
  return files;
}

/** A whole-change subject carries a "Relationships" appendix after its diff. */
function splitAppendix(text: string): { diff: string; appendix: string } {
  const at = text.indexOf('\n\nRelationships\n');
  return at < 0 ? { diff: text, appendix: '' } : { diff: text.slice(0, at), appendix: text.slice(at + 2) };
}

// ---------------------------------------------------------------------------
// Symbol location (language-agnostic heuristics)
// ---------------------------------------------------------------------------

export interface SymbolSpan {
  name: string;
  /** 1-based, inclusive. */
  start: number;
  end: number;
  children: SymbolSpan[];
}

const BRACE_LANGUAGES = /\.(cs|ts|tsx|mts|cts|js|jsx|mjs|cjs|java|kt|kts|go|rs|swift|c|cc|cpp|cxx|h|hh|hpp|php|scala|dart|groovy|css|scss|less)$/i;
const CONTROL = /^(?:\}\s*)?(?:if|else|for|foreach|while|do|switch|try|catch|finally|using\s*\(|lock|case|default|return|unchecked|checked|fixed|await|yield|throw|new\s*(?:\(|\{|\[)|select|when)\b/;

/** Code with string literals and comments blanked, one entry per line (block comments tracked across lines). */
function codeOnly(lines: readonly string[]): string[] {
  let inBlock = false;
  return lines.map((line) => {
    let out = '';
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i]!;
      if (inBlock) {
        if (char === '*' && line[i + 1] === '/') { inBlock = false; i += 1; }
        continue;
      }
      if (char === '/' && line[i + 1] === '/') break;
      if (char === '/' && line[i + 1] === '*') { inBlock = true; i += 1; continue; }
      if (char === '"' || char === "'" || char === '`') {
        const quote = char;
        i += 1;
        while (i < line.length && line[i] !== quote) { if (line[i] === '\\') i += 1; i += 1; }
        out += quote + quote;
        continue;
      }
      out += char;
    }
    return out;
  });
}

function symbolName(header: string): string {
  const typed = /\b(?:class|interface|struct|record(?:\s+(?:class|struct))?|enum|namespace|module|trait|impl|object|fn|func|function|def)\s+([A-Za-z_$][\w$.]*)/.exec(header);
  if (typed) return typed[1]!;
  const call = /([A-Za-z_$][\w$]*)\s*(?:<[^()]*>)?\s*\([^()]*(?:\([^()]*\)[^()]*)*\)?\s*(?::[^{=]*)?(?:=>)?\s*$/.exec(header);
  if (call) return call[1]!;
  const assigned = /([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*[^=]*$/.exec(header);
  if (assigned) return assigned[1]!;
  const last = /([A-Za-z_$][\w$]*)\s*$/.exec(header);
  return last ? last[1]! : cutLabel(header.trim(), 60);
}

const CSHARP_MODIFIERS = '(?:public|private|protected|internal|static|abstract|virtual|override|sealed|async|readonly|unsafe|extern|partial|new|const|volatile)';
const CSHARP_EXPRESSION_HEADER = new RegExp(
  `^(?:\\[[^\\]]*\\]\\s*)*(?:${CSHARP_MODIFIERS}\\s+)*(?:[A-Za-z_][\\w.<>\\[\\],?]*\\s+)+[A-Za-z_]\\w*(?:\\s*<[^>]*>)?\\s*(?:\\([^;]*\\))?$`,
);

/** The declaration before a C# expression-body arrow, or null for a lambda or assignment. */
function csharpExpressionHeader(line: string): string | null {
  const arrow = line.indexOf('=>');
  if (arrow === -1) return null;
  const header = line.slice(0, arrow).trim();
  if (header === '' || /[=;]$/.test(header)) return null;
  if (/^(?:return|throw|yield|await|new|var|let|const)\b/.test(header)) return null;
  return CSHARP_EXPRESSION_HEADER.test(header) ? header : null;
}

function expressionEnd(code: readonly string[], start: number, arrow: number): number {
  for (let index = start; index < code.length; index += 1) {
    const from = index === start ? arrow + 2 : 0;
    if (code[index]!.slice(from).includes(';')) return index;
  }
  return start;
}

/** A block header is a symbol unless it is control flow or a bare expression (call argument, literal). */
function isSymbolHeader(header: string): boolean {
  const text = header.trim();
  if (text === '') return false;
  if (CONTROL.test(text)) return false;
  if (/[,(\[]\s*$/.test(text)) return false;
  if (/=\s*$/.test(text) && !/^(?:export\s+)?(?:const|let|var|public|private|protected|internal|static|readonly)\b/.test(text)) return false;
  if (/=>\s*$/.test(text) && !/^(?:export\s+)?(?:const|let|var|public|private|protected|internal|static|readonly|async)\b|^[A-Za-z_$][\w$]*\s*[:=(]/.test(text)) return false;
  return true;
}

/** Brace blocks that look like declarations, nested. */
function braceSymbols(source: string): SymbolSpan[] {
  const raw = source.split('\n');
  const code = codeOnly(raw);
  const roots: SymbolSpan[] = [];
  // Every open brace is on the stack; only symbol blocks enter the tree.
  const stack: { symbol: SymbolSpan | null }[] = [];
  const parentOf = (): SymbolSpan | null => {
    for (let index = stack.length - 1; index >= 0; index -= 1) if (stack[index]!.symbol) return stack[index]!.symbol;
    return null;
  };
  for (let index = 0; index < code.length; index += 1) {
    const line = code[index]!;
    const expression = csharpExpressionHeader(line);
    if (expression !== null && !line.slice(line.indexOf('=>')).includes('{') && stack.length < 64) {
      let start = index;
      while (start > 0 && /^\s*\[/.test(code[start - 1]!)) start -= 1;
      const symbol: SymbolSpan = { name: symbolName(expression), start: start + 1, end: expressionEnd(code, index, line.indexOf('=>')) + 1, children: [] };
      const parent = parentOf();
      (parent ? parent.children : roots).push(symbol);
      continue;
    }
    for (let at = 0; at < line.length; at += 1) {
      const char = line[at];
      if (char === '{') {
        const before = line.slice(0, at);
        let start = index;
        let header = before;
        if (before.trim() === '' || /^\s*\}?\s*$/.test(before)) {
          // Allman style: the declaration is on the previous non-blank line(s).
          let back = index - 1;
          while (back >= 0 && code[back]!.trim() === '') back -= 1;
          if (back >= 0 && !/[;{}]\s*$/.test(code[back]!)) { start = back; header = code[back]!; }
        }
        // A declaration spanning several lines (parameters, attributes) starts where the statement starts.
        let up = start - 1;
        let steps = 0;
        while (up >= 0 && steps < 8 && code[up]!.trim() !== '' && !/[;{}]\s*$/.test(code[up]!)) {
          header = `${code[up]} ${header}`;
          start = up;
          up -= 1;
          steps += 1;
        }
        const symbol = isSymbolHeader(header) && stack.length < 64 ? { name: symbolName(header), start: start + 1, end: index + 1, children: [] } : null;
        if (symbol) {
          const parent = parentOf();
          (parent ? parent.children : roots).push(symbol);
        }
        stack.push({ symbol });
      } else if (char === '}') {
        const open = stack.pop();
        if (open?.symbol) open.symbol.end = index + 1;
      }
    }
  }
  // Unclosed blocks (a heuristic miss) run to the end of the file.
  for (const open of stack) if (open.symbol) open.symbol.end = raw.length;
  return roots;
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** Python `def`/`class` blocks by indentation, decorators included. */
function indentSymbols(source: string): SymbolSpan[] {
  const lines = source.split('\n');
  const roots: SymbolSpan[] = [];
  const open: { indent: number; symbol: SymbolSpan }[] = [];
  const close = (indent: number, before: number) => {
    while (open.length > 0 && open[open.length - 1]!.indent >= indent) {
      const top = open.pop()!;
      let end = before;
      while (end > top.symbol.start && lines[end - 1]!.trim() === '') end -= 1;
      top.symbol.end = end;
    }
  };
  lines.forEach((line, index) => {
    if (line.trim() === '') return;
    const indent = indentOf(line);
    close(indent, index);
    const match = /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/.exec(line);
    if (!match) return;
    let start = index;
    while (start > 0 && /^\s*@/.test(lines[start - 1]!)) start -= 1;
    const symbol: SymbolSpan = { name: match[1]!, start: start + 1, end: index + 1, children: [] };
    (open.length > 0 ? open[open.length - 1]!.symbol.children : roots).push(symbol);
    open.push({ indent, symbol });
  });
  close(-1, lines.length);
  return roots;
}

/** Markdown heading sections, nested by level. */
function headingSymbols(source: string): SymbolSpan[] {
  const lines = source.split('\n');
  const roots: SymbolSpan[] = [];
  const open: { level: number; symbol: SymbolSpan }[] = [];
  let fence = false;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const match = fence ? null : /^(#{1,6})\s+(.*)$/.exec(line);
    if (!match) return;
    const level = match[1]!.length;
    while (open.length > 0 && open[open.length - 1]!.level >= level) open.pop()!.symbol.end = index;
    const symbol: SymbolSpan = { name: cutLabel(match[2]!.trim(), 80), start: index + 1, end: lines.length, children: [] };
    (open.length > 0 ? open[open.length - 1]!.symbol.children : roots).push(symbol);
    open.push({ level, symbol });
  });
  return roots;
}

/** Symbols of `source` by the language its path implies; [] when no locator applies. */
export function locateSymbols(path: string, source: string): SymbolSpan[] {
  if (BRACE_LANGUAGES.test(path)) return braceSymbols(source);
  if (/\.(py|pyi)$/i.test(path)) return indentSymbols(source);
  if (/\.(md|markdown|mdx)$/i.test(path) || !/\.[A-Za-z0-9]+$/.test(path)) return headingSymbols(source);
  return [];
}

// ---------------------------------------------------------------------------
// Rendering and the ladder
// ---------------------------------------------------------------------------

/** Changed new-file lines and the removed lines anchored before each new line. */
interface ChangeMap {
  added: Set<number>;
  removedBefore: Map<number, string[]>;
  /** New lines a change touches (added, or the anchor of a removal). */
  touched: Set<number>;
}

function changeMap(hunks: readonly Hunk[]): ChangeMap {
  const added = new Set<number>();
  const removedBefore = new Map<number, string[]>();
  const touched = new Set<number>();
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.op === '+') { added.add(line.newLine); touched.add(line.newLine); }
      if (line.op === '-') {
        const list = removedBefore.get(line.newLine) ?? [];
        list.push(line.text);
        removedBefore.set(line.newLine, list);
        touched.add(line.newLine);
      }
    }
  }
  return { added, removedBefore, touched };
}

const DIFF_LEGEND = '(+ marks a line this change added or changed, - a removed line, a leading space an unchanged line)';

function renderSpan(path: string, source: readonly string[], start: number, end: number, changes: ChangeMap | null, title: string): string {
  const body: string[] = [];
  for (let line = start; line <= end; line += 1) {
    if (changes) for (const removed of changes.removedBefore.get(line) ?? []) body.push(`-${removed}`);
    const text = source[line - 1] ?? '';
    body.push(changes ? `${changes.added.has(line) ? '+' : ' '}${text}` : text);
  }
  if (changes && end >= source.length) for (const removed of changes.removedBefore.get(source.length + 1) ?? []) body.push(`-${removed}`);
  return [`${path} — ${title}`, ...(changes ? [DIFF_LEGEND] : []), ...body].join('\n');
}

interface Ladder {
  subject: GateSubject;
  options: DecomposeOptions;
  units: JudgeUnit[];
}

function push(ladder: Ladder, unit: Omit<JudgeUnit, 'target'>): void {
  ladder.units.push({ target: ladder.subject.target, ...unit });
}

/** Split text into units of whole lines that fit; a single line too long becomes fragments. */
function windows(ladder: Ladder, base: Omit<JudgeUnit, 'target' | 'text' | 'level'>, lines: readonly string[], prefix: string, kind: 'diff' | 'file' | undefined, trackLines = false): void {
  const fits = (body: readonly string[]) => ladder.options.fits([prefix, ...body].join('\n'), kind);
  let chunk: string[] = [];
  let first = base.startLine ?? 1;
  const span = (length: number) => trackLines ? {startLine: first, endLine: first + length - 1} : {};
  const flush = () => {
    if (chunk.length > 0) push(ladder, { ...base, ...span(chunk.length), level: 'hunk', text: [prefix, ...chunk].join('\n'), kind });
    first += chunk.length;
    chunk = [];
  };
  for (const line of lines) {
    if (fits([...chunk, line])) { chunk.push(line); continue; }
    flush();
    if (fits([line])) { chunk.push(line); continue; }
    // One line larger than the budget (a minified file): split it by characters.
    let rest = line;
    let part = 1;
    while (rest.length > 0) {
      let size = rest.length;
      while (size > 1 && !ladder.options.fits(`${prefix} [line fragment ${part}]\n${rest.slice(0, size)}`, kind)) size = Math.floor(size / 2);
      if (!ladder.options.fits(`${prefix} [line fragment ${part}]\n${rest.slice(0, size)}`, kind)) {
        throw new Error(`ADR subject decomposition: even one character of ${base.label} does not fit the request budget; the rule text alone is too large`);
      }
      push(ladder, { ...base, ...span(1), level: 'fragment', text: `${prefix} [line fragment ${part}]\n${rest.slice(0, size)}`, kind });
      rest = rest.slice(size);
      part += 1;
    }
    first += 1;
  }
  flush();
}

/** Hunk-level units for the touched lines in `lines` (no enclosing symbol fits them). */
function hunkUnits(ladder: Ladder, file: FileDiff, lines: ReadonlySet<number>, inside: string | null): void {
  const kind: 'diff' = 'diff';
  file.hunks.forEach((hunk, index) => {
    const mine = hunk.lines.filter((line) => line.op === '+' || line.op === '-' ? lines.has(line.newLine) : false);
    if (mine.length === 0) return;
    const first = Math.min(...mine.map((line) => line.newLine));
    const last = Math.max(...mine.map((line) => line.newLine));
    // Keep three lines of context around the lines this unit owns.
    const body = hunk.lines
      .filter((line) => line.newLine >= first - 3 && line.newLine <= last + 3)
      .filter((line) => line.op === ' ' || lines.has(line.newLine))
      .map((line) => `${line.op}${line.text}`);
    const title = `hunk ${index + 1}/${file.hunks.length}${inside ? ` inside ${inside}` : ''}`;
    const prefix = `${file.path} — ${title}\n${hunk.header}`;
    const base = { label: `${file.path} (${title})`, file: file.path, startLine: first, endLine: last, ...(inside ? { symbol: inside } : {}) };
    if (ladder.options.fits([prefix, ...body].join('\n'), kind)) {
      push(ladder, { ...base, level: 'hunk', text: [prefix, ...body].join('\n'), kind });
    } else {
      windows(ladder, base, body, prefix, kind);
    }
  });
}

/** Cover `touched` lines of one file with the outermost symbols that fit, else descend, else hunks. */
function coverSymbols(ladder: Ladder, file: FileDiff, source: readonly string[], symbols: readonly SymbolSpan[], touched: Set<number>, changes: ChangeMap, inside: string | null): void {
  const remaining = new Set(touched);
  for (const symbol of symbols) {
    const mine = [...remaining].filter((line) => line >= symbol.start && line <= symbol.end);
    if (mine.length === 0) continue;
    const text = renderSpan(file.path, source, symbol.start, symbol.end, changes, `symbol ${symbol.name}`);
    if (ladder.options.fits(text, 'diff')) {
      push(ladder, { level: 'symbol', label: `${file.path} › ${symbol.name}`, file: file.path, startLine: symbol.start, endLine: symbol.end, symbol: symbol.name, text, kind: 'diff' });
    } else {
      coverSymbols(ladder, file, source, symbol.children, new Set(mine), changes, symbol.name);
    }
    for (const line of mine) remaining.delete(line);
  }
  if (remaining.size > 0) hunkUnits(ladder, file, remaining, inside);
}

/** Keep direct cross-file relationships with the code unit when both fit. */
function attachRelationships(ladder: Ladder, firstUnit: number, file: string, relationships: readonly string[]): void {
  const related = relationships.filter((line) =>
    line.startsWith(`${file} `)
    || line.includes(` imports ${file} (`)
    || line.includes(` references ${file} (`));
  if (related.length === 0) return;
  const context = `\n\nRelationships\n${related.join('\n')}`;
  for (const unit of ladder.units.slice(firstUnit)) {
    if (ladder.options.fits(unit.text + context, unit.kind)) unit.text += context;
  }
}

function decomposeFileDiff(ladder: Ladder, file: FileDiff): void {
  if (ladder.options.fits(file.text, 'diff')) {
    push(ladder, { level: 'file', label: file.path, file: file.path, text: file.text, kind: 'diff' });
    return;
  }
  const changes = changeMap(file.hunks);
  const source = ladder.options.readSource?.(file.path) ?? null;
  if (source === null) {
    hunkUnits(ladder, file, changes.touched, null);
    return;
  }
  const lines = source.split('\n');
  coverSymbols(ladder, file, lines, locateSymbols(file.path, source), changes.touched, changes, null);
}

/** Whole text in scope (a new file, a file without a diff, a design or ticket document). */
function decomposeText(ladder: Ladder, path: string, text: string, kind: 'diff' | 'file' | undefined, level: UnitLevel): void {
  if (ladder.options.fits(text, kind)) {
    push(ladder, { level, label: path, ...(ladder.subject.files?.length ? { file: path } : {}), text, kind });
    return;
  }
  const lines = text.split('\n');
  const cover = (symbols: readonly SymbolSpan[], from: number, to: number) => {
    let cursor = from;
    for (const symbol of symbols) {
      if (symbol.end < from || symbol.start > to) continue;
      if (symbol.start > cursor) windowRange(cursor, symbol.start - 1, null);
      const body = lines.slice(symbol.start - 1, symbol.end).join('\n');
      const unitText = `${path} — section ${symbol.name}\n${body}`;
      if (ladder.options.fits(unitText, kind)) {
        push(ladder, { level: 'symbol', label: `${path} › ${symbol.name}`, startLine: symbol.start, endLine: symbol.end, symbol: symbol.name, text: unitText, kind, ...(ladder.subject.files?.length ? { file: path } : {}) });
      } else if (symbol.children.length > 0) {
        // The heading line and any text before the first child, then the children.
        cover(symbol.children, symbol.start, symbol.end);
      } else {
        windowRange(symbol.start, symbol.end, symbol.name);
      }
      cursor = symbol.end + 1;
    }
    if (cursor <= to) windowRange(cursor, to, null);
  };
  const windowRange = (from: number, to: number, inside: string | null) => {
    if (to < from) return;
    const prefix = `${path} — lines ${from}-${to}${inside ? ` of ${inside}` : ''}`;
    const base = { label: `${path}${inside ? ` › ${inside}` : ''} (part)`, startLine: from, endLine: to, ...(inside ? { symbol: inside } : {}), ...(ladder.subject.files?.length ? { file: path } : {}) };
    windows(ladder, base, lines.slice(from - 1, to), prefix, kind);
  };
  cover(locateSymbols(path, text), 1, lines.length);
}

type DesignRole = 'descriptive' | 'rejected alternative' | 'proposal' | 'test plan' | 'unspecified';

function designRole(heading: string, opening: string, inherited: DesignRole): DesignRole {
  if (/^<!--\s*adr:descriptive\s*-->$/i.test(opening)) return 'descriptive';
  const title = heading.replace(/^[\s§\d.)-]+/, '');
  if (/^(?:current state|problem(?: statement)?|background|existing behavio[u]?r)\b/i.test(title)) return 'descriptive';
  if (/^(?:rejected alternatives?|alternatives? rejected|options? rejected)\b/i.test(title)) return 'rejected alternative';
  if (/^(?:test plan|testing|acceptance tests?)\b/i.test(title)) return 'test plan';
  if (/^(?:proposal|proposed|(?:design )?decisions?|owner rulings?|future state|solution|implementation plan|rollout)\b/i.test(title)) return 'proposal';
  return inherited;
}

interface DesignSection {
  path: string[];
  role: DesignRole;
  from: number;
  to: number;
  opening: string;
  inherited: string[];
}

/** A section owns its leading text; children own their own text and inherit the preceding context. */
function designSections(lines: string[], symbols: SymbolSpan[]): DesignSection[] {
  const sections: DesignSection[] = [];
  function visit(nodes: SymbolSpan[], path: string[], role: DesignRole, inherited: string[]) {
    for (const node of nodes) {
      const to = (node.children[0]?.start ?? node.end + 1) - 1;
      const body = lines.slice(node.start, to);
      const first = body.findIndex((line) => line.trim() !== '');
      const marker = first >= 0 && /^<!--\s*adr:descriptive\s*-->$/i.test(body[first]!.trim());
      const opening = body.slice(first < 0 ? body.length : first + Number(marker)).join('\n').trim().split(/\n\s*\n/, 1)[0]!.slice(0, 600);
      const headingPath = [...path, node.name];
      const sectionRole = designRole(node.name, marker ? body[first]!.trim() : '', role);
      sections.push({path: headingPath, role: sectionRole, from: node.start, to, opening, inherited});
      visit(node.children, headingPath, sectionRole, opening ? [...inherited, opening] : inherited);
    }
  }
  const first = symbols[0]?.start ?? lines.length + 1;
  if (first > 1) sections.push({path: [], role: 'unspecified', from: 1, to: first - 1, opening: '', inherited: []});
  visit(symbols, [], 'unspecified', []);
  return sections;
}

function designTerms(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z][a-z0-9_]{3,}/g) ?? []);
}

/** Preserve scope and commitments in each oversized design excerpt. */
export function isDesignBackground(role: JudgeUnit['designRole']): boolean {
  return role === 'descriptive' || role === 'rejected alternative';
}

/** Preserve scope and commitments in each oversized design excerpt. */
function decomposeDesign(ladder: Ladder, lines: string[], sections: DesignSection[]): void {
  const excerpts = (select: (section: DesignSection) => boolean) => sections.filter(select).flatMap((section) =>
    lines.slice(section.from, section.to).join('\n').split(/\n\s*\n/)
      .map((paragraph) => paragraph.trim().slice(0, 600))
      .filter(Boolean)
      .map((paragraph) => ({paragraph, section: section.path.at(-1), words: designTerms(paragraph)})));
  const proposals = excerpts((section) => section.role === 'proposal');
  const background = excerpts((section) => section.role === 'descriptive');
  for (const section of sections) {
    const heading = cutLabel(section.path.join(' › ') || ladder.subject.target, 160);
    const descriptive = isDesignBackground(section.role);
    const body = lines.slice(section.from - 1, section.to);
    const relevant = designTerms(body.join(' '));
    const contextCandidates = descriptive ? proposals : background;
    const related = contextCandidates.map((candidate) => ({
      candidate,
      overlap: [...candidate.words].filter((word) => relevant.has(word)).length,
    })).sort((a, b) => b.overlap - a.overlap);
    const context = descriptive ? related.slice(0, 3) : related.filter(({overlap}) => overlap >= 2).slice(0, 1);
    const prefix = [
      `Section: ${heading}`,
      `Role: ${section.role}`,
      ...section.inherited.slice(-2).map((opening) => `Enclosing section opening: ${opening}`),
      ...(section.opening ? [`Section opening: ${section.opening}`] : []),
      ...context.map(({candidate}) => `${descriptive ? 'Proposal' : 'Historical background'} excerpt (${candidate.section}): ${candidate.paragraph}`),
    ];
    const excerpt = 'Section excerpt:';
    // Reserve room for actual evidence when the provider has a small budget.
    const reserve = Math.min(512, body.reduce((max, line) => Math.max(max, Math.min(line.length, 512)), 1));
    while (prefix.length > 2 && !ladder.options.fits([...prefix, excerpt, 'x'.repeat(reserve)].join('\n'), undefined)) prefix.pop();
    const contextText = [...prefix, excerpt].join('\n');
    const base = {label: cutLabel(`${ladder.subject.target} › ${heading}`, ladder.subject.target.length + 150),
      startLine: section.from, endLine: section.to, designRole: section.role, ...(section.path.length ? {symbol: section.path.at(-1)} : {})};
    const unitText = [contextText, ...body].join('\n');
    if (ladder.options.fits(unitText, undefined)) push(ladder, {...base, level: 'symbol', text: unitText});
    else windows(ladder, base, body, contextText, undefined, true);
  }
}

/**
 * Units for one subject, each fitting `options.fits`. A subject that fits
 * whole is one unit with its original text (level `change` for a whole-change
 * subject, else `file`).
 */
export function decomposeSubject(subject: GateSubject, options: DecomposeOptions): JudgeUnit[] {
  const ladder: Ladder = { subject, options, units: [] };
  const text = subject.text ?? '';
  const wholeLevel: UnitLevel = subject.target === 'change' && (subject.files?.length ?? 0) !== 1 ? 'change' : 'file';
  const fitsWhole = options.fits(text, subject.kind);
  if (options.design) {
    const lines = text.split('\n');
    const sections = designSections(lines, headingSymbols(text));
    if (!fitsWhole || sections.some(({role}) => isDesignBackground(role))) {
      decomposeDesign(ladder, lines, sections);
      return ladder.units;
    }
  }
  if (fitsWhole) {
    push(ladder, { level: wholeLevel, label: subject.target, ...(subject.files?.length === 1 ? { file: subject.files[0] } : {}), text, kind: subject.kind });
    return ladder.units;
  }
  const newFile = /^new file (.+)\n/.exec(text);
  if (newFile) {
    decomposeText(ladder, newFile[1]!.trim(), text.slice(newFile[0].length), 'file', 'file');
    return ladder.units;
  }
  if (subject.kind === 'diff') {
    const { diff, appendix } = splitAppendix(text);
    const files = parseDiff(diff, subject.files?.[0] ?? subject.target);
    const relationships = appendix.split('\n').slice(1);
    for (const file of files) {
      if (file.hunks.length === 0) {
        // A binary or mode-only change has no lines to judge; keep its header as one unit.
        if (file.text.trim() !== '') decomposeText(ladder, file.path, file.text, 'diff', 'file');
        continue;
      }
      const firstUnit = ladder.units.length;
      decomposeFileDiff(ladder, file);
      attachRelationships(ladder, firstUnit, file.path, relationships);
    }
    if (appendix.trim() !== '') decomposeText(ladder, `${subject.target} relationships`, appendix, 'file', 'file');
    return ladder.units;
  }
  decomposeText(ladder, subject.files?.[0] ?? subject.target, text, subject.kind, 'file');
  return ladder.units;
}

/** Units per level, for the plan and the result. */
export function countLevels(units: readonly Pick<JudgeUnit, 'level'>[]): Record<UnitLevel, number> {
  const counts = Object.fromEntries(UNIT_LEVELS.map((level) => [level, 0])) as Record<UnitLevel, number>;
  for (const unit of units) counts[unit.level] += 1;
  return counts;
}
