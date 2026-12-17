import type {
  FeedbackDeliveryAck,
  FeedbackEvent,
  FeedbackTransport,
  SourceKind,
  Surface,
} from './feedback.ts';

const OBSERVATIONS = [
  'failed-discovery', 'invalid-input', 'unresolved-guidance', 'authority-denied',
  'approval-required', 'approval-granted', 'retry', 'recovery', 'human-escalation',
  'owner-interruption', 'tool-call', 'tool-result', 'abandonment', 'success',
] as const;

type Observation = (typeof OBSERVATIONS)[number];
const observationNames = new Set<string>(OBSERVATIONS);
const MAX_BATCH = 50;

export interface JourneezeObservation {
  event_id: string;
  run_id: string;
  recorded_at: string;
  contract_version: string;
  tenant_id: string;
  product_id: string;
  job_id: string;
  outcome_id: string;
  surface: Surface;
  source_kind: SourceKind;
  event_kind: Observation;
}

/** The configured MCP client owns the credential and tenant/project connection. */
export type SubmitJourneezeObservations = (
  projectId: string,
  source: SourceKind,
  events: readonly JourneezeObservation[],
) => Promise<readonly FeedbackDeliveryAck[]>;

function classify(event: FeedbackEvent): Observation | undefined {
  if (event.eventKind === 'resistance') {
    const observation = event.attributes.observation;
    if (typeof observation === 'string' && observationNames.has(observation)) {
      return observation as Observation;
    }
  }
  if (event.eventKind === 'outcome' && event.attributes.status === 'success') return 'success';
  if (event.eventKind === 'help' && event.attributes.resolved === false) return 'unresolved-guidance';
  return undefined;
}

export function journeezeFeedbackTransport(submit: SubmitJourneezeObservations): FeedbackTransport {
  return {
    async send(events) {
      const acks: FeedbackDeliveryAck[] = [];
      const cohorts = new Map<SourceKind, JourneezeObservation[]>();
      if (!events.length) return acks;
      const { tenantId, productId } = events[0];
      for (const event of events) {
        const event_kind = classify(event);
        if (event.tenantId !== tenantId || event.productId !== productId) {
          acks.push({ eventId: event.eventId, status: 'rejected', reason: 'scope_mismatch', retryable: false });
          continue;
        }
        if (!event_kind) {
          acks.push({ eventId: event.eventId, status: 'rejected', reason: 'unsupported_observation', retryable: false });
          continue;
        }
        const group = cohorts.get(event.sourceKind) ?? [];
        group.push({
          event_id: event.eventId,
          run_id: event.runId,
          recorded_at: event.recordedAt,
          contract_version: event.contractVersion,
          tenant_id: tenantId,
          product_id: productId,
          job_id: event.jobId,
          outcome_id: event.outcomeId,
          surface: event.surface,
          source_kind: event.sourceKind,
          event_kind,
        });
        cohorts.set(event.sourceKind, group);
      }
      for (const [source, observations] of cohorts) {
        for (let start = 0; start < observations.length; start += MAX_BATCH) {
          const batch = observations.slice(start, start + MAX_BATCH);
          const ids = new Set(batch.map((event) => event.event_id));
          try {
            const accepted = await submit(productId, source, batch);
            acks.push(...accepted.filter((ack) => ids.has(ack.eventId)));
          } catch {
            // Missing acknowledgements keep this chunk queued for the next drain.
          }
        }
      }
      return acks;
    },
  };
}

/** Bind the outbox to an already connected MCP session. The session owns credentials. */
export function journeezeMcpFeedbackTransport(
  session: Pick<import('../tools/tools-mcp.ts').McpSession, 'call'>,
): FeedbackTransport {
  return journeezeFeedbackTransport(async (projectId, source, events) => {
    const { value, isError } = await session.call([{
      name: 'submit_resistance_observations',
      arguments: { project_id: projectId, source_kind: source, events },
    }]);
    if (isError && value && typeof value === 'object' && 'code' in value && typeof value.code === 'string'
        && /^[a-z][a-z0-9_]{0,63}$/.test(value.code) && 'retryable' in value && typeof value.retryable === 'boolean') {
      return events.map((event) => ({eventId:event.event_id,status:'rejected' as const,
        reason:value.code as string,retryable:value.retryable as boolean}));
    }
    if (isError || typeof value !== 'object' || value === null || !('acknowledgments' in value) ||
        !Array.isArray(value.acknowledgments)) {
      return [];
    }
    const acknowledgments = new Map<string, FeedbackDeliveryAck>();
    const duplicates = new Set<string>();
    for (const receipt of value.acknowledgments as unknown[]) {
      if (typeof receipt !== 'object' || receipt === null || !('index' in receipt) ||
          typeof receipt.index !== 'number' || !Number.isInteger(receipt.index) ||
          !('eventId' in receipt) || typeof receipt.eventId !== 'string' ||
          events[receipt.index]?.event_id !== receipt.eventId || !('status' in receipt)) continue;
      const { eventId, status } = receipt;
      if (acknowledgments.has(eventId)) {
        duplicates.add(eventId);
        continue;
      }
      if (status === 'accepted' || status === 'duplicate') {
        acknowledgments.set(eventId, { eventId, status });
      } else if (status === 'rejected' && 'retryable' in receipt && typeof receipt.retryable === 'boolean') {
        const reason = 'reason' in receipt && typeof receipt.reason === 'string' &&
          /^[a-z][a-z0-9_]{0,63}$/.test(receipt.reason) ? receipt.reason : 'rejected';
        acknowledgments.set(eventId, { eventId, status, reason, retryable: receipt.retryable });
      }
    }
    return [...acknowledgments.values()].filter(({ eventId }) => !duplicates.has(eventId));
  });
}
