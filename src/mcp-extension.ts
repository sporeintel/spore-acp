import {
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  MCP_SERVERS_FILE_ENV_VAR,
  type PiMcpServerEntry,
  readMcpServersFile,
} from "./mcp-config.js";

export default function sporeAcpMcpExtension(pi: ExtensionAPI): void {
  const filePath = process.env[MCP_SERVERS_FILE_ENV_VAR]?.trim();
  if (!filePath) {
    return;
  }

  let servers: PiMcpServerEntry[];
  try {
    servers = readMcpServersFile(filePath);
  } catch (err) {
    process.stderr.write(
      `[spore-acp] failed to read MCP server config file: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return;
  }

  if (servers.length === 0) {
    return;
  }

  const needsToolSearch = servers.some((s) => s.config.exposure === "deferred");
  const needsCodemode = servers.some(
    (s) => s.config.exposure === "codemode" || s.config.exposure === undefined,
  );

  if (needsToolSearch) {
    createToolSearchExtension()(pi);
  }
  if (needsCodemode) {
    createCodemodeExtension()(pi);
  }

  createMcpExtension({
    loadConfig: () => ({
      servers: [],
      errors: [],
      autoEnableCodemode: needsCodemode,
    }),
    openUrl: () => {
      // Headless ACP sessions must not open interactive browser windows.
    },
  })(pi);

  for (const server of servers) {
    try {
      pi.registerMcpServer(server.name, server.config);
    } catch (err) {
      process.stderr.write(
        `[spore-acp] failed to register MCP server "${server.name}": ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
}
