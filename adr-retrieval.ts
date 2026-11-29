/**
 * ADR retrieval (#276): which ADRs the gate must judge for a subject no matter
 * what the relevance pre-filter or the applies_to scope says. runAdrGate keeps
 * every ADR this returns a reason for, so a cited, path-scoped or on-topic ADR
 * is never silently skipped.
 *
 * The rules below are evaluated in contract order: a citation wins over a
 * matching path, which wins over a title/topic match.
 */
import { matchesAppliesTo, type Adr } from './adr.ts';
import type { GateSubject } from './adr-gate.ts';

export type MustJudgeReason = 'cited' | 'scope' | 'topic';

const STOP_WORDS = new Set([
  'also', 'been', 'being', 'both', 'does', 'each', 'from', 'have', 'into',
  'more', 'most', 'only', 'over', 'some', 'such', 'than', 'that', 'their',
  'then', 'there', 'these', 'they', 'this', 'under', 'very', 'were', 'what',
  'when', 'will', 'with', 'your',
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A token match that rejects a longer number or identifier around the token. */
function citesToken(text: string, token: string): boolean {
  if (!token) return false;
  const body = token
    .trim()
    .split(/\s+/)
    .map(escapeRegExp)
    .join('\\s+');
  const left = /^[A-Za-z0-9_]/.test(token) ? '(?<![A-Za-z0-9_])' : '';
  const right = /[A-Za-z0-9_]$/.test(token) ? '(?![A-Za-z0-9_])' : '';
  return new RegExp(`${left}${body}${right}`, 'i').test(text);
}

/** Every spelling that names `adr`: id, number, and file-name forms. */
function citationTokens(adr: Adr): string[] {
  const tokens = new Set<string>([adr.id]);
  const match = /^ADR-(\d+)([a-z]?)$/i.exec(adr.id);
  if (match) {
    const digits = match[1];
    const suffix = match[2];
    const number = Number.parseInt(digits, 10);
    if (digits.length > 1) tokens.add(`${digits}${suffix}`);
    if (Number.isFinite(number)) {
      tokens.add(`ADR-${number}${suffix}`);
      tokens.add(`ADR ${number}${suffix}`);
      tokens.add(`${String(number).padStart(4, '0')}${suffix}`);
    } else {
      tokens.add(`${digits.padStart(4, '0')}${suffix}`);
    }
  }

  if (adr.path) {
    const name = adr.path.split(/[\\/]/).pop() ?? '';
    if (name) {
      tokens.add(name);
      tokens.add(name.replace(/\.md$/i, ''));
    }
  }
  return [...tokens];
}

function isCited(adr: Adr, text: string): boolean {
  if (!text) return false;
  return citationTokens(adr).some((token) => citesToken(text, token));
}

function isScoped(adr: Adr, files: readonly string[]): boolean {
  return files.some((file) => adr.appliesTo.some((entry) => matchesAppliesTo(entry, file)));
}

/** Lower-cased, plural-folded words, dropping stop words and words under 4 letters. */
function significantWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 4 && !STOP_WORDS.has(word))
    .map((word) => (word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word));
}

function isOnTopic(adr: Adr, text: string): boolean {
  const titleWords = significantWords(adr.title);
  if (titleWords.length === 0 || !text) return false;
  const textWords = significantWords(text);
  const textSet = new Set(textWords);
  const shared = new Set(titleWords.filter((word) => textSet.has(word)));
  if (shared.size >= 2) return true;

  const haystack = ` ${textWords.join(' ')} `;
  for (let start = 0; start < titleWords.length - 1; start++) {
    for (let length = 2; start + length <= titleWords.length; length++) {
      const phrase = titleWords.slice(start, start + length).join(' ');
      if (haystack.includes(` ${phrase} `)) return true;
    }
  }
  return false;
}

/** Why `adr` must be judged for `subject`, or null when the normal filters decide. */
export function mustJudge(adr: Adr, subject: GateSubject): MustJudgeReason | null {
  const text = subject.text ?? '';
  if (isCited(adr, text)) return 'cited';

  const files = subject.files ?? [];
  if (files.length > 0 && isScoped(adr, files)) return 'scope';

  if (files.length === 0 && isOnTopic(adr, text)) return 'topic';
  return null;
}

/** Words that appear in almost every rule or diff and say nothing about its topic. */
const GENERIC_WORDS = new Set([
  'must', 'should', 'shall', 'never', 'always', 'code', 'file', 'used', 'using',
  'make', 'need', 'within', 'without', 'rule', 'decision', 'change', 'keep',
  'true', 'false', 'null', 'return', 'const', 'function', 'class', 'public',
  'private', 'static', 'string', 'void', 'import', 'export', 'value', 'name',
  'type', 'other', 'which', 'where', 'like', 'just', 'here', 'about', 'after',
  'before', 'because', 'through', 'instead', 'every', 'cannot', 'would', 'could',
]);

/** Significant words, with camelCase and PascalCase identifiers split into their parts. */
function topicWords(text: string): Set<string> {
  const split = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return new Set(significantWords(split).filter((word) => !GENERIC_WORDS.has(word)));
}

const adrWordCache = new WeakMap<Adr, Set<string>>();

function adrTopicWords(adr: Adr): Set<string> {
  let words = adrWordCache.get(adr);
  if (!words) {
    words = topicWords([adr.title, adr.decision, ...adr.rules.map((rule) => rule.text)].join(' '));
    adrWordCache.set(adr, words);
  }
  return words;
}

/**
 * #291: the cheap, offline relevance pre-filter for large change sets. A
 * subject is lexically relevant to an ADR when its path or text shares at
 * least one significant word with the ADR title, decision or rules. It errs
 * toward keeping a pair: only a subject with no shared word at all is dropped,
 * and an ADR with no significant words is always relevant.
 */
export function lexicallyRelevant(adr: Adr, subject: GateSubject): boolean {
  const adrWords = adrTopicWords(adr);
  if (adrWords.size === 0) return true;
  const subjectWords = topicWords([subject.target, ...(subject.files ?? []), subject.text ?? ''].join(' '));
  for (const word of subjectWords) if (adrWords.has(word)) return true;
  return false;
}

/** Lines kept on each side of a relevant line in a plain-text excerpt. */
const EXCERPT_CONTEXT_LINES = 2;

/** Literal path prefixes of an ADR's applies_to globs, e.g. `services/api/` from `services/api/**`. */
function appliesToPrefixes(adr: Adr): string[] {
  return adr.appliesTo
    .map((glob) => glob.split(/[*?[{]/u)[0] ?? '')
    .map((prefix) => prefix.replace(/^\.\//u, ''))
    .filter((prefix) => prefix.length >= 3);
}

/** Keep whole blocks in order until `maxChars`, then say how many were left out. */
function boundBlocks(header: string, blocks: readonly string[], maxChars: number, noun: string): string {
  let body = header;
  let kept = 0;
  for (const block of blocks) {
    const marker = `\n[excerpt: ${blocks.length - kept - 1} more ${noun} left out]`;
    if (body.length + block.length + marker.length > maxChars) break;
    body += block;
    kept += 1;
  }
  if (kept === blocks.length) return body;
  const marker = `\n[excerpt: ${blocks.length - kept} more ${noun} left out]`;
  if (kept === 0) return `${(header + (blocks[0] ?? '')).slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
  return `${body}${marker}`;
}

/**
 * The part of a subject an ADR can judge, in at most `maxChars` characters, for
 * a subject too large for the classifier's input limit. A unified diff keeps
 * its file headers, hunk headers and added/removed lines (unchanged context
 * lines are dropped first, since the gate judges only changed lines), then
 * whole hunks in order. Other text keeps the lines that name an applies_to
 * path or share a significant word with the ADR, with two lines of context;
 * with no such line it keeps the head. Every cut is marked in the text.
 */
export function relevantExcerpt(adr: Adr, text: string, maxChars: number, kind?: 'diff' | 'file'): string {
  if (text.length <= maxChars) return text;
  const lines = text.split('\n');
  if (kind === 'diff' || /^(diff --git |--- |@@ )/mu.test(text)) {
    const changed = lines.filter((line) => !line.startsWith(' ') && line !== '');
    const dropped = lines.length - changed.length;
    const note = dropped > 0 ? `[excerpt: ${dropped} unchanged context lines dropped]\n` : '';
    const joined = changed.join('\n');
    if (note.length + joined.length <= maxChars) return `${note}${joined}`;
    const firstHunk = changed.findIndex((line) => line.startsWith('@@'));
    const header = note + (firstHunk > 0 ? `${changed.slice(0, firstHunk).join('\n')}\n` : '');
    const hunks: string[] = [];
    for (const line of firstHunk >= 0 ? changed.slice(firstHunk) : changed) {
      if (line.startsWith('@@') || hunks.length === 0) hunks.push(`${line}\n`);
      else hunks[hunks.length - 1] += `${line}\n`;
    }
    return boundBlocks(header, hunks, maxChars, 'hunks');
  }

  const words = adrTopicWords(adr);
  const prefixes = appliesToPrefixes(adr);
  const keep = new Set<number>();
  lines.forEach((line, index) => {
    const named = prefixes.some((prefix) => line.includes(prefix));
    const onTopic = !named && [...topicWords(line)].some((word) => words.has(word));
    if (!named && !onTopic) return;
    for (let at = Math.max(0, index - EXCERPT_CONTEXT_LINES); at <= Math.min(lines.length - 1, index + EXCERPT_CONTEXT_LINES); at += 1) keep.add(at);
  });
  if (keep.size === 0) {
    const marker = `\n[excerpt: first part kept; no line names this ADR's paths or topic; ${text.length} characters in full]`;
    return `${text.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
  }
  const blocks: string[] = [];
  let previous = -2;
  for (const index of [...keep].sort((a, b) => a - b)) {
    if (index !== previous + 1) blocks.push(`[from line ${index + 1}]\n`);
    blocks[blocks.length - 1] += `${lines[index]}\n`;
    previous = index;
  }
  return boundBlocks(`[excerpt: lines relevant to ${adr.id} out of ${lines.length}]\n`, blocks, maxChars, 'relevant passages');
}
