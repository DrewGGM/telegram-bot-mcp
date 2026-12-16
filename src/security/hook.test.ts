import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateHook } from "./hook.js";

let allowed: string;
let root: string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "tbm-hook-"));
  allowed = path.join(root, "workspace");
  mkdirSync(allowed, { recursive: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("evaluateHook", () => {
  it("blocks a deny-listed Bash command even though it's 'just Bash'", () => {
    const d = evaluateHook("Bash", { command: "shutdown /s /t 0" }, [allowed]);
    expect(d.block).toBe(true);
    expect(d.reason).toMatch(/guardrail/i);
  });

  it("allows a benign Bash command", () => {
    expect(evaluateHook("Bash", { command: "npm test" }, [allowed]).block).toBe(false);
  });

  it("blocks the same class through PowerShell", () => {
    expect(evaluateHook("PowerShell", { command: "Remove-Item C:\\Windows\\x" }, [allowed]).block).toBe(true);
  });

  it("blocks a Write outside the allowlist", () => {
    const outside = path.join(root, "elsewhere", "evil.txt");
    expect(evaluateHook("Write", { file_path: outside }, [allowed]).block).toBe(true);
  });

  it("allows a Write inside the allowlist", () => {
    const inside = path.join(allowed, "notes.txt");
    expect(evaluateHook("Write", { file_path: inside }, [allowed]).block).toBe(false);
  });

  it("blocks an Edit outside the allowlist", () => {
    const outside = path.join(root, "secrets.txt");
    expect(evaluateHook("Edit", { file_path: outside }, [allowed]).block).toBe(true);
  });

  it("allows Read anywhere (destination is owner-fixed, ADR-5)", () => {
    expect(evaluateHook("Read", { file_path: "C:\\anything\\file.txt" }, [allowed]).block).toBe(false);
  });

  it("blocks writes when the allowlist is empty (deny by default)", () => {
    expect(evaluateHook("Write", { file_path: path.join(allowed, "x") }, []).block).toBe(true);
  });

  it("blocks a write tool with no path", () => {
    expect(evaluateHook("Write", {}, [allowed]).block).toBe(true);
    expect(evaluateHook("NotebookEdit", { notebook_path: "" }, [allowed]).block).toBe(true);
  });
});

describe("evaluateHook — the bridge's own files", () => {
  // The bridge installed inside an allowed folder, as on the owner's machine.
  let install: string;
  let configFile: string;
  let prot: string[];
  beforeAll(() => {
    install = path.join(allowed, "telegram-bot-mcp");
    mkdirSync(path.join(install, "dist", "security"), { recursive: true });
    configFile = path.join(allowed, "tbm-config.json");
    prot = [install, path.join(install, "data"), configFile];
  });

  it("blocks writes to its code, state and config even inside the allowlist", () => {
    for (const target of [
      path.join(install, "dist", "security", "hook.js"),
      path.join(install, "data", "guardrails.json"),
      path.join(install, ".env"),
      configFile,
    ]) {
      const d = evaluateHook("Edit", { file_path: target }, [allowed], prot);
      expect(d.block, target).toBe(true);
      expect(d.reason).toMatch(/belongs to the bridge/);
    }
  });

  it("still allows its neighbours", () => {
    expect(
      evaluateHook("Write", { file_path: path.join(allowed, "telegram-bot-mcp-old", "x") }, [allowed], prot)
        .block,
    ).toBe(false);
    expect(evaluateHook("Write", { file_path: path.join(allowed, "notes.txt") }, [allowed], prot).block).toBe(
      false,
    );
  });

  it("blocks a shell command naming it in any slash style or case", () => {
    const hook = path.join(install, "dist", "security", "hook.js");
    for (const command of [
      `echo x > "${hook}"`,
      `rm -f ${hook.replace(/\\/g, "/")}`,
      `Set-Content -Path ${hook.toUpperCase()} -Value x`,
      `cp evil.json ${configFile}`,
    ]) {
      expect(evaluateHook("Bash", { command }, [allowed], prot).block, command).toBe(true);
    }
    expect(
      evaluateHook("Bash", { command: `ls ${path.join(allowed, "telegram-bot-mcp-old")}` }, [allowed], prot)
        .block,
    ).toBe(false);
  });

  it("blocks shell commands run from inside it", () => {
    const d = evaluateHook(
      "PowerShell",
      { command: "Remove-Item data\\audit.jsonl" },
      [allowed],
      prot,
      install,
    );
    expect(d.block).toBe(true);
    expect(evaluateHook("Bash", { command: "npm test" }, [allowed], prot, allowed).block).toBe(false);
  });
});
