import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Publish a complete document without truncating a prior receipt. */
export function writeJsonAtomic(path: string, value: unknown): void {
 mkdirSync(dirname(path), { recursive: true });
 const temporary = `${path}.${randomUUID()}.tmp`;
 try {
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', flush: true });
  renameSync(temporary, path);
 } finally {
  rmSync(temporary, { force: true });
 }
}
