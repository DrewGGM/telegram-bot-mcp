#!/usr/bin/env node
/**
 * Claude Code **PreToolUse hook** — the hard guardrail that lives OUTSIDE the LLM
 * (ADR-3). Claude Code runs this before every tool call; we block catastrophic
 * commands (deny-list) and writes outside the folder allowlist, and this fires
 * even in `full`/bypassPermissions mode. A prompt injection cannot disable it
 * because it is enforced by the harness, not reasoned about by the model.
 *
 * Contract: read the hook payload as JSON on stdin. To BLOCK, exit with code 2
 * and print the reason to stderr (Claude Code feeds stderr back to the model).
 * To ALLOW, exit 0. Every internal error (stdin unreadable, payload not JSON
 * or without a tool name, malformed environment, an exception) blocks with
 * exit 2. A hook that cannot even start is covered by `"onFailure": "block"`
 * in the settings guardrails.ts writes.
 *
 * The daemon passes the folder allowlist in TBM_ALLOWED_DIRS and the bridge's
 * own files in TBM_PROTECTED_DIRS (JSON arrays) through the spawn environment,
 * so the hook needs no config file access. The protected set is also derived
 * here from the install location, so a missing variable never weakens it.
 */
import { protectedPaths } from "../config/config.js";
import { checkCommand } from "./commands.js";
import { isPathAllowed, mentionsProtectedPath } from "./paths.js";

export interface HookDecision {
  block: boolean;
  reason?: string;
}

const COMMAND_TOOLS = new Set(["Bash", "PowerShell"]);
const WRITE_TOOLS = new Set(["Write", "Edit", "NotebookEdit"]);

const PROTECTED_REASON =
  "belongs to the bridge itself (its code, config or state), which sessions may never change";

/**
 * Pure decision for a tool call. `Read`/search tools are allowed anywhere:
 * exfiltration is already prevented by the daemon fixing the message destination
 * to the owner (ADR-5), so broad reads gain no capability. Writes/execs are the
 * dangerous surface and are gated hard.
 *
 * `protectedDirs` (files or folders) are never writable, even inside the
 * allowlist. For shell commands that is best-effort: a command run from inside
 * one, or naming one by absolute path, is blocked (see mentionsProtectedPath).
 */
export function evaluateHook(
  toolName: string,
  toolInput: Record<string, unknown>,
  allowedDirs: readonly string[],
  protectedDirs: readonly string[] = [],
  cwd?: string,
): HookDecision {
  if (COMMAND_TOOLS.has(toolName)) {
    const command = typeof toolInput.command === "string" ? toolInput.command : "";
    const check = checkCommand(command);
    if (!check.allowed) {
      return {
        block: true,
        reason: `Blocked by guardrail (${check.rule}): this command class is never allowed.`,
      };
    }
    if (cwd && isPathAllowed(cwd, protectedDirs).allowed) {
      return {
        block: true,
        reason: `Blocked by guardrail: the working directory '${cwd}' ${PROTECTED_REASON}.`,
      };
    }
    const named = mentionsProtectedPath(command, protectedDirs);
    if (named !== undefined) {
      return {
        block: true,
        reason: `Blocked by guardrail: the command names '${named}', which ${PROTECTED_REASON}.`,
      };
    }
    return { block: false };
  }

  if (WRITE_TOOLS.has(toolName)) {
    const filePath =
      (typeof toolInput.file_path === "string" && toolInput.file_path) ||
      (typeof toolInput.path === "string" && toolInput.path) ||
      (typeof toolInput.notebook_path === "string" && toolInput.notebook_path) ||
      "";
    if (!filePath) {
      return { block: true, reason: `Blocked by guardrail: ${toolName} call without a file path.` };
    }
    const check = isPathAllowed(filePath, allowedDirs);
    if (!check.allowed) {
      return {
        block: true,
        reason: `Blocked by guardrail: '${filePath}' is outside the allowed directories (${check.reason}).`,
      };
    }
    if (isPathAllowed(filePath, protectedDirs).allowed) {
      return { block: true, reason: `Blocked by guardrail: '${filePath}' ${PROTECTED_REASON}.` };
    }
    return { block: false };
  }

  return { block: false };
}

// The process glue below is covered by hook-process.test.ts (a real subprocess),
// which v8 coverage cannot observe in-process.
/* v8 ignore start */
/** A JSON array of strings from the environment; unset means empty, malformed throws. */
function readPathList(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === "string")) {
    throw new Error(`${name} is not a JSON array of strings`);
  }
  return parsed;
}

async function decide(): Promise<{ toolName: string; decision: HookDecision }> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (payload === null || typeof payload !== "object") throw new Error("hook payload is not a JSON object");
  const { tool_name: toolName, tool_input: toolInput, cwd } = payload as Record<string, unknown>;
  if (typeof toolName !== "string" || toolName === "") throw new Error("hook payload has no tool_name");
  const decision = evaluateHook(
    toolName,
    toolInput !== null && typeof toolInput === "object" ? (toolInput as Record<string, unknown>) : {},
    readPathList("TBM_ALLOWED_DIRS"),
    [...readPathList("TBM_PROTECTED_DIRS"), ...protectedPaths()],
    typeof cwd === "string" ? cwd : undefined,
  );
  return { toolName, decision };
}

async function main(): Promise<void> {
  let toolName = "";
  let decision: HookDecision;
  try {
    ({ toolName, decision } = await decide());
  } catch (err) {
    decision = {
      block: true,
      reason: `Guardrail error, blocking defensively: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (decision.block) {
    // Best-effort audit from within the hook process (shares the JSONL file).
    try {
      const { audit } = await import("../audit/audit.js");
      audit({ kind: "guardrail.blocked", tool: toolName, rule: "hook", detail: decision.reason ?? "" });
    } catch {
      /* audit is best-effort here */
    }
    process.stderr.write((decision.reason ?? "Blocked by guardrail.") + "\n");
    process.exit(2);
  }
  process.exit(0);
}

// Run main only when executed directly as the hook (not when imported by tests).
const isDirectRun = process.argv[1] !== undefined && /security[\\/]hook\.(ts|js)$/.test(process.argv[1]);
if (isDirectRun) {
  main().catch((err: unknown) => {
    process.stderr.write(`Guardrail error, blocking defensively: ${String(err)}\n`);
    process.exit(2);
  });
}
/* v8 ignore stop */
