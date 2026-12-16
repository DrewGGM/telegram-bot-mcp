import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeGuardrails } from "./guardrails.js";

const dir = mkdtempSync(path.join(tmpdir(), "tbm-guardrails-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("writeGuardrails", () => {
  it("installs the hook on every guarded tool and blocks when the hook itself fails", () => {
    const settings = JSON.parse(readFileSync(writeGuardrails(dir), "utf8"));
    const [entry] = settings.hooks.PreToolUse;
    expect(entry.matcher.split("|").sort()).toEqual(["Bash", "Edit", "NotebookEdit", "PowerShell", "Write"]);
    expect(entry.hooks).toHaveLength(1);
    // A crash, a missing script or a timeout must not let the tool run.
    expect(entry.hooks[0]).toMatchObject({ type: "command", onFailure: "block" });
    expect(entry.hooks[0].command).toMatch(/hook\.(js|ts)"$/);
  });
});
