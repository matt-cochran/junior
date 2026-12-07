// ADR 0019 item 2 (compiled checks). C2 stub: every pair is undecided.
// L-COMPILED implements the contract in contract-0.24.md §1.

import type { AdrRule, CompiledCheck } from './adr.ts';
import type { GateSubject } from './adr-gate.ts';

export type CompiledOutcome =
  | {verdict: 'contradicts'; file: string; startLine: number; endLine: number; check: CompiledCheck; message: string}
  | {verdict: 'conforms'}
  | null;

export function runCompiledChecks(
  _rule: AdrRule,
  _subject: GateSubject,
  _readSource: (path: string) => string | null,
): CompiledOutcome {
  return null;
}
