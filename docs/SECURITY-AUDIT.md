# Security audit — 2026-09-01

Audit of the real attack surfaces of this daemon, looking for concretely
exploitable issues rather than generic advice. Every finding below was proved
with a test or a command before being fixed.

## Findings

### 1. HIGH — An unclaimed bot served any stranger (fixed)

**Impact:** file disclosure and exfiltration by whoever reached the bot first.

Between first launch and the moment you tap _Claim ownership_, `config.ownerId`
is `0`. `decideAuth` correctly returned `bootstrap` for a private chat, but the
middleware then called `next()` for **every** update, and the `/ls`, `/find`,
`/get` and `/config` handlers never re-checked the owner. A stranger who knew
the bot's username could, during that window:

- `/ls <dir>` — list any allowed directory
- `/find <name>` — search filenames across the allowlist
- `/get <path>` — **receive any file inside the allowlist**
- `/config` — read the allowlist, and widen it

Proved with `src/bot/bootstrap-security.test.ts`, which drives the real bot with
a stranger's update: before the fix, `sendDocument` actually fired with the
victim's file.

**Fix:** the bootstrap window is now narrowed in the middleware itself
(`isOwnershipHandshake`) to `/start` and the `claim:` callback. Everything else
is dropped silently. Doing it centrally means a newly added command cannot
accidentally become reachable before an owner exists.

### 2. LOW — Misleading claim of `chmod 0600` on Windows (fixed)

`loadOrCreateGlobalToken` called `chmodSync(…, 0o600)` on the persisted bridge
token and the comment claimed the file was locked down. `chmod` is a no-op on
Windows. An `icacls /inheritance:r /grant:r` attempt reported success on this
path yet left the ACL unchanged, so the code now does the honest thing: a real
`0600` on POSIX, and on Windows it documents that protection comes from the
inherited user-profile ACL — verified as `SYSTEM`, `Administrators`, and the
owning user, with **no `Everyone` or `Users` entry**. Removing SYSTEM and
Administrators would buy nothing: an administrator can read the process memory
holding the same token.

### 3. LOW — Dead validation in `/config add` (fixed)

`if (… || !check)` tested truthiness of an _object_, so it was always false and
never fired. The path was also not required to be a directory, so a plain file
could be added to the folder allowlist. Now requires absolute + existing +
`isDirectory()`.

## Verified as sound (no change needed)

- **Owner gate.** A non-owner receives no reply at all — no error, no hint the
  bot exists. Covered by `auth.test.ts` and an end-to-end offline bot test.
- **Destination fixing (ADR-5).** The MCP tools accept no `chat_id`; the daemon
  derives it from the session token. A live agent test confirms a call lands on
  the daemon-chosen destination even when the body carries a different id, so a
  prompt injection cannot redirect output to a third party.
- **IPC exposure.** Binds `127.0.0.1` only; unknown or missing token → 403;
  no owner yet → 409 rather than misrouting. Tokens are 192-bit random.
- **Guardrails.** Deny-listed commands and writes outside the allowlist are
  blocked by the PreToolUse hook even in `bypassPermissions` mode, proved
  against a live `claude` session (`npm run smoke:guardrail`).
- **Command injection.** ffmpeg and `claude` are spawned with argument arrays
  and `shell: false`; no user string ever reaches a shell.
- **Local Bot API server.** Published on `127.0.0.1:8081` only. Container logs
  were checked and contain no bot token. Note that the server does keep a
  working directory named after the bot token inside its Docker volume — that is
  how the upstream software organises per-bot state, and it is reachable only by
  someone who already has Docker access.
- **Secrets.** `git grep` over the committed tree finds no bot token, no API
  hash and no bridge token. `.env`, `config.json` and `data/` are git-ignored.
- **Dependencies.** `npm audit` reports 0 vulnerabilities.

## Known and accepted limits

- The command deny-list is a **net, not a sandbox**: it blocks catastrophic
  command _classes_ by pattern and a determined, obfuscated command could evade
  it. Path confinement, not the deny-list, is the load-bearing control for
  writes; `/panic` is the backstop.
- `Read` is deliberately allowed outside the allowlist. Because the message
  destination is owner-fixed, a broad read grants no exfiltration capability,
  and confining it would break ordinary use.
- The IPC has no rate limit. A runaway local agent could spam your chat; it
  cannot reach anyone else.
- **First-tap-wins ownership.** Whoever sends `/start` first becomes the owner.
  Claim the bot immediately after the first launch; finding #1 above is what made
  that window dangerous, and it is now limited to the handshake alone.

---

# Follow-up audit — 2026-10-26 (v0.3.0)

Second pass over the running daemon, prompted by "some things fail in practice".
The automated suite was green, so the findings below came from reading the code
paths against the runtime behaviour of the libraries, and each was proved with
a test before being fixed.

## Findings

### 4. MEDIUM — The kill switch and every button were dead while a turn ran (fixed)

**Impact:** `/panic` (FR-2) could not be processed while a Claude turn was in
flight — exactly when it matters — and an agent that asked a question with
`telegram_ask_user` during a turn deadlocked until the 10-minute question
timeout, because the tap that would have answered it could not be processed
either. `/config add` had the same flaw with its own confirmation button.

**Cause:** grammY's built-in long polling handles updates strictly one at a
time (`handleUpdates` in `grammy/out/bot.js`: "handle updates sequentially"),
and the text handler awaited the whole turn (`await runTurn(...)`) while
`/config add` awaited `confirm(...)`.

**Fix:** handlers now return immediately and detach long work
(`detach()` in `bot/bot.ts`); the per-session "still working" guard in the
session manager remains. Proved by `bot.test.ts` ("answers /status while a turn
is still running", "/config add completes through the confirmation button").

### 5. LOW — A late reply could be silently lost (fixed)

If the bridge process died while its `/wait_reply` long-poll was open and a
reply arrived before the poll timed out, the daemon handed the reply to a
closed socket. The IPC now aborts the waiter when the client hangs up, so the
reply stays queued (`server.test.ts`: "a poll the bridge hung up on does not
swallow the reply").

### 6. LOW — Unanswered questions leaked a sentinel to the agent (fixed)

`telegram_ask_user` returned the literal `__timeout__` as "the owner answered".
The IPC now returns `{ answer: null, timedOut: true }` and the tool says so.

### 7. INFO — Dependency advisories (fixed)

`@modelcontextprotocol/sdk` ≤ 1.31 carried five advisories (OAuth credential
leakage to a server-chosen authorization server, cross-origin redirect header
replay, bearer tokens for another service accepted, task/session confusion,
memory exhaustion on validation). None of the affected code paths (HTTP
transports, OAuth, experimental tasks) is used here — the bridge is stdio-only —
but the dependency was upgraded to 1.32.2 anyway, together with zod 4 (memory
exhaustion on oversized constrained collections) and vitest 5. `npm audit`: 0.

## New surface reviewed: channel push and permission relay

- **Who can push text into a Claude session?** Only the owner. A channel event
  is built exclusively from a swipe-reply that passed the owner-only auth
  middleware, routed by the daemon to the instance that owns the replied-to
  message. The bridge token cannot be used remotely (loopback) and the IPC has
  no route that lets a caller inject a reply for another instance without the
  daemon's own message-ownership map.
- **Who can approve tool permissions remotely?** Only the owner, by tapping a
  button in their own chat. Verdicts carry a request id issued by Claude Code,
  which drops verdicts for ids it did not issue or has already closed. The
  terminal dialog stays live, so a lost phone answer never blocks the session.
- **The development-channels flag.** Claude Code shows a full-screen warning at
  every start and the flag only lifts the allowlist for the named server. The
  bridge does not and cannot read anything from the session; the flag only
  permits Claude Code to accept the bridge's events.
- **Mode detection reads the parent command line.** This is local process
  metadata, readable by the same user anyway. A wrong "off" verdict queues
  replies (nothing lost); a wrong "on" verdict is prevented by matching the exact
  server name on an explicit channel flag.
- **Prompt-injection surface.** A pushed reply is the owner's own text; content
  the agent reads from files or the web still cannot cause a push, because
  pushes originate only from authenticated Telegram updates.

## Known and accepted limits (updated)

- The command deny-list remains a net, not a sandbox; path confinement covers
  file-editing tools only and `/panic` is the backstop. Superseded by the
  2026-12-16 audit below, which corrects this limit.
- `Read` is deliberately allowed outside the allowlist (owner-fixed destination).
  This holds for the Telegram tools only; see the 2026-12-16 audit.
- The IPC has no rate limit; a runaway local agent could spam your chat, never
  anyone else's.
- First-tap-wins ownership: claim the bot immediately after the first launch.
- Channel mode depends on a research-preview feature whose flag syntax may
  change; the fallback (inbox + `telegram_wait_reply`) does not.

# Follow-up audit — 2026-12-16

Whole-project review: two independent read-only reviewers (security; docs and
dead code), `npm audit`, `knip`, `gitleaks` (tree and history: no leaks),
`semgrep` (p/typescript, p/nodejs, p/javascript, p/secrets: one false positive,
`res.sendFile`-style match on the IPC `sendFile` route, which goes through the
allowlist) and a pattern scanner (its two "critical" hits were a comment and a
`RegExp.exec`).

## Findings

### 8. CRITICAL — The daemon sat inside its own allowlist (fixed for file edits; shells best effort)

The owner's allowlist contained the folder the bridge is installed in, so an
`edit`/`full` session could rewrite `dist/security/hook.js`,
`data/guardrails.json`, `config.json` or the audit log and turn the guardrail
off. The install folder, `data/` and `config.json` are now protected paths:
file edits there are blocked even inside the allowlist, and so are shell
commands that name them or run from inside them (best effort for shells). The
comparison expands Windows 8.3 short names, which the first version of this
fix missed (`...\TELEGR~1\dist\security\hook.js` got through).

### 9. HIGH — Shell commands are not confined (documented, open)

The hook only applies the deny-list to `Bash`/`PowerShell`; it never confined
their paths or network, and `WebFetch` is not matched. The README claimed the
agent could not escape the allowlist or exfiltrate; that was false for shells in
`full` mode and is now stated plainly. Claude Code's own sandbox is not
available on native Windows; a low-privilege Windows user or a network
allowlist would be the real fix.

### 10. HIGH — The bot token went to whatever answered on 127.0.0.1:8081 (fixed)

`localApiRoot` defaulted to the local Bot API address and was probed every
30 s, so any local process listening there received the token. The local server
is now off unless `localApiRoot` is set; `setup.ps1` sets it when it starts the
container. Existing installs keep the value their `config.json` already has.

### 11. MEDIUM — The hook failed open (fixed)

Claude Code lets a tool run when its PreToolUse hook crashes, fails to start,
times out or exits with anything but 2. The settings now carry
`"onFailure": "block"`, the hook exits 2 on any error, and a write tool with no
path is blocked.

### 12. MEDIUM — Smaller gaps (fixed)

- Spawned sessions also received `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` and
  `TBM_IPC_TOKEN`; they are now stripped with `BOT_TOKEN`.
- Question ids restarted at 1 with every daemon restart, so an old button could
  answer a new question (a permission Allow included). Ids are now random and
  buttons are removed when a question ends.
- Permission prompts showed only the first 900 characters of a command. Long
  inputs now show the start, the end and the total length, marked as truncated.
- Swipe-replies were matched by message id alone, which is per chat; they are
  now matched by chat and message id.
- `/panic`, `/kill` and the turn timeout only killed `claude` itself; on
  Windows they now end its whole process tree.
- IPC: an instance id now only works with its own session's token, and only a
  loopback `Host` without a browser `Origin` is accepted.
- Uploads: a failed download is no longer saved, an existing file is never
  overwritten, and a file reaches a topic's session only from the configured
  group.
- Deny-list: every abbreviation of `-EncodedCommand`, `Format-Volume`,
  `Clear-Disk`, `Registry::` paths, `rm -rf ~`/`$HOME`, and killing the daemon
  (`taskkill /im node.exe`, `Stop-Process -Name node`).
- `/setgroup` could never work (every group update was dropped while no group
  was set); only the owner's `/setgroup` now passes in that state.
- `register-global-mcp --dry-run` created files and printed the token; it now
  creates nothing and masks the token.

### 13. INFO — Dependency advisories (fixed)

`hono`, `@hono/node-server` and `cross-spawn` (pulled in by the MCP SDK, used by
its HTTP transport and stdio client, neither of which runs here) had advisories;
`npm audit fix` updated the lockfile. `npm audit`: 0.

## Known and accepted limits (2026-12-16)

- Shell commands run with the owner's rights and are only pattern-checked;
  `full` mode is for trusted work (finding 9).
- The protected-path check for shells matches path text; a command that builds
  the path from pieces or variables gets past it. File-editing tools are checked
  on the canonical path and are not affected.
- The audit log is a plain file; it is write-protected from agent sessions,
  not tamper-evident.
- Reading is not hooked: any session can read `.env` and `data/bridge-token`.
  Stripping secrets from the child environment is hygiene, not a control.
