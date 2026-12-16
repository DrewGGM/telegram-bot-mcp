import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import path from "node:path";
import { CONFIG_PATH, ConfigSchema, DATA_DIR, protectedPaths } from "./config.js";

describe("config defaults", () => {
  it("leaves the local Bot API server off until it is configured", () => {
    // The token is part of every request URL: no default may send it to
    // whatever happens to listen on a loopback port.
    expect(ConfigSchema.parse({}).localApiRoot).toBe("");
  });
});

describe("protectedPaths", () => {
  it("covers the install dir, the state dir and the config file", () => {
    const [root, ...rest] = protectedPaths();
    expect(existsSync(path.join(root!, "package.json"))).toBe(true);
    expect(rest).toEqual([DATA_DIR, CONFIG_PATH]);
  });
});
