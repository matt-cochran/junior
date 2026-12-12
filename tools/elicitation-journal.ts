import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, lstatSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { readInstallState } from '../installer-state.ts';
import { TOOL_REPOS } from '../installer-platform.ts';
import { canonicalJson } from '../matrix-adapters.ts';
import { buildToolEnv } from './tools-env.ts';
import { loadHop, sha256Hex, withManifestLock, type HopManifest } from './tools-manifest.ts';

const MAX_JOURNAL_BYTES = 8 * 1024 * 1024;
const MAX_BINARY_BYTES = 128 * 1024 * 1024;
export type JournalEvidenceMatch = 'same' | 'conflict' | 'unavailable';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Read one stable, bounded local regular file and reject symlinks or writable-by-others state. */
function readStableFile(path: string, maxBytes: number): Buffer | undefined {
  if (typeof process.getuid !== 'function' || !constants.O_NOFOLLOW) return undefined;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid()) ||
        (before.mode & 0o022n) !== 0n || before.size <= 0n || before.size > BigInt(maxBytes)) return undefined;
    const data = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < data.length) {
      const bytes = readSync(fd, data, offset, data.length - offset, offset);
      if (bytes === 0) return undefined;
      offset += bytes;
    }
    const after = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    return before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs
      && named.ino === after.ino && named.dev === after.dev && named.ctimeNs === after.ctimeNs ? data : undefined;
  } finally {
    closeSync(fd);
  }
}

interface LocalJournal {
  binding: string;
  revision: number;
  directory: string;
}

function registeredJournal(hopPath: string, manifest: HopManifest): LocalJournal | undefined {
  const configured = manifest.tools.elicitation;
  const installed = readInstallState().tools.elicitation;
  if (!configured || !installed || installed.repo !== TOOL_REPOS.elicitation.repo ||
      !isAbsolute(configured.command) || configured.command !== installed.path || configured.args.length !== 0 ||
      configured.sourceVersion !== installed.version || configured.sourceSha !== (installed.sourceSha ?? '')) return undefined;
  const binary = readStableFile(configured.command, MAX_BINARY_BYTES);
  if (!binary || installed.binaryDigest !== `sha256:${sha256Hex(binary)}`) return undefined;
  const path = resolve(hopPath);
  if (realpathSync(path) !== path || !manifest.native.elicitation) return undefined;
  const directory = buildToolEnv(path, 'elicitation', manifest).ELICITATION_STATE_DIR;
  const relativePath = relative(dirname(path), directory);
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath)) return undefined;
  return {
    binding: sha256Hex(canonicalJson({ path, directory, projectId: manifest.projectId, configured, binary: installed.binaryDigest })),
    revision: manifest.revision,
    directory,
  };
}

export function localElicitationJournal(hopPath: string): LocalJournal | undefined {
  try { return registeredJournal(hopPath, loadHop(hopPath)); }
  catch { return undefined; }
}

/** Read only the exact evidence from the installed Elicitation filesystem journal. */
export async function matchLocalElicitationEvidence(
  hopPath: string, binding: string, sessionId: string, evidence: Record<string, unknown>,
): Promise<JournalEvidenceMatch> {
  if (/^clarify:[A-Za-z0-9_.:@-]{1,160}$/.exec(sessionId)?.[0] !== sessionId || sessionId.includes('..')) return 'unavailable';
  try {
    const initial = loadHop(hopPath);
    return await withManifestLock(hopPath, initial.lockTimeoutMs, async () => {
      const current = registeredJournal(hopPath, loadHop(hopPath));
      if (!current || current.binding !== binding || realpathSync(current.directory) !== current.directory) return 'unavailable';
      const journal = readStableFile(join(current.directory, `${sessionId}.jsonl`), MAX_JOURNAL_BYTES);
      return journal ? matchElicitationJournal(journal, sessionId, evidence) : 'unavailable';
    });
  } catch {
    // Never disclose raw journal records, native paths, or parsing errors.
    return 'unavailable';
  }
}

/** Compare serialized Rust Event::EvidenceAdded semantics using a complete session journal. */
export function matchElicitationJournal(
  journal: Uint8Array, sessionId: string, evidence: Record<string, unknown>,
): JournalEvidenceMatch {
  if (!journal.length || journal.length > MAX_JOURNAL_BYTES || journal.at(-1) !== 10 ||
      typeof evidence.id !== 'string' || evidence.session_id !== sessionId) return 'unavailable';
  let matched: Record<string, unknown> | undefined;
  try {
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(journal).split('\n');
    lines.pop();
    for (const [index, line] of lines.entries()) {
      const row: unknown = JSON.parse(line);
      if (!record(row)) return 'unavailable';
      if (index === 0) {
        if (row.type !== 'session_opened' || row.session_id !== sessionId ||
            !record(row.coverage_schema) || !Array.isArray(row.coverage_schema.dimensions)) return 'unavailable';
        continue;
      }
      const content = row.type === 'claim_added' ? row.claim : row.type === 'evidence_added' ? row.evidence
        : row.type === 'remediated' ? row.remediation : undefined;
      if (!record(content) || content.session_id !== sessionId || typeof content.id !== 'string') return 'unavailable';
      if (row.type === 'evidence_added' && content.id === evidence.id) {
        if (matched || Object.keys(row).length !== 2) return 'unavailable';
        matched = content;
      }
    }
  } catch {
    return 'unavailable';
  }
  if (!matched) return 'unavailable';
  return canonicalJson(matched) === canonicalJson(evidence) ? 'same' : 'conflict';
}
