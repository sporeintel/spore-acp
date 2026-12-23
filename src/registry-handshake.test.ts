import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_BIN = join(ROOT, "dist", "index.js");

const tempDirs: string[] = [];

function makeEmptyHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "spore-acp-empty-home-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("agentclientprotocol/registry CI verification", () => {
  it("passes stdio JSON-RPC handshake with zero non-JSON stdout and AUTH_REQUIRED (-32000)", async () => {
    const emptyHome = makeEmptyHome();
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: emptyHome,
      TERM: "dumb",
    };

    const child = spawn(process.execPath, [DIST_BIN], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rawLines: string[] = [];
    const parsedResponses = new Map<number, Record<string, unknown>>();
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      rawLines.push(line);
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(parsed.jsonrpc).toBe("2.0");
      if (typeof parsed.id === "number") {
        parsedResponses.set(parsed.id, parsed);
        const waiter = waiters.get(parsed.id);
        if (waiter) {
          waiters.delete(parsed.id);
          waiter(parsed);
        }
      }
    });

    const sendRpc = (id: number, method: string, params: Record<string, unknown>) => {
      return new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          rejectMsg(new Error(`Timed out waiting for JSON-RPC response id=${id} (${method})`));
        }, 5000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolveMsg(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    };

    try {
      const initResp = await sendRpc(1, "initialize", {
        protocolVersion: 1,
        clientInfo: { name: "registry-verify", version: "1.0.0" },
        clientCapabilities: {},
      });

      const result = initResp.result as Record<string, unknown>;
      expect(result).toBeDefined();
      const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
      expect(result.protocolVersion).toBe(1);
      expect((result.agentInfo as Record<string, unknown>)?.name).toBe("spore-acp");
      expect((result.agentInfo as Record<string, unknown>)?.version).toBe(pkg.version);

      const capabilities = result.agentCapabilities as Record<string, unknown>;
      expect(capabilities?.loadSession).toBe(true);
      expect(capabilities?.mcpCapabilities).toEqual({ http: true, sse: false });
      expect((capabilities?.sessionCapabilities as Record<string, unknown>)?.resume).toEqual({});
      expect((capabilities?.sessionCapabilities as Record<string, unknown>)?.list).toEqual({});

      const authMethods = result.authMethods as Array<Record<string, unknown>>;
      expect(Array.isArray(authMethods)).toBe(true);
      expect(authMethods.length).toBeGreaterThan(0);

      const terminalAuth = authMethods[0];
      expect(terminalAuth.type).toBe("terminal");
      expect(terminalAuth.args).toEqual(["--login"]);
      expect(terminalAuth.env).toEqual({});

      const meta = terminalAuth._meta as Record<string, unknown>;
      const legacyTerminalAuth = meta["terminal-auth"] as Record<string, unknown>;
      expect(legacyTerminalAuth.command).toBe(process.execPath);
      expect(legacyTerminalAuth.args).toEqual([DIST_BIN, "--login"]);
      expect(legacyTerminalAuth.label).toBe("Sign in to Spore");

      const sessionResp = await sendRpc(2, "session/new", {
        cwd: emptyHome,
        mcpServers: [],
      });

      const error = sessionResp.error as Record<string, unknown>;
      expect(error).toBeDefined();
      expect(error.code).toBe(-32000);

      // Every single line written to stdout was valid JSON-RPC.
      expect(rawLines.length).toBeGreaterThanOrEqual(2);
      for (const line of rawLines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    } finally {
      rl.close();
      child.stdin.end();
      child.kill("SIGTERM");
    }
  });

  it("validates registry/icon.svg is strictly 16x16, currentColor-only, and comment-free", () => {
    const svg = readFileSync(join(ROOT, "registry", "icon.svg"), "utf8");
    expect(svg).toContain('width="16"');
    expect(svg).toContain('height="16"');
    expect(svg).toContain('viewBox="0 0 16 16"');
    expect(svg).toContain('fill="currentColor"');
    expect(svg).not.toContain("<!--");
    expect(svg).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(svg).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i);
  });

  it("validates registry/agent.json manifest fields", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
    const manifest = JSON.parse(readFileSync(join(ROOT, "registry", "agent.json"), "utf8")) as {
      id: string;
      name: string;
      version: string;
      license: string;
      license_url: string;
      icon: string;
      distribution: { npx: { package: string } };
    };
    expect(manifest.id).toBe("spore-acp");
    expect(manifest.name).toBe("Spore");
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.license).toBe("MIT");
    expect(manifest.license_url).toBe("https://github.com/sporeintel/spore-acp/blob/main/LICENSE");
    expect(manifest.icon).toBe("./icon.svg");
    expect(manifest.distribution.npx.package).toBe(`spore-acp@${pkg.version}`);
  });
});
