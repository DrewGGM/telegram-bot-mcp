import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface PathCheck {
  allowed: boolean;
  /** Canonical absolute path (symlinks resolved as far as the deepest existing ancestor). */
  resolved: string;
  reason?: string;
}

/** Windows reserved device names — writing to e.g. `CON` or `NUL.txt` targets a device, not a file. */
const WINDOWS_DEVICES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

function normalizeForCompare(p: string): string {
  const normalized = path.resolve(p);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Resolve symlinks for the deepest ancestor of `p` that exists, then re-append
 * the non-existing tail. This prevents symlink/junction escapes for both
 * existing paths and paths about to be created. The native realpath also
 * expands Windows 8.3 short names (`TELEGR~1`), which the JS one keeps.
 */
function canonicalize(p: string): string {
  const absolute = path.resolve(p);
  let existing = absolute;
  const tail: string[] = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break; // reached filesystem root
    tail.unshift(path.basename(existing));
    existing = parent;
  }
  let real: string;
  try {
    real = realpathSync.native(existing);
  } catch {
    real = existing;
  }
  return tail.length > 0 ? path.join(real, ...tail) : real;
}

/**
 * Core security check: is `target` inside one of `allowedDirs`?
 * Deny by default: empty allowlist means nothing is allowed.
 */
export function isPathAllowed(target: string, allowedDirs: readonly string[]): PathCheck {
  if (typeof target !== "string" || target.trim() === "") {
    return { allowed: false, resolved: "", reason: "empty path" };
  }

  // UNC / device-namespace paths are never allowed (\\server\share, \\.\pipe, \\?\...).
  if (/^[\\/]{2}/.test(target)) {
    return { allowed: false, resolved: target, reason: "UNC/device namespace path" };
  }

  if (WINDOWS_DEVICES.test(path.basename(target))) {
    return { allowed: false, resolved: target, reason: "Windows reserved device name" };
  }

  const resolved = canonicalize(target);
  const resolvedCmp = normalizeForCompare(resolved);

  for (const dir of allowedDirs) {
    const dirCanonical = canonicalize(dir);
    const dirCmp = normalizeForCompare(dirCanonical);
    if (resolvedCmp === dirCmp || resolvedCmp.startsWith(dirCmp + path.sep)) {
      return { allowed: true, resolved };
    }
  }
  return { allowed: false, resolved, reason: "outside the allowed directories" };
}

/** Lower-case, every run of `\` or `/` collapsed to one `/`. */
function slashForm(s: string): string {
  return s.replace(/[\\/]+/g, "/").toLowerCase();
}

/**
 * The ways a shell command may spell `p`: as given, Git Bash style
 * (`/c/...`), and with the user profile written as `~`, `$HOME`, `${HOME}`,
 * `%USERPROFILE%` or `$env:USERPROFILE`. All in {@link slashForm}.
 */
function spellings(p: string): string[] {
  const full = slashForm(path.resolve(p));
  const out = [full];
  const drive = /^([a-z]):\//.exec(full);
  if (drive) out.push(`/${drive[1]}/${full.slice(3)}`);
  const home = slashForm(homedir());
  if (full === home || full.startsWith(home + "/")) {
    const rest = full.slice(home.length);
    for (const alias of ["~", "$home", "${home}", "%userprofile%", "$env:userprofile"])
      out.push(alias + rest);
  }
  return out;
}

/**
 * Best-effort: does a shell command name one of `protectedPaths` (or
 * something under it) by an absolute path? Matching ignores case and the
 * slash style; a name that merely starts the same (`app` vs `app-old`) does
 * not count. Relative paths, variables, globs and string building all get
 * past it — the hard guarantee is the write-tool check, this only catches the
 * obvious spelling. Returns the protected path that was named.
 */
export function mentionsProtectedPath(
  command: string,
  protectedPaths: readonly string[],
): string | undefined {
  const text = slashForm(command);
  for (const p of protectedPaths) {
    for (const needle of spellings(p)) {
      for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
        const next = text.charAt(at + needle.length);
        if (!/[\w.-]/.test(next)) return p;
      }
    }
  }
  return undefined;
}
