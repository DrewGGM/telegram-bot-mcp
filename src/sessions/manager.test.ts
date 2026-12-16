import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionManager, childEnv, conversationMissing, killTree } from "./manager.js";
import { SessionStore } from "./store.js";
import { IpcServer } from "../ipc/server.js";
import { DATA_DIR, protectedPaths, type Config } from "../config/config.js";

/**
 * Lifecycle of one turn without a real Claude: `claudeBin` points at Node,
 * which rejects the claude flags and exits at once. That is enough to prove
 * what a finished turn must leave behind — nothing: the IPC token is revoked,
 * the bridge instances it registered are gone, and the mcp-config file that
 * carried the token to claude is deleted.
 */

let dir: string;
let ipc: IpcServer;
let store: SessionStore;

const noopBridge = {
  sendMessage: async () => undefined,
  sendFile: async () => ({ ok: true }),
  askUser: async () => "",
};

function config(): Config {
  return {
    ownerId: 1,
    allowedDirs: [dir],
    defaultModel: "haiku",
    defaultMode: "ro",
    turnTimeoutMinutes: 1,
    hibernateAfterMinutes: 30,
    maxConcurrentSessions: 5,
    claudeBin: process.execPath,
    rateLimitPerMinute: 1000,
    ipcPort: 0,
    localApiRoot: "",
  };
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "tbm-manager-"));
  ipc = new IpcServer(noopBridge);
  await ipc.listen();
  store = new SessionStore(path.join(dir, "sessions.json"));
});
afterEach(async () => {
  await ipc.close();
  rmSync(dir, { recursive: true, force: true });
});

const mcpConfigFor = (sessionId: string) => path.join(DATA_DIR, "mcp", `${sessionId}.json`);

describe("SessionManager", () => {
  it("cleans up everything a turn held once claude exits", async () => {
    const manager = new SessionManager(store, config, path.join(dir, "guardrails.json"), ipc);
    const session = store.create({ cwd: dir, model: "haiku", mode: "ro", chatId: 1 });
    const errors: string[] = [];

    await manager.runTurn(session, "hello", { onError: (m) => errors.push(m) });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/exited/);
    expect(existsSync(mcpConfigFor(session.id))).toBe(false);
    expect(store.get(session.id)).toMatchObject({ state: "idle", firstTurnDone: true });
    expect(manager.killAll()).toBe(0);
  }, 20_000);

  it("refuses to start a turn while locked by /panic", async () => {
    const manager = new SessionManager(store, config, path.join(dir, "guardrails.json"), ipc);
    const session = store.create({ cwd: dir, model: "haiku", mode: "ro", chatId: 1 });
    manager.setPanicked(true);
    const errors: string[] = [];
    await manager.runTurn(session, "hello", { onError: (m) => errors.push(m) });
    expect(errors[0]).toMatch(/locked/);
    expect(
      existsSync(path.join(DATA_DIR, "mcp")) ? readdirSync(path.join(DATA_DIR, "mcp")) : [],
    ).not.toContain(`${session.id}.json`);
  });

  it("reports a binary that cannot be launched", async () => {
    const missing = { ...config(), claudeBin: path.join(dir, "no-such-claude.exe") };
    const manager = new SessionManager(store, () => missing, path.join(dir, "guardrails.json"), ipc);
    const session = store.create({ cwd: dir, model: "haiku", mode: "ro", chatId: 1 });
    const errors: string[] = [];
    await manager.runTurn(session, "hello", { onError: (m) => errors.push(m) });
    expect(errors).toHaveLength(1); // reported once, not once per error+close event
    expect(errors[0]).toMatch(/Failed to launch Claude/);
    expect(existsSync(mcpConfigFor(session.id))).toBe(false);
    // Never ran, so the next turn must still start a new conversation.
    expect(store.get(session.id)).toMatchObject({ state: "idle", firstTurnDone: false });
  }, 20_000);

  it("recognises a resume of a deleted conversation", () => {
    expect(
      conversationMissing("No conversation found with session ID: 56203fba-c14b-4d10-acd1-dbfc47f4c179\n"),
    ).toBe(true);
    expect(conversationMissing("Error: rate limited")).toBe(false);
  });

  it("starts a new conversation when the old one no longer exists", async () => {
    const manager = new SessionManager(store, config, path.join(dir, "guardrails.json"), ipc);
    const created = store.create({ cwd: dir, model: "haiku", mode: "ro", chatId: 1 });
    const session = store.update(created.id, { firstTurnDone: true })!;
    const oldConversation = session.claudeSessionId;
    const internals = manager as unknown as {
      spawnTurn: (s: { claudeSessionId: string }) => Promise<boolean>;
    };
    const seen: { claudeSessionId: string; firstTurnDone: boolean }[] = [];
    const spawnTurn = vi.spyOn(internals, "spawnTurn").mockImplementation(async (s) => {
      seen.push({ ...(s as { claudeSessionId: string; firstTurnDone: boolean }) });
      return seen.length === 1; // the first --resume finds nothing
    });
    await manager.runTurn(session, "hello", {});
    expect(spawnTurn).toHaveBeenCalledTimes(2);
    expect(seen[0]).toMatchObject({ claudeSessionId: oldConversation, firstTurnDone: true });
    expect(seen[1]!.claudeSessionId).not.toBe(oldConversation);
    expect(seen[1]!.firstTurnDone).toBe(false);
  });

  it("does not start the retry turn when /panic arrived during the first one", async () => {
    const manager = new SessionManager(store, config, path.join(dir, "guardrails.json"), ipc);
    const session = store.create({ cwd: dir, model: "haiku", mode: "ro", chatId: 1 });
    const internals = manager as unknown as { spawnTurn: () => Promise<boolean> };
    const spawnTurn = vi.spyOn(internals, "spawnTurn").mockImplementation(async () => {
      manager.setPanicked(true); // /panic while the lost-conversation turn ran
      return true;
    });
    const errors: string[] = [];
    await manager.runTurn(session, "hello", { onError: (m) => errors.push(m) });
    expect(spawnTurn).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([expect.stringMatching(/locked/)]);
  });
});

describe("childEnv", () => {
  it("hands claude none of the daemon's secrets, and the hook its inputs", () => {
    const env = childEnv(
      {
        PATH: "/bin",
        BOT_TOKEN: "123:abc",
        TELEGRAM_API_ID: "42",
        TELEGRAM_API_HASH: "deadbeef",
        TBM_IPC_TOKEN: "global-bridge-token",
      },
      ["/work"],
    );
    expect(env).toEqual({
      PATH: "/bin",
      TBM_ALLOWED_DIRS: JSON.stringify(["/work"]),
      TBM_PROTECTED_DIRS: JSON.stringify(protectedPaths()),
    });
    expect(protectedPaths()).toContain(DATA_DIR);
  });
});

describe("killTree", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // child.kill() on Windows leaves the grandchild running; the tree kill must not.
  // The grandchild is detached because a Node parent would otherwise take it
  // down through libuv's job object; claude's own children get no such help.
  it.skipIf(process.platform !== "win32")(
    "ends the grandchildren too on Windows",
    async () => {
      const script = [
        "const { spawn } = require('node:child_process');",
        "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });",
        "console.log(g.pid);",
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const child = spawn(process.execPath, ["-e", script], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      const grandchild = await new Promise<number>((resolve) => {
        child.stdout.setEncoding("utf8");
        child.stdout.once("data", (d: string) => resolve(Number(d.trim())));
      });
      try {
        expect(alive(grandchild)).toBe(true);
        await killTree(child);
        await vi.waitFor(() => expect(alive(grandchild)).toBe(false), { timeout: 5000 });
      } finally {
        if (alive(grandchild)) process.kill(grandchild);
        child.kill();
      }
    },
    20_000,
  );
});
