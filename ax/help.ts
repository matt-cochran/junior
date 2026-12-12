// ---------------------------------------------------------------------------
// Local/offline and approved remote agent help.
//
// Help is a read-only projection of *approved* executable guidance. It always
// works from a locally available approved bundle, so local work continues
// through optional network outages; when a remote source is configured and
// reachable, its approved entries are preferred. Help surfaces the bound
// inputs, authority checks, independently checked done predicate, recovery and
// alternatives for each step — and it never turns approved guidance into
// approval to execute: the execution host authorizes every operation.
// ---------------------------------------------------------------------------

import { systemClock, type ClockTimer } from '../clock.ts';
import {
  readApprovedBundle,
  type ApprovedBundle,
  type ExecutablePlaybook,
  type GuidanceApproval,
  type PlaybookStep,
} from './playbooks.ts';

export type HelpMode = 'local' | 'remote' | 'offline';

export interface HelpQuery {
  text?: string;
  playbookId?: string;
  stepId?: string;
  operationId?: string;
  jobId?: string;
  journeyId?: string;
  outcomeId?: string;
}

export interface HelpInput {
  name: string;
  type: string;
  required: boolean;
}

export interface HelpAuthorityCheck {
  description: string;
  reference: string;
  required: boolean;
}

export interface HelpAlternative {
  id: string;
  description: string;
  operationId: string;
}

export interface HelpEntry {
  id: string;
  title: string;
  playbookRef: string;
  refs: { jobId: string | null; journeyId: string | null; outcomeId: string | null };
  guidance: string;
  inputs: HelpInput[];
  authority: HelpAuthorityCheck[];
  done: { id: string; description: string };
  alternatives: HelpAlternative[];
  recovery: string[];
  requiresHumanApproval: boolean;
  approval: GuidanceApproval;
  /** Guidance approval is provenance, never execution authority. */
  execution: { approved: false; authorizedBy: 'execution-host' };
}

export interface HelpResult {
  mode: HelpMode;
  degraded: boolean;
  entries: HelpEntry[];
  warnings: string[];
  nextAction: string | null;
}

export interface AgentHelpOptions {
  /** The locally available approved bundle; help works from this offline. */
  bundle: ApprovedBundle;
  /** Optional approved remote source; a failure degrades to the local bundle. */
  remote?: (signal: AbortSignal) => Promise<unknown>;
  timeoutMs?: number;
}

const EXECUTION_HOST = 'execution-host' as const;

/** Project one playbook step into the read-only help shape. */
export function entryFromStep(playbook: ExecutablePlaybook, step: PlaybookStep): HelpEntry {
  const operation = step.operation;
  return {
    id: `${playbook.id}:${step.id}`,
    title: step.title,
    playbookRef: `${playbook.id}@${playbook.version}`,
    refs: {
      jobId: playbook.refs?.jobId ?? null,
      journeyId: playbook.refs?.journeyId ?? null,
      outcomeId: playbook.refs?.outcomeId ?? null,
    },
    guidance: step.expectedState,
    inputs: operation.bindings.map(({ name, type, required }) => ({ name, type, required })),
    authority: [{ description: 'The execution host checks this authority.', reference: operation.authorityRef, required: true }],
    done: { id: step.doneCheck.id, description: step.doneCheck.description },
    alternatives: step.alternatives.map(({ id, description, operationId }) => ({ id, description, operationId })),
    recovery: step.recovery.filter(({ safe }) => safe === true).map(({ description }) => description),
    requiresHumanApproval: step.requiresHumanApproval || operation.requiresHumanApproval || operation.type === 'human-confirm',
    approval: playbook.approval,
    execution: { approved: false, authorizedBy: EXECUTION_HOST },
  };
}

function searchHelp(query: HelpQuery, playbooks: readonly ExecutablePlaybook[]): HelpEntry[] {
  const needle = query.text?.toLowerCase().trim();
  const entries: HelpEntry[] = [];
  for (const playbook of playbooks) {
    if (playbook.approval.status !== 'approved' ||
        (query.playbookId !== undefined && query.playbookId !== playbook.id) ||
        (query.jobId !== undefined && query.jobId !== playbook.refs?.jobId) ||
        (query.journeyId !== undefined && query.journeyId !== playbook.refs?.journeyId) ||
        (query.outcomeId !== undefined && query.outcomeId !== playbook.refs?.outcomeId)) continue;
    for (const step of playbook.steps) {
      if ((query.stepId !== undefined && query.stepId !== step.id) ||
          (query.operationId !== undefined && query.operationId !== step.operation.operationId)) continue;
      if (needle && ![playbook.id, playbook.title, step.id, step.title, step.expectedState, step.operation.operationId]
        .some((value) => value.toLowerCase().includes(needle))) continue;
      entries.push(entryFromStep(playbook, step));
      if (entries.length === 100) return entries;
    }
  }
  return entries;
}

function nextAction(entries: HelpEntry[]): string | null {
  return entries.length ? null : 'No approved guidance matched; continue with local work or refine the query.';
}

export function localAgentHelp(query: HelpQuery, bundle: ApprovedBundle): HelpResult {
  const entries = searchHelp(query, bundle.playbooks);
  return { mode: 'local', degraded: false, entries, warnings: [], nextAction: nextAction(entries) };
}

export async function agentHelp(query: HelpQuery, options: AgentHelpOptions): Promise<HelpResult> {
  const local = localAgentHelp(query, options.bundle);
  if (!options.remote) return local;
  let timer: ClockTimer | undefined;
  const abort = new AbortController();
  try {
    const remote = options.remote(abort.signal);
    const deadline = new Promise<never>((_, reject) => {
      timer = systemClock.setTimeout(() => {
        reject(new Error('remote help unavailable'));
        abort.abort();
      }, options.timeoutMs ?? 5000);
    });
    const approved = readApprovedBundle(await Promise.race([remote, deadline]));
    const remoteEntries = searchHelp(query, approved.playbooks);
    const keys = new Set(remoteEntries.map(({ id, playbookRef }) => JSON.stringify([id, playbookRef])));
    const entries = [...remoteEntries, ...local.entries.filter(({ id, playbookRef }) =>
      !keys.has(JSON.stringify([id, playbookRef])))].slice(0, 100);
    return { mode: 'remote', degraded: false, entries, warnings: [], nextAction: nextAction(entries) };
  } catch {
    return { ...local, mode: 'offline', degraded: true, warnings: ['Remote help is unavailable.'] };
  } finally {
    if (timer !== undefined) systemClock.clearTimeout(timer);
  }
}
