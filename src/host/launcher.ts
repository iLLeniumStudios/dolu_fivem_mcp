// Starting, connecting and quitting the local FiveM (Legacy) client, plus
// tailing its CitizenFX_log_*.log files. Windows only; every external lookup
// goes through an injectable exec so the logic stays testable.
import { execFile, spawn } from "node:child_process";
import { open, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { DevconClient } from "../server/devcon";

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}
export type ExecFn = (
  file: string,
  args: string[],
  options: { timeoutMs: number },
) => Promise<ExecResult>;
export type SpawnDetachedFn = (
  file: string,
  args: string[],
  cwd: string,
) => Promise<{ pid: number }>;

export interface LauncherOptions {
  /** Explicit FiveM.exe path (convar); takes precedence over discovery. */
  exePath?: string;
  /** Server address used when launch() gets none, e.g. "127.0.0.1:30120". */
  defaultAddress?: string;
  devcon?: Pick<DevconClient, "status" | "command">;
  exec?: ExecFn;
  spawnDetached?: SpawnDetachedFn;
  env?: NodeJS.ProcessEnv;
  /** Poll interval while waiting for the game to exit (default 1000ms). */
  pollMs?: number;
}

export interface ResolvedExe {
  path: string;
  source: "convar" | "localappdata" | "process" | "registry";
}

const processSchema = z.object({
  pid: z.number().int(),
  parentPid: z.number().int(),
  name: z.string(),
  path: z.string().nullable(),
  commandLine: z.string().nullable(),
  started: z.string().nullable(),
});
export type FiveMProcess = z.infer<typeof processSchema> & {
  kind: "launcher" | "game" | "helper";
};

const GAME_PROCESS = /^FiveM_(?:b\d+_)?GTAProcess\.exe$/i;
const CLIENT_LOG = /^CitizenFX_log_[\w.-]+\.log$/;

// Always an array (also for zero or one match), UTF-8 regardless of code page.
const PROCESS_QUERY = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$items = @(Get-CimInstance Win32_Process -Filter \"Name LIKE 'FiveM%'\" | ForEach-Object {",
  "  [pscustomobject]@{ pid = [int]$_.ProcessId; parentPid = [int]$_.ParentProcessId; name = [string]$_.Name;",
  "    path = $_.ExecutablePath; commandLine = $_.CommandLine;",
  "    started = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }) } })",
  "ConvertTo-Json -InputObject $items -Compress -Depth 2",
].join("\n");

/** Server address for `+connect` / `connect`: host[:port] or a cfx.re join link. */
export const addressSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::\d{1,5})?$|^cfx\.re\/join\/[A-Za-z0-9]+$/,
    "Address must be host[:port] or cfx.re/join/<code>",
  );

export const launchInputSchema = z.object({
  address: addressSchema
    .optional()
    .describe("Server to join; defaults to the configured address"),
});
export const quitInputSchema = z.object({
  force: z
    .boolean()
    .default(false)
    .describe(
      "Terminate FiveM processes (taskkill /T /F) instead of console quit",
    ),
  waitMs: z.number().int().min(0).max(60_000).default(15_000),
});
export const clientLogInputSchema = z.object({
  file: z
    .string()
    .regex(CLIENT_LOG)
    .optional()
    .describe("Log file name returned by a previous read (cursor file)"),
  afterOffset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Byte cursor (nextOffset of a previous read); omit to tail"),
  maxBytes: z.number().int().min(1).max(1_048_576).default(65_536),
  contains: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("Case-insensitive substring filter applied to lines"),
});
export type LaunchInput = z.input<typeof launchInputSchema>;
export type QuitInput = z.input<typeof quitInputSchema>;
export type ClientLogInput = z.input<typeof clientLogInputSchema>;

export interface ClientLogFile {
  name: string;
  path: string;
  size: number;
  modified: string;
}
export interface ClientLogChunk {
  file: string;
  path: string;
  size: number;
  startOffset: number;
  /** Pass back as afterOffset together with file. */
  nextOffset: number;
  /** The cursor's file was superseded or truncated; reading restarted at 0. */
  rotated: boolean;
  hasMore: boolean;
  lines: string[];
}

function defaultExec(
  file: string,
  args: string[],
  { timeoutMs }: { timeoutMs: number },
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(error);
        else
          resolve({
            stdout,
            stderr,
            code: typeof error?.code === "number" ? error.code : 0,
          });
      },
    );
  });
}

function defaultSpawnDetached(
  file: string,
  args: string[],
  cwd: string,
): Promise<{ pid: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve({ pid: child.pid ?? 0 });
    });
  });
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Value of the first REG_SZ / REG_EXPAND_SZ line in `reg query` output. */
export function parseRegValue(output: string): string | undefined {
  return /^\s+.+?\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/m.exec(output)?.[1];
}

/** Executable of a shell open command such as `"D:\FiveM\FiveM.exe" "%1"`. */
export function exeFromCommand(command: string): string | undefined {
  return (
    /^\s*"([^"]+\.exe)"/i.exec(command)?.[1] ??
    /^\s*(\S+?\.exe)\b/i.exec(command)?.[1]
  );
}

export class Launcher {
  private readonly exec: ExecFn;
  private readonly spawnDetached: SpawnDetachedFn;
  private readonly env: NodeJS.ProcessEnv;
  private readonly pollMs: number;
  private resolved: ResolvedExe | null = null;

  constructor(private readonly options: LauncherOptions = {}) {
    this.exec = options.exec ?? defaultExec;
    this.spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
    this.env = options.env ?? process.env;
    this.pollMs = options.pollMs ?? 1000;
  }

  /** FiveM processes (launcher FiveM.exe, game FiveM_b*_GTAProcess.exe, helpers). */
  async processes(): Promise<FiveMProcess[]> {
    const result = await this.exec(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        Buffer.from(PROCESS_QUERY, "utf16le").toString("base64"),
      ],
      { timeoutMs: 20_000 },
    );
    if (result.code !== 0)
      throw new Error(
        `Process query failed (${result.code}): ${result.stderr.trim().slice(0, 500)}`,
      );
    return z
      .array(processSchema)
      .parse(JSON.parse(result.stdout.trim() || "[]"))
      .map((entry) => ({
        ...entry,
        kind: /^FiveM\.exe$/i.test(entry.name)
          ? "launcher"
          : GAME_PROCESS.test(entry.name)
            ? "game"
            : "helper",
      }));
  }

  /**
   * FiveM.exe from, in order: the configured path, %LOCALAPPDATA%\FiveM, a
   * running FiveM.exe, the fivem:// protocol handler and CitizenFX's
   * "Last Run Location". Null when nothing exists.
   */
  async resolveExe(): Promise<ResolvedExe | null> {
    if (this.options.exePath) {
      if (await isFile(this.options.exePath))
        return { path: this.options.exePath, source: "convar" };
      throw new Error(
        `Configured FiveM executable ${this.options.exePath} does not exist`,
      );
    }
    if (this.resolved && (await isFile(this.resolved.path)))
      return this.resolved;
    this.resolved = await this.discoverExe();
    return this.resolved;
  }

  private async discoverExe(): Promise<ResolvedExe | null> {
    const localAppData = this.env.LOCALAPPDATA;
    if (localAppData) {
      const path = join(localAppData, "FiveM", "FiveM.exe");
      if (await isFile(path)) return { path, source: "localappdata" };
    }
    const running = (await this.processes().catch(() => [])).find(
      (entry) => entry.kind === "launcher" && entry.path,
    );
    if (running?.path && (await isFile(running.path)))
      return { path: running.path, source: "process" };
    for (const key of [
      "HKCU\\Software\\Classes\\fivem\\shell\\open\\command",
      "HKCR\\fivem\\shell\\open\\command",
    ]) {
      const command = parseRegValue(await this.regQuery(key, ["/ve"]));
      const path = command && exeFromCommand(command);
      if (path && (await isFile(path))) return { path, source: "registry" };
    }
    const appDir = parseRegValue(
      await this.regQuery("HKCU\\Software\\CitizenFX\\FiveM", [
        "/v",
        "Last Run Location",
      ]),
    );
    if (appDir) {
      const path = join(dirname(appDir.replace(/[\\/]+$/, "")), "FiveM.exe");
      if (await isFile(path)) return { path, source: "registry" };
    }
    return null;
  }

  private async regQuery(key: string, args: string[]): Promise<string> {
    const result = await this.exec("reg.exe", ["query", key, ...args], {
      timeoutMs: 5000,
    }).catch(() => undefined);
    return result?.code === 0 ? result.stdout : "";
  }

  /**
   * Joins a server: through the running game's console when devcon is
   * connected, otherwise by starting FiveM.exe +connect <address>.
   */
  async launch(input: LaunchInput = {}) {
    const address =
      launchInputSchema.parse(input).address ??
      (this.options.defaultAddress
        ? addressSchema.parse(this.options.defaultAddress)
        : undefined);
    const processes = await this.processes();
    if (processes.some((entry) => entry.kind !== "helper")) {
      if (!address) return { method: "already_running" as const, processes };
      const devcon = this.options.devcon;
      if (!devcon?.status().connected)
        throw new Error(
          "FiveM is running but its console (devcon) is not connected; wait until the game has loaded or quit it first",
        );
      const { lines } = await devcon.command(`connect ${address}`, {
        quietMs: 500,
        timeoutMs: 5000,
      });
      return { method: "devcon" as const, address, lines };
    }
    const exe = await this.resolveExe();
    if (!exe)
      throw new Error(
        "FiveM.exe not found; set dolu_fivem_mcp_fivem_exe to its full path",
      );
    const args = address ? ["+connect", address] : [];
    const { pid } = await this.spawnDetached(exe.path, args, dirname(exe.path));
    return {
      method: "spawn" as const,
      exe: exe.path,
      exeSource: exe.source,
      args,
      pid,
      address: address ?? null,
    };
  }

  /** Console `quit` over devcon, or taskkill of every FiveM process tree when forced. */
  async quit(input: QuitInput = {}) {
    const { force, waitMs } = quitInputSchema.parse(input);
    const running = (await this.processes()).filter(
      (entry) => entry.kind !== "helper",
    );
    if (running.length === 0)
      return { method: "none" as const, exited: true, remaining: [] };
    let method: "devcon" | "taskkill";
    if (force) {
      method = "taskkill";
      await this.exec(
        "taskkill.exe",
        [
          "/T",
          "/F",
          ...running.flatMap((entry) => ["/PID", String(entry.pid)]),
        ],
        { timeoutMs: 15_000 },
      );
    } else {
      const devcon = this.options.devcon;
      if (!devcon?.status().connected)
        throw new Error(
          "Client devcon is not connected; use force: true to terminate FiveM",
        );
      method = "devcon";
      // The game exits while answering, so a dropped connection means success.
      await devcon
        .command("quit", { quietMs: 300, timeoutMs: 2000 })
        .catch(() => undefined);
    }
    const deadline = Date.now() + waitMs;
    let remaining = running;
    while (remaining.length > 0 && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, this.pollMs));
      remaining = (await this.processes()).filter(
        (entry) => entry.kind !== "helper",
      );
    }
    return { method, exited: remaining.length === 0, remaining };
  }

  private async logDirectory(): Promise<string> {
    const exe = await this.resolveExe();
    if (!exe)
      throw new Error(
        "FiveM.exe not found; set dolu_fivem_mcp_fivem_exe to locate client logs",
      );
    return join(dirname(exe.path), "FiveM.app", "logs");
  }

  /** Newest CitizenFX_log_*.log (names embed their start time). */
  async latestClientLog(): Promise<ClientLogFile | null> {
    const directory = await this.logDirectory();
    let names: string[];
    try {
      names = (await readdir(directory, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && CLIENT_LOG.test(entry.name))
        .map((entry) => entry.name);
    } catch {
      return null;
    }
    const name = names.sort().at(-1);
    if (!name) return null;
    const path = join(directory, name);
    const info = await stat(path);
    return {
      name,
      path,
      size: info.size,
      modified: info.mtime.toISOString(),
    };
  }

  /**
   * Reads the client log. Without afterOffset it tails the last maxBytes of
   * the newest log; with file + afterOffset it continues from that cursor,
   * finishing a superseded file before moving to the newest one.
   */
  async readClientLog(input: ClientLogInput = {}): Promise<ClientLogChunk> {
    const { file, afterOffset, maxBytes, contains } =
      clientLogInputSchema.parse(input);
    const latest = await this.latestClientLog();
    if (!latest)
      throw new Error(
        `No CitizenFX client log found in ${await this.logDirectory()}`,
      );
    let target: ClientLogFile = latest;
    let start: number;
    let rotated = false;
    let tail = false;
    if (afterOffset === undefined) {
      // One byte before the window tells whether it starts on a line boundary.
      start = Math.max(0, latest.size - maxBytes - 1);
      tail = true;
    } else if (file && file !== latest.name) {
      const previousPath = join(dirname(latest.path), file);
      const previous = await stat(previousPath).catch(() => undefined);
      if (previous && afterOffset < previous.size) {
        target = {
          name: file,
          path: previousPath,
          size: previous.size,
          modified: previous.mtime.toISOString(),
        };
        start = afterOffset;
      } else {
        rotated = true;
        start = 0;
      }
    } else if (afterOffset > latest.size) {
      rotated = true;
      start = 0;
    } else start = afterOffset;

    const length = Math.min(maxBytes + (tail ? 1 : 0), target.size - start);
    const bytes = Buffer.alloc(Math.max(0, length));
    if (length > 0) {
      const handle = await open(target.path, "r");
      try {
        await handle.read(bytes, 0, length, start);
      } finally {
        await handle.close();
      }
    }
    let first = 0;
    // A tail starting mid-file skips the partial first line.
    if (tail && start > 0) first = bytes.indexOf(0x0a) + 1;
    // Keep an unterminated last line (the game may be mid-write) for the next
    // read, unless a single line fills maxBytes.
    const lastNewline = bytes.lastIndexOf(0x0a);
    const end =
      lastNewline >= 0
        ? Math.max(first, lastNewline + 1)
        : length < maxBytes
          ? 0
          : bytes.length;
    const needle = contains?.toLowerCase();
    const lines = bytes
      .toString("utf8", first, Math.max(first, end))
      .split("\n")
      .map((line) => line.replace(/\r$/, ""))
      .filter(
        (line) =>
          line.length > 0 && (!needle || line.toLowerCase().includes(needle)),
      );
    const nextOffset = start + end;
    return {
      file: target.name,
      path: target.path,
      size: target.size,
      startOffset: start + first,
      nextOffset,
      rotated,
      hasMore: nextOffset < target.size || target.name !== latest.name,
      lines,
    };
  }
}
