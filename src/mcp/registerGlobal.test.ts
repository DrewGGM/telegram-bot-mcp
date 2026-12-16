import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * scripts/register-global-mcp.mjs --dry-run is a preview: it must not create
 * config.json, the data dir or the bridge token, and must never print the
 * token (the command it shows is pasted into chats and issues).
 */

const script = path.resolve(import.meta.dirname, "..", "..", "scripts", "register-global-mcp.mjs");
let work: string;

function dryRun(): { status: number | null; stdout: string } {
  const res = spawnSync(process.execPath, [script, "--dry-run"], {
    encoding: "utf8",
    env: {
      ...process.env,
      TBM_DATA_DIR: path.join(work, "data"),
      TBM_CONFIG_PATH: path.join(work, "config.json"),
    },
  });
  return { status: res.status, stdout: res.stdout + res.stderr };
}

beforeEach(() => {
  work = mkdtempSync(path.join(tmpdir(), "tbm-register-"));
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("register-global-mcp --dry-run", () => {
  it("creates nothing on a fresh install", () => {
    const { status, stdout } = dryRun();
    expect(status).toBe(0);
    expect(stdout).toMatch(/dry run/);
    expect(readdirSync(work)).toEqual([]);
  });

  it("uses the existing config without changing it and masks the existing token", () => {
    const configText = JSON.stringify({ ownerId: 42, ipcPort: 9911 });
    writeFileSync(path.join(work, "config.json"), configText);
    const secret = "ab".repeat(24);
    mkdirSync(path.join(work, "data"));
    writeFileSync(path.join(work, "data", "bridge-token"), secret + "\n");

    const { status, stdout } = dryRun();
    expect(status).toBe(0);
    expect(stdout).toContain("http://127.0.0.1:9911");
    expect(stdout).toContain("TBM_IPC_TOKEN=<bridge token");
    expect(stdout).not.toContain(secret);
    expect(stdout).not.toMatch(/[0-9a-f]{48}/);
    expect(readFileSync(path.join(work, "config.json"), "utf8")).toBe(configText);
    expect(readdirSync(path.join(work, "data"))).toEqual(["bridge-token"]);
  });
});
