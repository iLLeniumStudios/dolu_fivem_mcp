import { afterEach, describe, expect, it } from "vitest";
import net from "node:net";
import {
  DevconClient,
  DevconFrameDecoder,
  encodeCommand,
  type ConsoleLine,
} from "../src/server/devcon";

function header(magic: string, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  buffer.write(magic, 0, "ascii");
  buffer.writeUInt16BE(211, 4);
  buffer.writeUInt32BE(length, 6);
  return buffer;
}
// Layouts as written by DevConServer.cpp.
function ainf(commandLine: string): Buffer {
  const text = Buffer.from(`${commandLine}\0`, "utf8");
  const frame = header("AINF", 97 + text.length);
  frame.writeUInt32LE(0x0eff8a1a, 12);
  frame.write("CitizenFX", 24, "ascii");
  frame.write("CitizenFX", 56, "ascii");
  frame[88] = 0xff;
  frame.writeUInt32BE(8, 89);
  frame.writeUInt32BE(text.length, 93);
  text.copy(frame, 97);
  return frame;
}
function chan(channels: [number, string][]): Buffer {
  const frame = header("CHAN", 14 + channels.length * 58);
  frame.writeUInt32BE(channels.length, 10);
  channels.forEach(([id, name], index) => {
    const base = 14 + index * 58;
    frame.writeUInt32LE(id, base);
    frame.writeUInt32BE(2, base + 12);
    frame.writeUInt32BE(2, base + 16);
    frame.write(name, base + 24, "ascii");
    frame.writeUInt32BE(1, base + 54);
  });
  return frame;
}
function cvar(name: string): Buffer {
  const frame = header("CVAR", 93);
  frame.write(name, 12, "ascii");
  frame[92] = 0x11;
  return frame;
}
function prnt(channelId: number, message: string): Buffer {
  const text = Buffer.from(message, "utf8");
  const frame = header("PRNT", 41 + text.length);
  frame.writeUInt32LE(channelId, 12);
  text.copy(frame, 40);
  return frame;
}

interface FakeConnection {
  socket: net.Socket;
  commands: string[];
}
class FakeDevcon {
  readonly server = net.createServer((socket) => this.accept(socket));
  readonly connections: FakeConnection[] = [];
  hellos = 0;
  answerHello = true;
  onHello: (socket: net.Socket, count: number) => void = (socket, count) => {
    socket.write(
      Buffer.concat([
        ainf('"FiveM.exe" +connect 127.0.0.1:30120'),
        chan([[7, "script:test"]]),
        ...(count === 1 ? [cvar("connect"), cvar("quit")] : []),
      ]),
    );
  };
  onCommand: (socket: net.Socket, command: string) => void = () => {};
  async listen(): Promise<number> {
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    return (this.server.address() as net.AddressInfo).port;
  }
  private accept(socket: net.Socket) {
    const connection: FakeConnection = { socket, commands: [] };
    this.connections.push(connection);
    let pending = Buffer.alloc(0);
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.subarray(0, 4).toString("ascii") === "PPCR") {
          pending = pending.subarray(4);
          this.hellos++;
          if (this.answerHello) this.onHello(socket, this.hellos);
        } else if (pending.length >= 10) {
          const length = pending.readUInt32BE(6);
          if (pending.length < length) return;
          expect(pending.subarray(0, 4).toString("ascii")).toBe("CMND");
          expect(pending[length - 1]).toBe(0x0a);
          const command = pending.toString("utf8", 12, length - 1);
          pending = pending.subarray(length);
          connection.commands.push(command);
          this.onCommand(socket, command);
        } else return;
      }
    });
  }
  async close() {
    for (const { socket } of this.connections) socket.destroy();
    await new Promise((done) => this.server.close(done));
  }
}

const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition timeout");
    await new Promise((done) => setTimeout(done, 10));
  }
};

describe("devcon framing", () => {
  it("terminates CMND frames with the newline the game strips", () => {
    expect(encodeCommand("quit").toString("hex")).toBe(
      "434d4e4400d3000000110000" + Buffer.from("quit\n").toString("hex"),
    );
  });

  it("reassembles frames split at arbitrary byte boundaries", () => {
    const stream = Buffer.concat([
      ainf("cmd"),
      chan([[7, "script:test"]]),
      prnt(7, "hello"),
    ]);
    const decoder = new DevconFrameDecoder();
    const frames = [];
    for (let offset = 0; offset < stream.length; offset += 3)
      frames.push(...decoder.push(stream.subarray(offset, offset + 3)));
    expect(frames).toEqual([
      {
        type: "ainf",
        gameName: "CitizenFX",
        appName: "CitizenFX",
        commandLine: "cmd",
      },
      { type: "chan", channels: [{ id: 7, name: "script:test" }] },
      { type: "prnt", channelId: 7, message: "hello" },
    ]);
  });

  it("rejects impossible frame lengths", () => {
    const frame = header("PRNT", 10);
    frame.writeUInt32BE(5, 6);
    expect(() => new DevconFrameDecoder().push(frame)).toThrow(/length/);
  });
});

// Real loopback sockets: quiet windows and probes run on short real timers
// because fake timers cannot drive libuv socket I/O.
describe("DevconClient", () => {
  let fake: FakeDevcon;
  let client: DevconClient | undefined;
  afterEach(async () => {
    client?.close();
    client = undefined;
    await fake?.close();
  });
  const start = async () => {
    fake = new FakeDevcon();
    const port = await fake.listen();
    client = new DevconClient({
      ports: [port],
      minBackoffMs: 20,
      maxBackoffMs: 40,
      connectTimeoutMs: 500,
      lineFlushMs: 30,
    });
    return { port, client };
  };

  it("handshakes, resolves channels and assembles console lines", async () => {
    const { port, client } = await start();
    const lines: ConsoleLine[] = [];
    client.onLine((line) => lines.push(line));
    expect(await client.connect()).toBe(true);
    expect(client.status()).toMatchObject({
      connected: true,
      port,
      lastError: null,
      info: { commandLine: '"FiveM.exe" +connect 127.0.0.1:30120' },
    });
    expect(client.commands()).toEqual(["connect", "quit"]);
    const socket = fake.connections[0]!.socket;
    socket.write(prnt(7, "^1SCRIPT ERROR: "));
    socket.write(prnt(7, "boom\r\nsecond line\n\n"));
    socket.write(prnt(99, "unterminated"));
    await waitFor(() => lines.length === 3);
    expect(lines).toEqual([
      { channel: "script:test", message: "^1SCRIPT ERROR: boom" },
      { channel: "script:test", message: "second line" },
      { channel: "#99", message: "unterminated" },
    ]);
  });

  it("collects command output until the console is quiet", async () => {
    const { client } = await start();
    fake.onCommand = (socket, command) => {
      socket.write(prnt(7, `ran ${command}\n`));
      setTimeout(() => socket.write(prnt(7, "late\n")), 40);
    };
    await client.connect();
    const result = await client.command("connect 127.0.0.1:30120", {
      quietMs: 120,
    });
    expect(fake.connections[0]!.commands).toEqual(["connect 127.0.0.1:30120"]);
    expect(result).toEqual({
      timedOut: false,
      lines: [
        { channel: "script:test", message: "ran connect 127.0.0.1:30120" },
        { channel: "script:test", message: "late" },
      ],
    });
  });

  it("serializes commands so each gets its own TCP read", async () => {
    const { client } = await start();
    await client.connect();
    await Promise.all([
      client.command("a", { quietMs: 50 }),
      client.command("b", { quietMs: 50 }),
    ]);
    expect(fake.connections[0]!.commands).toEqual(["a", "b"]);
  });

  it("caps chatty output at timeoutMs", async () => {
    const { client } = await start();
    let timer: NodeJS.Timeout | undefined;
    fake.onCommand = (socket) => {
      timer = setInterval(() => socket.write(prnt(7, "spam\n")), 10);
    };
    await client.connect();
    const result = await client.command("spam", {
      quietMs: 50,
      timeoutMs: 200,
    });
    clearInterval(timer);
    expect(result.timedOut).toBe(true);
    expect(result.lines.length).toBeGreaterThan(3);
  });

  it("rejects CR, LF and NUL in commands", async () => {
    const { client } = await start();
    await client.connect();
    for (const command of ["quit\nconnect x", "a\rb", "a\0b", " "])
      await expect(client.command(command)).rejects.toThrow();
    expect(fake.connections[0]!.commands).toEqual([]);
  });

  it("reconnects after the game drops and keeps the command registry", async () => {
    const { client } = await start();
    await client.connect();
    fake.connections[0]!.socket.destroy();
    await waitFor(
      () => fake.connections.length === 2 && client.status().connected,
    );
    // The second handshake carries no CVAR diff, as with the real game.
    expect(client.commands()).toEqual(["connect", "quit"]);
    fake.onCommand = (socket) => socket.write(prnt(7, "ok\n"));
    const result = await client.command("status", { quietMs: 50 });
    expect(result.lines).toEqual([{ channel: "script:test", message: "ok" }]);
  });

  it("drops a half-open session whose liveness probe goes unanswered", async () => {
    fake = new FakeDevcon();
    const port = await fake.listen();
    client = new DevconClient({
      ports: [port],
      minBackoffMs: 5000,
      probeQuietMs: 50,
      probeGraceMs: 100,
    });
    await client.connect();
    fake.answerHello = false;
    await waitFor(() => !client!.status().connected);
    expect(client.status().lastError).toMatch(/probe/);
  });

  it("reports an unreachable game without throwing and fails commands", async () => {
    const probe = net.createServer();
    await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise((done) => probe.close(done));
    fake = new FakeDevcon();
    client = new DevconClient({ ports: [port], minBackoffMs: 5000 });
    expect(await client.connect()).toBe(false);
    expect(client.status()).toMatchObject({ connected: false, port: null });
    expect(client.status().lastError).toMatch(/ECONNREFUSED/);
    await expect(client.command("quit")).rejects.toThrow(/not connected/);
  });
});
