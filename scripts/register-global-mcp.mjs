/**
 * Register the telegram-bridge in your *user-level* Claude Code config (FR-19),
 * so ANY Claude Code session on this machine — not just ones the daemon spawns —
 * can message you, send you a file, or ask you a question on Telegram.
 *
 * Prints the `claude mcp add` command (with the token masked) and, unless
 * --dry-run, runs it. A dry run reads config.json if it exists and creates
 * nothing: no config, no data dir, no token.
 * Undo any time with:  claude mcp remove telegram-bridge -s user
 *
 * Usage:
 *   node scripts/register-global-mcp.mjs [--dry-run]
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");
// Windows absolute paths must be file:// URLs for dynamic import.
const importDist = (...seg) => import(pathToFileURL(path.join(root, "dist", ...seg)).href);

const serverPath = path.join(root, "dist", "mcp", "server.js");
if (!existsSync(serverPath) && !dryRun) {
  console.error("dist/mcp/server.js not found — run `npm run build` first.");
  process.exit(1);
}

/** Port and owner without side effects: loadConfig() would write a default config.json. */
function readConfigReadOnly() {
  const configPath = process.env.TBM_CONFIG_PATH
    ? path.resolve(process.env.TBM_CONFIG_PATH)
    : path.join(root, "config.json");
  const raw = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
  // 8765 is the schema default in src/config/config.ts.
  return { ipcPort: raw.ipcPort ?? 8765, ownerId: raw.ownerId ?? 0 };
}

let config;
let token;
if (dryRun) {
  config = readConfigReadOnly();
} else {
  const { loadConfig } = await importDist("config", "config.js");
  const { loadOrCreateGlobalToken } = await importDist("ipc", "globalToken.js");
  config = loadConfig();
  token = loadOrCreateGlobalToken();
}
const url = `http://127.0.0.1:${config.ipcPort}`;

const MASKED_TOKEN = "<bridge token from data/bridge-token>";
const commandArgs = (secret) => [
  "mcp",
  "add",
  "telegram-bridge",
  "-s",
  "user",
  "-e",
  `TBM_IPC_URL=${url}`,
  "-e",
  `TBM_IPC_TOKEN=${secret}`,
  "--",
  "node",
  serverPath,
];

console.log("Registering the telegram-bridge for every Claude Code session on this machine.\n");
console.log(`  IPC:   ${url}   (loopback only)`);
console.log(`  bridge: ${serverPath}`);
console.log(`  owner:  ${config.ownerId || "UNCLAIMED — send /start to the bot first"}\n`);
console.log(`  claude ${commandArgs(MASKED_TOKEN).map(displayArg).join(" ")}\n`);

if (dryRun) {
  console.log("(dry run — nothing changed)");
  process.exit(0);
}

// `claude mcp add` refuses a name that exists; drop the old entry so re-running
// setup (a new token, a moved folder) replaces it. A missing entry is fine.
runClaude(["mcp", "remove", "telegram-bridge", "-s", "user"], "ignore");
const res = runClaude(commandArgs(token));
if (res.error || res.status !== 0) {
  if (res.error) console.error(`\n${res.error.message}`);
  console.error(
    "\nRegistration failed, and any previous registration was already removed." +
      " Run the command above manually (with the real token).",
  );
  process.exit(res.status || 1);
}
console.log("\n✅ Registered. Any Claude Code session can now reach you on Telegram.");
console.log("   The daemon must be running for the tools to work.");
console.log("   Undo with:  claude mcp remove telegram-bridge -s user");

function displayArg(a) {
  return /[\s"]/.test(a) ? `"${a}"` : a;
}

/**
 * Run `claude` without letting a shell re-split the arguments (the bridge path
 * can contain spaces). On Windows the native installer gives claude.exe, run
 * directly; npm gives claude.cmd, which only a shell can run, so each argument
 * is quoted for cmd.exe — and refused if it holds a character cmd would still
 * interpret inside quotes.
 */
function runClaude(args, stdio = "inherit") {
  if (process.platform !== "win32") return spawnSync("claude", args, { stdio });
  const found = findOnPath("claude", [".exe", ".cmd", ".bat"]);
  if (!found) return { error: new Error("`claude` was not found on PATH."), status: 1 };
  if (/\.exe$/i.test(found)) return spawnSync(found, args, { stdio });
  const all = [found, ...args];
  if (all.some((a) => /["%^!]/.test(a))) {
    return {
      error: new Error(`refusing to pass an argument with cmd metacharacters to ${found}`),
      status: 1,
    };
  }
  return spawnSync(all.map((a) => `"${a}"`).join(" "), { stdio, shell: true });
}

function findOnPath(name, extensions) {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const ext of extensions) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name + ext);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}
