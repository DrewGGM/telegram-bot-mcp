import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { protectedPaths, type Config } from "../config/config.js";
import type { Session, SessionStore } from "./store.js";
import { buildClaudeArgs } from "./cli.js";
import { parseStreamLine, createLineSplitter, summarizeToolUse } from "./stream.js";
import { writeMcpConfig } from "../mcp/config.js";
import type { IpcServer } from "../ipc/server.js";
import { audit } from "../audit/audit.js";
import { log } from "../logger.js";

/**
 * Orchestrates Claude Code turns (ADR-1). Each user message spawns a fresh
 * `claude -p --resume` process; there is no long-lived interactive child, so
 * hibernation is free and a crash never loses conversation state. Tracks live
 * children so `/panic` and `/kill` can terminate them immediately.
 */

export interface TurnCallbacks {
  onTool?(summary: string): void;
  onResult?(result: { text: string; isError: boolean; ms?: number }): void;
  onError?(message: string): void;
}

/**
 * Daemon secrets loaded from .env or inherited (the global bridge token).
 * None of them may reach the agent: it could read them back through any tool.
 */
const SECRET_ENV = ["BOT_TOKEN", "TELEGRAM_API_ID", "TELEGRAM_API_HASH", "TBM_IPC_TOKEN"];

/**
 * Environment of a spawned `claude`: the daemon's, minus its secrets, plus
 * what the guardrail hook needs (the allowlist and the bridge's own files).
 */
export function childEnv(
  base: NodeJS.ProcessEnv,
  allowedDirs: readonly string[],
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...base,
    TBM_ALLOWED_DIRS: JSON.stringify(allowedDirs),
    TBM_PROTECTED_DIRS: JSON.stringify(protectedPaths()),
  };
  for (const name of SECRET_ENV) delete env[name];
  return env;
}

/**
 * Kill a child and everything it started. On Windows `child.kill()` ends only
 * the direct process, leaving claude's own children (shells, MCP servers)
 * running, so the whole tree goes through taskkill. Resolves once done.
 */
export function killTree(child: ChildProcess): Promise<void> {
  if (process.platform !== "win32" || child.pid === undefined) {
    child.kill();
    return Promise.resolve();
  }
  const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  return new Promise((resolve) => {
    const killer = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      shell: false,
      windowsHide: true,
    });
    killer.on("error", () => {
      child.kill();
      resolve();
    });
    killer.on("close", (code) => {
      if (code !== 0) child.kill();
      resolve();
    });
  });
}

/** Claude Code's message when `--resume` names a transcript it no longer has. */
export function conversationMissing(stderr: string): boolean {
  return /No conversation found with session ID/i.test(stderr);
}

export class SessionManager {
  private readonly children = new Map<string, ChildProcess>();
  private panicked = false;

  constructor(
    private readonly store: SessionStore,
    private readonly getConfig: () => Config,
    private readonly guardrailsPath: string,
    private readonly ipc: IpcServer,
  ) {}

  get isPanicked(): boolean {
    return this.panicked;
  }

  setPanicked(v: boolean): void {
    this.panicked = v;
  }

  /** Run one turn for `session` with `prompt`; stream events to callbacks. */
  async runTurn(session: Session, prompt: string, cb: TurnCallbacks): Promise<void> {
    if (this.panicked) {
      cb.onError?.("The bridge is locked (/panic). Send /unlock to resume.");
      return;
    }
    if (this.children.has(session.id)) {
      cb.onError?.("This session is still working on the previous message.");
      return;
    }

    const lost = await this.spawnTurn(session, prompt, cb);
    if (!lost) return;
    // /panic may have arrived while the failed turn ran.
    if (this.panicked) {
      cb.onError?.("The bridge is locked (/panic). Send /unlock to resume.");
      return;
    }
    // Claude Code deletes old transcripts (cleanupPeriodDays), after which
    // `--resume` fails on every turn. Start the session over instead of
    // failing forever.
    log.warn({ sessionId: session.id }, "conversation no longer exists, starting a new one");
    const fresh = this.store.update(session.id, {
      claudeSessionId: randomUUID(),
      firstTurnDone: false,
    });
    if (fresh) await this.spawnTurn(fresh, prompt, cb);
  }

  /**
   * One `claude` process. Returns true, without reporting the failure, when
   * `--resume` named a conversation Claude Code no longer has.
   */
  private async spawnTurn(session: Session, prompt: string, cb: TurnCallbacks): Promise<boolean> {
    const config = this.getConfig();
    const token = this.ipc.registerSession(session.id, {
      chatId: session.chatId,
      ...(session.topicId !== undefined ? { topicId: session.topicId } : {}),
    });
    const mcpConfigPath = writeMcpConfig(session.id, this.ipc.url, token);

    const args = buildClaudeArgs({
      claudeSessionId: session.claudeSessionId,
      firstTurn: !session.firstTurnDone,
      model: session.model,
      mode: session.mode,
      addDirs: config.allowedDirs,
      settingsPath: this.guardrailsPath,
      mcpConfigPath,
    });

    const env = childEnv(process.env, config.allowedDirs);

    audit({ kind: "turn.start", sessionId: session.id, chars: prompt.length });
    this.store.update(session.id, { state: "running", lastActiveAt: new Date().toISOString() });
    const started = Date.now();

    const child = spawn(config.claudeBin, args, {
      cwd: session.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    this.children.set(session.id, child);

    const timeoutMs = config.turnTimeoutMinutes * 60_000;
    const timer = setTimeout(() => {
      log.warn({ sessionId: session.id }, "turn timed out, killing");
      void killTree(child);
    }, timeoutMs);

    const splitter = createLineSplitter();
    let sawResult = false;
    let heldError: Parameters<NonNullable<TurnCallbacks["onResult"]>>[0] | undefined;

    const handleLine = (line: string): void => {
      for (const ev of parseStreamLine(line)) {
        switch (ev.type) {
          case "tool_use":
            cb.onTool?.(summarizeToolUse(ev));
            break;
          case "result": {
            const result = {
              text: ev.text,
              isError: ev.isError,
              ...(ev.durationMs !== undefined ? { ms: ev.durationMs } : {}),
            };
            sawResult = true;
            // An error waits for exit: a failed --resume is only known from stderr.
            if (result.isError) heldError = result;
            else cb.onResult?.(result);
            break;
          }
        }
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      for (const line of splitter.push(chunk)) handleLine(line);
    });

    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    // Feed the prompt on stdin (avoids argv length limits and shell quoting).
    child.stdin?.write(prompt);
    child.stdin?.end();

    return new Promise<boolean>((resolve) => {
      // A failed spawn emits "error" and then "close"; the turn ends exactly once.
      let finished = false;
      const finish = (outcome: { ok: boolean; launched: boolean; error?: string }): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        for (const line of splitter.flush()) handleLine(line);
        const lost = !outcome.ok && session.firstTurnDone && conversationMissing(stderr);
        this.release(session.id, mcpConfigPath);
        this.store.update(session.id, {
          state: "idle",
          // A conversation only exists once claude actually ran.
          ...(outcome.launched ? { firstTurnDone: true } : {}),
          lastActiveAt: new Date().toISOString(),
        });
        audit({ kind: "turn.end", sessionId: session.id, ok: outcome.ok, ms: Date.now() - started });
        if (!lost) {
          if (heldError) cb.onResult?.(heldError);
          if (outcome.error) cb.onError?.(outcome.error);
        }
        resolve(lost);
      };

      child.on("close", (code) => {
        const failed = code !== 0 && !sawResult;
        const detail = stderr.trim().slice(0, 500);
        finish({
          ok: code === 0 && sawResult,
          launched: true,
          ...(failed
            ? {
                error: detail
                  ? `Claude exited (code ${code}): ${detail}`
                  : `Claude exited with code ${code}.`,
              }
            : {}),
        });
      });
      child.on("error", (err) => {
        finish({ ok: false, launched: false, error: `Failed to launch Claude: ${err.message}` });
      });
    });
  }

  /**
   * Free what a turn holds: the live child, the IPC token (and the bridge
   * instances registered with it), and the mcp-config file that carried the
   * token to claude. Idempotent: kill() revokes early, close() cleans up.
   */
  private release(sessionId: string, mcpConfigPath: string): void {
    this.children.delete(sessionId);
    this.ipc.revokeSession(sessionId);
    rmSync(mcpConfigPath, { force: true });
  }

  /** Kill one session's in-flight process, if any. */
  kill(sessionId: string): void {
    const child = this.children.get(sessionId);
    if (child) {
      void killTree(child);
      this.children.delete(sessionId);
      this.ipc.revokeSession(sessionId);
    }
  }

  /** /panic — terminate every running child immediately. */
  killAll(): number {
    const n = this.children.size;
    for (const [id, child] of this.children) {
      void killTree(child);
      this.ipc.revokeSession(id);
    }
    this.children.clear();
    return n;
  }
}
