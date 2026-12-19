import { randomBytes } from "node:crypto";
import { z } from "zod";

export const TOKEN_FILE = ".mcp-token";
const tokenSchema = z
  .string()
  .trim()
  .regex(
    /^[\x21-\x7e]{16,512}$/,
    "MCP token must be 16-512 visible ASCII characters",
  );

export interface TokenSources {
  getConvar: (key: string, fallback: string) => string;
  load: (resource: string, file: string) => string | null | undefined;
  save: (resource: string, file: string, data: string) => boolean;
  random?: (bytes: number) => Buffer;
}
/**
 * Bearer token for /mcp: the non-replicated convar `dolu_fivem_mcp_token`,
 * else the server-only `.mcp-token` resource file, else a freshly generated
 * 32-byte hex token persisted to that file.
 */
export function resolveToken(
  resource: string,
  { getConvar, load, save, random = randomBytes }: TokenSources,
): { token: string; origin: "convar" | "file" | "generated" } {
  const configured = getConvar("dolu_fivem_mcp_token", "").trim();
  if (configured)
    return { token: tokenSchema.parse(configured), origin: "convar" };
  const stored = load(resource, TOKEN_FILE)?.trim();
  if (stored) return { token: tokenSchema.parse(stored), origin: "file" };
  const token = random(32).toString("hex");
  if (!save(resource, TOKEN_FILE, token))
    throw new Error(`Unable to persist ${TOKEN_FILE} in resource ${resource}`);
  return { token, origin: "generated" };
}

const configSchema = z.object({
  port: z.coerce.number().int().min(1024).max(65535).default(3210),
  ace: z.string().min(1).default("dolu_fivem_mcp.use"),
  cdpPort: z.coerce.number().int().min(1024).max(65535).default(13172),
  cdpPlayer: z.coerce.number().int().nonnegative().default(0),
  maxActive: z.coerce.number().int().min(1).max(32).default(8),
});
export type Config = z.infer<typeof configSchema>;
export function readConfig(
  get: (key: string, fallback: string) => string,
): Config {
  const config = configSchema.parse({
    port: get("dolu_fivem_mcp_port", "3210"),
    ace: get("dolu_fivem_mcp_ace", "dolu_fivem_mcp.use"),
    cdpPort: get("dolu_fivem_mcp_cdp_port", "13172"),
    cdpPlayer: get("dolu_fivem_mcp_cdp_player", "0"),
    maxActive: get("dolu_fivem_mcp_max_active", "8"),
  });
  if (config.port === config.cdpPort)
    throw new Error("MCP and CEF DevTools must use different ports");
  return config;
}

/**
 * Local game F8 console ports (Legacy client devcon on the FXServer machine):
 * `dolu_fivem_mcp_devcon_port` unset = 29200 then 29300, a port pins it, 0 disables.
 */
export function readDevconPorts(
  get: (key: string, fallback: string) => string,
): number[] {
  const value = get("dolu_fivem_mcp_devcon_port", "").trim();
  if (value === "") return [29200, 29300];
  const port = z.coerce.number().int().min(0).max(65535).parse(value);
  return port === 0 ? [] : [port];
}

export function startupMessage(port: number, token: string): string {
  const url = `http://127.0.0.1:${port}/mcp`;
  const json = JSON.stringify(
    {
      mcpServers: {
        fivem: {
          type: "http",
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );
  return [
    `[dolu_fivem_mcp] MCP ready: ${url} (Bearer auth required). Local development only.`,
    "Claude Code:",
    `  claude mcp add --transport http fivem ${url} --header "Authorization: Bearer ${token}"`,
    "Generic MCP client config:",
    json,
  ].join("\n");
}
