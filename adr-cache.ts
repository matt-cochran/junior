// ---------------------------------------------------------------------------
// #308: the ADR check's judgement cache.
//
// A unit's answer is stored under the hash of the exact question it sent
// (provider, model, rule text, unit body with its changed-line marks; see
// `cellCacheKey`), so an unchanged method judged against an unchanged rule is
// not sent again on the next run. Line numbers are not part of the question,
// so an edit elsewhere in the file does not invalidate a symbol's entry. Only
// answered cells are stored; an error is never cached. The file is local
// state under `.delivery/adr-check/`, bounded to the most recent entries.
// ---------------------------------------------------------------------------

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { JudgementCache } from './matrix-analyze.ts';

/** Entries kept; the oldest are dropped first. */
export const MAX_CACHE_ENTRIES = 50_000;
const VERSION = 1;

type Entry = { choice: string; confidence: number };

export interface FileJudgementCache extends JudgementCache {
  /** Write new entries back; a no-op when nothing was added. */
  flush(): void;
}

export function openJudgementCache(path: string, maxEntries: number = MAX_CACHE_ENTRIES): FileJudgementCache {
  const entries = new Map<string, Entry>();
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed?.version === VERSION && parsed.entries && typeof parsed.entries === 'object') {
        for (const [key, value] of Object.entries<any>(parsed.entries)) {
          if (value && typeof value.choice === 'string' && typeof value.confidence === 'number') entries.set(key, { choice: value.choice, confidence: value.confidence });
        }
      }
    } catch {
      // An unreadable cache is an empty cache; it is rewritten on flush.
    }
  }
  let dirty = false;
  return {
    get(key) {
      return entries.get(key);
    },
    set(key, answer) {
      entries.delete(key);
      entries.set(key, answer);
      dirty = true;
    },
    flush() {
      if (!dirty) return;
      const kept = [...entries].slice(-maxEntries);
      mkdirSync(dirname(path), { recursive: true });
      const temp = `${path}.tmp`;
      writeFileSync(temp, `${JSON.stringify({ version: VERSION, entries: Object.fromEntries(kept) })}\n`);
      renameSync(temp, path);
      dirty = false;
    },
  };
}
