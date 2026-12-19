import type {
  ContentBlock,
  SessionUpdate,
  ToolCallContent,
  ToolKind,
} from "@agentclientprotocol/sdk";
import type { PiSessionMessage } from "./pi-bridge.js";

export interface PiImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface PiPromptInput {
  message: string;
  images: PiImageContent[];
}

export function promptBlocksToPiInput(blocks: ContentBlock[]): PiPromptInput {
  const textParts: string[] = [];
  const images: PiImageContent[] = [];

  for (const block of blocks) {
    if (block.type === "text") {
      if (block.text) textParts.push(block.text);
      continue;
    }

    if (block.type === "image") {
      images.push({
        type: "image",
        data: block.data,
        mimeType: block.mimeType,
      });
      continue;
    }

    if (block.type === "resource") {
      const resource = block.resource;
      if ("text" in resource && typeof resource.text === "string") {
        const header = resource.uri ? `[Context: ${resource.uri}]\n` : "";
        textParts.push(`${header}${resource.text}`);
      } else if (
        "blob" in resource &&
        typeof resource.blob === "string" &&
        typeof resource.mimeType === "string" &&
        resource.mimeType.startsWith("image/")
      ) {
        images.push({
          type: "image",
          data: resource.blob,
          mimeType: resource.mimeType,
        });
      }
      continue;
    }

    if (block.type === "resource_link") {
      const label = block.title || block.name || block.uri;
      textParts.push(`[Resource: ${label}](${block.uri})`);
    }
  }

  return {
    message: textParts.join("\n\n").trim(),
    images,
  };
}

export function mapToolKind(toolName: string): ToolKind {
  const normalized = toolName.toLowerCase();
  if (normalized === "read" || normalized === "view" || normalized === "cat") return "read";
  if (normalized === "edit" || normalized === "write" || normalized === "patch") return "edit";
  if (normalized === "delete" || normalized === "rm" || normalized === "remove") return "delete";
  if (normalized === "move" || normalized === "mv" || normalized === "rename") return "move";
  if (
    normalized === "grep" ||
    normalized === "find" ||
    normalized === "search" ||
    normalized === "ls" ||
    normalized === "tool_search"
  ) {
    return "search";
  }
  if (normalized === "bash" || normalized === "shell" || normalized === "exec" || normalized === "run") {
    return "execute";
  }
  if (normalized === "fetch" || normalized === "web_fetch" || normalized === "http") return "fetch";
  return "other";
}

export function formatToolTitle(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return toolName;
  }
  const record = args as Record<string, unknown>;
  const pathArg = record.path ?? record.file_path ?? record.filePath;
  if (typeof pathArg === "string" && pathArg.trim()) {
    return `${toolName} ${pathArg.trim()}`;
  }
  const commandArg = record.command;
  if (typeof commandArg === "string" && commandArg.trim()) {
    const firstLine = commandArg.trim().split("\n")[0];
    const preview = firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
    return `${toolName}: ${preview}`;
  }
  const patternArg = record.pattern ?? record.query;
  if (typeof patternArg === "string" && patternArg.trim()) {
    return `${toolName} ${patternArg.trim()}`;
  }
  return toolName;
}

export function formatToolResultContent(result: unknown): ToolCallContent[] {
  if (result === null || result === undefined) return [];
  if (typeof result === "string") {
    return result ? [{ type: "content", content: { type: "text", text: result } }] : [];
  }
  if (typeof result !== "object") {
    return [{ type: "content", content: { type: "text", text: String(result) } }];
  }

  const record = result as Record<string, unknown>;
  if (Array.isArray(record.content)) {
    const blocks: ToolCallContent[] = [];
    for (const part of record.content) {
      if (!part || typeof part !== "object") continue;
      const item = part as Record<string, unknown>;
      if (item.type === "text" && typeof item.text === "string") {
        blocks.push({ type: "content", content: { type: "text", text: item.text } });
      } else if (
        item.type === "image" &&
        typeof item.data === "string" &&
        typeof item.mimeType === "string"
      ) {
        blocks.push({
          type: "content",
          content: {
            type: "image",
            data: item.data,
            mimeType: item.mimeType,
          },
        });
      }
    }
    return blocks;
  }

  if (typeof record.text === "string") {
    return [{ type: "content", content: { type: "text", text: record.text } }];
  }

  return [];
}

export function translatePiEventToAcpUpdates(event: Record<string, unknown>): SessionUpdate[] {
  const eventType = event.type;

  if (eventType === "message_update") {
    const ame = event.assistantMessageEvent;
    if (!ame || typeof ame !== "object") return [];
    const inner = ame as Record<string, unknown>;

    if (inner.type === "text_delta" && typeof inner.delta === "string" && inner.delta.length > 0) {
      return [
        {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: inner.delta,
          },
        },
      ];
    }

    if (
      inner.type === "thinking_delta" &&
      typeof inner.delta === "string" &&
      inner.delta.length > 0
    ) {
      return [
        {
          sessionUpdate: "agent_thought_chunk",
          content: {
            type: "text",
            text: inner.delta,
          },
        },
      ];
    }

    return [];
  }

  if (eventType === "tool_execution_start") {
    const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
    const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
    if (!toolCallId) return [];
    return [
      {
        sessionUpdate: "tool_call",
        toolCallId,
        name: toolName,
        title: formatToolTitle(toolName, event.args),
        kind: mapToolKind(toolName),
        status: "in_progress",
        rawInput: event.args,
      },
    ];
  }

  if (eventType === "tool_execution_update") {
    const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
    if (!toolCallId) return [];
    const content = formatToolResultContent(event.partialResult);
    return [
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "in_progress",
        ...(content.length > 0 ? { content } : {}),
        rawOutput: event.partialResult,
      },
    ];
  }

  if (eventType === "tool_execution_end") {
    const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
    if (!toolCallId) return [];
    const resultRecord =
      event.result && typeof event.result === "object" && !Array.isArray(event.result)
        ? (event.result as Record<string, unknown>)
        : null;
    const isError = event.isError === true || resultRecord?.isError === true;
    const content = formatToolResultContent(event.result);
    return [
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: isError ? "failed" : "completed",
        ...(content.length > 0 ? { content } : {}),
        rawOutput: event.result,
      },
    ];
  }

  return [];
}

export function translatePiMessagesToAcpReplayUpdates(
  messages: PiSessionMessage[],
): SessionUpdate[] {
  const updates: SessionUpdate[] = [];

  for (const message of messages) {
    if (!message || typeof message.role !== "string") continue;

    if (message.role === "user") {
      if (typeof message.content === "string") {
        if (message.content.length > 0) {
          updates.push({
            sessionUpdate: "user_message_chunk",
            content: {
              type: "text",
              text: message.content,
            },
          });
        }
        continue;
      }

      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (!part || typeof part !== "object") continue;
          const item = part as Record<string, unknown>;
          if (item.type === "text" && typeof item.text === "string" && item.text.length > 0) {
            updates.push({
              sessionUpdate: "user_message_chunk",
              content: {
                type: "text",
                text: item.text,
              },
            });
          } else if (
            item.type === "image" &&
            typeof item.data === "string" &&
            typeof item.mimeType === "string"
          ) {
            updates.push({
              sessionUpdate: "user_message_chunk",
              content: {
                type: "image",
                data: item.data,
                mimeType: item.mimeType,
              },
            });
          }
        }
      }
      continue;
    }

    if (message.role === "assistant") {
      if (typeof message.content === "string") {
        if (message.content.length > 0) {
          updates.push({
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: message.content,
            },
          });
        }
        continue;
      }

      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (!part || typeof part !== "object") continue;
          const item = part as Record<string, unknown>;
          if (
            item.type === "thinking" &&
            typeof item.thinking === "string" &&
            item.thinking.length > 0
          ) {
            updates.push({
              sessionUpdate: "agent_thought_chunk",
              content: {
                type: "text",
                text: item.thinking,
              },
            });
          } else if (
            item.type === "text" &&
            typeof item.text === "string" &&
            item.text.length > 0
          ) {
            updates.push({
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: item.text,
              },
            });
          } else if (
            item.type === "toolCall" &&
            typeof item.id === "string" &&
            item.id.length > 0
          ) {
            const toolName =
              typeof item.name === "string" && item.name.length > 0 ? item.name : "tool";
            updates.push({
              sessionUpdate: "tool_call",
              toolCallId: item.id,
              name: toolName,
              title: formatToolTitle(toolName, item.arguments),
              kind: mapToolKind(toolName),
              status: "in_progress",
              rawInput: item.arguments,
            });
          }
        }
      }
      continue;
    }

    if (message.role === "toolResult") {
      const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : "";
      if (!toolCallId) continue;
      const rawResult = Array.isArray(message.content)
        ? { content: message.content }
        : message.content;
      const content = formatToolResultContent(rawResult);
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: message.isError === true ? "failed" : "completed",
        ...(content.length > 0 ? { content } : {}),
        rawOutput: rawResult,
      });
    }
  }

  return updates;
}
