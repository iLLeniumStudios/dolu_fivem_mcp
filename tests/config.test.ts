import { describe, expect, it, vi } from "vitest";
import { TOKEN_FILE, resolveToken, startupMessage } from "../src/server/config";

describe("MCP bearer token resolution", () => {
  const configured = "c0nfigured-token-value";
  it("prefers the dolu_fivem_mcp_token convar over the stored file", () => {
    const load = vi.fn(() => "stored-token-0123456789");
    const save = vi.fn(() => true);
    expect(
      resolveToken("dolu_fivem_mcp", {
        getConvar: (key, fallback) =>
          key === "dolu_fivem_mcp_token" ? ` ${configured} ` : fallback,
        load,
        save,
      }),
    ).toEqual({ token: configured, origin: "convar" });
    expect(load).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
  it("reuses the persisted server-only token file", () => {
    const save = vi.fn(() => true);
    expect(
      resolveToken("dolu_fivem_mcp", {
        getConvar: (_key, fallback) => fallback,
        load: (resource, file) =>
          resource === "dolu_fivem_mcp" && file === TOKEN_FILE
            ? "stored-token-0123456789\n"
            : null,
        save,
      }),
    ).toEqual({ token: "stored-token-0123456789", origin: "file" });
    expect(save).not.toHaveBeenCalled();
  });
  it("generates and persists a 32-byte hex token when none exists", () => {
    const save = vi.fn(() => true);
    const result = resolveToken("dolu_fivem_mcp", {
      getConvar: (_key, fallback) => fallback,
      load: () => null,
      save,
      random: (bytes) => Buffer.alloc(bytes, 0xab),
    });
    expect(result).toEqual({ token: "ab".repeat(32), origin: "generated" });
    expect(save).toHaveBeenCalledWith(
      "dolu_fivem_mcp",
      TOKEN_FILE,
      "ab".repeat(32),
    );
  });
  it("fails rather than serving an unpersisted token or a weak configured one", () => {
    expect(() =>
      resolveToken("dolu_fivem_mcp", {
        getConvar: (_key, fallback) => fallback,
        load: () => "",
        save: () => false,
      }),
    ).toThrow(TOKEN_FILE);
    expect(() =>
      resolveToken("dolu_fivem_mcp", {
        getConvar: () => "short",
        load: () => null,
        save: () => true,
      }),
    ).toThrow();
  });
  it("prints a ready-to-paste Claude Code command and JSON config", () => {
    const text = startupMessage(3210, "t0ken");
    expect(text).toContain(
      'claude mcp add --transport http fivem http://127.0.0.1:3210/mcp --header "Authorization: Bearer t0ken"',
    );
    const json = JSON.parse(text.slice(text.indexOf("{"))) as unknown;
    expect(json).toEqual({
      mcpServers: {
        fivem: {
          type: "http",
          url: "http://127.0.0.1:3210/mcp",
          headers: { Authorization: "Bearer t0ken" },
        },
      },
    });
  });
});
