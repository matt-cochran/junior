export const DEFAULT_OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';

const OPENROUTER_HOSTS = new Set([
  'openrouter.ai',
  'eu.openrouter.ai',
  'us.openrouter.ai',
]);

/** An explicit region must never fall back to the global endpoint. */
export function resolveOpenRouterApiBase(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.OPENROUTER_BASE_URL?.trim();
  if (!configured) return DEFAULT_OPENROUTER_API_BASE;

  const url = URL.parse(configured);
  if (url?.protocol !== 'https:' || !OPENROUTER_HOSTS.has(url.hostname) ||
      url.port || url.username || url.password || url.search || url.hash ||
      url.pathname.replace(/\/+$/, '') !== '/api/v1') {
    throw new Error('OPENROUTER_BASE_URL must be the HTTPS /api/v1 endpoint on openrouter.ai, us.openrouter.ai, or eu.openrouter.ai');
  }
  return `${url.origin}/api/v1`;
}
