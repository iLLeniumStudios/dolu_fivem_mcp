import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LuaFactory, type LuaEngine } from "wasmoon";

const code = readFileSync(
  new URL("../lua/executor.lua", import.meta.url),
  "utf8",
);
const harness = `
NOW = 0
HANDLERS = {}
THREADS = {}
function GetCurrentResourceName() return 'dolu_fivem_mcp' end
INVOKER = 'dolu_fivem_mcp'
function GetInvokingResource() return INVOKER end
function GetGameTimer() return NOW end
function print(...) end
function AddEventHandler(name, fn) HANDLERS[name] = fn end
PROGRESS = {}
function TriggerEvent(name, id, raw)
    if name == 'dolu_fivem_mcp:mcp:lua:log' then PROGRESS[#PROGRESS + 1] = id
    else RESULT = raw end
end
function Wait(ms) coroutine.yield(ms) end
function CreateThread(fn)
    local co = coroutine.create(fn)
    THREADS[#THREADS + 1] = co
    local ok, err = coroutine.resume(co)
    if not ok then error(err) end
end
json = {}
function json.decode(_) return REQUEST end
function json.encode(value)
    local t = type(value)
    if t == 'nil' then return 'null' end
    if t == 'boolean' or t == 'number' then return tostring(value) end
    if t == 'string' then
        return '"' .. value:gsub('\\\\', '\\\\\\\\'):gsub('"', '\\\\"'):gsub('\\n', '\\\\n'):gsub('\\r', '\\\\r'):gsub('\\t', '\\\\t') .. '"'
    end
    local parts, count = {}, 0
    for _ in pairs(value) do count = count + 1 end
    if count > 0 and count == #value then
        for i = 1, count do parts[i] = json.encode(value[i]) end
        return '[' .. table.concat(parts, ',') .. ']'
    end
    for k, v in pairs(value) do parts[#parts + 1] = json.encode(tostring(k)) .. ':' .. json.encode(v) end
    return '{' .. table.concat(parts, ',') .. '}'
end
function DRAIN()
    local co = THREADS[#THREADS]
    while coroutine.status(co) ~= 'dead' do
        NOW = NOW + 1
        assert(coroutine.resume(co))
    end
end
function RUN(source)
    RESULT = nil
    REQUEST = { id = 'test', code = source, timeoutMs = 1000 }
    HANDLERS['dolu_fivem_mcp:mcp:lua:execute']('{}')
end
`;

describe("Lua 5.4 executor with mocked FiveM scheduler", () => {
  let lua: LuaEngine;
  beforeEach(async () => {
    lua = await new LuaFactory().createEngine();
    await lua.doString(harness);
    await lua.doString(code);
  });
  afterEach(() => lua.global.close());
  async function run(source: string) {
    lua.global.set("INPUT", source);
    await lua.doString("RUN(INPUT)");
    const raw = lua.global.get("RESULT") as unknown;
    if (typeof raw !== "string") throw new Error("No Lua result");
    return JSON.parse(raw);
  }
  it("preserves nil and multiple return values and captures print", async () => {
    expect(await run("print('hello'); return 42, nil, 'ok'")).toMatchObject({
      ok: true,
      values: [42, { $type: "nil" }, "ok"],
      logs: [{ level: "info", message: "hello" }],
    });
  });
  it("returns real JSON arrays when there are no values or logs", async () => {
    expect(await run("return")).toMatchObject({
      ok: true,
      values: [],
      logs: [],
    });
  });
  it("does not attach an error to a successful return", async () => {
    expect((await run("return 42")).error).toBeUndefined();
  });
  it("reports compile and runtime errors", async () => {
    expect(await run("return )")).toMatchObject({ ok: false });
    expect(await run("error('boom')")).toMatchObject({
      ok: false,
      error: expect.stringContaining("boom"),
    });
  });
  it("runs cleanup and serializes cyclic tables", async () => {
    const result = await run(
      "ctx.onCleanup(function() CLEANED = true; _G.CLEANED = true end); local t = {}; t.self = t; return t",
    );
    expect(result.values).toEqual([{ self: { $type: "circular" } }]);
    expect(lua.global.get("CLEANED")).toBe(true);
  });
  it("supports yielding and cancellation without claiming success", async () => {
    lua.global.set("INPUT", "ctx.sleep(100); return 42");
    await lua.doString("RUN(INPUT)");
    expect(lua.global.get("RESULT")).toBeNull();
    await lua.doString(
      "HANDLERS['dolu_fivem_mcp:mcp:lua:cancel']('test'); NOW = 100; assert(coroutine.resume(THREADS[1]))",
    );
    expect(JSON.parse(lua.global.get("RESULT"))).toMatchObject({
      ok: false,
      error: expect.stringContaining("cancelled"),
    });
  });
  it("stops a non-yielding loop when debug hooks are available", async () => {
    expect(await run("while true do end")).toMatchObject({
      ok: false,
      error: expect.stringContaining("budget"),
    });
  });
  it("resets the instruction budget whenever the game timer advances", async () => {
    lua.global.set(
      "INPUT",
      "local n = 0; for i = 1, 30 do for j = 1, 500000 do n = n + 1 end; Wait(0) end; return n",
    );
    await lua.doString("RUN(INPUT); DRAIN()");
    expect(JSON.parse(lua.global.get("RESULT"))).toMatchObject({
      ok: true,
      values: [15_000_000],
    });
  });
  it("marshals sequences as arrays, capped at 100 items, and quats like vectors", async () => {
    expect(
      (
        await run(
          "local big = {}; for i = 1, 150 do big[i] = i end; return {1, 'a', {2}}, big, {1, nil, 3}, {[1] = 1, x = 2}",
        )
      ).values,
    ).toEqual([
      [1, "a", [2]],
      [
        ...Array.from({ length: 100 }, (_, i) => i + 1),
        { $type: "truncated", omitted: 50 },
      ],
      {
        $type: "table",
        entries: [
          { key: 1, value: 1 },
          { key: 3, value: 3 },
        ],
        truncated: false,
      },
      expect.objectContaining({ $type: "table" }),
    ]);
    await lua.doString(
      "local mt = { __name = 'quat' }; QUAT = setmetatable({ x = 1, y = 2, z = 3, w = 4 }, mt); local rawType = type; type = function(v) if v == QUAT then return 'quat' end return rawType(v) end",
    );
    expect((await run("return QUAT")).values).toEqual([
      { $type: "quat", x: 1, y: 2, z: 3, w: 4 },
    ]);
  });
  it("degrades oversized results instead of failing", async () => {
    const logged = await run(
      "for i = 1, 100 do print(string.rep('l', 4000)) end; return 'kept'",
    );
    expect(logged).toMatchObject({ ok: true, values: ["kept"] });
    expect(logged.droppedLogs).toBeGreaterThan(60);
    expect(logged.logs.length + logged.droppedLogs).toBe(100);
    const valued = await run(
      "local t = {}; for i = 1, 30 do t[i] = string.rep('v', 8000) end; print('note'); return t, 'small'",
    );
    expect(valued).toMatchObject({
      ok: true,
      truncated: true,
      values: [{ $type: "truncated", bytes: expect.any(Number) }, "small"],
      logs: [{ level: "info", message: "note" }],
    });
    expect(lua.global.get("RESULT").length).toBeLessThanOrEqual(131_072);
    const failed = await run(
      "for i = 1, 100 do print(string.rep('l', 4000)) end; error('boom')",
    );
    expect(failed).toMatchObject({
      ok: false,
      error: expect.stringContaining("boom"),
    });
    expect(failed.droppedLogs).toBeGreaterThan(0);
  });
  it("suggests close global function names for nil calls", async () => {
    await lua.doString(
      "function GetPlayerPed() end; function GetPlayerPedId() end; function SetEntityCoords() end",
    );
    expect((await run("GetPlayerPedd(-1)")).error).toContain(
      "attempt to call a nil value (global 'GetPlayerPedd')\nDid you mean: GetPlayerPed, GetPlayerPedId?",
    );
    expect((await run("local t = {}; t.getplayerped()")).error).toContain(
      "Did you mean: GetPlayerPed",
    );
    expect((await run("error('plain')")).error).not.toContain("Did you mean");
  });
  it("rejects execute and cancel events from other resources", async () => {
    lua.global.set("INPUT", "ctx.sleep(100); return 42");
    await lua.doString("RUN(INPUT)");
    await lua.doString(
      "INVOKER = 'evil'; HANDLERS['dolu_fivem_mcp:mcp:lua:cancel']('test'); RUN('return 1')",
    );
    expect(lua.global.get("RESULT")).toBeNull();
    expect(await lua.doString("return #THREADS")).toBe(1);
    await lua.doString("INVOKER = nil; NOW = 100; DRAIN()");
    expect(JSON.parse(lua.global.get("RESULT"))).toMatchObject({
      ok: true,
      values: [42],
    });
  });
  it("emits sequenced print/ctx logs before completion and caps the stream", async () => {
    lua.global.set(
      "INPUT",
      "print('early'); ctx.sleep(100); ctx.log('later'); return 1",
    );
    await lua.doString("RUN(INPUT)");
    expect(lua.global.get("RESULT")).toBeNull();
    expect(JSON.parse(await lua.doString("return PROGRESS[1]"))).toMatchObject({
      id: "test",
      seq: 1,
      log: { level: "info", message: "early" },
    });
    await lua.doString("NOW = 100; assert(coroutine.resume(THREADS[1]))");
    expect(JSON.parse(await lua.doString("return PROGRESS[2]")).seq).toBe(2);
    expect(JSON.parse(lua.global.get("RESULT")).logs).toHaveLength(2);
    await lua.doString("PROGRESS = {}");
    await run("for i=1,200 do print(i) end");
    expect(await lua.doString("return #PROGRESS")).toBe(100);
  });
});
