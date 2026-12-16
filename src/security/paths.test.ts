import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { isPathAllowed, mentionsProtectedPath } from "./paths.js";

let root: string;
let allowed: string;
let outside: string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "tbm-paths-"));
  allowed = path.join(root, "allowed");
  outside = path.join(root, "outside");
  mkdirSync(allowed, { recursive: true });
  mkdirSync(path.join(allowed, "sub"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(allowed, "file.txt"), "hi");
  writeFileSync(path.join(outside, "secret.txt"), "no");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("isPathAllowed", () => {
  it("allows a file directly inside an allowed dir", () => {
    expect(isPathAllowed(path.join(allowed, "file.txt"), [allowed]).allowed).toBe(true);
  });

  it("allows a nested path inside an allowed dir", () => {
    expect(isPathAllowed(path.join(allowed, "sub", "new.txt"), [allowed]).allowed).toBe(true);
  });

  it("allows the allowed dir itself", () => {
    expect(isPathAllowed(allowed, [allowed]).allowed).toBe(true);
  });

  it("denies a sibling outside the allowed dir", () => {
    expect(isPathAllowed(path.join(outside, "secret.txt"), [allowed]).allowed).toBe(false);
  });

  it("denies traversal escape with ..", () => {
    const escape = path.join(allowed, "..", "outside", "secret.txt");
    expect(isPathAllowed(escape, [allowed]).allowed).toBe(false);
  });

  it("denies a prefix-collision sibling (allowed vs allowed-evil)", () => {
    const sibling = allowed + "-evil";
    mkdirSync(sibling, { recursive: true });
    expect(isPathAllowed(path.join(sibling, "x.txt"), [allowed]).allowed).toBe(false);
  });

  it("denies everything when allowlist is empty", () => {
    expect(isPathAllowed(path.join(allowed, "file.txt"), []).allowed).toBe(false);
  });

  it("denies UNC paths", () => {
    expect(isPathAllowed("\\\\server\\share\\x", [allowed]).allowed).toBe(false);
  });

  it("denies Windows device names", () => {
    expect(isPathAllowed(path.join(allowed, "NUL"), [allowed]).allowed).toBe(false);
  });

  it("denies empty input", () => {
    expect(isPathAllowed("", [allowed]).allowed).toBe(false);
  });

  it("is case-insensitive on win32 for the allowlist comparison", () => {
    const check = isPathAllowed(path.join(allowed.toUpperCase(), "file.txt"), [allowed]);
    if (process.platform === "win32") {
      expect(check.allowed).toBe(true);
    } else {
      expect(check.allowed).toBe(false);
    }
  });
});

describe("8.3 short names", () => {
  // The volume decides whether short names exist; where they don't, there is
  // nothing to bypass and the test has nothing to prove.
  const shortName = (p: string): string =>
    execFileSync("cmd.exe", ["/d", "/c", `for %I in ("${p}") do @echo %~sI`], {
      encoding: "utf8",
      windowsVerbatimArguments: true,
    }).trim();

  it.runIf(process.platform === "win32")("resolve to the long folder they name", () => {
    const long = path.join(root, "a-long-protected-folder-name");
    mkdirSync(long, { recursive: true });
    const short = shortName(long);
    if (short.toLowerCase() === long.toLowerCase()) return;
    expect(isPathAllowed(path.join(short, "hook.js"), [long]).allowed).toBe(true);
  });
});

describe("mentionsProtectedPath", () => {
  const install = path.join(homedir(), "Downloads", "telegram-bot-mcp");
  const rel = path.relative(homedir(), install).replace(/\\/g, "/");

  it("finds the path in either slash style and any case", () => {
    expect(mentionsProtectedPath(`del ${install}\\data\\audit.jsonl`, [install])).toBe(install);
    expect(mentionsProtectedPath(`rm ${install.replace(/\\/g, "/").toUpperCase()}/x`, [install])).toBe(
      install,
    );
    expect(mentionsProtectedPath(`cat '${install}'`, [install])).toBe(install);
  });

  it("finds the user profile written as ~, $HOME or %USERPROFILE%", () => {
    for (const home of ["~", "$HOME", "${HOME}", "%USERPROFILE%", "$env:USERPROFILE"]) {
      expect(mentionsProtectedPath(`rm -rf ${home}/${rel}/dist`, [install]), home).toBe(install);
    }
  });

  it.skipIf(process.platform !== "win32")("finds the Git Bash spelling of a drive path", () => {
    const msys = "/" + install[0]!.toLowerCase() + install.slice(2).replace(/\\/g, "/");
    expect(mentionsProtectedPath(`rm ${msys}/.env`, [install])).toBe(install);
  });

  it("ignores a sibling whose name only starts the same, and unrelated commands", () => {
    expect(mentionsProtectedPath(`ls ${install}-old`, [install])).toBeUndefined();
    expect(mentionsProtectedPath(`ls ${install}.bak`, [install])).toBeUndefined();
    expect(mentionsProtectedPath("npm test", [install])).toBeUndefined();
    expect(mentionsProtectedPath(`ls ${install}`, [])).toBeUndefined();
  });
});
