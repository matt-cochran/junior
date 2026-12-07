// ADR conformance against the Crossmatrix code map: `adr check` and `adr sync` (split out of adr.ts).

import { join } from 'node:path';
import { analyze, errorCounts, type AnalysisInput } from './matrix-analyze.ts';
import {
  CROSSMATRIX_WRITE_SCHEMA_VERSION,
  requestIdFor,
  serverErrorDetail,
  syncDimensions,
  type SyncDimensionsResult,
} from './matrix-sync.ts';
import type { QcFinding, QcLink } from './link-qc.ts';
import { callHop, loadHop, type CallOutcome } from './tools/tools.ts';
import {
  CONFORMANCE_SCALE,
  adrDimension,
  changedFilesFromResult,
  isMemberRef,
  matchesAppliesTo,
  message,
  normalizePath,
  type Adr,
  type AdrCheckOptions,
  type AdrCheckPair,
  type AdrCheckResult,
  type AdrDeps,
} from './adr.ts';

// ---------------------------------------------------------------------------
// Crossmatrix read helpers (code-map members)
// ---------------------------------------------------------------------------

interface CrossmatrixQuery {
  kind: string;
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function query(call: typeof callHop, hopPath: string, modelId: string, q: CrossmatrixQuery): Promise<unknown> {
  const outcome = await call(hopPath, 'crossmatrix', {
    tool: 'crossmatrix.query',
    arguments: { request: { schemaVersion: CROSSMATRIX_WRITE_SCHEMA_VERSION, modelId, query: q } },
  });
  if (!outcome.ok) {
    const detail = serverErrorDetail(outcome) ?? outcome.error?.message ?? outcome.note ?? 'unknown error';
    throw new Error(`adr check ${q.kind} failed: ${detail}`);
  }
  return outcome.result;
}

function nextCursorOf(page: unknown): string | undefined {
  if (!isRecord(page)) return undefined;
  const next = page.nextCursor;
  if (next === undefined || next === null || next === '') return undefined;
  return String(next);
}

/** Members linked out of `member` to `loc:` code locations, via `trace`. */
async function loadMemberPaths(
  call: typeof callHop,
  hopPath: string,
  modelId: string,
  member: string,
): Promise<string[]> {
  const paths = new Set<string>();
  try {
    let cursor: string | undefined;
    do {
      const q: CrossmatrixQuery = { kind: 'trace', member };
      if (cursor !== undefined) q.cursor = cursor;
      const page = await query(call, hopPath, modelId, q);
      const hops = isRecord(page) && Array.isArray(page.hops) ? page.hops : [];
      for (const hop of hops) {
        if (!isRecord(hop)) continue;
        if (hop.direction && hop.direction !== 'out') continue;
        const endpoint = typeof hop.member === 'string' ? hop.member : '';
        if (endpoint.startsWith('loc:')) paths.add(endpoint.slice(4));
      }
      cursor = nextCursorOf(page);
    } while (cursor !== undefined);
  } catch {
    /* an unresolved member contributes no targets */
  }
  return [...paths].sort();
}

/** All `loc:` code members of the model, linked by any code-map relation. */
async function loadCodeMembers(call: typeof callHop, hopPath: string, modelId: string): Promise<string[]> {
  const paths = new Set<string>();
  let relations: Array<Record<string, unknown>> = [];
  try {
    const described = await query(call, hopPath, modelId, { kind: 'describe' });
    const doc = isRecord(described) && isRecord(described.describe) ? described.describe : {};
    relations = Array.isArray(doc.relations) ? (doc.relations as Array<Record<string, unknown>>) : [];
  } catch {
    return [];
  }
  for (const relation of relations) {
    const relationId = typeof relation.id === 'string' ? relation.id : '';
    if (!relationId) continue;
    try {
      let cursor: string | undefined;
      do {
        const q: CrossmatrixQuery = { kind: 'slice', relationId };
        if (cursor !== undefined) q.cursor = cursor;
        const page = await query(call, hopPath, modelId, q);
        const cells = isRecord(page) && Array.isArray(page.cells) ? page.cells : [];
        for (const cell of cells) {
          if (!isRecord(cell)) continue;
          for (const endpoint of [cell.from, cell.to]) {
            if (typeof endpoint === 'string' && endpoint.startsWith('loc:')) paths.add(endpoint.slice(4));
          }
        }
        cursor = nextCursorOf(page);
      } while (cursor !== undefined);
    } catch {
      /* a relation that does not support slice contributes nothing */
    }
  }
  return [...paths].sort();
}

// ---------------------------------------------------------------------------
// adr check
// ---------------------------------------------------------------------------

function toLink(pair: AdrCheckPair): QcLink {
  return {
    from: `adr:${pair.adrId}/${pair.ruleId}`,
    to: `loc:${pair.target}`,
    relation: 'adr-conformance',
    observation: pair.optionId ?? 'unknown',
    confidence: pair.confidence,
    rationale: `Jev judged ${pair.ruleId} on ${pair.target}`,
    excerpts: [pair.rule],
    observedAt: null,
  };
}

function makeFinding(kind: QcFinding['kind'], action: QcFinding['suggestedAction'], pair: AdrCheckPair, reason: string): QcFinding {
  const entry: QcFinding = { id: '', kind, link: toLink(pair), reason, suggestedAction: action };
  if (pair.probability !== null) entry.probability = pair.probability;
  return entry;
}

/**
 * Read one ADR folder without requiring front matter in every file. The two
 * imports are dynamic so `adr.ts` and `adr-foreign.ts` never depend on each
 * other's exports at module initialisation.
 */
export async function loadAllRecords(dir: string, filePattern?: string): Promise<Adr[]> {
  const [{loadAllAdrs}, {detectFilePattern}] = await Promise.all([
    import('./adr-foreign.ts'),
    import('./adr-config.ts'),
  ]);
  const pattern = filePattern ?? detectFilePattern(dir);
  return loadAllAdrs(dir, pattern === undefined ? undefined : {filePattern: pattern});
}

/**
 * Score every scoped (rule, code member) pair and turn contradictions and
 * low-confidence cells into review-queue findings. Nothing is written unless
 * `record` is set.
 */
export async function adrCheck(options: AdrCheckOptions): Promise<AdrCheckResult> {
  const call = options.deps?.callHop ?? callHop;
  const load = options.deps?.loadHop ?? loadHop;
  const adrs = (await loadAllRecords(options.dir, options.filePattern)).filter((adr) => adr.status === 'accepted');

  let changed: string[] | null = options.changedFiles ? [...options.changedFiles].map(normalizePath) : null;
  if (!changed && options.resultPath) changed = changedFilesFromResult(options.resultPath);

  const codeMembersCache: { value: string[] | null } = { value: null };
  const allCodeMembers = async (): Promise<string[]> => {
    if (codeMembersCache.value) return codeMembersCache.value;
    if (!options.hopPath || !options.modelId) return [];
    codeMembersCache.value = await loadCodeMembers(call, options.hopPath, options.modelId);
    return codeMembersCache.value;
  };

  const targetsFor = async (adr: Adr): Promise<string[]> => {
    const targets = new Set<string>();
    for (const entry of adr.appliesTo) {
      if (isMemberRef(entry) && !entry.startsWith('loc:')) {
        if (!options.hopPath || !options.modelId) continue;
        const resolved = await loadMemberPaths(call, options.hopPath, options.modelId, entry);
        for (const path of resolved) if (!changed || changed.includes(path)) targets.add(path);
      } else {
        const pool = changed ?? (await allCodeMembers());
        for (const path of pool) if (matchesAppliesTo(entry, path)) targets.add(path);
      }
    }
    return [...targets].sort();
  };

  const pairs: AdrCheckPair[] = [];
  for (const adr of adrs) {
    const targets = await targetsFor(adr);
    if (targets.length === 0) continue;
    const criteria = targets.map((target) => ({
      id: target,
      label: target,
      question: `The code location "${target}" — does it conform to this architecture decision rule?`,
      weight: 1,
      scale: CONFORMANCE_SCALE.map((option) => ({ ...option })),
    }));
    for (const rule of adr.rules) {
      const input: AnalysisInput = {
        items: [{ id: `${adr.id}/${rule.id}`, label: rule.text }],
        criteria,
      };
      const result = await analyze({
        input,
        classify: options.classify,
        deps: { callHop: call, loadHop: load },
      });
      // #308: a provider error is not an uncertain pair; stop with the counts instead.
      if (result.errors) {
        throw new Error(`adr check: ${result.errors.cells} cell${result.errors.cells === 1 ? '' : 's'} for ${adr.id}/${rule.id} have no verdict because the ${result.errors.provider ?? 'Jev'} call failed after retries (${errorCounts(result.errors.byKind)}): ${result.errors.messages[0] ?? ''}`);
      }
      for (const cell of result.cells) {
        pairs.push({
          adrId: adr.id,
          ruleId: rule.id,
          rule: rule.text,
          target: cell.criterionId,
          optionId: cell.optionId,
          probability: cell.probability,
          confidence: cell.confidence,
          known: cell.known,
        });
      }
    }
  }

  const findings: QcFinding[] = [];
  for (const pair of pairs) {
    if (pair.optionId === 'contradicts') {
      findings.push(makeFinding('contradiction', 'investigate', pair, `${pair.adrId}/${pair.ruleId} contradicts ${pair.target}`));
    } else if (!pair.known) {
      findings.push(makeFinding('uncertain', 'investigate', pair, `conformance of ${pair.adrId}/${pair.ruleId} to ${pair.target} is uncertain`));
    }
  }

  let recorded = 0;
  if (options.record) {
    if (!options.hopPath || !options.modelId) throw new Error('adr check --record requires --hop <hop.json> and --model <modelId>');
    recorded = await recordConformance({
      adrs,
      pairs,
      hopPath: options.hopPath,
      modelId: options.modelId,
      deps: { callHop: call, loadHop: load },
    });
  }

  return { modelId: options.modelId ?? '', pairs, findings, recorded };
}

// ---------------------------------------------------------------------------
// adr sync / record
// ---------------------------------------------------------------------------

export interface AdrSyncOptions {
  hopPath: string;
  modelId: string;
  dir: string;
  /** File-name pattern override; detected from the directory when omitted. */
  filePattern?: string;
  deps?: AdrDeps;
}

/** Publish accepted ADR rules as an `adr` dimension. */
export async function adrSync(options: AdrSyncOptions): Promise<SyncDimensionsResult> {
  const adrs = await loadAllRecords(options.dir, options.filePattern);
  return syncDimensions({
    hopPath: options.hopPath,
    modelId: options.modelId,
    dimensions: [adrDimension(adrs)],
    deps: options.deps,
  });
}

interface RecordConformanceOptions {
  adrs: Adr[];
  pairs: AdrCheckPair[];
  hopPath: string;
  modelId: string;
  deps?: AdrDeps;
}

async function sendCommand(
  call: typeof callHop,
  hopPath: string,
  modelId: string,
  op: Record<string, unknown>,
  requestId: string,
): Promise<void> {
  const request = {
    schemaVersion: CROSSMATRIX_WRITE_SCHEMA_VERSION,
    requestId,
    modelId,
    actor: { actorType: 'system', persona: 'model_admin' },
    op,
  };
  const outcome: CallOutcome = await call(hopPath, 'crossmatrix', {
    tool: 'crossmatrix.command',
    arguments: { request },
  });
  if (!outcome.ok) {
    const detail = serverErrorDetail(outcome) ?? outcome.error?.message ?? outcome.note ?? 'unknown error';
    throw new Error(`adr conformance ${String(op.kind)} failed: ${detail}`);
  }
}

async function recordConformance(options: RecordConformanceOptions): Promise<number> {
  const call = options.deps?.callHop ?? callHop;
  await syncDimensions({
    hopPath: options.hopPath,
    modelId: options.modelId,
    dimensions: [adrDimension(options.adrs)],
    deps: options.deps,
  });

  const levels = CONFORMANCE_SCALE.map((option) => ({ id: option.id, label: option.label }));
  const version = levels.map((entry) => entry.id).join(',');
  await sendCommand(
    call,
    options.hopPath,
    options.modelId,
    { kind: 'scale.declare', scale: { id: 'adr-conformance', mode: 'categorical', levels } },
    requestIdFor(options.modelId, 'scale.declare', 'adr-conformance', version),
  );
  await sendCommand(
    call,
    options.hopPath,
    options.modelId,
    { kind: 'relation.declare', relationId: 'adr-conformance', from: 'adr', to: 'code', relationType: 'conforms', scale: 'adr-conformance', coveragePolicy: 'none' },
    requestIdFor(options.modelId, 'relation.declare', 'adr-conformance', 'adr|code|conforms'),
  );

  let recorded = 0;
  for (const pair of options.pairs) {
    if (pair.optionId === null) continue;
    const from = `adr:${pair.adrId}/${pair.ruleId}`;
    const to = `loc:${pair.target}`;
    const content = `${from}|${to}|${pair.optionId}|${pair.probability}`;
    await sendCommand(
      call,
      options.hopPath,
      options.modelId,
      {
        kind: 'observe',
        relationId: 'adr-conformance',
        from,
        to,
        observation: pair.optionId,
        provenanceClass: 'jev',
        confidence: pair.confidence ?? 'low',
        evidence: [
          {
            sourceRef: { system: 'junior', sourceType: 'adr', sourceRef: from, locator: pair.target },
            locator: pair.target,
            excerpt: pair.rule,
          },
        ],
        rationale: `Jev judged ${pair.ruleId} on ${pair.target} with probability ${pair.probability}`,
      },
      requestIdFor(options.modelId, 'observe', 'adr-conformance', content),
    );
    recorded += 1;
  }
  return recorded;
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

export function renderAdrCheckMarkdown(result: AdrCheckResult): string {
  const lines = ['# ADR conformance', '', `| ADR | Rule | Target | Verdict | Confidence |`, '| --- | --- | --- | --- | --- |'];
  for (const pair of result.pairs) {
    lines.push(`| ${pair.adrId} | ${pair.ruleId} | ${pair.target} | ${pair.optionId ?? 'unknown'} | ${pair.confidence ?? 'n/a'} |`);
  }
  lines.push('', '## Review', '');
  if (result.findings.length === 0) lines.push('_No findings._');
  else for (const entry of result.findings) lines.push(`- ${entry.kind}: ${entry.reason}`);
  return `${lines.join('\n')}\n`;
}
