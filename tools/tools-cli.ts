/**
 * CLI parsing and main entry point for junior-tools.
 * Split from tools/tools.ts per ADR 0016; the facade keeps the entry block.
 */

import fs from "node:fs";
import process from "node:process";
import {
  HopError,
  TOOL_NAMES,
  defaultManagedStatePath,
  initHop,
  isRecord,
  readJsonFile,
  toHopError,
} from "./tools-manifest.ts";
import type { HopManifest, InitOptions, ToolName } from "./tools-manifest.ts";
import { callHop, inspectHop } from "./tools-call.ts";
import type { InspectReport } from "./tools-call.ts";
import type { CallOutcome, CallRequest } from "./tools-env.ts";

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseInitConfig(configPath: string | undefined): InitOptions {
  if (!configPath) return {};
  const raw = readJsonFile(configPath);
  if (!isRecord(raw)) throw new HopError("BAD_REQUEST", "config must be a JSON object");
  const options: InitOptions = {};
  if (typeof raw.projectId === "string") options.projectId = raw.projectId;
  if (typeof raw.timeoutMs === "number") options.timeoutMs = raw.timeoutMs;
  if (typeof raw.lockTimeoutMs === "number") options.lockTimeoutMs = raw.lockTimeoutMs;
  if (isRecord(raw.tools)) {
    options.tools = raw.tools as InitOptions["tools"];
  }
  return options;
}

async function cliInit(args: string[]): Promise<HopManifest> {
  const [hopPath, configPath] = args;
  if (!hopPath) throw new HopError("USAGE", "usage: tools.ts init <hop.json> [config.json]");
  return initHop(hopPath, { managedStatePath: defaultManagedStatePath(), ...parseInitConfig(configPath) });
}

const CALL_USAGE =
  "Usage: junior tools call [<hop.json>] <fmeca|cpm|crossmatrix|scientific-process|elicitation> <request.json|-> [key=value ...] [--full]";

function isToolName(value: string | undefined): value is ToolName {
  return value !== undefined && (TOOL_NAMES as readonly string[]).includes(value);
}

/** Read the full `call` request object from stdin (`-`). */
async function readStdinRequest(): Promise<unknown> {
  let raw = "";
  try {
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) raw += chunk;
  } catch (err) {
    throw new HopError("BAD_REQUEST", "cannot read request from stdin", err);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new HopError("BAD_REQUEST", "invalid JSON on stdin", err);
  }
}

/** Decode inline `key=value` pairs: JSON when valid, otherwise a raw string. */
function parseInlineArguments(pairs: string[]): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new HopError("USAGE", `inline argument must be key=value: ${pair}`);
    const key = pair.slice(0, eq);
    const raw = pair.slice(eq + 1);
    try {
      args[key] = JSON.parse(raw);
    } catch {
      args[key] = raw;
    }
  }
  return args;
}

/**
 * Build the request from the positional tail: a request file path, `-` for
 * stdin, or an inline `<method> [key=value ...]` form keyed on whether the
 * first tail argument is an existing file path.
 */
async function buildCallRequest(rest: string[]): Promise<CallRequest> {
  const source = rest[0];
  if (source === undefined) throw new HopError("USAGE", CALL_USAGE);
  if (source === "-" || fs.existsSync(source)) {
    if (rest.length > 1) throw new HopError("USAGE", CALL_USAGE);
    const raw = source === "-" ? await readStdinRequest() : readJsonFile(source);
    if (!isRecord(raw)) throw new HopError("BAD_REQUEST", "request must be a JSON object");
    return raw as unknown as CallRequest;
  }
  return { tool: source, arguments: parseInlineArguments(rest.slice(1)) };
}

const CALL_HOP_COMMAND = "junior tools call --hop <path> <tool> ...";

/** Remove `call` options that precede the tool name, leaving the positional tail. */
function parseCallOptions(args: string[]): { hopPath?: string; positional: string[] } {
  const positional: string[] = [];
  let hopPath: string | undefined;
  let beforeTool = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--full") continue;
    if (beforeTool && isToolName(arg)) beforeTool = false;
    if (beforeTool && arg === "--hop") {
      const value = args[index + 1];
      if (value === undefined) throw new HopError("USAGE", CALL_USAGE);
      hopPath = value;
      index++;
      continue;
    }
    positional.push(arg);
  }
  return { hopPath, positional };
}

async function cliCall(args: string[], hopOption?: string): Promise<CallOutcome> {
  const leadingHop = isToolName(args[0]) ? undefined : args[0];
  const envHop = hopOption === undefined ? process.env.JUNIOR_HOP?.trim() || undefined : undefined;
  const hopPath = hopOption ?? leadingHop ?? envHop;
  const tool = leadingHop === undefined ? args[0] : args[1];
  const rest = args.slice(leadingHop === undefined ? 1 : 2);
  if (!hopPath) {
    // Resolve late so the tools module does not form an import cycle with the
    // hop-context module (hop-context itself imports inspectHop from here).
    const { resolveHop } = await import("../hop-context.ts");
    const resolution = resolveHop(process.cwd(), { command: CALL_HOP_COMMAND });
    if (resolution.status === "ambiguous") {
      throw new HopError(
        "BAD_REQUEST",
        `${resolution.message} Use: ${resolution.candidates.map((hop) => hop.selectCommand).join(" or ")}`,
      );
    }
    return callSelectedHop(resolution.path, tool, rest);
  }
  return callSelectedHop(hopPath, tool, rest);
}

async function callSelectedHop(hopPath: string, tool: string | undefined, rest: string[]): Promise<CallOutcome> {
  if (!hopPath || tool === undefined) throw new HopError("USAGE", CALL_USAGE);
  if (!isToolName(tool)) throw new HopError("UNKNOWN_TOOL", `unknown tool '${tool}'`);
  const request = await buildCallRequest(rest);
  const override = process.env.JUNIOR_LOCK_WAIT_MS;
  if (override === undefined) return callHop(hopPath, tool, request);
  const lockTimeoutMs = Number(override);
  if (!/^\d+$/.test(override) || !Number.isSafeInteger(lockTimeoutMs) || lockTimeoutMs > 2_147_483_647) {
    throw new HopError("USAGE", "JUNIOR_LOCK_WAIT_MS must be an integer from 0 through 2147483647");
  }
  return callHop(hopPath, tool, request, { lockTimeoutMs });
}

function cliInspect(args: string[]): InspectReport {
  const [hopPath] = args;
  if (!hopPath) throw new HopError("USAGE", "usage: tools.ts inspect <hop.json>");
  return inspectHop(hopPath);
}

function errorEnvelope(err: unknown): { ok: false; error: { code: string; message: string; detail?: unknown } } {
  const hopErr = err instanceof HopError ? err : toHopError(err);
  const error: { code: string; message: string; detail?: unknown } = {
    code: hopErr.code,
    message: hopErr.message,
  };
  if (hopErr.detail !== undefined) error.detail = hopErr.detail;
  return { ok: false, error };
}

/** Compact `{ok:false,error}` for an outcome that failed without a HopError. */
function compactCallError(outcome: CallOutcome): { ok: false; error: { code: string; message: string; detail?: unknown } } {
  if (outcome.error) return { ok: false, error: outcome.error };
  return {
    ok: false,
    error: {
      code: outcome.unsupported ? "UNSUPPORTED" : "UPSTREAM_ERROR",
      message: outcome.note ?? "tool call failed",
      detail: outcome.result,
    },
  };
}

const TOOLS_USAGE = [
  "Usage: junior tools <command> [args]",
  "  init    <hop.json> [config.json]",
  `  call    ${CALL_USAGE.slice("Usage: junior tools call ".length)}`,
  "  inspect <hop.json>",
].join("\n");

const TOOLS_COMMANDS: Record<string, { min: number; max: number; usage: string }> = {
  init: { min: 1, max: 2, usage: "Usage: junior tools init <hop.json> [config.json]" },
  call: { min: 2, max: Number.POSITIVE_INFINITY, usage: CALL_USAGE },
  inspect: { min: 1, max: 1, usage: "Usage: junior tools inspect <hop.json>" },
};

function wantsHelp(args: string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  // Help is resolved before any command runs, so no HOP file is ever touched.
  if (!command || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(TOOLS_USAGE + "\n");
    return 0;
  }
  const spec = TOOLS_COMMANDS[command];
  if (!spec) {
    process.stdout.write(JSON.stringify(errorEnvelope(new HopError("USAGE", TOOLS_USAGE)), null, 2) + "\n");
    return 1;
  }
  if (wantsHelp(rest)) {
    process.stdout.write(spec.usage + "\n");
    return 0;
  }
  try {
    const full = command === "call" && rest.includes("--full");
    const parsed = command === "call" ? parseCallOptions(rest) : { positional: rest };
    const positional = parsed.positional;
    for (const arg of positional) {
      if (arg.startsWith("-") && arg !== "-") {
        throw new HopError("USAGE", `Unknown option for tools ${command}: ${arg}`);
      }
    }
    if (positional.length < spec.min || positional.length > spec.max) {
      throw new HopError("USAGE", spec.usage);
    }
    if (command === "call") {
      const outcome = await cliCall(positional, "hopPath" in parsed ? parsed.hopPath : undefined);
      if (full) {
        process.stdout.write(JSON.stringify(outcome, null, 2) + "\n");
      } else if (outcome.ok) {
        process.stdout.write(JSON.stringify(outcome.result ?? null, null, 2) + "\n");
        process.stderr.write(
          `junior tools: ${outcome.tool} ${outcome.toolName} revision ${outcome.revision} snapshot ${outcome.snapshot?.id ?? "none"}\n`,
        );
      } else {
        process.stdout.write(JSON.stringify(compactCallError(outcome), null, 2) + "\n");
      }
      return outcome.ok ? 0 : 1;
    }
    let output: unknown;
    if (command === "init") output = await cliInit(positional);
    else output = cliInspect(positional);
    process.stdout.write(JSON.stringify(output, null, 2) + "\n");
    return 0;
  } catch (err) {
    process.stdout.write(JSON.stringify(errorEnvelope(err), null, 2) + "\n");
    return 1;
  }
}
