import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { client, type McpServer, PROTOCOL_VERSION, type SessionUpdate } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_VERSION,
  createSporeAgent,
  formatModelLabel,
  TERMINAL_AUTH_METHOD_ID,
} from "./agent.js";
import {
  DAEMON_TOKEN_FILENAME,
  DEFAULT_DIRECT_URL,
  DEFAULT_ELP_URL,
  PROXY_KEYS_FILENAME,
  saveSporeConfigAtomic,
} from "./auth.js";
import type { PiMcpServerEntry } from "./mcp-config.js";
import {
  buildPiRpcArgs,
  type PiEventListener,
  type PiModelInfo,
  type PiSession,
  type PiSessionMessage,
  type PiSessionState,
  readPiSessionMessagesFromFile,
} from "./pi-bridge.js";
import { SessionStore } from "./session-store.js";
import type { PiImageContent } from "./translate.js";

const tempDirs: string[] = [];

function makeSessionDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spore-acp-agent-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

class MockPiSession implements PiSession {
  public started = false;
  public stopped = false;
  public running = false;
  public lastPrompt: { message: string; images?: PiImageContent[] } | null = null;
  public currentModel: PiModelInfo = {
    provider: "spore",
    id: "qwen3-coder-30b:64k",
    name: "Qwen3 Coder 30B 64k",
  };
  public availableModels: PiModelInfo[] = [
    this.currentModel,
    { provider: "spore", id: "qwen3-4b-2507:8k", name: "Qwen3 4B 8k" },
    {
      provider: "spore",
      id: "qwen4-35b-a3b:128k:personal",
      name: "Qwen4 35B A3B (personal)",
    },
  ];
  public currentThinkingLevel = "medium";
  public holdTurnForCancel = false;
  public readonly sessionFile?: string;
  public setModelCalls: Array<{ provider: string; modelId: string }> = [];
  private listeners = new Set<PiEventListener>();

  constructor(options: { sessionFile?: string } = {}) {
    this.sessionFile = options.sessionFile;
  }

  async start(): Promise<void> {
    this.started = true;
    this.running = true;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.running = false;
  }

  isRunning(): boolean {
    return this.running;
  }

  simulateProcessExit(code = 137): void {
    this.running = false;
    this.emit({ type: "process_exit", code, signal: null });
  }

  onEvent(listener: PiEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async getState(): Promise<PiSessionState> {
    return {
      model: this.currentModel,
      thinkingLevel: this.currentThinkingLevel,
      isStreaming: false,
      sessionFile: this.sessionFile,
    };
  }

  async getMessages(): Promise<PiSessionMessage[]> {
    if (!this.sessionFile) {
      return [];
    }
    return readPiSessionMessagesFromFile(this.sessionFile);
  }

  async getAvailableModels(): Promise<PiModelInfo[]> {
    return this.availableModels;
  }

  async getAvailableThinkingLevels(): Promise<string[]> {
    return ["off", "low", "medium", "high"];
  }

  async setModel(provider: string, modelId: string): Promise<PiModelInfo> {
    this.setModelCalls.push({ provider, modelId });
    const known = this.availableModels.find((m) => m.id === modelId);
    this.currentModel = known ?? { provider, id: modelId, name: modelId };
    return this.currentModel;
  }

  async setThinkingLevel(level: string): Promise<void> {
    this.currentThinkingLevel = level;
  }

  async prompt(message: string, images?: PiImageContent[]): Promise<void> {
    this.lastPrompt = { message, images };
    if (this.holdTurnForCancel) {
      return;
    }

    if (this.sessionFile) {
      const userContent =
        images && images.length > 0
          ? [{ type: "text", text: message }, ...images]
          : message;
      this.appendMessage({ role: "user", content: userContent });
      this.appendMessage({
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Checking files" },
          {
            type: "toolCall",
            id: "call_1",
            name: "bash",
            arguments: { command: "echo hi" },
          },
        ],
      });
      this.appendMessage({
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "bash",
        content: [{ type: "text", text: "hi\n" }],
        isError: false,
      });
      this.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "All done!" }],
      });
    }

    queueMicrotask(() => {
      this.emit({
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", delta: "Checking files" },
      });
      this.emit({
        type: "tool_execution_start",
        toolCallId: "call_1",
        toolName: "bash",
        args: { command: "echo hi" },
      });
      this.emit({
        type: "tool_execution_end",
        toolCallId: "call_1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "hi\n" }] },
        isError: false,
      });
      this.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "All done!" },
      });
      this.emit({ type: "agent_settled", aborted: false });
    });
  }

  async abort(): Promise<void> {
    queueMicrotask(() => {
      this.emit({ type: "agent_settled", aborted: true });
    });
  }

  private appendMessage(message: PiSessionMessage): void {
    if (!this.sessionFile) return;
    appendFileSync(
      this.sessionFile,
      `${JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message })}\n`,
      "utf8",
    );
  }

  private emit(event: Record<string, unknown>): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

describe("Spore ACP agent", () => {
  it("builds Pi RPC args with --session when sessionFile is set and --no-session otherwise", () => {
    expect(
      buildPiRpcArgs({
        piEntry: "/pi/rpc-entry.js",
        extPath: "/pi-spore/spore.ts",
        sessionFile: "/tmp/sessions/abc.jsonl",
      }),
    ).toEqual([
      "/pi/rpc-entry.js",
      "--mode",
      "rpc",
      "--session",
      "/tmp/sessions/abc.jsonl",
      "--no-extensions",
      "-e",
      "/pi-spore/spore.ts",
    ]);

    expect(
      buildPiRpcArgs({
        piEntry: "/pi/rpc-entry.js",
        extPath: "/pi-spore/spore.ts",
      }),
    ).toEqual([
      "/pi/rpc-entry.js",
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      "-e",
      "/pi-spore/spore.ts",
    ]);

    expect(
      buildPiRpcArgs({
        piEntry: "/pi/rpc-entry.js",
        extPath: "/pi-spore/spore.ts",
        sessionFile: "/tmp/sessions/abc.jsonl",
        mcpExtensionPath: "/spore-acp/dist/mcp-extension.js",
      }),
    ).toEqual([
      "/pi/rpc-entry.js",
      "--mode",
      "rpc",
      "--session",
      "/tmp/sessions/abc.jsonl",
      "--no-extensions",
      "-e",
      "/pi-spore/spore.ts",
      "-e",
      "/spore-acp/dist/mcp-extension.js",
    ]);
  });

  it("handles initialize (with load/resume capabilities), configOptions, streaming prompt with images, and cancel", async () => {
    const sessionDir = makeSessionDir();
    const mockPi = new MockPiSession();
    const receivedUpdates: SessionUpdate[] = [];

    const agentApp = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: () => mockPi,
    });

    const clientApp = client().onNotification("session/update", ({ params }) => {
      receivedUpdates.push(params.update);
    });

    await clientApp.connectWith(agentApp, async (ctx) => {
      const init = await ctx.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "test-client", version: "0.0.1" },
      });

      expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(init.agentInfo?.name).toBe("spore-acp");
      expect(init.agentInfo?.version).toBe(AGENT_VERSION);
      expect(init.agentCapabilities?.loadSession).toBe(true);
      expect(init.agentCapabilities?.mcpCapabilities).toEqual({ http: true, sse: false });
      expect(init.agentCapabilities?.sessionCapabilities?.resume).toEqual({});
      expect(init.agentCapabilities?.sessionCapabilities?.list).toEqual({});
      expect(init.agentCapabilities?.promptCapabilities?.image).toBe(true);
      expect(init.agentCapabilities?.promptCapabilities?.embeddedContext).toBe(true);
      const firstAuth = init.authMethods?.[0];
      expect(firstAuth?.id).toBe(TERMINAL_AUTH_METHOD_ID);
      expect(firstAuth && "type" in firstAuth ? firstAuth.type : undefined).toBe("terminal");

      const created = await ctx.request("session/new", {
        cwd: process.cwd(),
        mcpServers: [],
      });
      expect(mockPi.started).toBe(true);
      expect(created.configOptions?.map((o) => o.id)).toEqual(["model", "thought_level"]);

      const updated = await ctx.request("session/set_config_option", {
        sessionId: created.sessionId,
        configId: "model",
        value: "qwen3-4b-2507:8k",
      });
      const modelOption = updated.configOptions.find((o) => o.id === "model");
      expect(modelOption?.type === "select" ? modelOption.currentValue : null).toBe(
        "qwen3-4b-2507:8k",
      );

      const promptRes = await ctx.request("session/prompt", {
        sessionId: created.sessionId,
        prompt: [
          { type: "text", text: "Look at this image" },
          { type: "image", data: "aW1n", mimeType: "image/png" },
        ],
      });
      expect(promptRes.stopReason).toBe("end_turn");
      expect(mockPi.lastPrompt?.images).toEqual([
        { type: "image", data: "aW1n", mimeType: "image/png" },
      ]);
      expect(receivedUpdates.map((u) => u.sessionUpdate)).toEqual([
        "agent_thought_chunk",
        "tool_call",
        "tool_call_update",
        "agent_message_chunk",
      ]);

      // Verify cancel aborts cleanly without crashing the session.
      mockPi.holdTurnForCancel = true;
      const cancelPromise = ctx.request("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "Long running turn" }],
      });
      await new Promise((r) => setTimeout(r, 10));
      await ctx.notify("session/cancel", { sessionId: created.sessionId });
      const cancelledRes = await cancelPromise;
      expect(cancelledRes.stopReason).toBe("cancelled");

      // Subsequent prompt still works in the same session.
      mockPi.holdTurnForCancel = false;
      const followUp = await ctx.request("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "Still alive?" }],
      });
      expect(followUp.stopReason).toBe("end_turn");
    });

    expect(mockPi.stopped).toBe(true);
  });

  it("persists sessions across agent restarts and replays history with preserved model on session/load", async () => {
    const sessionDir = makeSessionDir();
    const spawnedSessionFiles: string[] = [];
    const createdPis: MockPiSession[] = [];
    let persistedSessionId = "";

    // Process 1: create session, select model & thinking level, run a turn, then tear down.
    const agent1 = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: (_cwd, _env, ctx) => {
        spawnedSessionFiles.push(ctx.sessionFile);
        const pi = new MockPiSession({ sessionFile: ctx.sessionFile });
        createdPis.push(pi);
        return pi;
      },
    });

    const client1 = client().onNotification("session/update", () => {});
    await client1.connectWith(agent1, async (ctx) => {
      await ctx.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "test-client", version: "0.0.1" },
      });

      const created = await ctx.request("session/new", {
        cwd: process.cwd(),
        mcpServers: [],
      });
      persistedSessionId = created.sessionId;

      await ctx.request("session/set_config_option", {
        sessionId: persistedSessionId,
        configId: "model",
        value: "qwen4-35b-a3b:128k:personal",
      });
      await ctx.request("session/set_config_option", {
        sessionId: persistedSessionId,
        configId: "thought_level",
        value: "high",
      });

      const res = await ctx.request("session/prompt", {
        sessionId: persistedSessionId,
        prompt: [{ type: "text", text: "First turn" }],
      });
      expect(res.stopReason).toBe("end_turn");
    });

    expect(createdPis[0]?.stopped).toBe(true);

    // Process 2: brand-new agent instance loads the persisted session via session/load.
    const replayedUpdates: SessionUpdate[] = [];
    const agent2 = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: (_cwd, _env, ctx) => {
        spawnedSessionFiles.push(ctx.sessionFile);
        const pi = new MockPiSession({ sessionFile: ctx.sessionFile });
        createdPis.push(pi);
        return pi;
      },
    });

    const client2 = client().onNotification("session/update", ({ params }) => {
      replayedUpdates.push(params.update);
    });

    await client2.connectWith(agent2, async (ctx) => {
      await ctx.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "test-client", version: "0.0.1" },
      });

      const loaded = await ctx.request("session/load", {
        sessionId: persistedSessionId,
        cwd: process.cwd(),
        mcpServers: [],
      });

      // Same Pi session JSONL file reused across processes.
      expect(spawnedSessionFiles).toHaveLength(2);
      expect(spawnedSessionFiles[1]).toBe(spawnedSessionFiles[0]);

      // Preserved model & thinking level restored on Pi and returned in LoadSessionResponse.
      const modelOption = loaded.configOptions?.find((o) => o.id === "model");
      const thinkingOption = loaded.configOptions?.find((o) => o.id === "thought_level");
      expect(modelOption?.type === "select" ? modelOption.currentValue : null).toBe(
        "qwen4-35b-a3b:128k:personal",
      );
      expect(thinkingOption?.type === "select" ? thinkingOption.currentValue : null).toBe("high");
      expect(createdPis[1]?.currentModel.id).toBe("qwen4-35b-a3b:128k:personal");
      expect(createdPis[1]?.currentThinkingLevel).toBe("high");

      // Prior conversation turns were replayed before session/load resolved.
      expect(replayedUpdates.map((u) => u.sessionUpdate)).toEqual([
        "user_message_chunk",
        "agent_thought_chunk",
        "tool_call",
        "tool_call_update",
        "agent_message_chunk",
      ]);

      // Follow-up prompt works seamlessly on the loaded session.
      const followUp = await ctx.request("session/prompt", {
        sessionId: persistedSessionId,
        prompt: [{ type: "text", text: "Second turn after reload" }],
      });
      expect(followUp.stopReason).toBe("end_turn");
      expect(createdPis[1]?.lastPrompt?.message).toBe("Second turn after reload");
    });
  });

  it("resumes persisted sessions across restarts without replaying history on session/resume", async () => {
    const sessionDir = makeSessionDir();
    const spawnedSessionFiles: string[] = [];
    const createdPis: MockPiSession[] = [];
    let persistedSessionId = "";

    const agent1 = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: (_cwd, _env, ctx) => {
        spawnedSessionFiles.push(ctx.sessionFile);
        const pi = new MockPiSession({ sessionFile: ctx.sessionFile });
        createdPis.push(pi);
        return pi;
      },
    });

    const client1 = client().onNotification("session/update", () => {});
    await client1.connectWith(agent1, async (ctx) => {
      await ctx.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "test-client", version: "0.0.1" },
      });

      const created = await ctx.request("session/new", {
        cwd: process.cwd(),
        mcpServers: [],
      });
      persistedSessionId = created.sessionId;

      await ctx.request("session/set_config_option", {
        sessionId: persistedSessionId,
        configId: "model",
        value: "qwen4-35b-a3b:128k:personal",
      });

      const res = await ctx.request("session/prompt", {
        sessionId: persistedSessionId,
        prompt: [{ type: "text", text: "Hello before idle" }],
      });
      expect(res.stopReason).toBe("end_turn");
    });

    const updatesDuringResume: SessionUpdate[] = [];
    const agent2 = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: (_cwd, _env, ctx) => {
        spawnedSessionFiles.push(ctx.sessionFile);
        const pi = new MockPiSession({ sessionFile: ctx.sessionFile });
        createdPis.push(pi);
        return pi;
      },
    });

    const client2 = client().onNotification("session/update", ({ params }) => {
      updatesDuringResume.push(params.update);
    });

    await client2.connectWith(agent2, async (ctx) => {
      await ctx.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "test-client", version: "0.0.1" },
      });

      const resumed = await ctx.request("session/resume", {
        sessionId: persistedSessionId,
        cwd: process.cwd(),
      });

      expect(spawnedSessionFiles).toHaveLength(2);
      expect(spawnedSessionFiles[1]).toBe(spawnedSessionFiles[0]);

      // Zero duplicate history replay during session/resume.
      expect(updatesDuringResume).toEqual([]);

      // Preserved model returned in ResumeSessionResponse.
      const modelOption = resumed.configOptions?.find((o) => o.id === "model");
      expect(modelOption?.type === "select" ? modelOption.currentValue : null).toBe(
        "qwen4-35b-a3b:128k:personal",
      );

      // Calling session/resume again on an already-active session reuses the running Pi process.
      await ctx.request("session/resume", {
        sessionId: persistedSessionId,
        cwd: process.cwd(),
      });
      expect(spawnedSessionFiles).toHaveLength(2);

      // Follow-up prompt works cleanly on the resumed session.
      const followUp = await ctx.request("session/prompt", {
        sessionId: persistedSessionId,
        prompt: [{ type: "text", text: "Follow-up after resume" }],
      });
      expect(followUp.stopReason).toBe("end_turn");
      expect(createdPis[1]?.lastPrompt?.message).toBe("Follow-up after resume");
      expect(updatesDuringResume.map((u) => u.sessionUpdate)).toEqual([
        "agent_thought_chunk",
        "tool_call",
        "tool_call_update",
        "agent_message_chunk",
      ]);
    });
  });

  it("rejects path-traversal sessionIds and returns sessionNotFound for unknown sessionIds", async () => {
    const sessionDir = makeSessionDir();
    const agentApp = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: (_cwd, _env, ctx) => new MockPiSession({ sessionFile: ctx.sessionFile }),
    });

    const clientApp = client().onNotification("session/update", () => {});

    await clientApp.connectWith(agentApp, async (ctx) => {
      await ctx.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "test-client", version: "0.0.1" },
      });

      await expect(
        ctx.request("session/load", {
          sessionId: "../evil",
          cwd: process.cwd(),
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32602 });

      await expect(
        ctx.request("session/resume", {
          sessionId: "../evil",
          cwd: process.cwd(),
        }),
      ).rejects.toMatchObject({ code: -32602 });

      await expect(
        ctx.request("session/load", {
          sessionId: "missing-session-123",
          cwd: process.cwd(),
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32002 });

      await expect(
        ctx.request("session/resume", {
          sessionId: "missing-session-123",
          cwd: process.cwd(),
        }),
      ).rejects.toMatchObject({ code: -32002 });
    });
  });

  it("forwards MCP servers on session/new, session/load, and session/resume without persisting secrets", async () => {
    const sessionDir = makeSessionDir();
    const receivedMcpConfigs: PiMcpServerEntry[][] = [];
    const createdPis: MockPiSession[] = [];
    let sessionId = "";

    const httpServer: McpServer = {
      type: "http",
      name: "adj-slack",
      url: "https://slack.example.com/mcp",
      headers: [{ name: "Authorization", value: "Bearer top-secret-slack-token" }],
    };
    const stdioServer: McpServer = {
      name: "local-tools",
      command: "/usr/local/bin/mcp-local",
      args: ["--stdio"],
      env: [{ name: "API_SECRET", value: "top-secret-env-value" }],
    };

    const agent1 = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: (_cwd, _env, ctx) => {
        receivedMcpConfigs.push(ctx.mcpServers);
        const pi = new MockPiSession({ sessionFile: ctx.sessionFile });
        createdPis.push(pi);
        return pi;
      },
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(agent1, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });

        const created = await ctx.request("session/new", {
          cwd: process.cwd(),
          mcpServers: [httpServer, stdioServer],
        });
        sessionId = created.sessionId;

        expect(receivedMcpConfigs).toHaveLength(1);
        expect(receivedMcpConfigs[0]).toEqual([
          {
            name: "adj-slack",
            config: {
              type: "http",
              url: "https://slack.example.com/mcp",
              headers: { Authorization: "Bearer top-secret-slack-token" },
              exposure: "deferred",
            },
          },
          {
            name: "local-tools",
            config: {
              type: "stdio",
              command: "/usr/local/bin/mcp-local",
              args: ["--stdio"],
              env: { API_SECRET: "top-secret-env-value" },
              exposure: "deferred",
            },
          },
        ]);

        // Session metadata on disk must NOT persist secret headers or env tokens.
        const rawMeta = readFileSync(
          new SessionStore({ dir: sessionDir }).forAccount("default_env").getMetadataPath(sessionId),
          "utf8",
        );
        expect(rawMeta).not.toContain("top-secret-slack-token");
        expect(rawMeta).not.toContain("top-secret-env-value");
        expect(rawMeta).not.toContain("adj-slack");

        // Resuming the already-running session with identical MCP servers reuses Pi.
        await ctx.request("session/resume", {
          sessionId,
          cwd: process.cwd(),
          mcpServers: [httpServer, stdioServer],
        });
        expect(receivedMcpConfigs).toHaveLength(1);
        expect(createdPis[0]?.stopped).toBe(false);

        // Resuming with updated MCP servers restarts Pi with the new server list.
        await ctx.request("session/resume", {
          sessionId,
          cwd: process.cwd(),
          mcpServers: [
            {
              type: "http",
              name: "adj-notion",
              url: "https://notion.example.com/mcp",
              headers: [{ name: "Authorization", value: "Bearer notion-token" }],
            },
          ],
        });
        expect(createdPis[0]?.stopped).toBe(true);
        expect(receivedMcpConfigs).toHaveLength(2);
        expect(receivedMcpConfigs[1]?.map((s) => s.name)).toEqual(["adj-notion"]);
      });

    // Process 2: session/load forwards incoming mcpServers into the newly spawned Pi session.
    const agent2 = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: (_cwd, _env, ctx) => {
        receivedMcpConfigs.push(ctx.mcpServers);
        const pi = new MockPiSession({ sessionFile: ctx.sessionFile });
        createdPis.push(pi);
        return pi;
      },
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(agent2, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });

        await ctx.request("session/load", {
          sessionId,
          cwd: process.cwd(),
          mcpServers: [httpServer],
        });

        expect(receivedMcpConfigs).toHaveLength(3);
        expect(receivedMcpConfigs[2]?.map((s) => s.name)).toEqual(["adj-slack"]);
      });
  });

  it("reads AGENT_VERSION dynamically from package.json", () => {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
    expect(AGENT_VERSION).toBe(pkg.version);
    expect(AGENT_VERSION.length).toBeGreaterThan(0);
  });

  it("keeps registry/agent.json version and package pin synced with package.json", () => {
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const pkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")) as {
      version: string;
    };
    const manifest = JSON.parse(
      readFileSync(join(rootDir, "registry", "agent.json"), "utf8"),
    ) as {
      version: string;
      distribution?: { npx?: { package?: string } };
    };
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.distribution?.npx?.package).toBe(`spore-acp@${pkg.version}`);
  });

  it("formats catalog, custom, and BYO model labels cleanly", () => {
    expect(
      formatModelLabel({
        provider: "spore",
        id: "qwen3-coder-30b:64k",
        name: "Qwen3 Coder 30B 64k",
      }),
    ).toBe("Qwen3 Coder 30B 64k");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "qwen4-35b-a3b:128k:personal",
        name: "Qwen4 35B A3B (personal)",
      }),
    ).toBe("Qwen4 35B A3B (128k · personal)");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "qwen3-coder-30b:64k:community",
        name: "Qwen3 Coder 30B (community)",
      }),
    ).toBe("Qwen3 Coder 30B (64k · community)");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "qwen4-35b-a3b:128k",
        name: "Qwen4 35B A3B (local)",
      }),
    ).toBe("Qwen4 35B A3B (128k · local)");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "local:my-gguf:32k",
        name: "My GGUF (local)",
      }),
    ).toBe("My GGUF (32k · local)");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "qwen4-35b-a3b:128k",
        name: "Qwen4 35B A3B 128k (local)",
      }),
    ).toBe("Qwen4 35B A3B 128k (local)");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "my-local-gguf",
        name: "My Local GGUF",
      }),
    ).toBe("My Local GGUF");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "my-local-gguf",
      }),
    ).toBe("my-local-gguf");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "local:llama-3.2-3b",
        name: "Llama 3.2 3B",
      }),
    ).toBe("Llama 3.2 3B");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "custom:my-model",
        name: "My Custom Model",
      }),
    ).toBe("My Custom Model");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "local:my-gguf:32k",
        name: "My GGUF",
      }),
    ).toBe("My GGUF (32k)");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "custom:my-gguf:64k:personal",
        name: "My GGUF (personal)",
      }),
    ).toBe("My GGUF (64k · personal)");
    expect(
      formatModelLabel({
        provider: "spore",
        id: "local:my-gguf:32k",
      }),
    ).toBe("local:my-gguf:32k");
  });

  it("supports ACP session/list with cwd filtering, updatedAt ordering, titles, and corrupt-file resilience", async () => {
    const sessionDir = makeSessionDir();
    const store = new SessionStore({ dir: sessionDir, accountId: "default_env" });

    const s1File = store.ensureSessionFile("sess-alpha");
    store.save({
      sessionId: "sess-alpha",
      sessionFile: s1File,
      cwd: "/workspace/alpha",
      modelId: "qwen3-coder-30b:64k",
      title: "Fix auth bug",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T02:00:00.000Z",
    });

    const s2File = store.ensureSessionFile("sess-beta");
    store.save({
      sessionId: "sess-beta",
      sessionFile: s2File,
      cwd: "/workspace/beta",
      modelId: "qwen3-coder-30b:64k",
      title: "Build dashboard",
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T05:00:00.000Z",
    });

    writeFileSync(join(store.getDir(), "broken.json"), "not-json", "utf8");

    const agentApp = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: (_cwd, _env, ctx) => new MockPiSession({ sessionFile: ctx.sessionFile }),
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(agentApp, async (ctx) => {
        const init = await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });
        expect(init.agentCapabilities?.sessionCapabilities).toEqual({ resume: {}, list: {} });

        const all = await ctx.request("session/list", {});
        expect(all.sessions).toEqual([
          {
            sessionId: "sess-beta",
            cwd: "/workspace/beta",
            updatedAt: "2026-01-02T05:00:00.000Z",
            title: "Build dashboard",
          },
          {
            sessionId: "sess-alpha",
            cwd: "/workspace/alpha",
            updatedAt: "2026-01-01T02:00:00.000Z",
            title: "Fix auth bug",
          },
        ]);

        const alphaOnly = await ctx.request("session/list", { cwd: "/workspace/alpha" });
        expect(alphaOnly.sessions).toEqual([
          {
            sessionId: "sess-alpha",
            cwd: "/workspace/alpha",
            updatedAt: "2026-01-01T02:00:00.000Z",
            title: "Fix auth bug",
          },
        ]);

        // New session gets its title derived from the first user prompt and appears first in session/list.
        const created = await ctx.request("session/new", {
          cwd: "/workspace/alpha",
          mcpServers: [],
        });
        await ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Explain the direct gateway architecture" }],
        });

        const afterPrompt = await ctx.request("session/list", { cwd: "/workspace/alpha" });
        expect(afterPrompt.sessions[0]?.sessionId).toBe(created.sessionId);
        expect(afterPrompt.sessions[0]?.title).toBe("Explain the direct gateway architecture");
      });
  });

  it("W2-P1-20: scopes DirectGateway child env to sk_local_ (never exporting daemon_token) and rejects daemon_token-only setups", async () => {
    const tempHome = makeSessionDir();
    const sessionDir = makeSessionDir();
    const dataDir = join(tempHome, "spore-data");
    mkdirSync(dataDir, { recursive: true });
    const daemonToken = "spore_daemon_auto_connect_secret";
    const scopedLocalKey = "sk_local_scoped_child_key_123";
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), `${daemonToken}\n`, "utf8");

    const env: NodeJS.ProcessEnv = {
      HOME: tempHome,
      SPORE_DATA_DIR: dataDir,
      SPORE_DIRECT_TOKEN: daemonToken,
    };

    // Case 1: Stale daemon_token file when DirectGateway is NOT running -> unauthenticated.
    const downAgent = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      env,
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:18791");
      },
      createPiSession: () => new MockPiSession(),
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(downAgent, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });
        const status = await ctx.request("auth/status", {});
        expect(status.state).toBe("unauthenticated");
        await expect(
          ctx.request("session/new", { cwd: tempHome, mcpServers: [] }),
        ).rejects.toMatchObject({ code: -32000 });
        await expect(ctx.request("session/list", {})).rejects.toMatchObject({ code: -32000 });
      });

    // Case 1b: Live DirectGateway with daemon_token ONLY (no proxy_keys.json sk_local_) -> fails closed!
    const daemonOnlyAgent = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      env,
      fetchImpl: async (url) => {
        expect(String(url)).toBe(`${DEFAULT_DIRECT_URL}/healthz`);
        return new Response(JSON.stringify({ ok: true, mode: "direct", status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      createPiSession: () => new MockPiSession(),
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(daemonOnlyAgent, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });
        await expect(
          ctx.request("session/new", { cwd: tempHome, mcpServers: [] }),
        ).rejects.toMatchObject({ code: -32000 });
      });

    // Provision scoped sk_local_ in proxy_keys.json.
    writeFileSync(
      join(dataDir, PROXY_KEYS_FILENAME),
      JSON.stringify({ local_api_key: scopedLocalKey }),
      "utf8",
    );

    // Case 2: Live DirectGateway -> zero-login authenticated and child receives sk_local_, NEVER daemon_token.
    let receivedEnv: NodeJS.ProcessEnv | undefined;
    let createdSessionFile = "";
    const liveAgent = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      env,
      fetchImpl: async (url) => {
        expect(String(url)).toBe(`${DEFAULT_DIRECT_URL}/healthz`);
        return new Response(JSON.stringify({ ok: true, mode: "direct", status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      createPiSession: (_cwd, sessionEnv, ctx) => {
        receivedEnv = sessionEnv;
        createdSessionFile = ctx.sessionFile;
        return new MockPiSession({ sessionFile: ctx.sessionFile });
      },
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(liveAgent, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });
        const status = await ctx.request("auth/status", {});
        expect(status.state).toBe("authenticated");

        const created = await ctx.request("session/new", { cwd: tempHome, mcpServers: [] });
        expect(receivedEnv?.SPORE_SERVER_URL).toBe(DEFAULT_DIRECT_URL);
        expect(receivedEnv?.SPORE_DAEMON_URL).toBe(DEFAULT_DIRECT_URL);
        expect(receivedEnv?.SPORE_DIRECT_GATEWAY).toBe("1");
        expect(receivedEnv?.SPORE_API_KEY).toBe(scopedLocalKey);
        expect(receivedEnv?.SPORE_API_KEY).not.toBe(daemonToken);
        expect(receivedEnv?.SPORE_DIRECT_TOKEN).toBeUndefined();
        // Caller env is never mutated and neither daemon_token nor scoped key is persisted in session metadata.
        expect(env.SPORE_API_KEY).toBeUndefined();
        expect(env.SPORE_DIRECT_GATEWAY).toBeUndefined();
        expect(env.SPORE_DAEMON_URL).toBeUndefined();
        const rawMeta = readFileSync(
          join(dirname(createdSessionFile), `${created.sessionId}.json`),
          "utf8",
        );
        expect(rawMeta).not.toContain(daemonToken);
        expect(rawMeta).not.toContain(scopedLocalKey);
      });

    // Case 3: Custom loopback DirectGateway port saved in spore.json uses scoped sk_local_.
    const customPortUrl = "http://127.0.0.1:28791";
    saveSporeConfigAtomic({ serverUrl: customPortUrl }, env);
    let customReceivedEnv: NodeJS.ProcessEnv | undefined;
    const customPortAgent = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      env,
      fetchImpl: async (url) => {
        expect(String(url)).toBe(`${customPortUrl}/healthz`);
        return new Response(JSON.stringify({ ok: true, mode: "direct", status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      createPiSession: (_cwd, sessionEnv, ctx) => {
        customReceivedEnv = sessionEnv;
        return new MockPiSession({ sessionFile: ctx.sessionFile });
      },
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(customPortAgent, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });
        await ctx.request("session/new", { cwd: tempHome, mcpServers: [] });
        expect(customReceivedEnv?.SPORE_SERVER_URL).toBe(customPortUrl);
        expect(customReceivedEnv?.SPORE_DAEMON_URL).toBe(customPortUrl);
        expect(customReceivedEnv?.SPORE_DIRECT_GATEWAY).toBe("1");
        expect(customReceivedEnv?.SPORE_API_KEY).toBe(scopedLocalKey);
        expect(customReceivedEnv?.SPORE_DIRECT_TOKEN).toBeUndefined();
      });
  });

  it("W2-P1-20: gates session/list and session/prompt on ensureAuthenticated and prunes cross-account sessions on switch and logout", async () => {
    const sessionDir = makeSessionDir();
    let currentAuth: { authenticated: boolean; source?: "env"; accountId?: string; reason?: "unauthenticated" } = {
      authenticated: false,
      reason: "unauthenticated",
    };
    const createdPis: MockPiSession[] = [];

    const agentApp = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => currentAuth,
      createPiSession: (_cwd, _env, ctx) => {
        const pi = new MockPiSession({ sessionFile: ctx.sessionFile });
        createdPis.push(pi);
        return pi;
      },
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(agentApp, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });

        // Unauthenticated session/list and session/prompt fail with AUTH_REQUIRED (-32000).
        await expect(ctx.request("session/list", {})).rejects.toMatchObject({ code: -32000 });
        await expect(
          ctx.request("session/prompt", {
            sessionId: "any-session",
            prompt: [{ type: "text", text: "hi" }],
          }),
        ).rejects.toMatchObject({ code: -32000 });

        // Account A creates a session and runs a prompt.
        currentAuth = { authenticated: true, source: "env", accountId: "user_alice" };
        const aliceCreated = await ctx.request("session/new", {
          cwd: "/workspace/shared",
          mcpServers: [],
        });
        await ctx.request("session/prompt", {
          sessionId: aliceCreated.sessionId,
          prompt: [{ type: "text", text: "Alice private prompt" }],
        });
        const aliceList = await ctx.request("session/list", {});
        expect(aliceList.sessions.map((s) => s.sessionId)).toEqual([aliceCreated.sessionId]);

        // Switching to Account B stops Alice's Pi process, prunes Alice's persisted sessions,
        // and blocks Account B from listing, prompting, or loading Alice's session.
        currentAuth = { authenticated: true, source: "env", accountId: "user_bob" };
        const bobList = await ctx.request("session/list", {});
        expect(bobList.sessions).toEqual([]);
        expect(createdPis[0]?.stopped).toBe(true);

        await expect(
          ctx.request("session/prompt", {
            sessionId: aliceCreated.sessionId,
            prompt: [{ type: "text", text: "Steal Alice session" }],
          }),
        ).rejects.toMatchObject({ code: -32002 });

        await expect(
          ctx.request("session/load", {
            sessionId: aliceCreated.sessionId,
            cwd: "/workspace/shared",
            mcpServers: [],
          }),
        ).rejects.toMatchObject({ code: -32002 });

        // Bob creates a session, then logs out -> session/prompt fails closed and Bob's sessions are pruned.
        const bobCreated = await ctx.request("session/new", {
          cwd: "/workspace/shared",
          mcpServers: [],
        });
        expect((await ctx.request("session/list", {})).sessions.map((s) => s.sessionId)).toEqual([
          bobCreated.sessionId,
        ]);

        currentAuth = { authenticated: false, reason: "unauthenticated" };
        await expect(
          ctx.request("session/prompt", {
            sessionId: bobCreated.sessionId,
            prompt: [{ type: "text", text: "After logout" }],
          }),
        ).rejects.toMatchObject({ code: -32000 });
        expect(createdPis[1]?.stopped).toBe(true);

        // Even if Bob signs back in later, sessions pruned on logout do not linger on disk.
        currentAuth = { authenticated: true, source: "env", accountId: "user_bob" };
        expect((await ctx.request("session/list", {})).sessions).toEqual([]);
      });
  });

  it("rejects concurrent session/prompt on the same session without overwriting activeTurn", async () => {
    const sessionDir = makeSessionDir();
    const mockPi = new MockPiSession();
    mockPi.holdTurnForCancel = true;

    const agentApp = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: () => mockPi,
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(agentApp, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });

        const created = await ctx.request("session/new", {
          cwd: process.cwd(),
          mcpServers: [],
        });

        const firstPrompt = ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "First active turn" }],
        });

        await new Promise((r) => setTimeout(r, 10));

        await expect(
          ctx.request("session/prompt", {
            sessionId: created.sessionId,
            prompt: [{ type: "text", text: "Second overlapping turn" }],
          }),
        ).rejects.toMatchObject({
          code: -32602,
          message: expect.stringContaining("A prompt is already active on this session"),
          data: { sessionId: created.sessionId },
        });

        expect(mockPi.lastPrompt?.message).toBe("First active turn");

        await ctx.notify("session/cancel", { sessionId: created.sessionId });
        const firstResult = await firstPrompt;
        expect(firstResult.stopReason).toBe("cancelled");

        mockPi.holdTurnForCancel = false;
        const nextResult = await ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Turn after settle" }],
        });
        expect(nextResult.stopReason).toBe("end_turn");
        expect(mockPi.lastPrompt?.message).toBe("Turn after settle");
      });
  });

  it("pins SPORE_SERVER_URL in child session env to the validated auth.serverUrl for non-ELP configs", async () => {
    const sessionDir = makeSessionDir();
    let receivedEnv: NodeJS.ProcessEnv | undefined;

    const agentApp = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      env: {
        SPORE_DAEMON_URL: "http://127.0.0.1:18791",
      },
      checkAuthFn: () => ({
        authenticated: true,
        source: "config",
        serverUrl: "http://127.0.0.1:28791",
        isElp: false,
        isDirectGateway: false,
        accountId: "acct_pinned_test",
      }),
      createPiSession: (_cwd, sessionEnv, ctx) => {
        receivedEnv = sessionEnv;
        return new MockPiSession({ sessionFile: ctx.sessionFile });
      },
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(agentApp, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });

        await ctx.request("session/new", {
          cwd: process.cwd(),
          mcpServers: [],
        });

        expect(receivedEnv?.SPORE_SERVER_URL).toBe("http://127.0.0.1:28791");
      });
  });

  it("W3-P0-5: preserves persisted and active sessions across transient DirectGateway and /v1/daemon/status blips and ELP blips", async () => {
    const tempHome = makeSessionDir();
    const sessionDir = makeSessionDir();
    const dataDir = join(tempHome, "spore-data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), "spore_daemon_blip_tok\n", "utf8");
    writeFileSync(
      join(dataDir, PROXY_KEYS_FILENAME),
      JSON.stringify({ local_api_key: "sk_local_blip_key" }),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      HOME: tempHome,
      SPORE_DATA_DIR: dataDir,
    };

    let mode: "healthy" | "healthz_down" | "status_down" = "healthy";
    const mockPi = new MockPiSession();

    const agentApp = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      env,
      fetchImpl: async (url) => {
        const target = String(url);
        if (target === `${DEFAULT_DIRECT_URL}/healthz`) {
          if (mode === "healthz_down") {
            throw new Error("connect ECONNREFUSED 127.0.0.1:18791");
          }
          return new Response(JSON.stringify({ ok: true, linked: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (target === `${DEFAULT_DIRECT_URL}/v1/daemon/status`) {
          if (mode === "status_down") {
            return new Response("busy", { status: 503 });
          }
          return new Response(
            JSON.stringify({ running: true, linked: true, user_id: "usr_alice" }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response("not found", { status: 404 });
      },
      createPiSession: () => mockPi,
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(agentApp, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });

        const created = await ctx.request("session/new", {
          cwd: tempHome,
          mcpServers: [],
        });

        // Start a long-running prompt so we also verify transient blips do not kill active Pi mid-turn.
        mockPi.holdTurnForCancel = true;
        const inFlightPrompt = ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Keep working through daemon blip" }],
        });
        await new Promise((r) => setTimeout(r, 10));

        // 1) DirectGateway /healthz fails during background auth/status and session/list.
        mode = "healthz_down";
        expect(await ctx.request("auth/status", {})).toEqual({ state: "unauthenticated" });
        await expect(ctx.request("session/list", {})).rejects.toMatchObject({ code: -32000 });
        expect(mockPi.stopped).toBe(false);

        // 2) /healthz recovers with linked: true, but /v1/daemon/status fails with 503.
        mode = "status_down";
        expect(await ctx.request("auth/status", {})).toEqual({ state: "unauthenticated" });
        await expect(ctx.request("session/list", {})).rejects.toMatchObject({ code: -32000 });
        expect(mockPi.stopped).toBe(false);

        // 3) Daemon fully recovers -> persisted session is STILL intact and active Pi stayed alive!
        mode = "healthy";
        expect(await ctx.request("auth/status", {})).toEqual({ state: "authenticated" });
        const listed = await ctx.request("session/list", {});
        expect(listed.sessions.map((s) => s.sessionId)).toEqual([created.sessionId]);
        expect(mockPi.stopped).toBe(false);

        await ctx.notify("session/cancel", { sessionId: created.sessionId });
        await expect(inFlightPrompt).resolves.toEqual({ stopReason: "cancelled" });
      });

    // Also verify elp_unavailable does not kill an active Pi session or wipe persisted sessions.
    const elpSessionDir = makeSessionDir();
    let elpAuth: {
      authenticated: boolean;
      source?: "env";
      accountId?: string;
      reason?: "elp_unavailable";
    } = { authenticated: true, source: "env", accountId: "user_elp_alice" };
    const elpPi = new MockPiSession();

    const elpAgent = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir: elpSessionDir,
      checkAuthFn: () => elpAuth,
      createPiSession: () => elpPi,
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(elpAgent, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });
        const created = await ctx.request("session/new", {
          cwd: tempHome,
          mcpServers: [],
        });

        elpPi.holdTurnForCancel = true;
        const turnPromise = ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "In flight during ELP blip" }],
        });
        await new Promise((r) => setTimeout(r, 10));

        elpAuth = { authenticated: false, reason: "elp_unavailable" };
        expect(await ctx.request("auth/status", {})).toEqual({ state: "unauthenticated" });
        await expect(ctx.request("session/list", {})).rejects.toMatchObject({ code: -32000 });
        expect(elpPi.stopped).toBe(false);

        elpAuth = { authenticated: true, source: "env", accountId: "user_elp_alice" };
        const listed = await ctx.request("session/list", {});
        expect(listed.sessions.map((s) => s.sessionId)).toEqual([created.sessionId]);

        await ctx.notify("session/cancel", { sessionId: created.sessionId });
        await expect(turnPromise).resolves.toEqual({ stopReason: "cancelled" });
      });
  });

  it("W3-P1-28: fails closed when no Spore models are available or Spore model activation fails (never falls back to third-party providers)", async () => {
    const sessionDir = makeSessionDir();

    // Case 1: Only third-party models returned by Pi -> must stop Pi and reject session/new.
    const thirdPartyOnlyPi = new MockPiSession();
    thirdPartyOnlyPi.currentModel = {
      provider: "anthropic",
      id: "claude-sonnet-4",
      name: "Claude Sonnet 4",
    };
    thirdPartyOnlyPi.availableModels = [
      { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
      { provider: "openai", id: "gpt-4.1", name: "GPT-4.1" },
    ];

    const emptyCatalogAgent = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: () => thirdPartyOnlyPi,
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(emptyCatalogAgent, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });
        await expect(
          ctx.request("session/new", { cwd: process.cwd(), mcpServers: [] }),
        ).rejects.toMatchObject({
          code: -32603,
          message: expect.stringContaining("No Spore models are currently available"),
        });
        expect(thirdPartyOnlyPi.stopped).toBe(true);
      });

    // Case 2: Spore models exist, Pi starts on a third-party model, and setModel("spore", ...) fails ->
    // must stop Pi and fail closed instead of silently running on the third-party default model.
    const failingSwitchPi = new MockPiSession();
    failingSwitchPi.currentModel = {
      provider: "anthropic",
      id: "claude-sonnet-4",
      name: "Claude Sonnet 4",
    };
    failingSwitchPi.availableModels = [
      { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
      { provider: "spore", id: "qwen3-coder-30b:64k", name: "Qwen3 Coder 30B 64k" },
    ];
    failingSwitchPi.setModel = async () => {
      throw new Error("model switch rejected");
    };

    const failedSwitchAgent = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir: makeSessionDir(),
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: () => failingSwitchPi,
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(failedSwitchAgent, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });
        await expect(
          ctx.request("session/new", { cwd: process.cwd(), mcpServers: [] }),
        ).rejects.toMatchObject({
          code: -32603,
          message: expect.stringContaining("Failed to activate a Spore model"),
        });
        expect(failingSwitchPi.stopped).toBe(true);
      });
  });

  it("W3-P1-29: settles in-flight session/prompt promises on abort failure/timeout, session/close, MCP restart, and cleanupAllSessions", async () => {
    // 1) session/cancel when pi.abort() fails/times out -> settles prompt as cancelled and stops hung Pi.
    {
      const sessionDir = makeSessionDir();
      const createdPis: MockPiSession[] = [];
      const agentApp = createSporeAgent({
        scriptPath: "/abs/spore-acp/dist/index.js",
        sessionDir,
        checkAuthFn: () => ({ authenticated: true, source: "env" }),
        createPiSession: (_cwd, _env, ctx) => {
          const pi = new MockPiSession({ sessionFile: ctx.sessionFile });
          createdPis.push(pi);
          return pi;
        },
      });

      await client()
        .onNotification("session/update", () => {})
        .connectWith(agentApp, async (ctx) => {
          await ctx.request("initialize", {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "test-client", version: "0.0.1" },
          });
          const created = await ctx.request("session/new", {
            cwd: process.cwd(),
            mcpServers: [],
          });

          const firstPi = createdPis[0]!;
          firstPi.holdTurnForCancel = true;
          firstPi.abort = async () => {
            throw new Error('Pi RPC command "abort" timed out after 50ms.');
          };

          const promptPromise = ctx.request("session/prompt", {
            sessionId: created.sessionId,
            prompt: [{ type: "text", text: "Hung turn" }],
          });
          await new Promise((r) => setTimeout(r, 10));

          await ctx.notify("session/cancel", { sessionId: created.sessionId });
          await expect(promptPromise).resolves.toEqual({ stopReason: "cancelled" });
          await new Promise((r) => setTimeout(r, 10));
          expect(firstPi.stopped).toBe(true);

          // Session can be cleanly resumed with a fresh Pi child after killing the hung one.
          await ctx.request("session/resume", {
            sessionId: created.sessionId,
            cwd: process.cwd(),
          });
          expect(createdPis).toHaveLength(2);
          const recovered = await ctx.request("session/prompt", {
            sessionId: created.sessionId,
            prompt: [{ type: "text", text: "Recovered turn" }],
          });
          expect(recovered.stopReason).toBe("end_turn");
        });
    }

    // 2) session/close while prompt is in flight and pi.abort() does not emit agent_settled.
    {
      const sessionDir = makeSessionDir();
      const mockPi = new MockPiSession();
      mockPi.holdTurnForCancel = true;
      mockPi.abort = async () => {};

      const agentApp = createSporeAgent({
        scriptPath: "/abs/spore-acp/dist/index.js",
        sessionDir,
        checkAuthFn: () => ({ authenticated: true, source: "env" }),
        createPiSession: () => mockPi,
      });

      await client()
        .onNotification("session/update", () => {})
        .connectWith(agentApp, async (ctx) => {
          await ctx.request("initialize", {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "test-client", version: "0.0.1" },
          });
          const created = await ctx.request("session/new", {
            cwd: process.cwd(),
            mcpServers: [],
          });

          const promptPromise = ctx.request("session/prompt", {
            sessionId: created.sessionId,
            prompt: [{ type: "text", text: "Turn interrupted by close" }],
          });
          await new Promise((r) => setTimeout(r, 10));

          await ctx.request("session/close", { sessionId: created.sessionId });
          await expect(promptPromise).resolves.toEqual({ stopReason: "cancelled" });
          expect(mockPi.stopped).toBe(true);
        });
    }

    // 3) MCP-restart teardown during session/resume settles in-flight prompt even if abort fails.
    {
      const sessionDir = makeSessionDir();
      const createdPis: MockPiSession[] = [];
      const agentApp = createSporeAgent({
        scriptPath: "/abs/spore-acp/dist/index.js",
        sessionDir,
        checkAuthFn: () => ({ authenticated: true, source: "env" }),
        createPiSession: (_cwd, _env, ctx) => {
          const pi = new MockPiSession({ sessionFile: ctx.sessionFile });
          createdPis.push(pi);
          return pi;
        },
      });

      await client()
        .onNotification("session/update", () => {})
        .connectWith(agentApp, async (ctx) => {
          await ctx.request("initialize", {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "test-client", version: "0.0.1" },
          });
          const created = await ctx.request("session/new", {
            cwd: process.cwd(),
            mcpServers: [],
          });

          createdPis[0]!.holdTurnForCancel = true;
          createdPis[0]!.abort = async () => {
            throw new Error("abort failed");
          };

          const promptPromise = ctx.request("session/prompt", {
            sessionId: created.sessionId,
            prompt: [{ type: "text", text: "Turn interrupted by MCP restart" }],
          });
          await new Promise((r) => setTimeout(r, 10));

          await ctx.request("session/resume", {
            sessionId: created.sessionId,
            cwd: process.cwd(),
            mcpServers: [
              {
                type: "http",
                name: "new-mcp",
                url: "https://mcp.example.com",
                headers: [],
              },
            ],
          });

          await expect(promptPromise).resolves.toEqual({ stopReason: "cancelled" });
          expect(createdPis[0]!.stopped).toBe(true);
          expect(createdPis).toHaveLength(2);
        });
    }

    // 4) cleanupAllSessions (triggered by account switch) settles in-flight prompt as cancelled.
    {
      const sessionDir = makeSessionDir();
      let currentAuth = { authenticated: true, source: "env" as const, accountId: "user_alice" };
      const mockPi = new MockPiSession();
      mockPi.holdTurnForCancel = true;

      const agentApp = createSporeAgent({
        scriptPath: "/abs/spore-acp/dist/index.js",
        sessionDir,
        checkAuthFn: () => currentAuth,
        createPiSession: () => mockPi,
      });

      await client()
        .onNotification("session/update", () => {})
        .connectWith(agentApp, async (ctx) => {
          await ctx.request("initialize", {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "test-client", version: "0.0.1" },
          });
          const created = await ctx.request("session/new", {
            cwd: process.cwd(),
            mcpServers: [],
          });

          const promptPromise = ctx.request("session/prompt", {
            sessionId: created.sessionId,
            prompt: [{ type: "text", text: "Turn interrupted by account switch" }],
          });
          await new Promise((r) => setTimeout(r, 10));

          currentAuth = { authenticated: true, source: "env" as const, accountId: "user_bob" };
          await ctx.request("auth/status", {});

          await expect(promptPromise).resolves.toEqual({ stopReason: "cancelled" });
          expect(mockPi.stopped).toBe(true);
        });
    }
  });

  it("W3-P1-30: falls back from ELP to DirectGateway on cloud outage and refreshes rotated sk_local_ dynamically from proxy_keys.json", async () => {
    const tempHome = makeSessionDir();
    const sessionDir = makeSessionDir();
    const dataDir = join(tempHome, "spore-data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), "spore_daemon_secret_tok\n", "utf8");
    writeFileSync(
      join(dataDir, PROXY_KEYS_FILENAME),
      JSON.stringify({ local_api_key: "sk_local_initial_v1" }),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      HOME: tempHome,
      SPORE_DATA_DIR: dataDir,
      SPORE_API_KEY: "sk_spore_cloud_key_xyz",
    };

    let elpHealthy = true;
    const spawnedEnvs: NodeJS.ProcessEnv[] = [];
    const spawnedSessionFiles: string[] = [];
    const createdPis: MockPiSession[] = [];

    const agentApp = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      env,
      fetchImpl: async (url) => {
        const target = String(url);
        if (target.startsWith(DEFAULT_ELP_URL)) {
          if (elpHealthy) {
            return new Response("ok", { status: 200 });
          }
          throw new Error("connect ECONNREFUSED 127.0.0.1:18790");
        }
        if (target === `${DEFAULT_DIRECT_URL}/healthz`) {
          return new Response(JSON.stringify({ ok: true, mode: "direct", status: "ok" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      },
      createPiSession: (_cwd, sessionEnv, ctx) => {
        spawnedEnvs.push(sessionEnv);
        spawnedSessionFiles.push(ctx.sessionFile);
        const pi = new MockPiSession({ sessionFile: ctx.sessionFile });
        createdPis.push(pi);
        return pi;
      },
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(agentApp, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });

        // 1) Session starts while ELP is healthy.
        const created = await ctx.request("session/new", { cwd: tempHome, mcpServers: [] });
        expect(spawnedEnvs).toHaveLength(1);
        expect(spawnedEnvs[0]?.SPORE_SERVER_URL).toBe(DEFAULT_ELP_URL);
        expect(spawnedEnvs[0]?.SPORE_API_KEY).toBe("sk_spore_cloud_key_xyz");

        // 2) Cloud outage takes ELP down -> next prompt transparently falls back to DirectGateway
        // using fresh sk_local_ from proxy_keys.json and reusing the exact same sessionFile.
        elpHealthy = false;
        const turn2 = await ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Continue offline" }],
        });
        expect(turn2.stopReason).toBe("end_turn");
        expect(createdPis[0]?.stopped).toBe(true);
        expect(spawnedEnvs).toHaveLength(2);
        expect(spawnedSessionFiles[1]).toBe(spawnedSessionFiles[0]);
        expect(spawnedEnvs[1]?.SPORE_SERVER_URL).toBe(DEFAULT_DIRECT_URL);
        expect(spawnedEnvs[1]?.SPORE_DIRECT_GATEWAY).toBe("1");
        expect(spawnedEnvs[1]?.SPORE_API_KEY).toBe("sk_local_initial_v1");

        // 3) proxy_keys.json rotates sk_local_ -> next prompt refreshes sk_local_ dynamically!
        writeFileSync(
          join(dataDir, PROXY_KEYS_FILENAME),
          JSON.stringify({ local_api_key: "sk_local_rotated_v2" }),
          "utf8",
        );
        const turn3 = await ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Use rotated local key" }],
        });
        expect(turn3.stopReason).toBe("end_turn");
        expect(createdPis[1]?.stopped).toBe(true);
        expect(spawnedEnvs).toHaveLength(3);
        expect(spawnedSessionFiles[2]).toBe(spawnedSessionFiles[0]);
        expect(spawnedEnvs[2]?.SPORE_API_KEY).toBe("sk_local_rotated_v2");
      });

    // 4) ELP with saved stale sk_local_ in spore.json also refreshes dynamically from proxy_keys.json.
    const elpLocalHome = makeSessionDir();
    const elpLocalDataDir = join(elpLocalHome, "spore-data");
    mkdirSync(elpLocalDataDir, { recursive: true });
    const elpLocalEnv: NodeJS.ProcessEnv = { HOME: elpLocalHome, SPORE_DATA_DIR: elpLocalDataDir };
    saveSporeConfigAtomic({ apiKey: "sk_local_stale_in_config" }, elpLocalEnv);
    writeFileSync(
      join(elpLocalDataDir, PROXY_KEYS_FILENAME),
      JSON.stringify({ local_api_key: "sk_local_fresh_from_proxy_keys" }),
      "utf8",
    );

    const elpEnvs: NodeJS.ProcessEnv[] = [];
    const elpLocalAgent = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir: makeSessionDir(),
      env: elpLocalEnv,
      fetchImpl: async (url) => {
        if (String(url) === `${DEFAULT_ELP_URL}/health`) {
          return new Response("ok", { status: 200 });
        }
        return new Response("down", { status: 503 });
      },
      createPiSession: (_cwd, sessionEnv, ctx) => {
        elpEnvs.push(sessionEnv);
        return new MockPiSession({ sessionFile: ctx.sessionFile });
      },
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(elpLocalAgent, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });
        const created = await ctx.request("session/new", { cwd: elpLocalHome, mcpServers: [] });
        expect(elpEnvs[0]?.SPORE_API_KEY).toBe("sk_local_fresh_from_proxy_keys");

        writeFileSync(
          join(elpLocalDataDir, PROXY_KEYS_FILENAME),
          JSON.stringify({ local_api_key: "sk_local_rotated_elp_v3" }),
          "utf8",
        );
        await ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "After ELP key rotation" }],
        });
        expect(elpEnvs).toHaveLength(2);
        expect(elpEnvs[1]?.SPORE_API_KEY).toBe("sk_local_rotated_elp_v3");
      });
  });

  it("W3-P1-30: respawns crashed or dead PiRpcSession on session/prompt against persisted session file and returns actionable error on respawn failure", async () => {
    const sessionDir = makeSessionDir();
    const spawnedContexts: Array<{ sessionFile: string; mcpServers: PiMcpServerEntry[] }> = [];
    const createdPis: MockPiSession[] = [];
    let failNextStart = false;

    const agentApp = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: (_cwd, _env, ctx) => {
        spawnedContexts.push({ sessionFile: ctx.sessionFile, mcpServers: ctx.mcpServers });
        const pi = new MockPiSession({ sessionFile: ctx.sessionFile });
        if (failNextStart) {
          failNextStart = false;
          pi.start = async () => {
            throw new Error("spawn ENOENT");
          };
        }
        createdPis.push(pi);
        return pi;
      },
    });

    await client()
      .onNotification("session/update", () => {})
      .connectWith(agentApp, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });

        const created = await ctx.request("session/new", {
          cwd: process.cwd(),
          mcpServers: [
            {
              type: "http",
              name: "adj-slack",
              url: "https://slack.example.com/mcp",
              headers: [],
            },
          ],
        });
        await ctx.request("session/set_config_option", {
          sessionId: created.sessionId,
          configId: "model",
          value: "qwen4-35b-a3b:128k:personal",
        });
        await ctx.request("session/set_config_option", {
          sessionId: created.sessionId,
          configId: "thought_level",
          value: "high",
        });

        // 1) Process emits process_exit (OOM / crash between turns) -> session/prompt cleanly respawns.
        createdPis[0]!.simulateProcessExit(137);
        const afterCrash = await ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Prompt after process_exit" }],
        });
        expect(afterCrash.stopReason).toBe("end_turn");
        expect(createdPis).toHaveLength(2);
        expect(spawnedContexts[1]?.sessionFile).toBe(spawnedContexts[0]?.sessionFile);
        expect(spawnedContexts[1]?.mcpServers.map((s) => s.name)).toEqual(["adj-slack"]);
        expect(createdPis[1]?.currentModel.id).toBe("qwen4-35b-a3b:128k:personal");
        expect(createdPis[1]?.currentThinkingLevel).toBe("high");
        expect(createdPis[1]?.lastPrompt?.message).toBe("Prompt after process_exit");

        // 2) Child dies silently (isRunning() === false without process_exit) -> session/prompt respawns.
        createdPis[1]!.running = false;
        const afterSilentDeath = await ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Prompt after silent death" }],
        });
        expect(afterSilentDeath.stopReason).toBe("end_turn");
        expect(createdPis).toHaveLength(3);
        expect(createdPis[2]?.lastPrompt?.message).toBe("Prompt after silent death");

        // 3) Crash + respawn failure returns clean actionable error and keeps session retryable.
        createdPis[2]!.simulateProcessExit(1);
        failNextStart = true;
        await expect(
          ctx.request("session/prompt", {
            sessionId: created.sessionId,
            prompt: [{ type: "text", text: "Prompt while respawn fails" }],
          }),
        ).rejects.toMatchObject({
          code: -32603,
          message: expect.stringContaining("Failed to respawn Spore session"),
        });

        // 4) Subsequent retry succeeds cleanly once startup recovers.
        const recovered = await ctx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Retry prompt succeeds" }],
        });
        expect(recovered.stopReason).toBe("end_turn");
        expect(createdPis[4]?.lastPrompt?.message).toBe("Retry prompt succeeds");
      });
  });

  it("W3-P1-31: stops late-finishing pendingLoads PiRpcSession when cleanupAllSessions runs during startup and sweeps stale MCP temp files on startup", async () => {
    const sessionDir = makeSessionDir();
    const staleAcctDir = join(sessionDir, "default_env");
    mkdirSync(staleAcctDir, { recursive: true });
    const staleMcpFile = join(staleAcctDir, ".spore-acp-mcp-999999-orphan.json");
    writeFileSync(staleMcpFile, '{"version":1,"servers":[]}\n', { mode: 0o600 });

    const store = new SessionStore({ dir: sessionDir, accountId: "user_alice" });
    const sessionFile = store.ensureSessionFile("sess-race");
    store.save({
      sessionId: "sess-race",
      sessionFile,
      cwd: process.cwd(),
      modelId: "qwen3-coder-30b:64k",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    let currentAuth = { authenticated: true, source: "env" as const, accountId: "user_alice" };
    let resolveSlowStart!: () => void;
    let resolveSlowStartStarted!: () => void;
    let resolveStopCalled!: () => void;
    const slowStartStarted = new Promise<void>((resolve) => {
      resolveSlowStartStarted = resolve;
    });
    const stopCalledDuringLoad = new Promise<void>((resolve) => {
      resolveStopCalled = resolve;
    });
    const slowPi = new MockPiSession({ sessionFile });
    slowPi.start = async () => {
      slowPi.started = true;
      slowPi.running = true;
      resolveSlowStartStarted();
      await new Promise<void>((resolve) => {
        resolveSlowStart = resolve;
      });
    };
    const origStop = slowPi.stop.bind(slowPi);
    slowPi.stop = async () => {
      await origStop();
      resolveStopCalled();
    };

    const agentApp = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir,
      checkAuthFn: () => currentAuth,
      createPiSession: () => slowPi,
    });

    // Startup sweep must have removed the dead-PID orphan MCP temp file.
    expect(existsSync(staleMcpFile)).toBe(false);

    await client()
      .onNotification("session/update", () => {})
      .connectWith(agentApp, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });

        const loadPromise = ctx.request("session/load", {
          sessionId: "sess-race",
          cwd: process.cwd(),
          mcpServers: [],
        });

        await slowStartStarted;

        // Trigger cleanupAllSessions via account switch while session/load is still awaiting pi.start().
        currentAuth = { authenticated: true, source: "env", accountId: "user_bob" };
        const switchPromise = ctx.request("auth/status", {});

        // Wait until cleanupAllSessions has actually entered and signaled the in-flight Pi session.
        await stopCalledDuringLoad;

        // Now let the slow pi.start() finish while shutdown/switch is underway.
        resolveSlowStart();

        await switchPromise;
        await expect(loadPromise).rejects.toMatchObject({
          code: -32603,
          message: expect.stringContaining("Session startup was cancelled"),
        });

        // The late-finishing PiRpcSession MUST be stopped and never leaked into sessions.
        expect(slowPi.stopped).toBe(true);
        await expect(
          ctx.request("session/prompt", {
            sessionId: "sess-race",
            prompt: [{ type: "text", text: "Should not exist" }],
          }),
        ).rejects.toMatchObject({ code: -32002 });
      });

    // Also verify connection close while session/load is still awaiting pi.start() stops the late Pi session.
    const closeSessionDir = makeSessionDir();
    const closeStore = new SessionStore({ dir: closeSessionDir, accountId: "default_env" });
    const closeSessionFile = closeStore.ensureSessionFile("sess-close-race");
    closeStore.save({
      sessionId: "sess-close-race",
      sessionFile: closeSessionFile,
      cwd: process.cwd(),
      modelId: "qwen3-coder-30b:64k",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    let resolveCloseStart!: () => void;
    let resolveCloseStarted!: () => void;
    const closeStartEntered = new Promise<void>((resolve) => {
      resolveCloseStarted = resolve;
    });
    const closeSlowPi = new MockPiSession({ sessionFile: closeSessionFile });
    closeSlowPi.start = async () => {
      closeSlowPi.started = true;
      closeSlowPi.running = true;
      resolveCloseStarted();
      await new Promise<void>((resolve) => {
        resolveCloseStart = resolve;
      });
    };

    const closeAgent = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
      sessionDir: closeSessionDir,
      checkAuthFn: () => ({ authenticated: true, source: "env" }),
      createPiSession: () => closeSlowPi,
    });

    let danglingLoad: Promise<unknown> | undefined;
    await client()
      .onNotification("session/update", () => {})
      .connectWith(closeAgent, async (ctx) => {
        await ctx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "test-client", version: "0.0.1" },
        });
        danglingLoad = ctx.request("session/load", {
          sessionId: "sess-close-race",
          cwd: process.cwd(),
          mcpServers: [],
        });
        danglingLoad.catch(() => {});
        await closeStartEntered;
        // Return immediately to close the ACP connection while session/load is still in flight.
      });

    // Let the slow start finish after connection.closed fired cleanupAllSessions().
    resolveCloseStart();
    await new Promise((r) => setTimeout(r, 20));
    expect(closeSlowPi.stopped).toBe(true);
  });
});
