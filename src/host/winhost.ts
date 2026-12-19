/*!
 * The devcon wire format handling in dolu_fivem_mcp (src/server/devcon.ts) and
 * the scan-code table in src/server/winhost.ts are adapted from fivem-mcp
 * (https://github.com/ziyacivan/fivem-mcp).
 *
 * MIT License
 *
 * Copyright (c) 2026 fivem-mcp contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
// Windows input and window capture for the local game client, served by one
// persistent powershell.exe child (see winhost-helper.ts). No native addons:
// FXServer's Node runtime may not load them.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { z } from "zod";
import { WINHOST_BOOTSTRAP, WINHOST_CSHARP } from "./winhost-helper";

export interface KeySpec {
  /** Canonical key name. */
  name: string;
  /** Set 1 make code; GTA reads raw input / DirectInput, which key off scan codes. */
  scan: number;
  /** E0-prefixed key (KEYEVENTF_EXTENDEDKEY). */
  extended: boolean;
}

const KEYS: Readonly<Record<string, readonly [number, boolean?]>> = {
  escape: [0x01],
  enter: [0x1c],
  tab: [0x0f],
  space: [0x39],
  backspace: [0x0e],
  capslock: [0x3a],
  numlock: [0x45, true],
  scrolllock: [0x46],
  lshift: [0x2a],
  rshift: [0x36],
  lctrl: [0x1d],
  rctrl: [0x1d, true],
  lalt: [0x38],
  ralt: [0x38, true],
  up: [0x48, true],
  down: [0x50, true],
  left: [0x4b, true],
  right: [0x4d, true],
  insert: [0x52, true],
  delete: [0x53, true],
  home: [0x47, true],
  end: [0x4f, true],
  pageup: [0x49, true],
  pagedown: [0x51, true],
  f1: [0x3b],
  f2: [0x3c],
  f3: [0x3d],
  f4: [0x3e],
  f5: [0x3f],
  f6: [0x40],
  f7: [0x41],
  f8: [0x42],
  f9: [0x43],
  f10: [0x44],
  f11: [0x57],
  f12: [0x58],
  num0: [0x52],
  num1: [0x4f],
  num2: [0x50],
  num3: [0x51],
  num4: [0x4b],
  num5: [0x4c],
  num6: [0x4d],
  num7: [0x47],
  num8: [0x48],
  num9: [0x49],
  numdecimal: [0x53],
  numadd: [0x4e],
  numsubtract: [0x4a],
  nummultiply: [0x37],
  numdivide: [0x35, true],
  numenter: [0x1c, true],
  minus: [0x0c],
  equals: [0x0d],
  lbracket: [0x1a],
  rbracket: [0x1b],
  semicolon: [0x27],
  quote: [0x28],
  grave: [0x29],
  backslash: [0x2b],
  comma: [0x33],
  period: [0x34],
  slash: [0x35],
  "1": [0x02],
  "2": [0x03],
  "3": [0x04],
  "4": [0x05],
  "5": [0x06],
  "6": [0x07],
  "7": [0x08],
  "8": [0x09],
  "9": [0x0a],
  "0": [0x0b],
  a: [0x1e],
  b: [0x30],
  c: [0x2e],
  d: [0x20],
  e: [0x12],
  f: [0x21],
  g: [0x22],
  h: [0x23],
  i: [0x17],
  j: [0x24],
  k: [0x25],
  l: [0x26],
  m: [0x32],
  n: [0x31],
  o: [0x18],
  p: [0x19],
  q: [0x10],
  r: [0x13],
  s: [0x1f],
  t: [0x14],
  u: [0x16],
  v: [0x2f],
  w: [0x11],
  x: [0x2d],
  y: [0x15],
  z: [0x2c],
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  esc: "escape",
  return: "enter",
  spacebar: "space",
  caps: "capslock",
  shift: "lshift",
  ctrl: "lctrl",
  control: "lctrl",
  lcontrol: "lctrl",
  rcontrol: "rctrl",
  alt: "lalt",
  altgr: "ralt",
  arrowup: "up",
  arrowdown: "down",
  arrowleft: "left",
  arrowright: "right",
  ins: "insert",
  del: "delete",
  pgup: "pageup",
  pgdn: "pagedown",
  "num.": "numdecimal",
  "num+": "numadd",
  "num-": "numsubtract",
  "num*": "nummultiply",
  "num/": "numdivide",
  "-": "minus",
  "=": "equals",
  "[": "lbracket",
  "]": "rbracket",
  ";": "semicolon",
  "'": "quote",
  "`": "grave",
  "~": "grave",
  tilde: "grave",
  backquote: "grave",
  "\\": "backslash",
  ",": "comma",
  ".": "period",
  "/": "slash",
  ...Object.fromEntries(
    Array.from({ length: 10 }, (_, digit) => [`numpad${digit}`, `num${digit}`]),
  ),
};

/** Every accepted key name, canonical names first. */
export const KEY_NAMES: readonly string[] = [
  ...Object.keys(KEYS),
  ...Object.keys(KEY_ALIASES),
];

/** Case-insensitive key lookup; undefined for unknown names. */
export function resolveKey(name: string): KeySpec | undefined {
  const lower = name.trim().toLowerCase();
  const canonical = KEY_ALIASES[lower] ?? lower;
  const entry = KEYS[canonical];
  return entry && { name: canonical, scan: entry[0], extended: !!entry[1] };
}

const keyName = z
  .string()
  .min(1)
  .max(32)
  .refine((name) => resolveKey(name) !== undefined, {
    message: `Unknown key; use one of: ${Object.keys(KEYS).join(", ")} (aliases: ${Object.keys(KEY_ALIASES).join(" ")})`,
  });
const regexSource = z
  .string()
  .min(1)
  .max(200)
  .refine((source) => {
    try {
      new RegExp(source);
      return true;
    } catch {
      return false;
    }
  }, "Invalid regular expression");

export const windowTargetSchema = z
  .object({
    process: regexSource
      .optional()
      .describe("Case-insensitive regex on the process name (no .exe)"),
    title: regexSource
      .optional()
      .describe("Case-insensitive regex on the window title"),
  })
  .refine(
    (target) => target.process !== undefined || target.title !== undefined,
    {
      message: "Provide process and/or title",
    },
  );

export const windowInputSchema = z.object({
  target: windowTargetSchema
    .optional()
    .describe("Inspect another window instead of the FiveM game window"),
});

export const keyInputSchema = z.object({
  key: keyName.describe(
    "Key name: a-z, 0-9, f1-f12, escape, enter, tab, space, backspace, up/down/left/right, lshift/rshift, lctrl/rctrl, lalt/ralt, home, end, pageup, pagedown, insert, delete, capslock, num0-num9, numadd, numsubtract, nummultiply, numdivide, numdecimal, numenter, grave (~), minus, equals, brackets, punctuation",
  ),
  action: z
    .enum(["press", "down", "up"])
    .default("press")
    .describe("press = down, hold holdMs, up; down/up hold a key across calls"),
  holdMs: z.number().int().min(0).max(10_000).default(50),
});

export const textInputSchema = z.object({
  text: z
    .string()
    .min(1)
    .max(2000)
    .refine(
      (text) =>
        !Array.from(text).some((char) => char < " " || char === "\u007f"),
      "Control characters are not typed; send Enter/Tab with the key tool",
    ),
});

export const mouseInputSchema = z
  .object({
    action: z.enum(["move", "click", "down", "up", "scroll"]),
    dx: z.number().int().min(-10_000).max(10_000).optional(),
    dy: z.number().int().min(-10_000).max(10_000).optional(),
    x: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Absolute x within the game client area (pixels)"),
    y: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Absolute y within the game client area (pixels)"),
    button: z.enum(["left", "right", "middle"]).default("left"),
    amount: z
      .number()
      .int()
      .min(-50)
      .max(50)
      .optional()
      .describe("Wheel notches for scroll; positive scrolls up"),
  })
  .superRefine((input, context) => {
    const absolute = input.x !== undefined || input.y !== undefined;
    const relative = input.dx !== undefined || input.dy !== undefined;
    if (absolute && (input.x === undefined || input.y === undefined))
      context.addIssue({ code: "custom", message: "x and y go together" });
    if (relative && input.action !== "move")
      context.addIssue({
        code: "custom",
        message: "dx/dy only apply to move",
      });
    if (input.action === "move" && absolute === relative)
      context.addIssue({
        code: "custom",
        message: "move needs either dx/dy (relative) or x/y (absolute)",
      });
    if (input.action === "scroll" && !input.amount)
      context.addIssue({
        code: "custom",
        message: "scroll needs a non-zero amount",
      });
  });

export const screenshotInputSchema = z.object({
  maxSide: z.number().int().min(64).max(3840).default(1280),
  format: z.enum(["jpeg", "png"]).default("jpeg"),
  quality: z.number().int().min(1).max(100).default(80),
  crop: z
    .object({
      x: z.number().int().min(0),
      y: z.number().int().min(0),
      w: z.number().int().min(1),
      h: z.number().int().min(1),
    })
    .optional()
    .describe("Client-area region in source pixels, applied before scaling"),
  focus: z
    .boolean()
    .default(false)
    .describe(
      "Restore and foreground the window first (needed when it is minimized or occluded)",
    ),
  target: windowTargetSchema
    .optional()
    .describe("Capture another window instead of the FiveM game window"),
});

export type KeyInput = z.input<typeof keyInputSchema>;
export type TextInput = z.input<typeof textInputSchema>;
export type MouseInput = z.input<typeof mouseInputSchema>;
export type ScreenshotInput = z.input<typeof screenshotInputSchema>;
export type WindowInput = z.input<typeof windowInputSchema>;

const rect = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
const windowInfoSchema = z.union([
  z.object({ found: z.literal(false) }),
  z.object({
    found: z.literal(true),
    hwnd: z.number(),
    pid: z.number(),
    processName: z.string(),
    title: z.string(),
    className: z.string(),
    rect,
    client: rect,
    foreground: z.boolean(),
    minimized: z.boolean(),
    visible: z.boolean(),
  }),
]);
const focusResultSchema = z.object({
  focused: z.boolean(),
  changed: z.boolean(),
  hwnd: z.number(),
  title: z.string(),
});
const restoreFocusResultSchema = z.object({
  restored: z.boolean(),
  hwnd: z.number().optional(),
  title: z.string().optional(),
  reason: z.string().optional(),
});
const keyResultSchema = z.object({ hwnd: z.number(), heldKeys: z.number() });
const textResultSchema = z.object({ hwnd: z.number(), units: z.number() });
const mouseResultSchema = z.object({
  hwnd: z.number(),
  position: z
    .object({
      x: z.number(),
      y: z.number(),
      screenX: z.number(),
      screenY: z.number(),
    })
    .nullable(),
});
const screenshotResultSchema = z.object({
  data: z.string(),
  mimeType: z.enum(["image/jpeg", "image/png"]),
  width: z.number(),
  height: z.number(),
  sourceWidth: z.number(),
  sourceHeight: z.number(),
  method: z.enum(["printwindow", "screen"]),
  brightness: z.number(),
  hwnd: z.number(),
  title: z.string(),
  foreground: z.boolean(),
});
const releaseResultSchema = z.object({
  keys: z.number(),
  buttons: z.number(),
});
export type WindowInfo = z.infer<typeof windowInfoSchema>;
export type FocusResult = z.infer<typeof focusResultSchema>;
export type RestoreFocusResult = z.infer<typeof restoreFocusResultSchema>;
export type KeyResult = z.infer<typeof keyResultSchema>;
export type TextResult = z.infer<typeof textResultSchema>;
export type MouseResult = z.infer<typeof mouseResultSchema>;
export type ScreenshotResult = z.infer<typeof screenshotResultSchema>;

const helperMessageSchema = z.union([
  z.object({ ready: z.literal(true), pid: z.number(), dpi: z.string() }),
  z.object({ id: z.number(), ok: z.literal(true), result: z.unknown() }),
  z.object({
    id: z.number().nullable(),
    ok: z.literal(false),
    error: z.string(),
  }),
]);

/** The subset of a ChildProcess the host needs; injectable for tests. */
export interface HelperProcess {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  kill(): boolean;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}
export type SpawnHelper = (command: string, args: string[]) => HelperProcess;

export interface WinHostOptions {
  spawn?: SpawnHelper;
  platform?: NodeJS.Platform;
  /** Helper compile + startup budget (default 30s). */
  startupTimeoutMs?: number;
  /** Base per-request budget; key/text add their own duration (default 5s). */
  requestTimeoutMs?: number;
  screenshotTimeoutMs?: number;
  log?: (line: string) => void;
}

interface Pending {
  op: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}
interface Helper {
  process: HelperProcess;
  ready: Promise<void>;
  pending: Map<number, Pending>;
  stderr: string;
  exited: boolean;
}

function defaultSpawn(command: string, args: string[]): HelperProcess {
  return spawn(command, args, { stdio: "pipe", windowsHide: true });
}

function powershellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir;
  return root
    ? join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
}

/** JSON with every non-ASCII code unit \u-escaped, so the child's code page never matters. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export class WinHost {
  private helper: Helper | null = null;
  private nextId = 0;
  private closed = false;
  /** Keys/buttons held via down actions, released on close or helper crash. */
  private readonly heldKeys = new Map<string, KeySpec>();
  private readonly heldButtons = new Set<string>();
  private readonly spawnHelper: SpawnHelper;
  private readonly platform: NodeJS.Platform;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly screenshotTimeoutMs: number;
  private readonly log: (line: string) => void;

  constructor(options: WinHostOptions = {}) {
    this.spawnHelper = options.spawn ?? defaultSpawn;
    this.platform = options.platform ?? process.platform;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5000;
    this.screenshotTimeoutMs = options.screenshotTimeoutMs ?? 20_000;
    this.log = options.log ?? (() => undefined);
  }

  async window(input: WindowInput = {}): Promise<WindowInfo> {
    const { target } = windowInputSchema.parse(input);
    return windowInfoSchema.parse(await this.request("window", { target }));
  }

  /** Brings the game window to the foreground (restoring it when minimized). */
  async focus(): Promise<FocusResult> {
    return focusResultSchema.parse(await this.request("focus", {}));
  }

  /** Returns focus to the window that was foreground before the last focus change. */
  async restoreFocus(): Promise<RestoreFocusResult> {
    return restoreFocusResultSchema.parse(
      await this.request("restoreFocus", {}),
    );
  }

  async key(input: KeyInput): Promise<KeyResult & { key: string }> {
    const { key, action, holdMs } = keyInputSchema.parse(input);
    const spec = resolveKey(key) as KeySpec;
    const result = keyResultSchema.parse(
      await this.request(
        "key",
        { scan: spec.scan, extended: spec.extended, action, holdMs },
        this.requestTimeoutMs + (action === "press" ? holdMs : 0),
      ),
    );
    if (action === "down") this.heldKeys.set(spec.name, spec);
    else this.heldKeys.delete(spec.name);
    return { ...result, key: spec.name };
  }

  async text(input: TextInput): Promise<TextResult> {
    const { text } = textInputSchema.parse(input);
    return textResultSchema.parse(
      await this.request(
        "text",
        { text },
        this.requestTimeoutMs + text.length * 5,
      ),
    );
  }

  async mouse(input: MouseInput): Promise<MouseResult> {
    const request = mouseInputSchema.parse(input);
    const result = mouseResultSchema.parse(
      await this.request("mouse", request),
    );
    if (request.action === "down") this.heldButtons.add(request.button);
    else if (request.action === "up" || request.action === "click")
      this.heldButtons.delete(request.button);
    return result;
  }

  /** Window capture fallback for when the in-engine capture is unavailable. */
  async screenshot(input: ScreenshotInput = {}): Promise<ScreenshotResult> {
    const request = screenshotInputSchema.parse(input);
    return screenshotResultSchema.parse(
      await this.request("screenshot", request, this.screenshotTimeoutMs),
    );
  }

  /** Names of keys and mouse buttons currently held down by this host. */
  held(): { keys: string[]; buttons: string[] } {
    return { keys: [...this.heldKeys.keys()], buttons: [...this.heldButtons] };
  }

  /** Releases everything held, then stops the helper. Further calls reject. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const helper = this.helper;
    if (!helper || helper.exited) return;
    if (this.heldKeys.size + this.heldButtons.size > 0)
      await this.sendRelease(helper).catch((error: unknown) =>
        this.log(`Releasing held input failed: ${String(error)}`),
      );
    helper.process.stdin.end();
    helper.process.kill();
  }

  private request(
    op: string,
    payload: Record<string, unknown>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<unknown> {
    if (this.platform !== "win32")
      return Promise.reject(
        new Error("Windows host tools require the server to run on Windows"),
      );
    if (this.closed)
      return Promise.reject(new Error("Windows host has been closed"));
    return this.send(this.ensureHelper(), op, payload, timeoutMs);
  }

  private async send(
    helper: Helper,
    op: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    await helper.ready;
    if (helper.exited)
      throw new Error(`Windows helper exited before "${op}" could run`);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        helper.pending.delete(id);
        reject(
          new Error(`Windows helper "${op}" timed out after ${timeoutMs}ms`),
        );
        // A wedged helper blocks every later request: replace it.
        helper.process.kill();
      }, timeoutMs);
      helper.pending.set(id, { op, resolve, reject, timer });
      helper.process.stdin.write(`${asciiJson({ ...payload, id, op })}\n`);
    });
  }

  private sendRelease(helper: Helper): Promise<unknown> {
    const keys = [...this.heldKeys.values()].map(({ scan, extended }) => ({
      scan,
      extended,
    }));
    const buttons = [...this.heldButtons];
    this.heldKeys.clear();
    this.heldButtons.clear();
    return this.send(helper, "release", { keys, buttons }, 3000).then(
      (result) => releaseResultSchema.parse(result),
    );
  }

  private ensureHelper(): Helper {
    if (this.helper && !this.helper.exited) return this.helper;
    const child = this.spawnHelper(powershellPath(), [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      Buffer.from(WINHOST_BOOTSTRAP, "utf16le").toString("base64"),
    ]);
    let markReady: () => void = () => undefined;
    let failStartup: (error: Error) => void = () => undefined;
    const helper: Helper = {
      process: child,
      ready: new Promise<void>((resolve, reject) => {
        markReady = resolve;
        failStartup = reject;
      }),
      pending: new Map(),
      stderr: "",
      exited: false,
    };
    // Late rejections are observed through send(); avoid unhandled noise.
    helper.ready.catch(() => undefined);
    this.helper = helper;
    const startup = setTimeout(() => {
      failStartup(
        new Error(
          `Windows helper did not start within ${this.startupTimeoutMs}ms`,
        ),
      );
      child.kill();
    }, this.startupTimeoutMs);
    const exited = (reason: string) => {
      if (helper.exited) return;
      helper.exited = true;
      clearTimeout(startup);
      const detail = helper.stderr.trim().slice(-800);
      const error = new Error(
        `Windows helper ${reason}${detail ? `: ${detail}` : ""}`,
      );
      failStartup(error);
      for (const pending of helper.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      helper.pending.clear();
      if (this.helper === helper) this.helper = null;
      this.log(error.message);
      // Keys held by a dead helper stay down in Windows: release them from a fresh one.
      if (!this.closed && this.heldKeys.size + this.heldButtons.size > 0)
        this.sendRelease(this.ensureHelper()).catch((releaseError: unknown) =>
          this.log(`Releasing held input failed: ${String(releaseError)}`),
        );
    };
    child.once("exit", (code, signal) =>
      exited(`exited (code ${code ?? signal})`),
    );
    child.once("error", (error) => exited(`failed: ${error.message}`));
    child.stdin.on("error", () => undefined);
    child.stderr.on("data", (chunk: Buffer | string) => {
      helper.stderr = (helper.stderr + chunk.toString())
        // PowerShell serializes progress records to stderr as CLIXML.
        .replace(/#< CLIXML\r?\n?|<Objs[\s\S]*?<\/Objs>/g, "")
        .slice(-4000);
    });
    let buffered = "";
    child.stdout.on("data", (chunk: Buffer | string) => {
      buffered += chunk.toString();
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line)
          this.handleLine(helper, line, () => {
            clearTimeout(startup);
            markReady();
          });
      }
    });
    child.stdin.write(
      `${Buffer.from(WINHOST_CSHARP, "utf8").toString("base64")}\n`,
    );
    return helper;
  }

  private handleLine(helper: Helper, line: string, ready: () => void): void {
    let message: z.infer<typeof helperMessageSchema>;
    try {
      message = helperMessageSchema.parse(JSON.parse(line));
    } catch {
      this.log(`Windows helper: ${line.slice(0, 500)}`);
      return;
    }
    if ("ready" in message) {
      ready();
      return;
    }
    if (message.id === null) {
      this.log(`Windows helper: ${"error" in message ? message.error : line}`);
      return;
    }
    const pending = helper.pending.get(message.id);
    if (!pending) return;
    helper.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message.result);
    else pending.reject(new Error(`${pending.op}: ${message.error}`));
  }
}
