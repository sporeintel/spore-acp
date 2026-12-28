import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
  sweepStaleMcpServersFiles,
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

  it("W3-P1-31: sweeps stale orphaned and expired .spore-acp-mcp-*.json files while preserving live/active files and symlinks", () => {
    const flatDir = makeTempDir();
    const sessionBaseDir = makeTempDir();
    const accountDir = join(sessionBaseDir, "user_alice");
    mkdirSync(accountDir, { recursive: true });

    const servers = translateAcpMcpServers([
      {
        type: "http",
        name: "adj-slack",
        url: "https://slack.example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer secret" }],
      },
    ]);

    // Active file owned by this process must NEVER be swept, even if old.
    const activeFile = writeMcpServersFile(servers, { dir: accountDir });
    const nowMs = Date.now();
    const oldTime = new Date(nowMs - 48 * 60 * 60 * 1000);
    utimesSync(activeFile, oldTime, oldTime);

    // Dead PID orphan in flat dir and inside account subdir.
    const deadFlatFile = join(flatDir, ".spore-acp-mcp-999991-dead.json");
    const deadSubdirFile = join(accountDir, ".spore-acp-mcp-999992-dead.json");
    writeFileSync(deadFlatFile, '{"version":1,"servers":[]}\n', { mode: 0o600 });
    writeFileSync(deadSubdirFile, '{"version":1,"servers":[]}\n', { mode: 0o600 });

    // Live PID file that is fresh -> must be preserved.
    const liveFreshFile = join(accountDir, ".spore-acp-mcp-424242-live.json");
    writeFileSync(liveFreshFile, '{"version":1,"servers":[]}\n', { mode: 0o600 });

    // Live PID file that is expired past maxAgeMs -> must be swept.
    const liveExpiredFile = join(flatDir, ".spore-acp-mcp-424242-expired.json");
    writeFileSync(liveExpiredFile, '{"version":1,"servers":[]}\n', { mode: 0o600 });
    utimesSync(liveExpiredFile, oldTime, oldTime);

    // Unrelated session metadata file must not be touched.
    const sessionMeta = join(accountDir, "sess-1.json");
    writeFileSync(sessionMeta, '{"sessionId":"sess-1"}\n', "utf8");

    // Symlink matching the temp filename must NOT be followed or unlinked.
    const targetFile = join(flatDir, "do-not-delete.txt");
    writeFileSync(targetFile, "keep", "utf8");
    const symlinkPath = join(flatDir, ".spore-acp-mcp-999993-link.json");
    symlinkSync(targetFile, symlinkPath);

    try {
      const removed = sweepStaleMcpServersFiles({
        dirs: [flatDir],
        recursiveDirs: [sessionBaseDir],
        maxAgeMs: 24 * 60 * 60 * 1000,
        nowMs,
        isPidAlive: (pid) => pid === 424242 || pid === process.pid,
      });

      expect(removed).toBe(3);
      expect(existsSync(deadFlatFile)).toBe(false);
      expect(existsSync(deadSubdirFile)).toBe(false);
      expect(existsSync(liveExpiredFile)).toBe(false);
      expect(existsSync(activeFile)).toBe(true);
      expect(existsSync(liveFreshFile)).toBe(true);
      expect(existsSync(sessionMeta)).toBe(true);
      expect(existsSync(targetFile)).toBe(true);
    } finally {
      cleanupMcpServersFile(activeFile);
    }
  });
});
