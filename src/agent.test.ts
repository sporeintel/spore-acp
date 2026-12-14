import { client, PROTOCOL_VERSION, type SessionUpdate } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import { createSporeAgent, TERMINAL_AUTH_METHOD_ID } from "./agent.js";
import type { PiEventListener, PiModelInfo, PiSession, PiSessionState } from "./pi-bridge.js";
import type { PiImageContent } from "./translate.js";

class MockPiSession implements PiSession {
  public started = false;
  public stopped = false;
  public lastPrompt: { message: string; images?: PiImageContent[] } | null = null;
  public currentModel: PiModelInfo = {
    provider: "spore",
    id: "qwen3-coder-30b:64k",
    name: "Qwen3 Coder 30B 64k",
  };
  public currentThinkingLevel = "medium";
  public holdTurnForCancel = false;
  private listeners = new Set<PiEventListener>();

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
    };
  }

  async getAvailableModels(): Promise<PiModelInfo[]> {
    return [
      this.currentModel,
      { provider: "spore", id: "qwen3-4b-2507:8k", name: "Qwen3 4B 8k" },
    ];
  }

  async getAvailableThinkingLevels(): Promise<string[]> {
    return ["off", "low", "medium", "high"];
  }

  async setModel(provider: string, modelId: string): Promise<PiModelInfo> {
    this.currentModel = { provider, id: modelId, name: modelId };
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

  private emit(event: Record<string, unknown>): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

describe("Spore ACP agent", () => {
  it("handles initialize, configOptions, streaming prompt with images, and cancel", async () => {
    const mockPi = new MockPiSession();
    const receivedUpdates: SessionUpdate[] = [];

    const agentApp = createSporeAgent({
      scriptPath: "/abs/spore-acp/dist/index.js",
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
      expect(modelOption?.type === "select" ? modelOption.currentValue : null).toBe("qwen3-4b-2507:8k");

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
});
