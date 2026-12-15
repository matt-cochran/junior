import { resolveOpenRouterApiBase } from './openrouter-endpoint.ts';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {configWritePath, LOCAL_CONFIG_FILE, readProjectConfig} from './project-config.ts';
import {readDataPolicy, type DataPolicy} from './data-policy.ts';
import {GATEWAYS, GatewayError, resolveGatewayKey, resolveJevGateway, validateJevProvider, type GatewayKind, type JevProvider} from './gateway.ts';
import {loadModelConfig} from './roster.ts';

export type RoutingPriority = 'provider-control' | 'one-key';
type KeySource = {configured: boolean; source: 'env' | 'auth' | null; name: string | null};
export type RoutingRecommendation = {
  priority: RoutingPriority;
  jevProvider: 'typesafe' | 'openrouter';
  command: string;
  reason: string;
  credentialsAssumingOpenRouterCoding: number;
  tradeoffs: string[];
};
export type CallRouting = {
  configPath: string;
  coding: {provider: string; model: string; selection: 'project' | 'builtin'; modelRouting: string; via: 'openrouter' | 'pi-provider'; endpoint: string | null; upstream: string};
  jev: {provider: JevProvider; candidate: GatewayKind; resolved: GatewayKind | null; status: 'resolved' | 'blocked'; model: string; endpoint: string; transport: 'direct-http' | 'pi-openrouter'; keySource: KeySource; fallbackAllowed: boolean; error?: {code: string; message: string}};
  projectDataPolicy: DataPolicy | null;
  accountSettings: {verified: false; scope: string; link: string};
  warnings: string[];
  recommendations: RoutingRecommendation[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function providerValue(value: unknown): JevProvider {
  try { return validateJevProvider(value); }
  catch { throw Error('jev.provider must be auto, openrouter or typesafe.'); }
}

/** Read strictly through the project/local seam: a setter must never replace malformed configuration with defaults. */
function readConfig(cwd: string): Record<string, unknown> {
  const read = readProjectConfig(cwd);
  if (read.errors.length > 0) {
    const local = read.errors.some((error) => error.path.endsWith(LOCAL_CONFIG_FILE));
    const file = local ? LOCAL_CONFIG_FILE : 'delivery.config.json';
    throw Error(`Cannot read ${file} as valid JSON; fix it before changing routing.`);
  }
  const document = read.config;
  for (const field of ['jev', 'models']) {
    if (document[field] !== undefined && !isRecord(document[field])) throw Error(`delivery.config.json ${field} must be an object.`);
  }
  for (const field of ['provider', 'model']) {
    if (document[field] !== undefined && (typeof document[field] !== 'string' || !(document[field] as string).trim())) throw Error(`delivery.config.json ${field} must be a non-empty string.`);
  }
  const jev = document.jev as Record<string, unknown> | undefined;
  if (jev?.provider !== undefined) providerValue(jev.provider);
  return document;
}

/** The target file's own values, so writing an overlay never copies the merged project settings into it. */
function readWriteTarget(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let document: unknown;
  try { document = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw Error(`Cannot read ${path} as valid JSON; fix it before changing routing.`); }
  if (!isRecord(document)) throw Error(`${path} must be an object.`);
  return document;
}

function keySource(kind: GatewayKind, env: NodeJS.ProcessEnv): KeySource {
  const gateway = GATEWAYS[kind];
  const name = [gateway.keyEnv, ...(gateway.keyAliases ?? [])].find((name) => !!env[name]?.trim());
  if (name) return {configured: true, source: 'env', name};
  const configured = !!resolveGatewayKey(kind, {env});
  return {configured, source: configured ? 'auth' : null, name: configured ? `auth.json:${gateway.authKey}` : null};
}

function recommendations(): RoutingRecommendation[] {
  return [
    {
      priority: 'provider-control', jevProvider: 'typesafe', command: 'junior config routing --jev-provider typesafe',
      reason: 'Keep coding on its configured route and send Jev directly to Typesafe, avoiding changes to OpenRouter account settings.',
      credentialsAssumingOpenRouterCoding: 2,
      tradeoffs: ['A separate Typesafe credential and trust relationship are required.', 'Jev inputs go to Typesafe under its terms; direct routing is not a privacy guarantee.', 'A missing Typesafe key blocks Jev instead of falling back to OpenRouter.'],
    },
    {
      priority: 'one-key', jevProvider: 'openrouter', command: 'junior config routing --jev-provider openrouter',
      reason: 'Use the OpenRouter credential for Jev as well as OpenRouter coding, keeping credential management simpler.',
      credentialsAssumingOpenRouterCoding: 1,
      tradeoffs: ['Jev is subject to OpenRouter account privacy and provider restrictions and may be blocked; assess the account policy.', 'Relaxing account-wide settings can affect other OpenRouter usage. Junior does not change them.', 'Coding keeps its configured route; a non-OpenRouter coding provider may still need another credential.'],
    },
  ];
}

/** Offline, read-only destination snapshot. Credential values never enter the result. */
export function inspectCallRouting(cwd: string, env: NodeJS.ProcessEnv = process.env, jevOverride?: JevProvider): CallRouting {
  const root = resolve(cwd);
  const document = readConfig(root);
  const selected = jevOverride ?? providerValue((document.jev as Record<string, unknown> | undefined)?.provider ?? 'auto');
  const policy = readDataPolicy(root);
  const model = loadModelConfig(root);
  const candidate: GatewayKind = selected === 'auto' ? (resolveGatewayKey('typesafe', {env}) ? 'typesafe' : 'openrouter') : selected;
  const gateway = GATEWAYS[candidate];
  let resolved: GatewayKind | null = null;
  let error: CallRouting['jev']['error'];
  try {
    resolved = resolveJevGateway(selected, {env, policy})?.kind ?? null;
    if (!resolved) error = {code: 'jev_provider_key_missing', message: 'No Jev gateway credential resolves. Auto may still attempt the legacy Pi/OpenRouter path; configure a key or pin Typesafe to fail closed.'};
  } catch (cause) {
    error = {code: cause instanceof GatewayError ? cause.code : 'data_policy_unsatisfied', message: cause instanceof Error ? cause.message : 'Jev routing could not be resolved.'};
  }
  const warnings: string[] = [
    'The Jev route shown is the project default; an explicit handoff task jev.provider may override it.',
    'Pi provider endpoint overrides are not inspected here; confirm custom Pi configuration or run receipts before relying on displayed default OpenRouter endpoints.',
  ];
  if (selected === 'auto') warnings.push('Auto prefers Typesafe when its key resolves, otherwise OpenRouter; pin a provider for a stable destination.');
  if (candidate === 'typesafe' && model.provider === 'openrouter') warnings.push('Direct Jev bypasses OpenRouter account settings, but coding calls still use OpenRouter.');
  if (model.routing === 'auto') warnings.push('The coding route shown is the project default; task overrides or approved model routing may choose another model.');
  if (!policy && model.provider === 'openrouter') warnings.push('No Junior project data policy is configured; OpenRouter account settings still apply.');
  return {
    configPath: join(root, 'delivery.config.json'),
    coding: {provider: model.provider, model: model.model, selection: model.source, modelRouting: model.routing, via: model.provider === 'openrouter' ? 'openrouter' : 'pi-provider', endpoint: model.provider === 'openrouter' ? `${resolveOpenRouterApiBase(env)}/chat/completions` : null, upstream: model.provider === 'openrouter' ? 'OpenRouter selects upstream providers subject to account settings and Junior request policy; actual provider is not verified offline.' : 'Pi resolves this provider and its endpoint; the destination is not verified offline.'},
    jev: {provider: selected, candidate, resolved, status: resolved ? 'resolved' : 'blocked', model: gateway.jevModel, endpoint: candidate === 'openrouter' ? `${resolveOpenRouterApiBase(env)}/systemone` : `${gateway.baseUrl}/v1/systemone`, transport: candidate === 'typesafe' ? 'direct-http' : 'pi-openrouter', keySource: keySource(candidate, env), fallbackAllowed: selected === 'auto', ...(error ? {error} : {})},
    projectDataPolicy: policy,
    accountSettings: {verified: false, scope: 'Account-wide OpenRouter settings affect all OpenRouter usage on that account.', link: 'https://openrouter.ai/settings/privacy'},
    warnings,
    recommendations: recommendations(),
  };
}

/** #308: one line of the provider's declared request limits (overrides show in `junior doctor`). */
function jevLimitLine(kind: GatewayKind): string {
  const limits = GATEWAYS[kind].jev;
  return `${limits.maxInputTokens.toLocaleString('en-US')} input tokens per request, ${limits.maxConcurrency} in flight, ${limits.minIntervalMs}ms between starts, ${limits.maxAttempts} attempts for rate limits and transient errors`;
}

/** Human-readable explanation with optional priority-guided recommendation. */
export function renderCallRouting(snapshot: CallRouting, priority?: RoutingPriority): string {
  const {coding, jev} = snapshot;
  const lines = [
    `Project routing (${snapshot.configPath})`,
    `Coding default: ${coding.provider}/${coding.model} via ${coding.via === 'openrouter' ? 'Pi -> OpenRouter -> upstream provider' : 'Pi provider'}.`,
    ...(coding.endpoint ? [`Coding default endpoint: ${coding.endpoint}`] : []),
    coding.upstream,
    `Jev: selected ${jev.provider}; ${jev.status}${jev.resolved ? ` via ${jev.resolved}` : ` (intended ${jev.candidate})`}.`,
    `Jev ${jev.candidate === 'openrouter' ? 'default ' : ''}endpoint: ${jev.endpoint}; model ${jev.model}; ${jev.transport}.`,
    `Jev request limits (${jev.candidate}): ${jevLimitLine(jev.candidate)}.`,
    `Jev credential source: ${jev.keySource.name ?? 'none configured'} (values hidden).`,
    jev.provider === 'typesafe' ? 'Typesafe is pinned: Jev never falls back to OpenRouter.' : jev.provider === 'openrouter' ? 'OpenRouter is pinned: Jev never switches to Typesafe automatically.' : 'Auto allows a destination change when available credentials change.',
    ...(jev.error ? [`Jev blocked: ${jev.error.message}`] : []),
    'Jev credential setup: junior auth set typesafe, or set TYPESAFE_JEV_API_KEY (TYPESAFE_API_KEY is also accepted). OpenRouter uses OPENROUTER_API_KEY or its stored credential.',
    `Junior project data policy: ${snapshot.projectDataPolicy ? JSON.stringify(snapshot.projectDataPolicy) : 'not configured'}.`,
    `OpenRouter account settings: unverified offline. ${snapshot.accountSettings.scope}`,
    `Review account settings: ${snapshot.accountSettings.link}`,
    'Direct Jev sends inputs to Typesafe under its terms; this is a separate trust relationship, not a privacy guarantee.',
    ...snapshot.warnings.map((warning) => `Note: ${warning}`),
  ];
  for (const item of snapshot.recommendations.filter((item) => !priority || item.priority === priority)) {
    lines.push(`Priority ${item.priority}: ${item.reason}`, `  ${item.command}`, `  Credentials when coding uses OpenRouter: ${item.credentialsAssumingOpenRouterCoding}.`, ...item.tradeoffs.map((tradeoff) => `  ${tradeoff}`));
  }
  return `${lines.join('\n')}\n`;
}

type RoutingArgs = {json: boolean; dryRun: boolean; provider?: JevProvider; priority?: RoutingPriority; help: boolean};
type RoutingParse = {argv: string[]; index: number; seen: Set<string>; parsed: RoutingArgs};

function readRoutingFlag(state: RoutingParse): void {
  const flag = state.argv[state.index];
  if (state.seen.has(flag)) throw Error(`Duplicate routing option ${flag}.`);
  state.seen.add(flag);
  if (flag === '--json') state.parsed.json = true;
  else if (flag === '--dry-run') state.parsed.dryRun = true;
  else if (flag === '--help' || flag === '-h') state.parsed.help = true;
  else if (flag === '--jev-provider') state.parsed.provider = providerValue(state.argv[++state.index]);
  else if (flag === '--priority') {
    const priority = state.argv[++state.index];
    if (priority !== 'provider-control' && priority !== 'one-key') throw Error('--priority must be provider-control or one-key.');
    state.parsed.priority = priority;
  } else throw Error('Unknown routing option. Use junior config routing --help.');
}

function parseArgs(argv: string[]): RoutingArgs {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return {json: false, dryRun: false, help: true};
  if (argv[0] !== 'routing') throw Error('Expected junior config routing.');
  const state: RoutingParse = {argv, index: 1, seen: new Set(), parsed: {json: false, dryRun: false, help: false}};
  while (state.index < argv.length) {
    readRoutingFlag(state);
    state.index += 1;
  }
  if (state.parsed.dryRun && !state.parsed.provider) throw Error('--dry-run needs --jev-provider.');
  return state.parsed;
}

const HELP = 'Usage: junior config routing [--json] [--priority provider-control|one-key]\n       junior config routing --jev-provider typesafe|openrouter|auto [--dry-run] [--json]\nInspect destinations offline. A setter changes only project jev.provider, never credentials, consents, policies or OpenRouter account settings.\n';

/** Configure only the project's Jev provider; all destination inspection is offline. */
export async function runRoutingConfig(argv: string[], deps: {cwd?: string; env?: NodeJS.ProcessEnv; stdout?: (s: string) => void} = {}): Promise<number> {
  const out = deps.stdout ?? ((text: string) => process.stdout.write(text));
  try {
    const args = parseArgs(argv);
    if (args.help) { out(HELP); return 0; }
    const cwd = resolve(deps.cwd ?? process.cwd());
    const document = readConfig(cwd);
    const snapshot = inspectCallRouting(cwd, deps.env ?? process.env, args.provider);
    let change: {provider: JevProvider; applied: boolean; changed: boolean} | undefined;
    if (args.provider !== undefined) {
      const previous = (document.jev as Record<string, unknown> | undefined)?.provider;
      const changed = previous !== args.provider;
      change = {provider: args.provider, applied: !args.dryRun, changed};
      if (!args.dryRun && changed) {
        const path = configWritePath(cwd, 'jev');
        const target = readWriteTarget(path);
        const jev = target.jev as Record<string, unknown> | undefined;
        writeFileSync(path, `${JSON.stringify({...target, jev: {...jev, provider: args.provider}}, null, 2)}\n`);
      }
    }
    const recommendation = args.priority ? snapshot.recommendations.find((item) => item.priority === args.priority) : undefined;
    if (args.json) out(`${JSON.stringify({...snapshot, ...(change ? {change} : {}), ...(recommendation ? {recommendation} : {})}, null, 2)}\n`);
    else {
      if (change) out(`${args.dryRun ? 'Preview only' : change.changed ? 'Updated' : 'Already configured'}: jev.provider = ${change.provider}${args.dryRun ? '; no files written' : ''}.\n`);
      out(renderCallRouting(snapshot, args.priority));
    }
    return 0;
  } catch (error) {
    out(`Routing configuration error: ${error instanceof Error ? error.message : 'unable to inspect routing'}\n`);
    return 1;
  }
}
