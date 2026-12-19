import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, type McpServer, PROTOCOL_VERSION, type SessionUpdate } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { createSporeAgent, TERMINAL_AUTH_METHOD_ID } from "./agent.js";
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
  }

  async stop(): Promise<void> {
    this.stopped = true;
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
      expect(init.agentCapabilities?.loadSession).toBe(true);
      expect(init.agentCapabilities?.mcpCapabilities).toEqual({ http: true, sse: false });
      expect(init.agentCapabilities?.sessionCapabilities?.resume).toEqual({});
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
        const rawMeta = readFileSync(join(sessionDir, `${sessionId}.json`), "utf8");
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
});
