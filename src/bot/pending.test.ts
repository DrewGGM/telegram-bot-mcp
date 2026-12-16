import { describe, it, expect } from "vitest";
import { PendingQuestions } from "./pending.js";

describe("PendingQuestions", () => {
  it("resolves the promise with the chosen option", async () => {
    const pq = new PendingQuestions();
    const { id, promise } = pq.register(["Yes", "No"]);
    const res = pq.resolve(pq.callbackData(id, 1));
    expect(res).toEqual({ matched: true, chosen: "No" });
    await expect(promise).resolves.toBe("No");
  });

  it("round-trips callback data", () => {
    const pq = new PendingQuestions();
    const { id } = pq.register(["a", "b", "c"]);
    expect(pq.parse(pq.callbackData(id, 2))).toEqual({ id, index: 2 });
  });

  it("does not match unrelated callback data", () => {
    const pq = new PendingQuestions();
    pq.register(["a"]);
    expect(pq.resolve("noise").matched).toBe(false);
    expect(pq.parse("q:ff:0")).toEqual({ id: "ff", index: 0 });
    expect(pq.resolve("q:ff:0").matched).toBe(false); // unknown id
  });

  it("a button left over from before a restart cannot answer a new question", () => {
    // Old daemon: the first question got some id and the message kept its buttons.
    const before = new PendingQuestions();
    const old = before.register(["✅ Allow", "❌ Deny"]);
    const staleTap = before.callbackData(old.id, 0);
    // New daemon: a fresh registry asks its first question.
    const after = new PendingQuestions();
    const fresh = after.register(["✅ Yes", "❌ No"]);
    expect(fresh.id).not.toBe(old.id);
    expect(after.resolve(staleTap).matched).toBe(false);
    // A counter-style guess does not hit it either.
    expect(after.resolve("q:1:0").matched).toBe(false);
    expect(after.size).toBe(1);
  });

  it("ids are random and keep callback_data within Telegram's 64 bytes", () => {
    const pq = new PendingQuestions();
    const ids = new Set(Array.from({ length: 50 }, () => pq.register(["a"]).id));
    expect(ids.size).toBe(50);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{16}$/);
      expect(Buffer.byteLength(pq.callbackData(id, 5))).toBeLessThanOrEqual(64);
    }
    pq.clear();
  });

  it("out-of-range index does not resolve", () => {
    const pq = new PendingQuestions();
    const { id } = pq.register(["only"]);
    expect(pq.resolve(pq.callbackData(id, 5)).matched).toBe(false);
  });

  it("cannot be answered twice", () => {
    const pq = new PendingQuestions();
    const { id } = pq.register(["a", "b"]);
    expect(pq.resolve(pq.callbackData(id, 0)).matched).toBe(true);
    expect(pq.resolve(pq.callbackData(id, 1)).matched).toBe(false);
  });

  it("times out to a sentinel", async () => {
    const pq = new PendingQuestions();
    const { promise } = pq.register(["a"], 5);
    await expect(promise).resolves.toBe("__timeout__");
  });

  it("clear() resolves everything with a sentinel", async () => {
    const pq = new PendingQuestions();
    const { promise } = pq.register(["a"]);
    pq.clear();
    await expect(promise).resolves.toBe("__cancelled__");
  });
});
