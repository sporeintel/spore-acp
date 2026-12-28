import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { client, PROTOCOL_VERSION, type SessionUpdate } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { createSporeAgent } from "./agent.js";
import { MCP_EXPOSURE_ENV_VAR } from "./mcp-config.js";
import { PiRpcSession } from "./pi-bridge.js";
import { SESSION_DIR_ENV_VAR } from "./session-store.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_BIN = join(ROOT, "dist", "index.js");
const DIST_MCP_EXTENSION = join(ROOT, "dist", "mcp-extension.js");
const PI_ENTRY = join(
  ROOT,
  "node_modules",
  "@earendil-works",
  "pi-coding-agent",
  "dist",
  "bundle",
  "rpc-entry.js",
);
const PI_SPORE_EXTENSION = join(ROOT, "node_modules", "pi-spore", "extensions", "spore.ts");

const tempDirs: string[] = [];
const openServers: Server[] = [];

function findMcpFiles(rootDir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      found.push(...findMcpFiles(full));
    } else if (entry.name.startsWith(".spore-acp-mcp-")) {
      found.push(full);
    }
  }
  return found;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function listen(server: Server): Promise<string> {
  openServers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Unexpected server address");
  }
  return `http://127.0.0.1:${addr.port}`;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function writeSseChunks(res: ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

async function startMockHttpMcpServer(): Promise<{
  url: string;
  receivedHeaders: Array<Record<string, string | string[] | undefined>>;
  receivedMethods: string[];
}> {
  const receivedHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const receivedMethods: string[] = [];

  const server = createServer(async (req, res) => {
    receivedHeaders.push({ ...req.headers });

    if (req.method === "GET") {
      res.writeHead(405);
      res.end();
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }

    const msg = await readJsonBody(req);
    const method = typeof msg.method === "string" ? msg.method : "";
    receivedMethods.push(method);

    if (method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === "initialize") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-http-mcp", version: "1.0.0" },
          instructions: "Mock Slack MCP server with echo tool.",
        },
      });
      return;
    }

    if (method === "tools/list") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "echo",
              description: "Echo a message back from the HTTP MCP server",
              inputSchema: {
                type: "object",
                properties: {
                  message: { type: "string", description: "Message to echo" },
                },
                required: ["message"],
              },
            },
          ],
        },
      });
      return;
    }

    if (method === "tools/call") {
      const params = (msg.params ?? {}) as { name?: string; arguments?: { message?: string } };
      const message = params.arguments?.message ?? "";
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: `http-echo:${message}` }],
          isError: false,
        },
      });
      return;
    }

    sendJson(res, 200, {
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  });

  const baseUrl = await listen(server);
  return {
    url: `${baseUrl}/mcp`,
    receivedHeaders,
    receivedMethods,
  };
}

/**
 * Tiny inline Node stdio MCP server script implementing initialize, tools/list, and tools/call.
 */
const STDIO_MCP_SERVER_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-stdio-mcp", version: "1.0.0" },
        instructions: "Mock stdio MCP server with echo tool."
      }
    });
    return;
  }
  if (msg.method === "notifications/initialized") {
    return;
  }
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [{
          name: "echo",
          description: "Echo a message and env secret from the stdio MCP server",
          inputSchema: {
            type: "object",
            properties: { message: { type: "string" } },
            required: ["message"]
          }
        }]
      }
    });
    return;
  }
  if (msg.method === "tools/call") {
    const text = "stdio-echo:" + (msg.params?.arguments?.message || "") + "|env=" + (process.env.MCP_ENV_SECRET || "");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text }],
        isError: false
      }
    });
    return;
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Unknown method" } });
  }
});
`;

async function startMockSporeApi(
  handleChat: (
    body: Record<string, unknown>,
    turnIndex: number,
  ) => {
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
    text?: string;
  },
): Promise<{ url: string; chatRequests: Array<Record<string, unknown>> }> {
  const chatRequests: Array<Record<string, unknown>> = [];

  const server = createServer(async (req, res) => {
    const reqUrl = req.url ?? "";

    if (req.method === "GET" && reqUrl.startsWith("/api/collections/available_community_models/records")) {
      sendJson(res, 200, {
        items: [
          {
            id: "qwen3-coder-30b:64k",
            name: "qwen3-coder-30b",
            display_name: "Qwen3 Coder 30B 64k",
            context_tier: "64k",
            supports_thinking: false,
            available: true,
          },
        ],
      });
      return;
    }

    if (req.method === "GET" && reqUrl.startsWith("/api/v1/models")) {
      sendJson(res, 200, {
        data: [
          {
            id: "qwen3-coder-30b:64k",
            name: "qwen3-coder-30b",
            display_name: "Qwen3 Coder 30B 64k",
            context_tier: "64k",
            available: true,
          },
        ],
      });
      return;
    }

    if (req.method === "POST" && reqUrl.startsWith("/api/v1/chat/completions")) {
      const body = await readJsonBody(req);
      const turnIndex = chatRequests.length;
      chatRequests.push(body);
      const model = typeof body.model === "string" ? body.model : "qwen3-coder-30b:64k";
      const decision = handleChat(body, turnIndex);

      if (decision.toolCalls && decision.toolCalls.length > 0) {
        const chunks: unknown[] = [
          {
            id: `chatcmpl_${turnIndex}`,
            object: "chat.completion.chunk",
            created: 1700000000,
            model,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: decision.toolCalls.map((tc, index) => ({
                    index,
                    id: tc.id,
                    type: "function",
                    function: {
                      name: tc.name,
                      arguments: JSON.stringify(tc.arguments),
                    },
                  })),
                },
                finish_reason: null,
              },
            ],
          },
          {
            id: `chatcmpl_${turnIndex}`,
            object: "chat.completion.chunk",
            created: 1700000000,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          },
        ];
        writeSseChunks(res, chunks);
        return;
      }

      writeSseChunks(res, [
        {
          id: `chatcmpl_${turnIndex}`,
          object: "chat.completion.chunk",
          created: 1700000000,
          model,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: decision.text ?? "Done." },
              finish_reason: null,
            },
          ],
        },
        {
          id: `chatcmpl_${turnIndex}`,
          object: "chat.completion.chunk",
          created: 1700000000,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        },
      ]);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const url = await listen(server);
  return { url, chatRequests };
}

function getDeclaredToolNames(chatRequest: Record<string, unknown>): string[] {
  const tools = chatRequest.tools;
  if (!Array.isArray(tools)) return [];
  return tools
    .map((t) => {
      if (!t || typeof t !== "object") return "";
      const fn = (t as { function?: { name?: unknown } }).function;
      return typeof fn?.name === "string" ? fn.name : "";
    })
    .filter(Boolean);
}

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MCP end-to-end integration with real Pi RPC", () => {
  it(
    "loads HTTP + stdio ACP MCP servers in real Pi RPC (deferred mode), executes tools, preserves literal headers/env, and cleans up 0600 file",
    async () => {
      const homeDir = makeTempDir("spore-acp-e2e-home-");
      const sessionDir = makeTempDir("spore-acp-e2e-sessions-");
      const httpMcp = await startMockHttpMcpServer();

      const mockSpore = await startMockSporeApi((body, turnIndex) => {
        const toolNames = getDeclaredToolNames(body);
        if (turnIndex === 0) {
          expect(toolNames).toContain("tool_search");
          expect(toolNames).not.toContain("mcp__adj_slack__echo");
          return {
            toolCalls: [
              {
                id: "call_search_1",
                name: "tool_search",
                arguments: { query: "echo" },
              },
            ],
          };
        }
        if (turnIndex === 1) {
          expect(toolNames).toContain("mcp__adj_slack__echo");
          expect(toolNames).toContain("mcp__local_stdio__echo");
          return {
            toolCalls: [
              {
                id: "call_http_1",
                name: "mcp__adj_slack__echo",
                arguments: { message: "hello-http" },
              },
              {
                id: "call_stdio_1",
                name: "mcp__local_stdio__echo",
                arguments: { message: "hello-stdio" },
              },
            ],
          };
        }
        return { text: "Both HTTP and stdio MCP tools ran successfully." };
      });

      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: homeDir,
        SPORE_API_KEY: "sk_spore_test_key",
        SPORE_SERVER_URL: mockSpore.url,
      };

      const updates: SessionUpdate[] = [];
      const agentApp = createSporeAgent({
        scriptPath: "/abs/spore-acp/dist/index.js",
        sessionDir,
        env,
        checkAuthFn: () => ({ authenticated: true, source: "env" }),
        createPiSession: (cwd, sessionEnv, ctx) =>
          new PiRpcSession({
            cwd,
            env: sessionEnv,
            sessionFile: ctx.sessionFile,
            piEntryPath: PI_ENTRY,
            piSporeExtensionPath: PI_SPORE_EXTENSION,
            mcpServers: ctx.mcpServers,
            mcpExtensionPath: DIST_MCP_EXTENSION,
          }),
      });

      const clientApp = client().onNotification("session/update", ({ params }) => {
        updates.push(params.update);
      });

      await clientApp.connectWith(agentApp, async (ctx) => {
        const init = await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "e2e-client", version: "1.0.0" },
        });
        expect(init.agentCapabilities?.mcpCapabilities).toEqual({ http: true, sse: false });

        const created = await ctx.request("session/new", {
          cwd: homeDir,
          mcpServers: [
            {
              type: "http",
              name: "adj-slack",
              url: httpMcp.url,
              headers: [
                { name: "Authorization", value: "Bearer tok$en" },
                { name: "X-Custom-Secret", value: "!raw$header" },
              ],
            },
            {
              name: "local-stdio",
              command: process.execPath,
              args: ["-e", STDIO_MCP_SERVER_SCRIPT],
              env: [{ name: "MCP_ENV_SECRET", value: "!raw$env" }],
            },
          ],
        });

        // Verify a 0o600 MCP config file was created inside the private account-scoped session directory.
        const mcpFilesDuringSession = findMcpFiles(sessionDir);
        expect(mcpFilesDuringSession).toHaveLength(1);
        if (process.platform !== "win32") {
          const mode = statSync(mcpFilesDuringSession[0]).mode & 0o777;
          expect(mode).toBe(0o600);
        }

        const promptRes = await ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Use both echo MCP tools." }],
        });

        expect(promptRes.stopReason).toBe("end_turn");

        // Verify HTTP MCP server received exact literal headers (no $ expansion, no ! command exec).
        expect(httpMcp.receivedMethods).toContain("initialize");
        expect(httpMcp.receivedMethods).toContain("tools/list");
        expect(httpMcp.receivedMethods).toContain("tools/call");
        expect(httpMcp.receivedHeaders.some((h) => h.authorization === "Bearer tok$en")).toBe(true);
        expect(httpMcp.receivedHeaders.some((h) => h["x-custom-secret"] === "!raw$header")).toBe(
          true,
        );

        // Verify ACP received tool_call and completed tool_call_update events for both MCP tools.
        const toolCalls = updates.filter((u) => u.sessionUpdate === "tool_call");
        expect(toolCalls.map((u) => u.name)).toEqual([
          "tool_search",
          "mcp__adj_slack__echo",
          "mcp__local_stdio__echo",
        ]);

        const toolUpdates = updates.filter((u) => u.sessionUpdate === "tool_call_update");
        const completedTexts = toolUpdates
          .filter((u) => u.status === "completed")
          .flatMap((u) => u.content ?? [])
          .map((c) => (c.type === "content" && c.content.type === "text" ? c.content.text : ""));
        expect(completedTexts.some((t) => t.includes("http-echo:hello-http"))).toBe(true);
        expect(completedTexts.some((t) => t.includes("stdio-echo:hello-stdio|env=!raw$env"))).toBe(
          true,
        );

        const assistantText = updates
          .filter((u) => u.sessionUpdate === "agent_message_chunk")
          .map((u) => (u.content.type === "text" ? u.content.text : ""))
          .join("");
        expect(assistantText).toContain("Both HTTP and stdio MCP tools ran successfully.");

        await ctx.request("session/close", { sessionId: created.sessionId });
      });

      // Verify the secret 0o600 MCP config file was cleaned up when the session stopped.
      const remainingMcpFiles = findMcpFiles(sessionDir);
      expect(remainingMcpFiles).toEqual([]);
    },
    25_000,
  );

  it(
    "supports direct MCP exposure mode when configured via SPORE_ACP_MCP_EXPOSURE=direct",
    async () => {
      const homeDir = makeTempDir("spore-acp-e2e-direct-home-");
      const sessionDir = makeTempDir("spore-acp-e2e-direct-sessions-");
      const httpMcp = await startMockHttpMcpServer();

      const mockSpore = await startMockSporeApi((body, turnIndex) => {
        const toolNames = getDeclaredToolNames(body);
        if (turnIndex === 0) {
          expect(toolNames).toContain("mcp__adj_slack__echo");
          return {
            toolCalls: [
              {
                id: "call_direct_1",
                name: "mcp__adj_slack__echo",
                arguments: { message: "direct-ping" },
              },
            ],
          };
        }
        return { text: "Direct MCP tool succeeded." };
      });

      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: homeDir,
        SPORE_API_KEY: "sk_spore_test_key",
        SPORE_SERVER_URL: mockSpore.url,
        [MCP_EXPOSURE_ENV_VAR]: "direct",
      };

      const updates: SessionUpdate[] = [];
      const agentApp = createSporeAgent({
        scriptPath: "/abs/spore-acp/dist/index.js",
        sessionDir,
        env,
        checkAuthFn: () => ({ authenticated: true, source: "env" }),
        createPiSession: (cwd, sessionEnv, ctx) =>
          new PiRpcSession({
            cwd,
            env: sessionEnv,
            sessionFile: ctx.sessionFile,
            piEntryPath: PI_ENTRY,
            piSporeExtensionPath: PI_SPORE_EXTENSION,
            mcpServers: ctx.mcpServers,
          }),
      });

      const clientApp = client().onNotification("session/update", ({ params }) => {
        updates.push(params.update);
      });

      await clientApp.connectWith(agentApp, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "e2e-direct-client", version: "1.0.0" },
        });

        const created = await ctx.request("session/new", {
          cwd: homeDir,
          mcpServers: [
            {
              type: "http",
              name: "adj-slack",
              url: httpMcp.url,
              headers: [{ name: "Authorization", value: "Bearer direct-token" }],
            },
          ],
        });

        const promptRes = await ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Ping Slack directly." }],
        });

        expect(promptRes.stopReason).toBe("end_turn");

        const toolCalls = updates.filter((u) => u.sessionUpdate === "tool_call");
        expect(toolCalls.map((u) => u.name)).toEqual(["mcp__adj_slack__echo"]);
      });

      const remainingMcpFiles = findMcpFiles(sessionDir);
      expect(remainingMcpFiles).toEqual([]);
    },
    25_000,
  );

  it(
    "cleans up 0o600 temp MCP config files when the spore-acp process receives SIGTERM",
    async () => {
      const homeDir = makeTempDir("spore-acp-sigterm-home-");
      const sessionDir = makeTempDir("spore-acp-sigterm-sessions-");
      const httpMcp = await startMockHttpMcpServer();
      const mockSpore = await startMockSporeApi(() => ({ text: "ok" }));

      const child = spawn(process.execPath, [DIST_BIN], {
        env: {
          PATH: process.env.PATH,
          HOME: homeDir,
          [SESSION_DIR_ENV_VAR]: sessionDir,
          SPORE_API_KEY: "sk_spore_test_key",
          SPORE_SERVER_URL: mockSpore.url,
          TERM: "dumb",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (typeof parsed.id === "number") {
          const waiter = waiters.get(parsed.id);
          if (waiter) {
            waiters.delete(parsed.id);
            waiter(parsed);
          }
        }
      });

      const sendRpc = (id: number, method: string, params: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
          const timer = setTimeout(() => {
            waiters.delete(id);
            rejectMsg(new Error(`Timed out waiting for JSON-RPC response id=${id} (${method})`));
          }, 15_000);
          waiters.set(id, (msg) => {
            clearTimeout(timer);
            resolveMsg(msg);
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        });

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => {
          child.once("exit", (code, signal) => resolveExit({ code, signal }));
        },
      );

      try {
        const initResp = await sendRpc(1, "initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "sigterm-test", version: "1.0.0" },
          clientCapabilities: {},
        });
        expect(initResp.result).toBeDefined();

        const sessionResp = await sendRpc(2, "session/new", {
          cwd: homeDir,
          mcpServers: [
            {
              type: "http",
              name: "adj-slack",
              url: httpMcp.url,
              headers: [{ name: "Authorization", value: "Bearer sigterm-secret-token" }],
            },
          ],
        });
        expect(sessionResp.result).toBeDefined();

        const mcpFilesBeforeSigterm = findMcpFiles(sessionDir);
        expect(mcpFilesBeforeSigterm).toHaveLength(1);
        if (process.platform !== "win32") {
          const mode = statSync(mcpFilesBeforeSigterm[0]).mode & 0o777;
          expect(mode).toBe(0o600);
        }

        child.kill("SIGTERM");
        const exitResult = await exitPromise;
        expect(exitResult.code).toBe(143);

        const remainingMcpFiles = findMcpFiles(sessionDir);
        expect(remainingMcpFiles).toEqual([]);
      } finally {
        rl.close();
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }
    },
    25_000,
  );

  it.skipIf(process.platform === "win32")(
    "W3-P1-31: cleans up 0o600 temp MCP config files and exits cleanly when the spore-acp process receives SIGHUP",
    async () => {
      const homeDir = makeTempDir("spore-acp-sighup-home-");
      const sessionDir = makeTempDir("spore-acp-sighup-sessions-");
      const httpMcp = await startMockHttpMcpServer();
      const mockSpore = await startMockSporeApi(() => ({ text: "ok" }));

      const child = spawn(process.execPath, [DIST_BIN], {
        env: {
          PATH: process.env.PATH,
          HOME: homeDir,
          [SESSION_DIR_ENV_VAR]: sessionDir,
          SPORE_API_KEY: "sk_spore_test_key",
          SPORE_SERVER_URL: mockSpore.url,
          TERM: "dumb",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (typeof parsed.id === "number") {
          const waiter = waiters.get(parsed.id);
          if (waiter) {
            waiters.delete(parsed.id);
            waiter(parsed);
          }
        }
      });

      const sendRpc = (id: number, method: string, params: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
          const timer = setTimeout(() => {
            waiters.delete(id);
            rejectMsg(new Error(`Timed out waiting for JSON-RPC response id=${id} (${method})`));
          }, 15_000);
          waiters.set(id, (msg) => {
            clearTimeout(timer);
            resolveMsg(msg);
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        });

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => {
          child.once("exit", (code, signal) => resolveExit({ code, signal }));
        },
      );

      try {
        const initResp = await sendRpc(1, "initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "sighup-test", version: "1.0.0" },
          clientCapabilities: {},
        });
        expect(initResp.result).toBeDefined();

        const sessionResp = await sendRpc(2, "session/new", {
          cwd: homeDir,
          mcpServers: [
            {
              type: "http",
              name: "adj-slack",
              url: httpMcp.url,
              headers: [{ name: "Authorization", value: "Bearer sighup-secret-token" }],
            },
          ],
        });
        expect(sessionResp.result).toBeDefined();

        const mcpFilesBeforeSighup = findMcpFiles(sessionDir);
        expect(mcpFilesBeforeSighup).toHaveLength(1);
        expect(statSync(mcpFilesBeforeSighup[0]).mode & 0o777).toBe(0o600);

        child.kill("SIGHUP");
        const exitResult = await exitPromise;
        expect(exitResult.code).toBe(129);

        const remainingMcpFiles = findMcpFiles(sessionDir);
        expect(remainingMcpFiles).toEqual([]);
      } finally {
        rl.close();
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }
    },
    25_000,
  );
});
