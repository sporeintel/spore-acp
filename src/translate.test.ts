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

  it("translates tool_search and mcp__<server>__<tool> lifecycle and replay events", () => {
    expect(
      translatePiEventToAcpUpdates({
        type: "tool_execution_start",
        toolCallId: "tc_search",
        toolName: "tool_search",
        args: { query: "slack messages" },
      }),
    ).toEqual([
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc_search",
        name: "tool_search",
        title: "tool_search slack messages",
        kind: "search",
        status: "in_progress",
        rawInput: { query: "slack messages" },
      },
    ]);

    expect(
      translatePiEventToAcpUpdates({
        type: "tool_execution_start",
        toolCallId: "tc_mcp_1",
        toolName: "mcp__adj_slack__search_messages",
        args: { query: "deploy" },
      }),
    ).toEqual([
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc_mcp_1",
        name: "mcp__adj_slack__search_messages",
        title: "mcp__adj_slack__search_messages deploy",
        kind: "other",
        status: "in_progress",
        rawInput: { query: "deploy" },
      },
    ]);

    expect(
      translatePiEventToAcpUpdates({
        type: "tool_execution_update",
        toolCallId: "tc_mcp_1",
        toolName: "mcp__adj_slack__search_messages",
        partialResult: { content: [{ type: "text", text: "Progress 1/2" }] },
      }),
    ).toEqual([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_mcp_1",
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: "Progress 1/2" } }],
        rawOutput: { content: [{ type: "text", text: "Progress 1/2" }] },
      },
    ]);

    expect(
      translatePiEventToAcpUpdates({
        type: "tool_execution_end",
        toolCallId: "tc_mcp_1",
        toolName: "mcp__adj_slack__search_messages",
        result: { content: [{ type: "text", text: "Found 2 messages" }], details: { server: "adj-slack" } },
        isError: false,
      }),
    ).toEqual([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_mcp_1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Found 2 messages" } }],
        rawOutput: {
          content: [{ type: "text", text: "Found 2 messages" }],
          details: { server: "adj-slack" },
        },
      },
    ]);

    expect(
      translatePiEventToAcpUpdates({
        type: "tool_execution_end",
        toolCallId: "tc_mcp_err",
        toolName: "mcp__adj_slack__post_message",
        result: { content: [{ type: "text", text: "channel_not_found" }], isError: true },
        isError: false,
      }),
    ).toEqual([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_mcp_err",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "channel_not_found" } }],
        rawOutput: { content: [{ type: "text", text: "channel_not_found" }], isError: true },
      },
    ]);

    expect(
      translatePiMessagesToAcpReplayUpdates([
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc_mcp_replay",
              name: "mcp__adj_slack__list_channels",
              arguments: { limit: 10 },
            },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "tc_mcp_replay",
          toolName: "mcp__adj_slack__list_channels",
          content: [{ type: "text", text: "#general" }],
          isError: false,
        },
      ]),
    ).toEqual([
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc_mcp_replay",
        name: "mcp__adj_slack__list_channels",
        title: "mcp__adj_slack__list_channels",
        kind: "other",
        status: "in_progress",
        rawInput: { limit: 10 },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_mcp_replay",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "#general" } }],
        rawOutput: { content: [{ type: "text", text: "#general" }] },
      },
    ]);
  });
});
