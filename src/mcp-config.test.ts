import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupAllMcpServersFiles,
  cleanupMcpServersFile,
  escapePiConfigLiteral,
  fingerprintMcpServers,
  MCP_EXPOSURE_ENV_VAR,
  readMcpServersFile,
  resolveDefaultMcpExposure,
  sanitizeMcpServerName,
  translateAcpMcpServers,
  writeMcpServersFile,
} from "./mcp-config.js";

const tempPaths: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spore-acp-mcp-config-test-"));
  tempPaths.push(dir);
  return dir;
}

afterEach(() => {
  while (tempPaths.length > 0) {
    rmSync(tempPaths.pop()!, { recursive: true, force: true });
  }
});

describe("mcp-config", () => {
  it("escapes literal $ and leading ! values for Pi config resolution", () => {
    expect(escapePiConfigLiteral("plain-token")).toBe("plain-token");
    expect(escapePiConfigLiteral("")).toBe("");
    expect(escapePiConfigLiteral("Bearer abc$def")).toBe("Bearer abc$$def");
    expect(escapePiConfigLiteral("${SECRET_VAR}")).toBe("$${SECRET_VAR}");
    expect(escapePiConfigLiteral("!whoami")).toBe("$!whoami");
    expect(escapePiConfigLiteral("!$HOME")).toBe("$!$$HOME");
    expect(escapePiConfigLiteral("mid!bang")).toBe("mid!bang");
  });

  it("sanitizes ACP server names to Pi's [A-Za-z0-9_-]+ rules", () => {
    expect(sanitizeMcpServerName("adj-slack")).toBe("adj-slack");
    expect(sanitizeMcpServerName("Slack Workspace")).toBe("Slack_Workspace");
    expect(sanitizeMcpServerName("  mcp.example.com/v1  ")).toBe("mcp_example_com_v1");
    expect(sanitizeMcpServerName("!!!")).toBe("mcp_server");
  });

  it("resolves default exposure cleanly from env", () => {
    expect(resolveDefaultMcpExposure({})).toBe("deferred");
    expect(resolveDefaultMcpExposure({ [MCP_EXPOSURE_ENV_VAR]: "direct" })).toBe("direct");
    expect(resolveDefaultMcpExposure({ [MCP_EXPOSURE_ENV_VAR]: "CODEMODE" })).toBe("codemode");
    expect(resolveDefaultMcpExposure({ [MCP_EXPOSURE_ENV_VAR]: "invalid" })).toBe("deferred");
  });

  it("translates HTTP and stdio ACP MCP servers with headers/env conversion and escaping", () => {
    const warnings: string[] = [];
    const input = [
      {
        type: "http",
        name: "adj-slack",
        url: "https://mcp.example.com/slack",
        headers: [
          { name: "Authorization", value: "Bearer tok$en" },
          { name: "X-Special", value: "!cmd$var" },
        ],
      },
      {
        name: "filesystem",
        command: "/usr/local/bin/mcp-fs",
        args: ["--root", "/workspace"],
        env: [
          { name: "FS_TOKEN", value: "$RAW_VALUE" },
          { name: "BANG_VAL", value: "!literal" },
        ],
      },
      {
        type: "stdio",
        name: "explicit-stdio",
        command: "node",
        args: ["server.js"],
        env: [],
      },
    ] as unknown as McpServer[];

    const translated = translateAcpMcpServers(input, {
      defaultExposure: "deferred",
      warn: (msg) => warnings.push(msg),
    });

    expect(warnings).toEqual([]);
    expect(translated).toEqual([
      {
        name: "adj-slack",
        config: {
          type: "http",
          url: "https://mcp.example.com/slack",
          headers: {
            Authorization: "Bearer tok$$en",
            "X-Special": "$!cmd$$var",
          },
          exposure: "deferred",
        },
      },
      {
        name: "filesystem",
        config: {
          type: "stdio",
          command: "/usr/local/bin/mcp-fs",
          args: ["--root", "/workspace"],
          env: {
            FS_TOKEN: "$$RAW_VALUE",
            BANG_VAL: "$!literal",
          },
          exposure: "deferred",
        },
      },
      {
        name: "explicit-stdio",
        config: {
          type: "stdio",
          command: "node",
          args: ["server.js"],
          exposure: "deferred",
        },
      },
    ]);
  });

  it("handles duplicate names, namespace clashes, SSE skips, and invalid entries without leaking secrets", () => {
    const warnings: string[] = [];
    const secretToken = "SUPER_SECRET_BEARER_TOKEN_12345";
    const input = [
      {
        type: "http",
        name: "adj-slack",
        url: "https://old.example.com/mcp",
        headers: [],
      },
      {
        type: "http",
        name: "adj-slack",
        url: "https://new.example.com/mcp",
        headers: [{ name: "Authorization", value: `Bearer ${secretToken}` }],
      },
      {
        type: "http",
        name: "adj_slack",
        url: "https://other.example.com/mcp",
        headers: [],
      },
      {
        type: "sse",
        name: "legacy-sse",
        url: "https://sse.example.com/events",
        headers: [{ name: "Authorization", value: `Bearer ${secretToken}` }],
      },
      {
        type: "http",
        name: "bad-url",
        url: "ftp://example.com/mcp",
        headers: [{ name: "Authorization", value: `Bearer ${secretToken}` }],
      },
      {
        name: "bad-stdio",
        command: "",
        args: [],
        env: [{ name: "SECRET", value: secretToken }],
      },
      {
        name: "bad-args",
        command: "node",
        args: [123],
        env: [],
      },
      {
        type: "acp",
        name: "unsupported-acp",
        serverId: "srv_1",
      },
      null,
    ] as unknown as McpServer[];

    const translated = translateAcpMcpServers(input, {
      defaultExposure: "direct",
      warn: (msg) => warnings.push(msg),
    });

    expect(translated).toEqual([
      {
        name: "adj-slack",
        config: {
          type: "http",
          url: "https://new.example.com/mcp",
          headers: { Authorization: `Bearer ${secretToken}` },
          exposure: "direct",
        },
      },
      {
        name: "adj_slack_2",
        config: {
          type: "http",
          url: "https://other.example.com/mcp",
          exposure: "direct",
        },
      },
    ]);

    expect(warnings.length).toBe(6);
    for (const warning of warnings) {
      expect(warning).not.toContain(secretToken);
    }
  });

  it("writes 0o600 MCP config files inside 0o700 dir, round-trips, fingerprints, and cleans up", () => {
    const parent = makeTempDir();
    const dir = join(parent, "private-sessions");
    const servers = translateAcpMcpServers([
      {
        type: "http",
        name: "adj-slack",
        url: "https://slack.example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer secret" }],
      },
    ]);

    const filePath = writeMcpServersFile(servers, { dir });
    expect(existsSync(filePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }

    expect(readMcpServersFile(filePath)).toEqual(servers);
    expect(fingerprintMcpServers(servers)).toBe(fingerprintMcpServers([...servers]));
    expect(fingerprintMcpServers(servers)).not.toBe(fingerprintMcpServers([]));

    cleanupMcpServersFile(filePath);
    expect(existsSync(filePath)).toBe(false);
    // Double cleanup is a safe no-op.
    expect(() => cleanupMcpServersFile(filePath)).not.toThrow();
  });

  it("tracks active MCP config files and removes all remaining files on cleanupAllMcpServersFiles", () => {
    const dir = makeTempDir();
    const servers = translateAcpMcpServers([
      {
        type: "http",
        name: "adj-slack",
        url: "https://slack.example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer secret" }],
      },
    ]);

    const first = writeMcpServersFile(servers, { dir });
    const second = writeMcpServersFile(servers, { dir });
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(true);

    cleanupAllMcpServersFiles();
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
  });
});
