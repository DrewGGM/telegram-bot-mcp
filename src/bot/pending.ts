import { randomBytes } from "node:crypto";
import { ASK_CANCELLED_ANSWER, ASK_TIMEOUT_ANSWER } from "../ipc/protocol.js";

/**
 * Registry of in-flight inline-keyboard questions. Backs both destructive-op
 * confirmations (FR-16) and the MCP `telegram_ask_user` tool (FR-17): a message
 * with buttons is sent, and the promise resolves when the owner taps one. Each
 * question has a short id encoded into callback_data as `q:<id>:<index>`.
 *
 * Ids are random, not a counter: a counter restarts at 1 with the daemon, so an
 * old message's "Allow" button would answer whichever question happened to get
 * the same number after a restart.
 */

interface Pending {
  options: string[];
  resolve: (answer: string) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_QUESTION_TIMEOUT_MS = 10 * 60_000;

export class PendingQuestions {
  private readonly map = new Map<string, Pending>();

  constructor(private readonly defaultTimeoutMs: number = DEFAULT_QUESTION_TIMEOUT_MS) {}

  /** Register a question; returns its id and a promise that resolves on answer. */
  register(
    options: string[],
    timeoutMs: number = this.defaultTimeoutMs,
  ): { id: string; promise: Promise<string> } {
    // 64 random bits as hex keeps `q:<id>:<index>` far below the 64-byte callback_data cap.
    const id = randomBytes(8).toString("hex");
    const promise = new Promise<string>((resolve) => {
      const timer = setTimeout(() => {
        this.map.delete(id);
        resolve(ASK_TIMEOUT_ANSWER);
      }, timeoutMs);
      this.map.set(id, { options, resolve, timer });
    });
    return { id, promise };
  }

  callbackData(id: string, index: number): string {
    return `q:${id}:${index}`;
  }

  /** Parse a callback_data string produced by {@link callbackData}. */
  parse(data: string): { id: string; index: number } | null {
    const m = /^q:([0-9a-f]+):(\d+)$/.exec(data);
    if (!m) return null;
    return { id: m[1]!, index: Number(m[2]) };
  }

  /** Resolve a pending question from a callback; returns the chosen option text. */
  resolve(data: string): { matched: boolean; chosen?: string } {
    const parsed = this.parse(data);
    if (!parsed) return { matched: false };
    const pending = this.map.get(parsed.id);
    if (!pending) return { matched: false };
    const chosen = pending.options[parsed.index];
    if (chosen === undefined) return { matched: false };
    clearTimeout(pending.timer);
    this.map.delete(parsed.id);
    pending.resolve(chosen);
    return { matched: true, chosen };
  }

  /** How many questions are still waiting for a tap. */
  get size(): number {
    return this.map.size;
  }

  /** Reject/close all pending questions (e.g. on /panic). */
  clear(answer: string = ASK_CANCELLED_ANSWER): void {
    for (const [, p] of this.map) {
      clearTimeout(p.timer);
      p.resolve(answer);
    }
    this.map.clear();
  }
}
