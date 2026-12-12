import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { HostedPlaybooks } from './operations.ts';
import type { PlaybookExecutionHost } from './playbook-runner.ts';
import { readApprovedBundle } from './playbooks.ts';

/** The owning process configures these paths at startup, outside tool arguments. */
export async function loadHostedPlaybooks(env: NodeJS.ProcessEnv): Promise<HostedPlaybooks | undefined> {
  const modulePath = env.JUNIOR_PLAYBOOK_HOST_MODULE;
  const bundlePath = env.JUNIOR_PLAYBOOK_APPROVED_BUNDLE;
  if (!modulePath && !bundlePath) return undefined;
  if (!modulePath || !bundlePath || !isAbsolute(modulePath) || !isAbsolute(bundlePath)) {
    throw new Error('Hosted playbooks require absolute host-module and approved-bundle paths.');
  }

  const bundle = readApprovedBundle(JSON.parse(await readFile(bundlePath, 'utf8')));
  const module = await import(pathToFileURL(modulePath).href) as {
    createPlaybookExecutionHost?: () => PlaybookExecutionHost | Promise<PlaybookExecutionHost>;
  };
  if (typeof module.createPlaybookExecutionHost !== 'function') {
    throw new Error('The host module must export createPlaybookExecutionHost.');
  }
  const host = await module.createPlaybookExecutionHost();
  if (!host?.principal?.actorId || !host.principal.tenantId || !host.principal.projectId
      || !Array.isArray(host.principal.scopes) || !(host.operations instanceof Map)
      || typeof host.readState !== 'function' || typeof host.hasApproval !== 'function'
      || typeof host.observe !== 'function') {
    throw new Error('The host module returned incomplete playbook execution dependencies.');
  }
  return { bundle, host };
}
