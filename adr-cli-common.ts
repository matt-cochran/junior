// Shared argument, output and dependency contracts for the ADR command modules.

import { ADR_REPORT_DIR } from './adr-config.ts';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { systemClock, type Clock } from './clock.ts';
import type { GateClassifier } from './worker.ts';
import type { TicketAdapter } from './tickets.ts';

export type AdrGit = (args: string[]) => {status: number; stdout: string};

export interface AdrCliDeps {
  cwd?: string;
  classify?: GateClassifier;
  git?: AdrGit;
  adapter?: TicketAdapter;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  now?: Date;
  /** Time source when `now` is not given (default: the system clock). */
  clock?: Clock;
  /** #291: minimum milliseconds between progress lines on stderr (default 10,000). */
  progressIntervalMs?: number;
}

export function output(deps: AdrCliDeps): (s: string) => void {
  return deps.stdout ?? ((s) => process.stdout.write(s));
}

export function errorOutput(deps: AdrCliDeps): (s: string) => void {
  return deps.stderr ?? ((s) => process.stderr.write(s));
}

export function failure(out: (s: string) => void, message: string): number {
  out(`${message}\n`);
  return 1;
}

export function valueAfter(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index < 0) return undefined;
  return argv[index + 1];
}

export function flagSet(argv: string[], flag: string): boolean {
  return argv.includes(flag);
}

export function currentNow(deps: AdrCliDeps): Date {
  return deps.now ?? (deps.clock ?? systemClock).date();
}

export function readingDate(deps: AdrCliDeps): Date {
  return deps.now ?? (deps.clock ?? systemClock).date();
}

export function latestPath(root: string): string {
  return join(root, ADR_REPORT_DIR, 'latest.json');
}


/** #308: where the ADR check keeps judgements of unchanged units between runs. */
export function judgementCachePath(root: string): string {
  return join(root, ADR_REPORT_DIR, 'judgements.json');
}

/** Stable finding IDs identify immutable evidence from a completed check. */
export function findingPath(root: string, id: string): string | undefined {
  return /^F-[a-f0-9]{24}$/.test(id) ? join(root, ADR_REPORT_DIR, 'findings', id + '.json') : undefined;
}

export function readFinding(root: string, id: string): unknown {
  try {
    const document = JSON.parse(readFileSync(latestPath(root), 'utf8'));
    const found = (document.findings ?? []).find((entry: any) => entry?.id === id);
    if (found) return found;
  } catch {}
  const archived = findingPath(root, id);
  if (!archived) return undefined;
  try {
    const found = JSON.parse(readFileSync(archived, 'utf8'));
    return found?.id === id ? found : undefined;
  } catch {
    return undefined;
  }
}
