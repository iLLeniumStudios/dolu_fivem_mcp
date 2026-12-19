import { describe, expect, it } from "vitest";
import { LogBuffer, classifyConsoleLine } from "../src/server/logs";

describe("console line classification", () => {
  it.each([
    [
      "script:ox_core",
      "^1SCRIPT ERROR: @ox_core/server/main.lua:12: attempt to index a nil value^7",
      "error",
      "SCRIPT ERROR: @ox_core/server/main.lua:12: attempt to index a nil value",
    ],
    [
      "citizen-scripting-core",
      "Error loading script server/main.lua in resource qb-core: @qb-core/server/main.lua:3: unexpected symbol near '}'",
      "error",
      undefined,
    ],
    ["resources", "Failed to start resource ox_inventory", "error", undefined],
    [
      "script:chat",
      "^1[script:chat] Uncaught TypeError: Cannot read properties of undefined^7",
      "error",
      "[script:chat] Uncaught TypeError: Cannot read properties of undefined",
    ],
    [
      "script:ox_lib",
      "stack traceback:\n\t[C]: in function 'error'",
      "error",
      undefined,
    ],
    ["svadhesive", "[ERROR] connection lost", "error", undefined],
    ["script:x", "\x1b[31mlua error: boom\x1b[0m", "error", "lua error: boom"],
    [
      "script:chat",
      "[  script:chat] Warning: chat theme is deprecated",
      "warn",
      undefined,
    ],
    [
      "script:a",
      "^3Slow resource tick (8ms)^7",
      "warn",
      "Slow resource tick (8ms)",
    ],
    ["resources", "Started resource ox_lib", "info", "Started resource ox_lib"],
    [
      "citizen-server-impl",
      "^2Authenticated with cfx.re Nucleus^7",
      "info",
      "Authenticated with cfx.re Nucleus",
    ],
  ])("%s: %j -> %s", (channel, raw, level, message) => {
    const classified = classifyConsoleLine(channel, raw);
    expect(classified.level).toBe(level);
    expect(classified.message).toBe(message ?? raw);
  });
});

describe("LogBuffer", () => {
  it("retains 5000 lines by default", () => {
    const buffer = new LogBuffer();
    for (let i = 0; i < 5001; i++)
      buffer.add({
        source: "server",
        level: "info",
        channel: "test",
        message: String(i),
      });
    expect(buffer.read().oldestCursor).toBe(2);
  });
  it("filters by regex pattern without regex state leaking between entries", () => {
    const buffer = new LogBuffer();
    for (const message of ["player 12 joined", "player 34 joined", "Player x"])
      buffer.add({
        source: "client_console",
        level: "info",
        channel: "f8",
        message,
      });
    const pattern = /player \d+ joined/g;
    expect(buffer.read({ pattern }).lines.map((line) => line.message)).toEqual([
      "player 12 joined",
      "player 34 joined",
    ]);
    expect(
      buffer.read({ pattern, contains: "34", source: "client_console" }).lines,
    ).toHaveLength(1);
    expect(buffer.read({ contains: "\\d" }).lines).toHaveLength(0);
  });
});
