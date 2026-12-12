import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CONTINUATION_ID, type ClarificationReceiptHost, type Principal } from './operations.ts';
import { readClarificationReceiptStatus } from '../clarify.ts';

interface Assignment {
  continuationId: string;
  tenantId: string;
  projectId: string;
  ownerId: string;
  ownerKind: Principal['principalKind'];
  sessionId: string;
  round: number;
  receiptPath: string;
}

function parseAssignment(value: unknown): Assignment {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid clarification receipt assignment.');
  }
  const row = value as Record<string, unknown>;
  const { continuationId, tenantId, projectId, ownerId, ownerKind, sessionId, round, receiptPath } = row;
  if (Object.keys(row).length !== 8 ||
      typeof continuationId !== 'string' || continuationId.length !== 36 || !CONTINUATION_ID.test(continuationId) ||
      typeof tenantId !== 'string' || !tenantId ||
      typeof projectId !== 'string' || !projectId ||
      typeof ownerId !== 'string' || !ownerId ||
      (ownerKind !== 'human' && ownerKind !== 'agent' && ownerKind !== 'service') ||
      typeof sessionId !== 'string' || !sessionId ||
      typeof round !== 'number' || !Number.isSafeInteger(round) || round < 1 ||
      typeof receiptPath !== 'string' || !isAbsolute(receiptPath)) {
    throw new Error('Invalid clarification receipt assignment.');
  }
  return { continuationId, tenantId, projectId, ownerId, ownerKind, sessionId, round, receiptPath };
}

/** A trusted startup file assigns exactly one continuation to an owner. */
export async function loadClarificationReceiptHost(
  env: NodeJS.ProcessEnv,
): Promise<ClarificationReceiptHost | undefined> {
  const modulePath = env.JUNIOR_CLARIFICATION_HOST_MODULE;
  const assignmentPath = env.JUNIOR_CLARIFICATION_RECEIPT_ASSIGNMENT;
  if (!modulePath && !assignmentPath) return undefined;
  if (!modulePath || !assignmentPath || !isAbsolute(modulePath) || !isAbsolute(assignmentPath)) {
    throw new Error('Clarification receipt access requires absolute startup module and assignment paths.');
  }
  const file = await open(assignmentPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let assignment: Assignment;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 16_384 || (info.mode & 0o077) !== 0 ||
        typeof process.getuid !== 'function' || info.uid !== process.getuid()) {
      throw new Error('The clarification receipt assignment must be private and owned by the serving user.');
    }
    assignment = parseAssignment(JSON.parse(await file.readFile('utf8')));
  } finally {
    await file.close();
  }
  const host = await import(pathToFileURL(modulePath).href) as {
    currentClarificationPrincipal?: ClarificationReceiptHost['currentPrincipal'];
  };
  if (typeof host.currentClarificationPrincipal !== 'function') {
    throw new Error('The host module must export currentClarificationPrincipal.');
  }
  return {
    currentPrincipal: host.currentClarificationPrincipal,
    projectId: assignment.projectId,
    tenantId: assignment.tenantId,
    ownerId: assignment.ownerId,
    ownerKind: assignment.ownerKind,
    continuationId: assignment.continuationId,
    readStatus: () => readClarificationReceiptStatus(
      assignment.receiptPath, assignment.sessionId, assignment.round, assignment.continuationId,
    ),
  };
}
