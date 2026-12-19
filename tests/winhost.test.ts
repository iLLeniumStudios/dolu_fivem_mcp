import { describe, expect, it } from "vitest";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { WinHost, resolveKey, type HelperProcess } from "../src/host/winhost";
import { WINHOST_CSHARP } from "../src/host/winhost-helper";

type Request = Record<string, unknown> & { id: number; op: string };

class FakeHelper extends EventEmitter implements HelperProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly rawLines: string[] = [];
  readonly requests: Request[] = [];
  killed = false;
  constructor(
    readonly args: string[],
    private readonly respond: (request: Request, helper: FakeHelper) => void,
  ) {
    super();
    let buffered = "";
    this.stdin.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        this.rawLines.push(line);
        if (this.rawLines.length === 1) continue; // C# source
        const request = JSON.parse(line) as Request;
        this.requests.push(request);
        this.emit("request", request);
        this.respond(request, this);
      }
    });
  }
  ready() {
    this.stdout.write('{"ready":true,"pid":42,"dpi":"per-monitor-v2"}\n');
  }
  reply(id: number, result: unknown) {
    this.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);
  }
  async nextRequest(op: string): Promise<Request> {
    for (;;) {
      const found = this.requests.find((request) => request.op === op);
      if (found) return found;
      await once(this, "request");
    }
  }
  kill() {
    if (this.killed) return true;
    this.killed = true;
    this.emit("exit", null, "SIGTERM");
    return true;
  }
}

const windowResult = {
  found: true,
  hwnd: 1234,
  pid: 99,
  processName: "FiveM_b3889_GTAProcess",
  title: "FiveM® by Cfx.re",
  className: "grcWindow",
  rect: { x: 0, y: 0, width: 1920, height: 1080 },
  client: { x: 0, y: 0, width: 1920, height: 1080 },
  foreground: false,
  minimized: false,
  visible: true,
};

function setup(
  respond: (request: Request, helper: FakeHelper) => void = (request, helper) =>
    helper.reply(
      request.id,
      request.op === "window"
        ? windowResult
        : request.op === "release"
          ? { keys: 1, buttons: 0 }
          : { hwnd: 1234, heldKeys: 0 },
    ),
  options: { requestTimeoutMs?: number } = {},
) {
  const helpers: FakeHelper[] = [];
  const host = new WinHost({
    platform: "win32",
    ...options,
    spawn: (_command, args) => {
      const helper = new FakeHelper(args, respond);
      helpers.push(helper);
      queueMicrotask(() => helper.ready());
      return helper;
    },
  });
  return { host, helpers };
}

describe("key table", () => {
  it("resolves names and aliases to set-1 scan codes", () => {
    expect(resolveKey("W")).toEqual({ name: "w", scan: 0x11, extended: false });
    expect(resolveKey("ArrowUp")).toEqual({
      name: "up",
      scan: 0x48,
      extended: true,
    });
    expect(resolveKey("~")).toMatchObject({ name: "grave", scan: 0x29 });
    expect(resolveKey("F11")).toMatchObject({ scan: 0x57 });
    expect(resolveKey("F12")).toMatchObject({ scan: 0x58 });
    expect(resolveKey("numpad7")).toMatchObject({ name: "num7", scan: 0x47 });
    expect(resolveKey("numenter")).toMatchObject({
      scan: 0x1c,
      extended: true,
    });
    expect(resolveKey("hyper")).toBeUndefined();
  });
});

describe("WinHost JSON-line protocol", () => {
  it("bootstraps the helper and maps responses by id", async () => {
    const { host, helpers } = setup();
    const info = await host.window();
    expect(info).toEqual(windowResult);
    const helper = helpers[0]!;
    expect(helper.args).toContain("-EncodedCommand");
    expect(Buffer.from(helper.rawLines[0]!, "base64").toString("utf8")).toBe(
      WINHOST_CSHARP,
    );
    expect(helper.requests).toEqual([{ id: 1, op: "window" }]);
    await host.close();
  });

  it("resolves out-of-order responses to their own requests", async () => {
    const { host } = setup((request, helper) => {
      if (request.op === "focus")
        setImmediate(() =>
          helper.reply(request.id, {
            focused: true,
            changed: true,
            hwnd: 1234,
            title: "FiveM",
          }),
        );
      else helper.reply(request.id, windowResult);
    });
    const [focus, info] = await Promise.all([host.focus(), host.window()]);
    expect(focus.focused).toBe(true);
    expect(info.found).toBe(true);
    await host.close();
  });

  it("sends resolved scan codes and ASCII-only lines", async () => {
    const { host, helpers } = setup((request, helper) =>
      helper.reply(
        request.id,
        request.op === "text"
          ? { hwnd: 1, units: 3 }
          : { hwnd: 1, heldKeys: 0 },
      ),
    );
    await expect(host.key({ key: "Right", holdMs: 10 })).resolves.toMatchObject(
      { key: "right" },
    );
    await host.text({ text: "hé✓" });
    const helper = helpers[0]!;
    expect(helper.requests[0]).toEqual({
      id: 1,
      op: "key",
      scan: 0x4d,
      extended: true,
      action: "press",
      holdMs: 10,
    });
    expect(helper.rawLines[2]).toMatch(/^[\x20-\x7e]+$/);
    expect(helper.requests[1]).toMatchObject({ text: "hé✓" });
    await host.close();
  });

  it("validates requests before spawning the helper", async () => {
    const { host, helpers } = setup();
    await expect(host.key({ key: "hyper" })).rejects.toThrow(/Unknown key/);
    await expect(host.mouse({ action: "move" })).rejects.toThrow(/dx\/dy/);
    await expect(host.mouse({ action: "click", x: 5 })).rejects.toThrow(
      /x and y/,
    );
    await expect(host.mouse({ action: "scroll" })).rejects.toThrow(/amount/);
    await expect(host.text({ text: "line\nbreak" })).rejects.toThrow(/Control/);
    await expect(
      host.screenshot({ crop: { x: 0, y: 0, w: 0, h: 5 } }),
    ).rejects.toThrow();
    await expect(host.window({ target: { process: "(" } })).rejects.toThrow(
      /regular expression/,
    );
    expect(helpers).toHaveLength(0);
  });

  it("surfaces helper errors", async () => {
    const { host } = setup((request, helper) =>
      helper.stdout.write(
        `${JSON.stringify({ id: request.id, ok: false, error: "FiveM game window not found" })}\n`,
      ),
    );
    await expect(host.focus()).rejects.toThrow(
      "focus: FiveM game window not found",
    );
    await host.close();
  });

  it("rejects malformed results", async () => {
    const { host } = setup((request, helper) =>
      helper.reply(request.id, { found: "yes" }),
    );
    await expect(host.window()).rejects.toThrow();
    await host.close();
  });

  it("times out a wedged helper and replaces it", async () => {
    let calls = 0;
    const { host, helpers } = setup(
      (request, helper) => {
        if (++calls > 1) helper.reply(request.id, windowResult);
      },
      { requestTimeoutMs: 30 },
    );
    await expect(host.window()).rejects.toThrow(/timed out after 30ms/);
    expect(helpers[0]!.killed).toBe(true);
    await expect(host.window()).resolves.toMatchObject({ found: true });
    expect(helpers).toHaveLength(2);
    await host.close();
  });

  it("fails pending requests when the helper crashes and releases held keys from a new one", async () => {
    const { host, helpers } = setup((request, helper) => {
      if (request.op === "key")
        helper.reply(request.id, { hwnd: 1, heldKeys: 1 });
      else if (request.op === "release")
        helper.reply(request.id, { keys: 1, buttons: 0 });
    });
    await host.key({ key: "w", action: "down" });
    expect(host.held().keys).toEqual(["w"]);
    const first = helpers[0]!;
    const pending = host.window();
    await first.nextRequest("window");
    first.stderr.write("Add-Type : boom\n");
    first.kill();
    await expect(pending).rejects.toThrow(/exited.*Add-Type : boom/);
    const second = helpers[1]!;
    expect(await second.nextRequest("release")).toMatchObject({
      op: "release",
      keys: [{ scan: 0x11, extended: false }],
      buttons: [],
    });
    expect(host.held().keys).toEqual([]);
    await host.close();
  });

  it("releases held input on close and refuses later calls", async () => {
    const { host, helpers } = setup((request, helper) => {
      if (request.op === "mouse")
        helper.reply(request.id, { hwnd: 1, position: null });
      else helper.reply(request.id, { keys: 0, buttons: 1 });
    });
    await host.mouse({ action: "down", button: "right" });
    await host.close();
    const helper = helpers[0]!;
    expect(helper.requests.at(-1)).toMatchObject({
      op: "release",
      buttons: ["right"],
    });
    expect(helper.killed).toBe(true);
    await expect(host.window()).rejects.toThrow(/closed/);
  });

  it("fails startup when the helper never becomes ready", async () => {
    const host = new WinHost({
      platform: "win32",
      startupTimeoutMs: 20,
      spawn: (_command, args) => new FakeHelper(args, () => undefined),
    });
    await expect(host.window()).rejects.toThrow(/did not start within 20ms/);
  });

  it("refuses to run off Windows", async () => {
    const host = new WinHost({
      platform: "linux",
      spawn: () => {
        throw new Error("must not spawn");
      },
    });
    await expect(host.window()).rejects.toThrow(/require .*Windows/);
  });
});
