// ---------------------------------------------------------------------------
// Execution settings and bounded-context budgets for the runtime (ADR 0016).
//
// This module holds the settings types and defaults plus the budget helpers.
// It has no imports so every later runtime module can depend on it.
// ---------------------------------------------------------------------------

export type ExecutionSettings = {
 deadlineMs: number;
 quietMs: number;
 toolTimeoutMs: number;
 heartbeatMs: number;
 checkTimeoutMs: number;
 /** Budget carved out of the total wall deadline so the contract's checks can
  * still run after the worker phase is stopped. Must be less than deadlineMs. */
 checkReserveMs: number;
 /** Cap on retained (compacted) bytes persisted from the worker's stdout. The
  * raw stream has a separate hard ceiling of 8x this value. */
 maxOutputBytes: number;
 /** Maximum automatic continuation segments after an output-capped worker
  * segment (0 disables continuation). Integer 0..3. */
 continuations: number;
};

export const EXECUTION_DEFAULTS: ExecutionSettings = {
 deadlineMs: 600000,
 quietMs: 120000,
 toolTimeoutMs: 300000,
 heartbeatMs: 5000,
 checkTimeoutMs: 120000,
 checkReserveMs: 120000,
 maxOutputBytes: 8 * 1024 * 1024,
 continuations: 1,
};

/** Positive finite bounds. Values outside a bound are rejected, not coerced. */
export const EXECUTION_BOUNDS: Record<keyof ExecutionSettings, { min: number; max: number }> = {
 deadlineMs: { min: 1, max: 24 * 60 * 60 * 1000 },
 quietMs: { min: 1, max: 24 * 60 * 60 * 1000 },
 toolTimeoutMs: { min: 1, max: 24 * 60 * 60 * 1000 },
 heartbeatMs: { min: 1, max: 60 * 60 * 1000 },
 checkTimeoutMs: { min: 1, max: 24 * 60 * 60 * 1000 },
 checkReserveMs: { min: 0, max: 24 * 60 * 60 * 1000 },
 maxOutputBytes: { min: 1024 * 1024, max: 32 * 1024 * 1024 },
 continuations: { min: 0, max: 3 },
};

export const EXECUTION_FIELDS = Object.keys(EXECUTION_DEFAULTS) as (keyof ExecutionSettings)[];

/** The settings layers in precedence order: top-level task fields first, then a
 * nested `execution` object, which overrides per key. */
function settingsLayers(t: any): any[] {
 const root = t ?? {};
 const layers = [root];
 if (root && typeof root.execution === 'object' && root.execution !== null && !Array.isArray(root.execution)) {
  layers.push(root.execution);
 }
 return layers;
}

function supplied(v: unknown): boolean {
 return v !== undefined && v !== null;
}

function checkedValue(key: keyof ExecutionSettings, v: unknown): number {
 const bound = EXECUTION_BOUNDS[key];
 if (typeof v !== 'number' || !Number.isFinite(v) || v < bound.min || v > bound.max) {
  throw Error(`Invalid execution.${key} (expected a finite number in [${bound.min}, ${bound.max}])`);
 }
 if (key === 'continuations' && !Number.isInteger(v)) {
  throw Error(`Invalid execution.continuations (expected an integer in [${bound.min}, ${bound.max}])`);
 }
 return v;
}

/** Names of execution fields supplied both at the top level and inside an
 * `execution` object with different values, sorted. Empty when there is no
 * execution object or no conflict. */
export function shadowedExecutionFields(t: any): string[] {
 const root = t ?? {};
 const nested = root && typeof root.execution === 'object' && root.execution !== null && !Array.isArray(root.execution)
  ? root.execution
  : null;
 if (!nested) return [];
 const fields = EXECUTION_FIELDS.filter((key) => supplied(root[key]) && supplied(nested[key]) && root[key] !== nested[key]);
 return fields.map(String).sort();
}

/** Validate and resolve execution settings from a task. Top-level fields are
 * read first and a nested `execution` object overrides per key. Any supplied
 * value must be a finite number within its bound; omitted values take the
 * default. Throws on an invalid value so a bad contract fails before any paid
 * call. */
export function resolveExecutionSettings(t: any): ExecutionSettings {
 const layers = settingsLayers(t);
 const out: any = { ...EXECUTION_DEFAULTS };
 for (const key of EXECUTION_FIELDS) {
  // checkReserveMs default depends on the resolved deadlineMs, so it is
  // resolved after the deadline is known.
  if (key === 'checkReserveMs') continue;
  for (const src of layers) {
   const v = src?.[key];
   if (!supplied(v)) continue;
   out[key] = checkedValue(key, v);
  }
 }
 let reserve: number | undefined;
 for (const src of layers) {
  const v = src?.checkReserveMs;
  if (!supplied(v)) continue;
  reserve = checkedValue('checkReserveMs', v);
 }
 if (reserve === undefined) {
  out.checkReserveMs = Math.min(120000, out.deadlineMs * 0.2);
 } else {
  out.checkReserveMs = reserve;
 }
 if (!(out.checkReserveMs < out.deadlineMs)) throw Error('Invalid execution.checkReserveMs (expected less than deadlineMs)');
 return out as ExecutionSettings;
}

export function validateExecutionSettings(t: any): void {
 resolveExecutionSettings(t);
}

export const KILL_GRACE_MS = 2000;

/** Default bound on bytes retained (and persisted) from a single child's
 * stdout/stderr. Far above any real receipt, low enough to prevent memory
 * exhaustion from a runaway process. */
export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

type StreamStopReason = 'tool_timeout' | 'deadline' | 'interrupt' | 'startup_error' | 'stream_error' | 'output_truncated' | 'budget' | 'scope';

/** Contract-level limits for a bounded worker run. Every field is optional so
 * an unconstrained contract keeps the previous behavior. */
export type BudgetLimits = {
 maxInputTokens?: number;
 maxFreshInputTokens?: number;
 maxCacheReadTokens?: number;
 maxCachedInputTokens?: number;
 maxOutputTokens?: number;
 maxTotalTokens?: number;
 maxToolCalls?: number;
 maxToolOutputBytes?: number;
 maxResponseCalls?: number;
 mode?: 'warn' | 'enforce';
};

/** Default enforced budget for report-only workflows: enough room to inspect
 * broadly, but bounded so a runaway report run still stops. */
export const REPORT_WORKFLOW_BUDGET: BudgetLimits = { maxToolCalls: 25, maxTotalTokens: 400000, mode: 'enforce' };

/** Default enforced budget for every other workflow (code and analysis):
 * 16M total tokens, cache reads included. Observed legitimate code runs used
 * 0.6M-15.2M; the runaway lanes in #251 used 18.4M and 22.1M. */
export const CODE_WORKFLOW_BUDGET: BudgetLimits = { maxTotalTokens: 16000000, mode: 'enforce' };

const REPORT_WORKFLOWS = new Set(['evaluate', 'qa', 'recon', 'investigate']);

/** Return a copy of the default budget for a workflow: the report default for
 * report workflows, the code default for every other workflow. */
export function defaultWorkflowBudget(workflow: string): BudgetLimits {
 return REPORT_WORKFLOWS.has(workflow) ? { ...REPORT_WORKFLOW_BUDGET } : { ...CODE_WORKFLOW_BUDGET };
}

/** Merge a contract budget over the workflow default field by field. Contract
 * fields win; workflow defaults fill the gaps. */
export function effectiveBudget(workflow: string, contractBudget?: BudgetLimits): BudgetLimits {
 const base = defaultWorkflowBudget(workflow);
 const merged: BudgetLimits = { ...base };
 if (contractBudget) {
  for (const key of Object.keys(contractBudget) as (keyof BudgetLimits)[]) {
   const value = contractBudget[key];
   if (value !== undefined) (merged as any)[key] = value;
  }
 }
 return merged;
}

/** Conservative multi-item forecast. Estimates are explicit heuristic inputs,
 * not billed usage; callers can supply measured per-item rates. */
export function forecastReportBudget(workflow: string, itemCount: number, contractBudget?: BudgetLimits,
 measured?: {toolCalls:number; freshTokens:number; cacheReadTokens:number; outputTokens:number; responseCalls:number}) {
 const budget = effectiveBudget(workflow, contractBudget);
 const rates = measured ?? {toolCalls:2, freshTokens:3000, cacheReadTokens:10000, outputTokens:1000, responseCalls:2};
 const reserve = {toolCalls:1, totalTokens:4000, responseCalls:1, outputTokens:1000};
 const totalPerItem = rates.freshTokens + rates.cacheReadTokens + rates.outputTokens;
 const limit = (maximum: number|undefined, reserved: number, unit: number) =>
  maximum === undefined || unit <= 0 ? itemCount : Math.max(0, Math.floor((maximum-reserved)/unit));
 const capacity = Math.min(itemCount,
  limit(budget.maxToolCalls,reserve.toolCalls,rates.toolCalls),
  limit(budget.maxTotalTokens,reserve.totalTokens,totalPerItem),
  limit(budget.maxResponseCalls,reserve.responseCalls,rates.responseCalls),
  limit(budget.maxOutputTokens,reserve.outputTokens,rates.outputTokens),
  limit(budget.maxFreshInputTokens,0,rates.freshTokens),
  limit(budget.maxInputTokens,0,rates.freshTokens),
  limit(budget.maxCachedInputTokens,0,rates.cacheReadTokens),
  limit(budget.maxCacheReadTokens,0,rates.cacheReadTokens));
 const forecast = {readCalls:itemCount*Math.max(0,rates.toolCalls-1), toolCalls:itemCount*rates.toolCalls+reserve.toolCalls, freshTokens:itemCount*rates.freshTokens,
  cacheReadTokens:itemCount*rates.cacheReadTokens, outputTokens:itemCount*rates.outputTokens+reserve.outputTokens,
  totalTokens:itemCount*totalPerItem+reserve.totalTokens, responseCalls:itemCount*rates.responseCalls+reserve.responseCalls, estimatedOutputBytes:4*(itemCount*rates.outputTokens+reserve.outputTokens)};
 const cohorts: string[][] = [];
 if (capacity > 0) for (let start=0;start<itemCount;start+=capacity) {
  cohorts.push(Array.from({length:Math.min(capacity,itemCount-start)},(_,index)=>`AC${start+index+1}`));
 }
 return {budget, forecast, estimateSource:measured?'measured':'heuristic', reserve, itemsPerCohort:capacity, cohorts,
  needsSubdivision:budget.mode==='enforce' && itemCount>1 && capacity<itemCount};
}
