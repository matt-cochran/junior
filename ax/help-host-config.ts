import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AgentHelpOptions } from './help.ts';

/** The startup operator selects a trusted provider. Tool arguments never select its source. */
export async function loadRemoteHelpProvider(env: NodeJS.ProcessEnv): Promise<AgentHelpOptions['remote']> {
  const modulePath = env.JUNIOR_HELP_HOST_MODULE;
  if (!modulePath) return undefined;
  if (!isAbsolute(modulePath)) throw new Error('Remote help requires an absolute startup module path.');

  const host = await import(pathToFileURL(modulePath).href) as { loadApprovedHelp?: AgentHelpOptions['remote'] };
  if (typeof host.loadApprovedHelp !== 'function') throw new Error('Remote help requires a loadApprovedHelp export.');
  return host.loadApprovedHelp;
}
