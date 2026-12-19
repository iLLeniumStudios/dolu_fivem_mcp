// Local stdio MCP for OS-level game control. Runs as a normal Node process on
// the machine with the FiveM client, because FXServer's Node permission model
// blocks child_process (PowerShell helper, reg, taskkill, FiveM.exe spawn).
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { VERSION, errorMessage } from "../shared/protocol";
import { DevconClient } from "../server/devcon";
import {
  WinHost,
  keyInputSchema,
  mouseInputSchema,
  screenshotInputSchema,
  textInputSchema,
  windowInputSchema,
} from "./winhost";
import {
  Launcher,
  clientLogInputSchema,
  launchInputSchema,
  quitInputSchema,
} from "./launcher";

export interface HostOptions {
  fivemExe?: string;
  connect?: string;
  devconPorts: number[];
}

/** FIVEM_EXE, FIVEM_CONNECT, FIVEM_DEVCON_PORT (0 disables devcon). */
export function readHostOptions(env: NodeJS.ProcessEnv): HostOptions {
  const port = env.FIVEM_DEVCON_PORT?.trim();
  const pinned =
    port === undefined || port === ""
      ? undefined
      : z.coerce.number().int().min(0).max(65535).parse(port);
  return {
    fivemExe: env.FIVEM_EXE?.trim() || undefined,
    connect: env.FIVEM_CONNECT?.trim() || undefined,
    devconPorts:
      pinned === undefined ? [29200, 29300] : pinned === 0 ? [] : [pinned],
  };
}

function result(value: unknown, failed = false): CallToolResult {
  const payload = { result: value };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: failed,
  };
}

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const mutating = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export function createHostServer(
  winhost: Pick<
    WinHost,
    | "window"
    | "focus"
    | "restoreFocus"
    | "key"
    | "text"
    | "mouse"
    | "screenshot"
  >,
  launcher: Pick<Launcher, "processes" | "launch" | "quit" | "readClientLog">,
): McpServer {
  const server = new McpServer(
    { name: "dolu_fivem_mcp_host", version: VERSION },
    {
      instructions:
        "OS-level control of the local FiveM client: launch/quit, game window capture, real keyboard/mouse input and the client log file. Pair with the in-resource fivem MCP for code execution, server/client logs, NUI and in-engine screenshots. Input tools take focus from the user's other windows.",
    },
  );
  function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    readonly: boolean,
    handler: (args: z.output<z.ZodObject<S>>) => unknown,
  ): void {
    const schema = z.object(shape);
    server.registerTool(
      name,
      {
        description,
        inputSchema: schema,
        annotations: readonly ? readOnly : mutating,
      },
      async (args) => {
        try {
          return result(await handler(schema.parse(args)));
        } catch (error) {
          return result({ error: errorMessage(error).slice(0, 2048) }, true);
        }
      },
    );
  }
  const inputNote =
    "Real OS input via SendInput scan codes (works with GTA raw input). Brings the game window to the foreground first, taking focus from the user's other windows; game_focus restore=true gives it back.";
  tool(
    "game_window",
    "Locate the local FiveM game window: pid, title, client rect, foreground and minimized state.",
    windowInputSchema.shape,
    true,
    (args) => winhost.window(args),
  );
  tool(
    "game_focus",
    "Bring the game window to the foreground, or restore=true to give focus back to the window that had it before.",
    { restore: z.boolean().default(false) },
    false,
    ({ restore }) => (restore ? winhost.restoreFocus() : winhost.focus()),
  );
  tool(
    "game_key",
    `Press, hold (down) or release (up) a keyboard key in the game. ${inputNote} Held keys are released when this server exits. For deterministic control input prefer natives in execute_client; use this for real key bindings, menus and the chat key.`,
    keyInputSchema.shape,
    false,
    (args) => winhost.key(args),
  );
  tool(
    "game_text",
    `Type literal Unicode text into whatever has focus in the game (chat box, NUI input). ${inputNote} Send Enter with game_key.`,
    textInputSchema.shape,
    false,
    (args) => winhost.text(args),
  );
  tool(
    "game_mouse",
    `Mouse input: relative move (dx/dy turns the camera), absolute move/click at x/y in game client-area pixels (NUI with cursor), down/up, scroll. ${inputNote}`,
    mouseInputSchema.shape,
    false,
    (args) => winhost.mouse(mouseInputSchema.parse(args)),
  );
  server.registerTool(
    "game_window_screenshot",
    {
      description:
        "Capture the game window from the OS (PrintWindow, screen-copy fallback). Works without the in-resource bridge: loading screens, main menu, crash and error dialogs. Prefer the in-resource game_screenshot for in-session frames. Keep maxSide small; images cost context.",
      inputSchema: screenshotInputSchema,
      annotations: readOnly,
    },
    async (args) => {
      try {
        const { data, ...metadata } = await winhost.screenshot(
          screenshotInputSchema.parse(args),
        );
        const details = result(metadata);
        return {
          ...details,
          content: [
            { type: "image" as const, data, mimeType: metadata.mimeType },
            ...details.content,
          ],
        };
      } catch (error) {
        return result({ error: errorMessage(error).slice(0, 2048) }, true);
      }
    },
  );
  tool(
    "fivem_processes",
    "List running FiveM processes (launcher, game, helpers).",
    {},
    true,
    () => launcher.processes(),
  );
  tool(
    "fivem_launch",
    "Start FiveM and join a server (default: FIVEM_CONNECT). If the game is already running, joins through its F8 console instead. Loading takes minutes: follow with the fivem MCP status/wait_for_log until the player is ready.",
    launchInputSchema.shape,
    false,
    (args) => launcher.launch(args),
  );
  tool(
    "fivem_quit",
    "Quit the local game through its console, or force=true to kill the FiveM process tree.",
    quitInputSchema.shape,
    false,
    (args) => launcher.quit(args),
  );
  tool(
    "read_client_log",
    "Read the local game's CitizenFX_log file by byte cursor (pass file + nextOffset back). Everything the client printed since launch, including before the in-resource MCP connected, and crash context. Omit afterOffset to tail.",
    clientLogInputSchema.shape,
    true,
    (args) => launcher.readClientLog(args),
  );
  return server;
}

async function main(): Promise<void> {
  const options = readHostOptions(process.env);
  const log = (line: string) => process.stderr.write(`[fivem-host] ${line}\n`);
  const devcon = options.devconPorts.length
    ? new DevconClient({ ports: options.devconPorts })
    : undefined;
  void devcon?.connect();
  const winhost = new WinHost({ log });
  const launcher = new Launcher({
    exePath: options.fivemExe,
    defaultAddress: options.connect,
    devcon,
  });
  const server = createHostServer(winhost, launcher);
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    devcon?.close();
    await winhost.close().catch((error: unknown) => log(errorMessage(error)));
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.stdin.once("close", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  await server.connect(new StdioServerTransport());
}

if (require.main === module) void main();
