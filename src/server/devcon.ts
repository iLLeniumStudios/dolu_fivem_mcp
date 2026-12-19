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
// Client of the FiveM (Legacy) devcon console socket, the TCP endpoint behind
// the F8 console (citizenfx/fivem code/components/devcon/src/DevConServer.cpp).
//
// Frames: magic (4 ASCII) + protocol u16 BE (211) + total length u32 BE.
// The game process inspects only the first four bytes of every TCP read, so a
// PPCR hello and a CMND frame must never share a read: commands are serialized
// and the liveness probe never overlaps a command.
import net from "node:net";

export const DEVCON_PROTOCOL = 211;
export const DEVCON_CLIENT_PORTS: readonly number[] = [29200, 29300];
const HEADER_SIZE = 10;
const MAX_FRAME_SIZE = 1_048_576;
const MAX_PARTIAL_LINE = 65_536;
export const MAX_DEVCON_COMMAND_LENGTH = 4000;

export interface ConsoleLine {
  channel: string;
  message: string;
}

export type DevconFrame =
  | { type: "ainf"; commandLine: string; gameName: string; appName: string }
  | { type: "chan"; channels: { id: number; name: string }[] }
  | { type: "cvar"; command: string }
  | { type: "prnt"; channelId: number; message: string }
  | { type: "unknown"; magic: string };

export class DevconProtocolError extends Error {}

export function encodeHello(): Buffer {
  return Buffer.from("PPCR", "ascii");
}

/** The game drops the last byte of a CMND payload, which must therefore be "\n". */
export function encodeCommand(command: string): Buffer {
  const text = Buffer.from(command, "utf8");
  const frame = Buffer.alloc(HEADER_SIZE + 2 + text.length + 1);
  frame.write("CMND", 0, "ascii");
  frame.writeUInt16BE(DEVCON_PROTOCOL, 4);
  frame.writeUInt32BE(frame.length, 6);
  text.copy(frame, HEADER_SIZE + 2);
  frame[frame.length - 1] = 0x0a;
  return frame;
}

function cstring(frame: Buffer, start: number, size: number): string {
  const stop = Math.min(start + size, frame.length);
  const nul = frame.indexOf(0, start);
  return frame.toString("utf8", start, nul === -1 || nul > stop ? stop : nul);
}

export function decodeFrame(frame: Buffer): DevconFrame {
  const magic = frame.toString("ascii", 0, 4);
  const length = frame.length;
  switch (magic) {
    case "AINF":
      // 12 hash, 16 zero, 20 u32, 24 game[32], 56 app[32], 88 u8, 89 u32,
      // 93 command line length u32 BE, 97 NUL-terminated command line.
      if (length < 97)
        throw new DevconProtocolError(`AINF frame too short: ${length}`);
      return {
        type: "ainf",
        gameName: cstring(frame, 24, 32),
        appName: cstring(frame, 56, 32),
        commandLine: cstring(frame, 97, length - 97),
      };
    case "CHAN": {
      if (length < 14)
        throw new DevconProtocolError(`CHAN frame too short: ${length}`);
      const count = frame.readUInt32BE(10);
      if (14 + count * 58 > length)
        throw new DevconProtocolError("CHAN frame truncated");
      const channels: { id: number; name: string }[] = [];
      for (let index = 0; index < count; index++) {
        const base = 14 + index * 58;
        channels.push({
          id: frame.readUInt32LE(base),
          name: cstring(frame, base + 24, 30),
        });
      }
      return { type: "chan", channels };
    }
    case "CVAR":
      if (length < 76)
        throw new DevconProtocolError(`CVAR frame too short: ${length}`);
      return { type: "cvar", command: cstring(frame, 12, 64) };
    case "PRNT":
      if (length < 41)
        throw new DevconProtocolError(`PRNT frame too short: ${length}`);
      return {
        type: "prnt",
        channelId: frame.readUInt32LE(12),
        message: cstring(frame, 40, length - 40),
      };
    default:
      return { type: "unknown", magic };
  }
}

/** Incremental decoder: chunks are queued and joined at most once per frame. */
export class DevconFrameDecoder {
  private chunks: Buffer[] = [];
  private total = 0;

  push(chunk: Buffer): DevconFrame[] {
    const frames: DevconFrame[] = [];
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.total += chunk.length;
    }
    while (this.total >= HEADER_SIZE) {
      let head = this.head(HEADER_SIZE);
      const length = head.readUInt32BE(6);
      if (length < HEADER_SIZE || length > MAX_FRAME_SIZE)
        throw new DevconProtocolError(`bad devcon frame length ${length}`);
      if (this.total < length) break;
      head = this.head(length);
      const frame = head.subarray(0, length);
      const rest = head.subarray(length);
      this.total -= length;
      if (rest.length === 0) this.chunks.shift();
      else this.chunks[0] = rest;
      frames.push(decodeFrame(frame));
    }
    return frames;
  }

  private head(bytes: number): Buffer {
    const first = this.chunks[0];
    if (first && first.length >= bytes) return first;
    const joined = Buffer.concat(this.chunks, this.total);
    this.chunks = [joined];
    return joined;
  }
}

export function validateDevconCommand(command: string): string {
  if (!command.trim()) throw new Error("Console command must not be empty");
  if (/[\r\n\0]/.test(command))
    throw new Error("Console command must not contain CR, LF or NUL");
  if (Buffer.byteLength(command, "utf8") > MAX_DEVCON_COMMAND_LENGTH)
    throw new Error(
      `Console command exceeds ${MAX_DEVCON_COMMAND_LENGTH} bytes`,
    );
  return command;
}

export interface DevconOptions {
  host?: string;
  /** Dialed concurrently; the first one that answers the handshake wins. */
  ports?: readonly number[];
  connectTimeoutMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** Send a hello probe after this much inbound silence. */
  probeQuietMs?: number;
  /** Drop the socket when a probe gets no AINF within this time. */
  probeGraceMs?: number;
  /** Emit an unterminated print after this much silence on its channel. */
  lineFlushMs?: number;
}

export interface DevconStatus {
  connected: boolean;
  host: string;
  ports: number[];
  port: number | null;
  since: string | null;
  lastError: string | null;
  info: { gameName: string; appName: string; commandLine: string } | null;
  channels: number;
  commands: number;
}

export interface DevconCommandOptions {
  /** Resolve once no console line arrived for this long (default 250ms). */
  quietMs?: number;
  /** Hard cap on the collection window (default 5000ms). */
  timeoutMs?: number;
}

export interface DevconCommandResult {
  lines: ConsoleLine[];
  /** The console was still printing when timeoutMs elapsed. */
  timedOut: boolean;
}

interface Session {
  socket: net.Socket;
  port: number;
  decoder: DevconFrameDecoder;
  since: Date;
  lastRx: number;
  probeAt: number | null;
  /** Resolves when an outstanding probe is answered or the session dies. */
  probeSettled: Promise<void>;
  settleProbe: () => void;
  /** Frames decoded after the handshake but before adoption. */
  backlog: DevconFrame[];
  dialListener: (chunk: Buffer) => void;
}

export class DevconClient {
  private readonly host: string;
  private readonly ports: number[];
  private readonly options: Required<Omit<DevconOptions, "host" | "ports">>;
  private session: Session | null = null;
  private started = false;
  private closed = false;
  private connecting: Promise<boolean> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private probeTimer: NodeJS.Timeout | null = null;
  private backoff: number;
  private lastError: string | null = null;
  private info: DevconStatus["info"] = null;
  // Channel ids are HashString(name), stable across game restarts. The game
  // announces commands as a diff against a process-wide static, so a
  // reconnecting client receives only new ones: keep both across sessions.
  private readonly channels = new Map<number, string>();
  private readonly commandNames = new Set<string>();
  private readonly listeners = new Set<(line: ConsoleLine) => void>();
  private readonly connectedWaiters = new Set<(connected: boolean) => void>();
  private readonly partial = new Map<
    string,
    { text: string; timer: NodeJS.Timeout }
  >();
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;

  constructor(options: DevconOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.ports = [...(options.ports ?? DEVCON_CLIENT_PORTS)];
    if (this.ports.length === 0)
      throw new Error("At least one devcon port is required");
    this.options = {
      connectTimeoutMs: options.connectTimeoutMs ?? 3000,
      minBackoffMs: options.minBackoffMs ?? 1000,
      maxBackoffMs: options.maxBackoffMs ?? 15_000,
      probeQuietMs: options.probeQuietMs ?? 15_000,
      probeGraceMs: options.probeGraceMs ?? 3000,
      lineFlushMs: options.lineFlushMs ?? 100,
    };
    this.backoff = this.options.minBackoffMs;
  }

  /**
   * Starts the reconnect loop (idempotent). Resolves with whether a session is
   * established once the current attempt finished; never rejects.
   */
  connect(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    this.started = true;
    if (this.session) return Promise.resolve(true);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    return this.attempt();
  }

  /** Resolves true as soon as a session exists, false after timeoutMs. */
  whenConnected(timeoutMs: number): Promise<boolean> {
    if (this.session) return Promise.resolve(true);
    if (this.closed) return Promise.resolve(false);
    void this.connect();
    return new Promise((resolve) => {
      const done = (connected: boolean) => {
        clearTimeout(timer);
        this.connectedWaiters.delete(done);
        resolve(connected);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      this.connectedWaiters.add(done);
    });
  }

  status(): DevconStatus {
    return {
      connected: this.session !== null,
      host: this.host,
      ports: [...this.ports],
      port: this.session?.port ?? null,
      since: this.session?.since.toISOString() ?? null,
      lastError: this.lastError,
      info: this.info,
      channels: this.channels.size,
      commands: this.commandNames.size,
    };
  }

  /** Console commands announced by the game since this client first connected. */
  commands(): string[] {
    return [...this.commandNames].sort();
  }

  /** Subscribe to every client console line; returns the unsubscribe function. */
  onLine(listener: (line: ConsoleLine) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Runs a console command exactly as if typed into F8 and collects every line
   * printed until the console stays quiet. Commands are serialized; prints
   * from unrelated scripts during the window are included.
   */
  command(
    command: string,
    options: DevconCommandOptions = {},
  ): Promise<DevconCommandResult> {
    try {
      validateDevconCommand(command);
    } catch (error) {
      return Promise.reject(error);
    }
    const quietMs = Math.max(50, options.quietMs ?? 250);
    const timeoutMs = Math.max(quietMs, options.timeoutMs ?? 5000);
    const run = () => this.run(command, quietMs, timeoutMs);
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.reconnectTimer ?? undefined);
    this.reconnectTimer = null;
    this.flushPartials();
    this.session?.socket.destroy();
    for (const waiter of [...this.connectedWaiters]) waiter(false);
  }

  private async run(
    command: string,
    quietMs: number,
    timeoutMs: number,
  ): Promise<DevconCommandResult> {
    // A hello and a command sharing one TCP read would drop the command.
    if (this.session && this.session.probeAt !== null)
      await this.session.probeSettled;
    const session = this.session;
    if (!session)
      throw new Error(
        `Client devcon is not connected (${this.host}:${this.ports.join("/")})${this.lastError ? `: ${this.lastError}` : ""}`,
      );
    const active = session;
    this.busy = true;
    const lines: ConsoleLine[] = [];
    try {
      return await new Promise<DevconCommandResult>((resolve, reject) => {
        let quiet: NodeJS.Timeout;
        const finish = (timedOut: boolean) => {
          clearTimeout(quiet);
          clearTimeout(hard);
          this.flushPartials();
          unsubscribe();
          active.socket.off("close", onClose);
          resolve({ lines, timedOut });
        };
        const onClose = () => {
          clearTimeout(quiet);
          clearTimeout(hard);
          unsubscribe();
          reject(
            new Error(`Client devcon disconnected while running "${command}"`),
          );
        };
        const unsubscribe = this.onLine((line) => {
          lines.push(line);
          clearTimeout(quiet);
          quiet = setTimeout(() => finish(false), quietMs);
        });
        const hard = setTimeout(() => finish(true), timeoutMs);
        quiet = setTimeout(() => finish(false), quietMs);
        active.socket.once("close", onClose);
        active.socket.write(encodeCommand(command));
      });
    } finally {
      this.busy = false;
    }
  }

  private attempt(): Promise<boolean> {
    if (this.connecting) return this.connecting;
    const attempt = this.dialAll().then(
      (session) => {
        this.connecting = null;
        if (this.closed) {
          session.socket.destroy();
          return false;
        }
        this.adopt(session);
        return true;
      },
      (error: unknown) => {
        this.connecting = null;
        this.lastError = error instanceof Error ? error.message : String(error);
        this.scheduleReconnect();
        return false;
      },
    );
    this.connecting = attempt;
    return attempt;
  }

  private scheduleReconnect(): void {
    if (this.closed || !this.started || this.reconnectTimer) return;
    const delay = this.backoff;
    this.backoff = Math.min(this.options.maxBackoffMs, this.backoff * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.attempt();
    }, delay);
    this.reconnectTimer.unref();
  }

  private async dialAll(): Promise<Session> {
    const attempts = this.ports.map((port) => this.dial(port));
    let winner: Session;
    try {
      winner = await Promise.any(attempts);
    } catch (error) {
      const errors = error instanceof AggregateError ? error.errors : [error];
      throw new Error(
        errors
          .map((entry: unknown) =>
            entry instanceof Error ? entry.message : String(entry),
          )
          .join("; "),
      );
    }
    for (const attempt of attempts)
      attempt.then(
        (session) => {
          if (session !== winner) session.socket.destroy();
        },
        () => undefined,
      );
    return winner;
  }

  /** Connects and resolves after the AINF handshake; frames after it are replayed on adoption. */
  private dial(port: number): Promise<Session> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.host, port });
      socket.setNoDelay(true);
      const decoder = new DevconFrameDecoder();
      let handshaken = false;
      const backlog: DevconFrame[] = [];
      const fail = (error: Error) => {
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };
      const timer = setTimeout(
        () =>
          fail(
            new Error(
              `No devcon handshake on ${this.host}:${port} within ${this.options.connectTimeoutMs}ms`,
            ),
          ),
        this.options.connectTimeoutMs,
      );
      socket.once("connect", () => socket.write(encodeHello()));
      socket.on("error", (error) => {
        if (!handshaken)
          fail(new Error(`${this.host}:${port}: ${error.message}`));
      });
      socket.once("close", () => {
        if (!handshaken)
          fail(new Error(`${this.host}:${port} closed before handshake`));
      });
      const dialListener = (chunk: Buffer) => {
        let frames: DevconFrame[];
        try {
          frames = decoder.push(chunk);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
          return;
        }
        for (const frame of frames) {
          if (handshaken) backlog.push(frame);
          else if (frame.type === "ainf") {
            handshaken = true;
            clearTimeout(timer);
            backlog.push(frame);
            resolve({
              socket,
              port,
              decoder,
              since: new Date(),
              lastRx: Date.now(),
              probeAt: null,
              probeSettled: Promise.resolve(),
              settleProbe: () => undefined,
              backlog,
              dialListener,
            });
          }
        }
      };
      socket.on("data", dialListener);
    });
  }

  /** Takes over the dialed stream: replays the backlog, then handles frames live. */
  private adopt(session: Session): void {
    const socket = session.socket;
    socket.off("data", session.dialListener);
    socket.removeAllListeners("error");
    socket.on("error", (error) => {
      this.lastError = error.message;
    });
    socket.on("data", (chunk: Buffer) => {
      session.lastRx = Date.now();
      try {
        for (const frame of session.decoder.push(chunk))
          this.handleFrame(session, frame);
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        socket.destroy();
      }
    });
    socket.once("close", () => this.onSessionClosed(session));
    socket.setKeepAlive(true, 10_000);
    this.session = session;
    this.backoff = this.options.minBackoffMs;
    this.lastError = null;
    for (const frame of session.backlog.splice(0))
      this.handleFrame(session, frame);
    this.probeTimer = setInterval(
      () => this.probeTick(session),
      Math.max(250, Math.min(5000, this.options.probeGraceMs / 2)),
    );
    this.probeTimer.unref();
    for (const waiter of [...this.connectedWaiters]) waiter(true);
    if (socket.destroyed) this.onSessionClosed(session);
  }

  private probeTick(session: Session): void {
    const now = Date.now();
    if (session.probeAt !== null) {
      if (now - session.probeAt > this.options.probeGraceMs) {
        this.lastError = "Devcon liveness probe unanswered";
        session.socket.destroy();
      }
      return;
    }
    if (this.busy || now - session.lastRx < this.options.probeQuietMs) return;
    session.probeAt = now;
    session.probeSettled = new Promise((done) => {
      session.settleProbe = done;
    });
    session.socket.write(encodeHello());
  }

  private onSessionClosed(session: Session): void {
    if (this.session !== session) return;
    this.session = null;
    clearInterval(this.probeTimer ?? undefined);
    this.probeTimer = null;
    session.probeAt = null;
    session.settleProbe();
    this.flushPartials();
    this.lastError ??= "Devcon connection closed";
    this.scheduleReconnect();
  }

  private handleFrame(session: Session, frame: DevconFrame): void {
    switch (frame.type) {
      case "ainf":
        this.info = {
          gameName: frame.gameName,
          appName: frame.appName,
          commandLine: frame.commandLine,
        };
        if (session.probeAt !== null) {
          session.probeAt = null;
          session.settleProbe();
        }
        break;
      case "chan":
        for (const channel of frame.channels)
          this.channels.set(channel.id, channel.name);
        break;
      case "cvar":
        if (frame.command) this.commandNames.add(frame.command);
        break;
      case "prnt":
        this.print(
          this.channels.get(frame.channelId) ?? `#${frame.channelId}`,
          frame.message,
        );
        break;
      case "unknown":
        break;
    }
  }

  /** Print calls are fragments; emit complete lines per channel. */
  private print(channel: string, message: string): void {
    const pending = this.partial.get(channel);
    if (pending) clearTimeout(pending.timer);
    const parts = ((pending?.text ?? "") + message).split("\n");
    const rest = parts.pop() ?? "";
    for (const part of parts) this.emit(channel, part);
    if (!rest) {
      this.partial.delete(channel);
      return;
    }
    if (rest.length >= MAX_PARTIAL_LINE) {
      this.partial.delete(channel);
      this.emit(channel, rest);
      return;
    }
    const timer = setTimeout(() => {
      this.partial.delete(channel);
      this.emit(channel, rest);
    }, this.options.lineFlushMs);
    timer.unref();
    this.partial.set(channel, { text: rest, timer });
  }

  private flushPartials(): void {
    for (const [channel, pending] of this.partial) {
      clearTimeout(pending.timer);
      this.emit(channel, pending.text);
    }
    this.partial.clear();
  }

  private emit(channel: string, text: string): void {
    const message = text.replace(/\r$/, "");
    if (!message.trim()) return;
    const line = { channel, message };
    for (const listener of [...this.listeners]) {
      try {
        listener(line);
      } catch {
        // A faulty subscriber must not break the stream for the others.
      }
    }
  }
}
