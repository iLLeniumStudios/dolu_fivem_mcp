import {
  readConfig,
  readDevconPorts,
  resolveToken,
  startupMessage,
} from "./config";
import { GameService } from "./game";
import { createHttpEndpoint } from "./http";
import { NuiDebugger } from "./nui";
import { createTools, type HostTools } from "./tools";
import { errorMessage } from "../shared/protocol";
import { ScenarioRunner } from "./scenarios";
import { DevconClient } from "./devcon";

const resource = GetCurrentResourceName();
const config = readConfig(GetConvar);
const devconPorts = readDevconPorts(GetConvar);
const { token } = resolveToken(resource, {
  getConvar: GetConvar,
  load: LoadResourceFile,
  save: (name, file, data) => SaveResourceFile(name, file, data, data.length),
});
const game = new GameService(resource, config);
const nui = new NuiDebugger({
  port: config.cdpPort,
  timeoutMs: 10_000,
  maxResultBytes: 2_097_152,
});
const scenarios = new ScenarioRunner();
const host: HostTools = {};
let devcon: DevconClient | undefined;
if (devconPorts.length) {
  devcon = new DevconClient({ ports: devconPorts });
  devcon.onLine((line) =>
    game.consoleLine("client_console", line.channel, line.message),
  );
  void devcon.connect();
  host.devcon = devcon;
}
const endpoint = createHttpEndpoint({
  port: config.port,
  token,
  createMcp: () => createTools(game, nui, scenarios, host),
  log: (message) => game.audit(message, true),
});
function shutdown(): void {
  scenarios.close();
  game.close();
  nui.close();
  devcon?.close();
}
let stopped = false;
on("onResourceStop", (name: string) => {
  if (name !== resource || stopped) return;
  stopped = true;
  shutdown();
  void endpoint
    .close()
    .catch((error: unknown) =>
      console.error(`[dolu_fivem_mcp] Shutdown failed: ${errorMessage(error)}`),
    );
});
void endpoint.listen().then(
  () => {
    console.info(startupMessage(config.port, token));
  },
  (error: unknown) => {
    shutdown();
    console.error(
      `[dolu_fivem_mcp] HTTP startup failed: ${errorMessage(error)}`,
    );
  },
);
