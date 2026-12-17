import { closeSync, openSync, readSync } from 'node:fs';
import { systemClock } from '../clock.ts';
import { openMcpSession } from '../tools/tools-mcp.ts';
import { createFileFeedbackStore, FeedbackOutbox, type FeedbackEventInput } from './feedback.ts';
import { journeezeMcpFeedbackTransport } from './journeeze-feedback.ts';
interface FeedbackIo { out(line: string): void; err(line: string): void }

const USAGE = [
  'Usage: junior feedback record <outbox> <tenant> <project> <observations.json>',
  '       junior feedback drain <outbox> <tenant> <project> -- <mcp-bridge> [args...]',
  '       junior feedback retry <outbox> <tenant> <project> <blocked-event-id>',
].join('\n');
const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_RECORDS = 100;

function readObservations(path: string): FeedbackEventInput[] {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(MAX_INPUT_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
    }
    if (total > MAX_INPUT_BYTES) throw new Error('observations exceed the size limit');
    const decoded: unknown = JSON.parse(buffer.toString('utf8', 0, total));
    const inputs = Array.isArray(decoded) ? decoded : [decoded];
    if (inputs.length === 0 || inputs.length > MAX_RECORDS
        || inputs.some((input) => input === null || typeof input !== 'object' || Array.isArray(input))) {
      throw new Error('expected one to 100 observation objects');
    }
    return inputs as FeedbackEventInput[];
  } finally {
    closeSync(fd);
  }
}

export async function runFeedbackCommand(
  argv: string[],
  io: FeedbackIo = { out: (line) => console.log(line), err: (line) => console.error(line) },
  open = openMcpSession,
): Promise<number> {
  const [sub, path, tenantId, projectId, separator, command, ...args] = argv;
  if (sub === '--help' || sub === '-h') {
    io.out(USAGE);
    return 0;
  }
  const recordPath = sub === 'record' && argv.length === 5 ? separator : undefined;
  const retryId = sub === 'retry' && argv.length === 5 ? separator : undefined;
  const canDrain = sub === 'drain' && separator === '--' && command;
  if (!path || !tenantId || !projectId || (!recordPath && !canDrain && !retryId)) {
    io.err(USAGE);
    return 2;
  }

  let outbox: FeedbackOutbox;
  try {
    outbox = new FeedbackOutbox({ store: createFileFeedbackStore(path) });
  } catch {
    io.err(JSON.stringify({ error: 'outbox_unavailable' }));
    return 2;
  }

  if (retryId) {
    const queued = outbox.retryBlocked(retryId, projectId, {
      tenantId, allowedProjectIds:[projectId], scopes:['feedback:write'],
      principalKind:'service', actorId:'local-feedback-retry', grantId:'local-feedback-retry',
    });
    io.out(JSON.stringify({queued,eventId:retryId}));
    return queued ? 0 : 1;
  }

  if (recordPath) {
    let inputs: FeedbackEventInput[];
    try {
      inputs = readObservations(recordPath);
    } catch {
      io.err(JSON.stringify({ error: 'invalid_observations' }));
      return 2;
    }
    const results = outbox.recordBatch(inputs, {
      tenantId,
      allowedProjectIds: [projectId],
      scopes: ['feedback:write'],
      principalKind: 'service',
      actorId: 'local-feedback-record',
      grantId: 'local-feedback-record',
    });
    io.out(JSON.stringify({ results }));
    return results.some((result) => result.status === 'rejected') ? 1 : 0;
  }

  if (!command) return 2;
  const queue = outbox.entries(tenantId).filter(({ event }) => event.productId === projectId);
  const due = queue.some(({ state, nextAttemptAt }) =>
    state === 'pending' && (nextAttemptAt === null || Date.parse(nextAttemptAt) <= systemClock.now()),
  );
  if (!due) {
    io.out(JSON.stringify({ delivered: 0, failed: 0, blocked: 0, skipped: queue.length }));
    return 0;
  }

  try {
    const session = await open({ command, args, timeoutMs: 30_000 });
    try {
      // Local scope selects queued entries. The remote MCP credential authorizes the write.
      const result = await outbox.drain(journeezeMcpFeedbackTransport(session), {
        tenantId,
        allowedProjectIds: [projectId],
        scopes: ['feedback:write'],
        principalKind: 'service',
        actorId: 'local-feedback-drain',
        grantId: 'local-feedback-drain',
      });
      io.out(JSON.stringify(result));
      return result.failed || result.blocked ? 1 : 0;
    } finally {
      await session.close().catch(() => undefined);
    }
  } catch {
    io.err(JSON.stringify({ error: 'feedback_delivery_unavailable' }));
    return 1;
  }
}
