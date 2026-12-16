import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Bot } from "grammy";
import { createBot, type ManagerLike } from "./bot.js";
import { PendingQuestions } from "./pending.js";
import { SessionStore } from "../sessions/store.js";
import { InstanceRegistry } from "../ipc/instances.js";
import type { Config } from "../config/config.js";
import type { Session } from "../sessions/store.js";

/**
 * Offline integration test of the real grammY bot. We stub the Telegram API with
 * a transformer (capturing every outgoing call) and feed crafted updates through
 * `bot.handleUpdate`, so the genuine auth middleware, commands, and routing run
 * without any network. This is the "non-owner gets nothing" DoD check (FR-1).
 */

const OWNER = 555;
const GROUP = -1001;
const BOT_INFO = {
  id: 1,
  is_bot: true as const,
  first_name: "TB",
  username: "tb",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
};

let dir: string;
let allowed: string;
let config: Config;
let store: SessionStore;
let outgoing: { method: string; payload: any }[];
let bot: Bot;
let turns: { session: Session; prompt: string }[];
let instances: InstanceRegistry;
let bridge: import("../ipc/protocol.js").TelegramBridge;
let uploadFailuresRemaining = 0;
/** Per-test override of the API stub: return a raw Bot API response, or undefined for the default. */
let respond: ((method: string, payload: any) => unknown) | undefined;

function baseConfig(): Config {
  return {
    ownerId: OWNER,
    allowedDirs: [allowed],
    defaultModel: "sonnet",
    defaultMode: "ro",
    turnTimeoutMinutes: 15,
    hibernateAfterMinutes: 30,
    maxConcurrentSessions: 5,
    claudeBin: "claude",
    rateLimitPerMinute: 1000,
    ipcPort: 0,
    localApiRoot: "",
  };
}

const fakeManager: ManagerLike = {
  async runTurn(session, prompt, cb) {
    turns.push({ session, prompt });
    cb.onResult?.({ text: `echo:${prompt}`, isError: false });
  },
  kill() {},
  killAll() {
    return 0;
  },
  isPanicked: false,
  setPanicked() {},
};

/** The API stub every bot in this file uses: capture calls, return plausible results. */
function stubApi(target: Bot): void {
  target.api.config.use(async (_prev, method, payload) => {
    outgoing.push({ method, payload });
    const custom = respond?.(method, payload);
    if (custom !== undefined) return custom as any;
    if (method === "sendDocument" && uploadFailuresRemaining > 0) {
      uploadFailuresRemaining--;
      throw new Error("request to api.telegram.org failed, reason: write ECONNRESET");
    }
    if (method === "getFile")
      return { ok: true, result: { file_id: "f", file_unique_id: "u", file_path: "x" } } as any;
    return { ok: true, result: { message_id: 1 } } as any;
  });
}

function buildBot(
  manager: ManagerLike = fakeManager,
  pending = new PendingQuestions(),
): { bot: Bot; bridge: typeof bridge } {
  const built = createBot({
    token: "1:TEST",
    getConfig: () => config,
    setConfig: (c) => (config = c),
    store,
    manager,
    pending,
    startedAt: Date.now(),
    botInfo: BOT_INFO,
    instances,
  });
  stubApi(built.bot);
  return built;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "tbm-bot-"));
  allowed = path.join(dir, "ws");
  mkdirSync(allowed, { recursive: true });
  writeFileSync(path.join(allowed, "readme.txt"), "hello world");
  config = baseConfig();
  store = new SessionStore(path.join(dir, "sessions.json"));
  outgoing = [];
  turns = [];
  instances = new InstanceRegistry();
  uploadFailuresRemaining = 0;
  respond = undefined;
  vi.unstubAllGlobals();
  const built = buildBot();
  bot = built.bot;
  bridge = built.bridge;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function messageUpdate(text: string, fromId: number, chatId = fromId, threadId?: number): any {
  return {
    update_id: Math.floor(Math.random() * 1e9),
    message: {
      message_id: Math.floor(Math.random() * 1e9),
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: chatId === fromId ? "private" : "supergroup" },
      from: { id: fromId, is_bot: false, first_name: "U" },
      text,
      ...(threadId !== undefined ? { message_thread_id: threadId, is_topic_message: true } : {}),
      entities: text.startsWith("/")
        ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }]
        : [],
    },
  };
}

function callbackUpdate(data: string, fromId = OWNER): any {
  return {
    update_id: Math.floor(Math.random() * 1e9),
    callback_query: {
      id: String(Math.floor(Math.random() * 1e9)),
      from: { id: fromId, is_bot: false, first_name: "U" },
      chat_instance: "ci",
      data,
      message: {
        message_id: 77,
        date: Math.floor(Date.now() / 1000),
        chat: { id: fromId, type: "private" },
        text: "question",
      },
    },
  };
}

function sent(method: string) {
  return outgoing.filter((o) => o.method === method);
}

function replyUpdate(
  text: string,
  replyToMessageId: number,
  fromId = OWNER,
  chatId = fromId,
  threadId?: number,
): any {
  const u = messageUpdate(text, fromId, chatId, threadId);
  u.message.reply_to_message = {
    message_id: replyToMessageId,
    date: Math.floor(Date.now() / 1000),
    chat: u.message.chat,
    text: "earlier bot message",
  };
  return u;
}

const desktop = (label: string, cwd = "/x", push = false) => ({ label, cwd, sessionId: "global", push });

describe("replying to a bridge session (FR-19 two-way)", () => {
  it("routes a swipe-reply to the session that sent that message", async () => {
    const inst = instances.register(desktop("fineract", "C:\\proj\\fineract"));
    instances.claimMessage(OWNER, 500, inst.id);

    await bot.handleUpdate(replyUpdate("dale, continua", 500));

    // Delivered to that session's inbox...
    await expect(instances.waitForReply(inst.id, 50)).resolves.toBe("dale, continua");
    // ...and it did NOT start a Claude turn in the default session.
    await new Promise((r) => setTimeout(r, 20));
    expect(turns).toHaveLength(0);
    const ack = sent("sendMessage").at(-1)!.payload.text;
    expect(ack).toContain("fineract");
    expect(ack).toMatch(/queued/);
  });

  it("says when the session was waiting for it, or gets it pushed live", async () => {
    const waiting = instances.register(desktop("w"));
    instances.setPresence(waiting.id, { waiting: true });
    instances.claimMessage(OWNER, 501, waiting.id);
    await bot.handleUpdate(replyUpdate("yes", 501));
    expect(sent("sendMessage").at(-1)!.payload.text).toMatch(/waiting/);

    const live = instances.register(desktop("l", "/l", true));
    instances.claimMessage(OWNER, 502, live.id);
    await bot.handleUpdate(replyUpdate("go", 502));
    expect(sent("sendMessage").at(-1)!.payload.text).toMatch(/pushed/);
  });

  it("keeps two sessions separate", async () => {
    const a = instances.register(desktop("proj-a", "/a"));
    const b = instances.register(desktop("proj-b", "/b"));
    instances.claimMessage(OWNER, 601, a.id);
    instances.claimMessage(OWNER, 602, b.id);

    await bot.handleUpdate(replyUpdate("para A", 601));
    await bot.handleUpdate(replyUpdate("para B", 602));

    await expect(instances.waitForReply(a.id, 50)).resolves.toBe("para A");
    await expect(instances.waitForReply(b.id, 50)).resolves.toBe("para B");
  });

  it("tells you when a desktop session has already exited", async () => {
    const gone = instances.register(desktop("gone", "/g"));
    instances.claimMessage(OWNER, 700, gone.id);
    instances.prune(0, Date.now() + 10_000); // session goes away
    await bot.handleUpdate(replyUpdate("hola?", 700));
    expect(sent("sendMessage").at(-1)!.payload.text).toMatch(/no longer running/);
    await new Promise((r) => setTimeout(r, 20));
    expect(turns).toHaveLength(0); // and it must NOT fall through to a new turn
  });

  it("a reply to a finished daemon-run session becomes that chat's next turn", async () => {
    // Per-turn sessions register under their session id and are dropped when
    // the turn's claude process exits; the reply is then just the next message.
    const turn = instances.register({ label: "Downloads", cwd: "/d", sessionId: "s1" });
    instances.claimMessage(OWNER, 800, turn.id);
    instances.dropBySession("s1");
    await bot.handleUpdate(replyUpdate("sigue con eso", 800));
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]!.prompt).toBe("sigue con eso");
  });

  it("a reply in a group topic is not routed by the private chat's message id", async () => {
    config = { ...config, groupId: GROUP };
    const desk = instances.register(desktop("desk"));
    instances.claimMessage(OWNER, 500, desk.id); // message 500 of the private chat
    // Message 500 of the GROUP is a different message.
    await bot.handleUpdate(replyUpdate("not for desk", 500, OWNER, GROUP, 42));
    expect(instances.peek(desk.id)!.inbox).toEqual([]);

    const topic = instances.register({ label: "topic", cwd: "/t", sessionId: "s9" });
    instances.claimMessage(GROUP, 500, topic.id);
    await bot.handleUpdate(replyUpdate("for topic", 500, OWNER, GROUP, 42));
    expect(instances.peek(topic.id)!.inbox).toEqual(["for topic"]);
    expect(instances.peek(desk.id)!.inbox).toEqual([]);
  });

  it("a normal (non-reply) message still runs the default session", async () => {
    const inst = instances.register(desktop("x"));
    instances.claimMessage(OWNER, 900, inst.id);
    await bot.handleUpdate(messageUpdate("mensaje normal", OWNER));
    await vi.waitFor(() => expect(turns).toHaveLength(1));
  });
});

describe("the update loop never blocks on long work", () => {
  it("answers /status while a turn is still running", async () => {
    let release: (() => void) | undefined;
    const slowManager: ManagerLike = {
      ...fakeManager,
      runTurn: (session, prompt, cb) =>
        new Promise<void>((resolve) => {
          turns.push({ session, prompt });
          release = () => {
            cb.onResult?.({ text: "done", isError: false });
            resolve();
          };
        }),
    };
    const b = buildBot(slowManager).bot;
    outgoing = [];

    await b.handleUpdate(messageUpdate("take your time", OWNER));
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    // The turn has not finished, yet the next update is processed at once.
    await b.handleUpdate(messageUpdate("/status", OWNER));
    expect(sent("sendMessage").some((m) => String(m.payload.text).includes("Bridge"))).toBe(true);

    release!();
    await vi.waitFor(() => expect(sent("sendMessage").some((m) => m.payload.text === "done")).toBe(true));
  });

  it("/config add completes through the confirmation button", async () => {
    const more = path.join(dir, "more");
    mkdirSync(more);
    await bot.handleUpdate(messageUpdate(`/config add ${more}`, OWNER));

    // The question with buttons went out and the handler returned without the answer.
    const question = await vi.waitFor(() => {
      const q = sent("sendMessage").find((m) => m.payload.reply_markup?.inline_keyboard);
      expect(q).toBeDefined();
      return q!;
    });
    expect(config.allowedDirs).not.toContain(more);

    const yes = question.payload.reply_markup.inline_keyboard[0][0].callback_data as string;
    await bot.handleUpdate(callbackUpdate(yes));
    await vi.waitFor(() => expect(config.allowedDirs).toContain(more));
    expect(sent("sendMessage").some((m) => String(m.payload.text).startsWith("✅ Added"))).toBe(true);
  });

  it("/get inside a forum topic delivers into that topic", async () => {
    config = { ...config, groupId: GROUP };
    await bot.handleUpdate(messageUpdate(`/get ${path.join(allowed, "readme.txt")}`, OWNER, GROUP, 42));
    await vi.waitFor(() => expect(sent("sendDocument")).toHaveLength(1));
    expect(sent("sendDocument")[0]!.payload.message_thread_id).toBe(42);
    expect(sent("sendDocument")[0]!.payload.chat_id).toBe(GROUP);
  });
});

describe("blocked file sends are diagnosable", () => {
  it("names the offending path so you know what to allow", async () => {
    const outside = path.join(dir, "outside", "kael.png");
    await bridge.sendFile({ chatId: OWNER }, outside);
    const res = await bridge.sendFile({ chatId: OWNER }, outside);
    const text = sent("sendMessage").at(-1)!.payload.text;
    expect(text).toContain(outside); // the path, not just a generic error
    expect(text).toMatch(/config add/); // and how to fix it
    // And the caller is told it FAILED - never a false "sent".
    expect(res.ok).toBe(false);
    expect(res.error).toContain(outside);
  });

  it("still sends a file that is inside the allowlist", async () => {
    const res = await bridge.sendFile({ chatId: OWNER }, path.join(allowed, "readme.txt"));
    expect(res.ok).toBe(true);
    expect(sent("sendDocument")).toHaveLength(1);
  });
});

describe("captions longer than Telegram allows", () => {
  it("sends the long text as its own message and keeps a short caption", async () => {
    const long = "x".repeat(1500); // Telegram caps captions at 1024
    const res = await bridge.sendFile({ chatId: OWNER }, path.join(allowed, "readme.txt"), long);
    expect(res.ok).toBe(true);
    // The full text went out as a message...
    expect(sent("sendMessage").some((m) => m.payload.text.includes("x".repeat(100)))).toBe(true);
    // ...and the file caption is short enough to be accepted.
    const doc = sent("sendDocument").at(-1)!;
    expect((doc.payload.caption ?? "").length).toBeLessThanOrEqual(1024);
  });

  it("leaves a short caption attached to the file", async () => {
    const res = await bridge.sendFile({ chatId: OWNER }, path.join(allowed, "readme.txt"), "corto");
    expect(res.ok).toBe(true);
    expect(sent("sendDocument").at(-1)!.payload.caption).toBe("corto");
  });
});

describe("uploads survive a stale keep-alive socket", () => {
  it("retries a write ECONNRESET and succeeds", async () => {
    uploadFailuresRemaining = 1; // first attempt dies mid-upload
    const res = await bridge.sendFile({ chatId: OWNER }, path.join(allowed, "readme.txt"));
    expect(res.ok).toBe(true);
    expect(sent("sendDocument")).toHaveLength(2); // failed once, then succeeded
  }, 10_000);

  it("gives up after repeated failures and reports it, never a false success", async () => {
    uploadFailuresRemaining = 99;
    const res = await bridge.sendFile({ chatId: OWNER }, path.join(allowed, "readme.txt"));
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/upload failed/i);
    expect(sent("sendDocument")).toHaveLength(3); // bounded retries
  }, 15_000);
});

describe("questions with buttons", () => {
  it("askUser resolves with the tapped option and removes the buttons", async () => {
    const pending = bridge.askUser({ chatId: OWNER }, "Deploy?", ["Yes", "No"]);
    const question = await vi.waitFor(() => {
      const q = sent("sendMessage").find((m) => m.payload.reply_markup?.inline_keyboard);
      expect(q).toBeDefined();
      return q!;
    });
    const no = question.payload.reply_markup.inline_keyboard[0][1].callback_data as string;
    await bot.handleUpdate(callbackUpdate(no));
    await expect(pending).resolves.toBe("No");
    expect(sent("editMessageReplyMarkup")).toHaveLength(1);
  });
});

describe("questions that expire", () => {
  it("a timed-out question loses its buttons", async () => {
    const short = buildBot(fakeManager, new PendingQuestions(30));
    outgoing = [];
    await expect(short.bridge.askUser({ chatId: OWNER }, "Allow?", ["Allow", "Deny"])).resolves.toBe(
      "__timeout__",
    );
    const edits = sent("editMessageReplyMarkup");
    expect(edits).toHaveLength(1);
    expect(edits[0]!.payload).toMatchObject({ chat_id: OWNER, message_id: 1 });
  });
});

describe("which Telegram failures are retried", () => {
  it("does not retry a 400 (grammY says 'failed!' for every API error)", async () => {
    respond = (method) =>
      method === "sendMessage"
        ? { ok: false, error_code: 400, description: "Bad Request: can't parse entities" }
        : undefined;
    await expect(bridge.sendMessage({ chatId: OWNER }, "x")).rejects.toThrow(/400/);
    expect(sent("sendMessage")).toHaveLength(1);
  });

  it("retries a 429 after its retry_after", async () => {
    let calls = 0;
    respond = (method) =>
      method === "sendMessage" && calls++ === 0
        ? {
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 1",
            parameters: { retry_after: 1 },
          }
        : undefined;
    await expect(bridge.sendMessage({ chatId: OWNER }, "x")).resolves.toBe(1);
    expect(sent("sendMessage")).toHaveLength(2);
  }, 10_000);
});

describe("/config output", () => {
  it("is plain text, so a folder with '_' does not make Telegram reject it", async () => {
    config = { ...config, allowedDirs: [allowed, path.join(dir, "my_project_x")] };
    await bot.handleUpdate(messageUpdate("/config", OWNER));
    const reply = sent("sendMessage").at(-1)!.payload;
    expect(reply.text).toContain("my_project_x");
    expect(reply.parse_mode).toBeUndefined();
  });
});

describe("/setgroup before a group is configured", () => {
  it("lets the owner's /setgroup through from a supergroup", async () => {
    expect(config.groupId).toBeUndefined();
    await bot.handleUpdate(messageUpdate("/setgroup", OWNER, GROUP));
    expect(config.groupId).toBe(GROUP);
    expect(sent("sendMessage").at(-1)!.payload.text).toContain(String(GROUP));
  });

  it("lets nothing else through from that group", async () => {
    await bot.handleUpdate(messageUpdate("/status", OWNER, GROUP));
    await bot.handleUpdate(messageUpdate("hola", OWNER, GROUP));
    await bot.handleUpdate(messageUpdate("/setgroup", 999, GROUP)); // not the owner
    await new Promise((r) => setTimeout(r, 20));
    expect(outgoing).toHaveLength(0);
    expect(turns).toHaveLength(0);
    expect(config.groupId).toBeUndefined();
  });
});

describe("receiving files", () => {
  function documentUpdate(fileName: string, chatId = OWNER, threadId?: number): any {
    const u = messageUpdate("", OWNER, chatId, threadId);
    delete u.message.text;
    delete u.message.entities;
    u.message.document = { file_id: "f", file_unique_id: "u", file_name: fileName, file_size: 3 };
    return u;
  }
  const lastText = () => String(sent("sendMessage").at(-1)?.payload.text ?? "");

  it("does not save an error response as the file", async () => {
    vi.stubGlobal("fetch", async () => new Response("Not Found", { status: 404 }));
    await bot.handleUpdate(documentUpdate("report.pdf"));
    await vi.waitFor(() => expect(lastText()).toMatch(/Could not save/));
    expect(lastText()).toMatch(/404/);
    expect(existsSync(path.join(allowed, "report.pdf"))).toBe(false);
  });

  it("never overwrites an existing file", async () => {
    vi.stubGlobal("fetch", async () => new Response("new", { status: 200 }));
    await bot.handleUpdate(documentUpdate("readme.txt"));
    await vi.waitFor(() => expect(lastText()).toMatch(/Saved to/));
    expect(readFileSync(path.join(allowed, "readme.txt"), "utf8")).toBe("hello world");
    expect(readFileSync(path.join(allowed, "readme (1).txt"), "utf8")).toBe("new");
  });

  it("a private-chat thread does not reach the group session with the same topic id", async () => {
    vi.stubGlobal("fetch", async () => new Response("abc", { status: 200 }));
    config = { ...config, groupId: GROUP };
    const proj = path.join(allowed, "proj");
    mkdirSync(proj);
    store.create({ cwd: proj, model: "sonnet", mode: "full", chatId: GROUP, topicId: 42 });
    await bot.handleUpdate(documentUpdate("drop.txt", OWNER, 42));
    await vi.waitFor(() => expect(lastText()).toMatch(/Saved to|Could not save|No session/));
    expect(existsSync(path.join(proj, "drop.txt"))).toBe(false);
    expect(existsSync(path.join(allowed, "drop.txt"))).toBe(true); // the private chat's default session
  });

  it("a file in the group's topic goes to that topic's session", async () => {
    vi.stubGlobal("fetch", async () => new Response("abc", { status: 200 }));
    config = { ...config, groupId: GROUP };
    const proj = path.join(allowed, "proj");
    mkdirSync(proj);
    store.create({ cwd: proj, model: "sonnet", mode: "full", chatId: GROUP, topicId: 42 });
    await bot.handleUpdate(documentUpdate("drop.txt", GROUP, 42));
    await vi.waitFor(() => expect(lastText()).toMatch(/Saved to/));
    expect(existsSync(path.join(proj, "drop.txt"))).toBe(true);
  });
});

describe("updates that waited too long", () => {
  it("skips a stale message but processes a fresh one", async () => {
    const stale = messageUpdate("old command", OWNER);
    stale.message.date = Math.floor(Date.now() / 1000) - 60 * 60;
    await bot.handleUpdate(stale);
    await new Promise((r) => setTimeout(r, 20));
    expect(turns).toHaveLength(0);
    await bot.handleUpdate(messageUpdate("new command", OWNER));
    await vi.waitFor(() => expect(turns).toHaveLength(1));
  });
});

describe("bot (offline integration)", () => {
  it("drops updates from a non-owner with NO reply (FR-1)", async () => {
    await bot.handleUpdate(messageUpdate("/status", 999));
    expect(outgoing).toHaveLength(0);
  });

  it("answers /status to the owner", async () => {
    await bot.handleUpdate(messageUpdate("/status", OWNER));
    const msgs = sent("sendMessage");
    expect(msgs.length).toBeGreaterThan(0);
    expect(msgs[0]!.payload.text).toContain("Bridge");
  });

  it("/sessions shows connected Claude Code sessions and how they receive replies", async () => {
    const live = instances.register(desktop("live-proj", "/l", true));
    const idle = instances.register(desktop("idle-proj", "/i"));
    instances.setPresence(idle.id, { waiting: true });
    await bot.handleUpdate(messageUpdate("/sessions", OWNER));
    const text = sent("sendMessage").at(-1)!.payload.text as string;
    expect(text).toContain("[live-proj]");
    expect(text).toMatch(/live/);
    expect(text).toContain("[idle-proj]");
    expect(text).toMatch(/waiting/);
    expect(live.id).not.toBe(idle.id);
  });

  it("/ls lists an allowed folder for the owner", async () => {
    await bot.handleUpdate(messageUpdate(`/ls ${allowed}`, OWNER));
    const text = sent("sendMessage").at(-1)!.payload.text;
    expect(text).toContain("readme.txt");
  });

  it("/ls refuses a folder outside the allowlist", async () => {
    await bot.handleUpdate(messageUpdate(`/ls ${path.join(dir, "nope")}`, OWNER));
    const text = sent("sendMessage").at(-1)!.payload.text;
    expect(text).toMatch(/not inside an allowed|does not exist|not allowed/i);
  });

  it("/find locates a file by fragment", async () => {
    await bot.handleUpdate(messageUpdate("/find readme", OWNER));
    const text = sent("sendMessage").at(-1)!.payload.text;
    expect(text).toContain("readme.txt");
  });

  it("a plain message creates the default session and runs a turn (FR-4)", async () => {
    await bot.handleUpdate(messageUpdate("hello there", OWNER));
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(turns[0]!.prompt).toBe("hello there");
    expect(turns[0]!.session.isDefault).toBe(true);
    await vi.waitFor(() => {
      const replies = sent("sendMessage").map((m) => m.payload.text);
      expect(replies.some((t) => t.includes("echo:hello there"))).toBe(true);
    });
  });

  it("reuses the same default session on the next message (FR-5)", async () => {
    await bot.handleUpdate(messageUpdate("first", OWNER));
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    await bot.handleUpdate(messageUpdate("second", OWNER));
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns[0]!.session.id).toBe(turns[1]!.session.id);
  });

  it("/panic locks; /unlock restores (FR-2)", async () => {
    // Use a manager whose panic flag actually toggles.
    let panicked = false;
    const m: ManagerLike = {
      ...fakeManager,
      get isPanicked() {
        return panicked;
      },
      setPanicked(v: boolean) {
        panicked = v;
      },
      killAll: () => 0,
    };
    const b = buildBot(m).bot;
    outgoing = [];
    await b.handleUpdate(messageUpdate("/panic", OWNER));
    expect(panicked).toBe(true);
    expect(sent("sendMessage").at(-1)!.payload.text).toContain("PANIC");
    await b.handleUpdate(messageUpdate("/unlock", OWNER));
    expect(panicked).toBe(false);
  });
});
