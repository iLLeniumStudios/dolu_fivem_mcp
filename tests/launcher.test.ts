import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Launcher,
  exeFromCommand,
  parseRegValue,
  type ExecFn,
  type LauncherOptions,
} from "../src/host/launcher";
import type { DevconStatus } from "../src/server/devcon";

interface FakeProcess {
  pid: number;
  parentPid: number;
  name: string;
  path: string | null;
  commandLine: string | null;
  started: string | null;
}

let root: string;
let exe: string;
let logs: string;
let processes: FakeProcess[];
let registry: Record<string, string>;
let calls: { file: string; args: string[] }[];

const exec: ExecFn = async (file, args) => {
  calls.push({ file, args });
  if (file === "powershell.exe")
    return { stdout: JSON.stringify(processes), stderr: "", code: 0 };
  if (file === "reg.exe") {
    const output = registry[`${args[1]} ${args.slice(2).join(" ")}`];
    return output === undefined
      ? { stdout: "", stderr: "ERROR: not found", code: 1 }
      : { stdout: output, stderr: "", code: 0 };
  }
  if (file === "taskkill.exe") {
    processes = [];
    return { stdout: "", stderr: "", code: 0 };
  }
  throw new Error(`unexpected exec ${file}`);
};

function launcher(options: LauncherOptions = {}) {
  return new Launcher({ exec, env: {}, pollMs: 1, ...options });
}

function devcon(connected: boolean) {
  const commands: string[] = [];
  return {
    commands,
    client: {
      status: () => ({ connected }) as DevconStatus,
      command: async (command: string) => {
        commands.push(command);
        if (command === "quit") processes = [];
        return {
          lines: [{ channel: "glue", message: `ran ${command}` }],
          timedOut: false,
        };
      },
    },
  };
}

const game = (): FakeProcess[] => [
  {
    pid: 10,
    parentPid: 1,
    name: "FiveM.exe",
    path: exe,
    commandLine: `"${exe}"`,
    started: null,
  },
  {
    pid: 11,
    parentPid: 10,
    name: "FiveM_b3889_GTAProcess.exe",
    path: null,
    commandLine: null,
    started: null,
  },
  {
    pid: 12,
    parentPid: 10,
    name: "FiveM_ChromeBrowser",
    path: null,
    commandLine: null,
    started: null,
  },
];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dolu-launcher-"));
  exe = join(root, "FiveM.exe");
  logs = join(root, "FiveM.app", "logs");
  await mkdir(logs, { recursive: true });
  await writeFile(exe, "");
  processes = [];
  registry = {};
  calls = [];
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("FiveM.exe discovery", () => {
  it("parses reg query output and shell commands", () => {
    expect(
      parseRegValue(
        "\r\nHKEY_CURRENT_USER\\Software\\CitizenFX\\FiveM\r\n    Last Run Location    REG_SZ    D:\\FiveM\\FiveM.app\\\r\n",
      ),
    ).toBe("D:\\FiveM\\FiveM.app\\");
    expect(exeFromCommand('"D:\\Fi ve\\FiveM.exe" "%1"')).toBe(
      "D:\\Fi ve\\FiveM.exe",
    );
    expect(exeFromCommand("C:\\FiveM\\FiveM.exe %1")).toBe(
      "C:\\FiveM\\FiveM.exe",
    );
  });

  it("refuses a configured path that does not exist", async () => {
    await expect(
      launcher({ exePath: join(root, "missing.exe") }).resolveExe(),
    ).rejects.toThrow(/does not exist/);
    await expect(launcher({ exePath: exe }).resolveExe()).resolves.toEqual({
      path: exe,
      source: "convar",
    });
  });

  it("prefers %LOCALAPPDATA%\\FiveM", async () => {
    await mkdir(join(root, "FiveM"));
    await writeFile(join(root, "FiveM", "FiveM.exe"), "");
    await expect(
      launcher({ env: { LOCALAPPDATA: root } }).resolveExe(),
    ).resolves.toEqual({
      path: join(root, "FiveM", "FiveM.exe"),
      source: "localappdata",
    });
  });

  it("falls back to the running launcher process", async () => {
    processes = game();
    await expect(launcher().resolveExe()).resolves.toEqual({
      path: exe,
      source: "process",
    });
  });

  it("falls back to the fivem:// handler, then Last Run Location", async () => {
    registry["HKCR\\fivem\\shell\\open\\command /ve"] =
      `\r\nHKEY_CLASSES_ROOT\\fivem\\shell\\open\\command\r\n    (Default)    REG_SZ    "${exe}" "%1"\r\n`;
    await expect(launcher().resolveExe()).resolves.toEqual({
      path: exe,
      source: "registry",
    });
    registry = {
      "HKCU\\Software\\CitizenFX\\FiveM /v Last Run Location": `\r\n    Last Run Location    REG_SZ    ${join(root, "FiveM.app")}\\\r\n`,
    };
    await expect(launcher().resolveExe()).resolves.toEqual({
      path: exe,
      source: "registry",
    });
    registry = {};
    await expect(launcher().resolveExe()).resolves.toBeNull();
  });
});

describe("launch and quit", () => {
  it("classifies FiveM processes", async () => {
    processes = game();
    expect((await launcher().processes()).map((entry) => entry.kind)).toEqual([
      "launcher",
      "game",
      "helper",
    ]);
  });

  it("spawns FiveM.exe +connect when the game is not running", async () => {
    const spawned: unknown[] = [];
    const result = await launcher({
      exePath: exe,
      defaultAddress: "127.0.0.1:30124",
      spawnDetached: async (file, args, cwd) => {
        spawned.push({ file, args, cwd });
        return { pid: 77 };
      },
    }).launch();
    expect(spawned).toEqual([
      { file: exe, args: ["+connect", "127.0.0.1:30124"], cwd: root },
    ]);
    expect(result).toMatchObject({ method: "spawn", pid: 77 });
  });

  it("connects through devcon when the game already runs", async () => {
    processes = game();
    const console = devcon(true);
    const result = await launcher({ devcon: console.client }).launch({
      address: "cfx.re/join/abc123",
    });
    expect(console.commands).toEqual(["connect cfx.re/join/abc123"]);
    expect(result).toMatchObject({ method: "devcon" });
    await expect(
      launcher({ devcon: devcon(false).client }).launch({
        address: "127.0.0.1:30120",
      }),
    ).rejects.toThrow(/devcon/);
  });

  it("rejects addresses that could inject console commands", async () => {
    await expect(
      launcher({ exePath: exe }).launch({ address: "1.2.3.4; quit" }),
    ).rejects.toThrow();
  });

  it("quits gracefully over devcon and waits for the exit", async () => {
    processes = game();
    const console = devcon(true);
    await expect(
      launcher({ devcon: console.client }).quit(),
    ).resolves.toMatchObject({ method: "devcon", exited: true });
    expect(console.commands).toEqual(["quit"]);
    processes = game();
    await expect(
      launcher({ devcon: devcon(false).client }).quit(),
    ).rejects.toThrow(/force/);
  });

  it("force-kills the launcher and game process trees", async () => {
    processes = game();
    await expect(launcher().quit({ force: true })).resolves.toMatchObject({
      method: "taskkill",
      exited: true,
    });
    expect(calls.find((call) => call.file === "taskkill.exe")?.args).toEqual([
      "/T",
      "/F",
      "/PID",
      "10",
      "/PID",
      "11",
    ]);
  });
});

describe("client log tailing", () => {
  const older = "CitizenFX_log_2026-12-19T032856.log";
  const newer = "CitizenFX_log_2026-12-19T034653.log";

  it("tails the newest log on whole lines", async () => {
    await writeFile(join(logs, older), "old\n");
    await writeFile(join(logs, newer), "first line\nsecond\nthird\npartial");
    const chunk = await launcher({ exePath: exe }).readClientLog({
      maxBytes: 20,
    });
    expect(chunk).toMatchObject({
      file: newer,
      lines: ["second", "third"],
      nextOffset: 24,
      hasMore: true,
    });
  });

  it("continues from a cursor and keeps unterminated lines for later", async () => {
    await writeFile(join(logs, newer), "a\r\nSCRIPT ERROR: x\nb\nhalf");
    const host = launcher({ exePath: exe });
    const first = await host.readClientLog({ file: newer, afterOffset: 0 });
    expect(first.lines).toEqual(["a", "SCRIPT ERROR: x", "b"]);
    await appendFile(join(logs, newer), " done\nerror again\n");
    const second = await host.readClientLog({
      file: newer,
      afterOffset: first.nextOffset,
      contains: "ERROR",
    });
    expect(second).toMatchObject({
      lines: ["error again"],
      rotated: false,
      hasMore: false,
    });
    const third = await host.readClientLog({
      file: newer,
      afterOffset: first.nextOffset,
    });
    expect(third.lines).toEqual(["half done", "error again"]);
  });

  it("finishes a superseded log, then restarts on the newest one", async () => {
    await writeFile(join(logs, older), "one\ntwo\n");
    const host = launcher({ exePath: exe });
    const first = await host.readClientLog({ file: older, afterOffset: 0 });
    await appendFile(join(logs, older), "three\n");
    await writeFile(join(logs, newer), "fresh\n");
    const rest = await host.readClientLog({
      file: older,
      afterOffset: first.nextOffset,
    });
    expect(rest).toMatchObject({
      file: older,
      lines: ["three"],
      rotated: false,
      hasMore: true,
    });
    const next = await host.readClientLog({
      file: older,
      afterOffset: rest.nextOffset,
    });
    expect(next).toMatchObject({
      file: newer,
      lines: ["fresh"],
      rotated: true,
    });
  });

  it("restarts when the cursor is past the end of the file", async () => {
    await writeFile(join(logs, newer), "short\n");
    const chunk = await launcher({ exePath: exe }).readClientLog({
      file: newer,
      afterOffset: 1000,
    });
    expect(chunk).toMatchObject({ rotated: true, lines: ["short"] });
  });

  it("rejects cursor file names outside the log pattern", async () => {
    await expect(
      launcher({ exePath: exe }).readClientLog({
        file: "..\\..\\secret.log",
        afterOffset: 0,
      }),
    ).rejects.toThrow();
  });
});
