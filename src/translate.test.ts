import { describe, expect, it } from "vitest";
import {
  promptBlocksToPiInput,
  translatePiEventToAcpUpdates,
  translatePiMessagesToAcpReplayUpdates,
} from "./translate.js";

describe("prompt and event translation", () => {
  it("converts text, image, embedded context, and resource link blocks", () => {
    const result = promptBlocksToPiInput([
      { type: "text", text: "Explain this screenshot" },
      { type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
      {
        type: "resource",
        resource: {
          uri: "file:///repo/app.ts",
          text: "export const x = 1;",
        },
      },
      {
        type: "resource_link",
        uri: "file:///repo/README.md",
        name: "README.md",
      },
    ]);

    expect(result.images).toEqual([{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" }]);
    expect(result.message).toContain("Explain this screenshot");
    expect(result.message).toContain("[Context: file:///repo/app.ts]");
    expect(result.message).toContain("export const x = 1;");
    expect(result.message).toContain("[Resource: README.md](file:///repo/README.md)");
  });

  it("translates Pi streaming deltas and tool lifecycle events to ACP updates", () => {
    expect(
      translatePiEventToAcpUpdates({
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", delta: "Planning..." },
      }),
    ).toEqual([
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Planning..." },
      },
    ]);

    expect(
      translatePiEventToAcpUpdates({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Hello" },
      }),
    ).toEqual([
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hello" },
      },
    ]);

    expect(
      translatePiEventToAcpUpdates({
        type: "tool_execution_start",
        toolCallId: "tc_1",
        toolName: "read",
        args: { path: "src/index.ts" },
      }),
    ).toEqual([
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc_1",
        name: "read",
        title: "read src/index.ts",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "src/index.ts" },
      },
    ]);

    expect(
      translatePiEventToAcpUpdates({
        type: "tool_execution_end",
        toolCallId: "tc_1",
        toolName: "read",
        result: { content: [{ type: "text", text: "file body" }] },
        isError: false,
      }),
    ).toEqual([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "file body" } }],
        rawOutput: { content: [{ type: "text", text: "file body" }] },
      },
    ]);
  });

  it("translates persisted Pi session messages into ACP replay updates", () => {
    const updates = translatePiMessagesToAcpReplayUpdates([
      {
        role: "user",
        content: [
          { type: "text", text: "Inspect app.ts" },
          { type: "image", data: "aW1n", mimeType: "image/png" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Let me read the file." },
          {
            type: "toolCall",
            id: "tc_read_1",
            name: "read",
            arguments: { path: "app.ts" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "tc_read_1",
        toolName: "read",
        content: [{ type: "text", text: "console.log('hi')" }],
        isError: false,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "It prints hi." }],
      },
      {
        role: "system",
        content: "ignored system entry",
      },
    ]);

    expect(updates).toEqual([
      {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "Inspect app.ts" },
      },
      {
        sessionUpdate: "user_message_chunk",
        content: { type: "image", data: "aW1n", mimeType: "image/png" },
      },
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Let me read the file." },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc_read_1",
        name: "read",
        title: "read app.ts",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "app.ts" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_read_1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "console.log('hi')" } }],
        rawOutput: { content: [{ type: "text", text: "console.log('hi')" }] },
      },
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "It prints hi." },
      },
    ]);
  });
});
