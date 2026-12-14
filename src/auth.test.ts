import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkAuth,
  DEFAULT_CLOUD_SERVER,
  DEFAULT_ELP_URL,
  getConfigPath,
  isElpUrl,
  isValidApiKey,
  openaiBaseUrl,
  redactApiKey,
  runTerminalLogin,
  saveSporeConfigAtomic,
  SPORE_KEY_DASHBOARD_URL,
} from "./auth.js";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "spore-acp-auth-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("auth helpers", () => {
  it("validates and redacts API keys", () => {
    expect(isValidApiKey("sk_spore_abc123")).toBe(true);
    expect(isValidApiKey("sk_local_xyz789")).toBe(true);
    expect(isValidApiKey("sk_spore_")).toBe(false);
    expect(isValidApiKey("invalid_key")).toBe(false);

    expect(redactApiKey("sk_spore_secret123")).toBe("sk_spore_****");
    expect(redactApiKey("sk_local_secret123")).toBe("sk_local_****");
    expect(redactApiKey("other")).toBe("****");
  });

  it("identifies ELP URLs and OpenAI base URLs", () => {
    expect(isElpUrl("http://127.0.0.1:18790")).toBe(true);
    expect(isElpUrl("http://localhost:18790/v1")).toBe(true);
    expect(isElpUrl("https://api.sporeintel.com")).toBe(false);

    expect(openaiBaseUrl("http://127.0.0.1:18790")).toBe("http://127.0.0.1:18790/v1");
    expect(openaiBaseUrl("https://api.sporeintel.com")).toBe("https://api.sporeintel.com/api/v1");
  });

  it("saves config atomically with 0600 mode and detects auth from env or file", () => {
    const home = makeTempHome();
    const env: NodeJS.ProcessEnv = { HOME: home };

    expect(checkAuth(env).authenticated).toBe(false);

    const savedPath = saveSporeConfigAtomic(
      { serverUrl: DEFAULT_CLOUD_SERVER, apiKey: "sk_spore_testkey123" },
      env,
    );
    expect(savedPath).toBe(getConfigPath(env));
    expect(statSync(savedPath).mode & 0o777).toBe(0o600);

    const fromFile = checkAuth(env);
    expect(fromFile.authenticated).toBe(true);
    expect(fromFile.source).toBe("config");

    const fromEnv = checkAuth({ HOME: home, SPORE_API_KEY: "sk_local_envkey999" });
    expect(fromEnv.authenticated).toBe(true);
    expect(fromEnv.source).toBe("env");
    expect(fromEnv.isElp).toBe(true);
  });

  it("runs interactive --login for Spore Cloud API and redacts key in output", async () => {
    const home = makeTempHome();
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = "";
    output.on("data", (chunk) => {
      captured += chunk.toString();
    });

    const rawSecret = "sk_spore_super_secret_token_999";
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/health")) {
        return new Response("down", { status: 503 });
      }
      if (u === `${DEFAULT_CLOUD_SERVER}/api/v1/models`) {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${rawSecret}`);
        return new Response(JSON.stringify({ data: [{ id: "qwen3-coder-30b:64k" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    input.write(`2\n${rawSecret}\n`);
    input.end();

    const ok = await runTerminalLogin({
      input,
      output,
      env: { HOME: home },
      fetchImpl: mockFetch,
    });

    expect(ok).toBe(true);
    expect(captured).toContain(SPORE_KEY_DASHBOARD_URL);
    expect(captured).toContain("sk_spore_****");
    expect(captured).not.toContain(rawSecret);

    const saved = JSON.parse(readFileSync(getConfigPath({ HOME: home }), "utf8")) as {
      serverUrl: string;
      apiKey: string;
    };
    expect(saved.serverUrl).toBe(DEFAULT_CLOUD_SERVER);
    expect(saved.apiKey).toBe(rawSecret);
  });

  it("runs interactive --login for ELP when healthy", async () => {
    const home = makeTempHome();
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = "";
    output.on("data", (chunk) => {
      captured += chunk.toString();
    });

    const rawSecret = "sk_local_elp_secret_777";
    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u === `${DEFAULT_ELP_URL}/health`) {
        return new Response("ok", { status: 200 });
      }
      if (u === `${DEFAULT_ELP_URL}/v1/models`) {
        return new Response(JSON.stringify({ data: [{ id: "qwen3-coder-30b:64k" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    input.write(`1\n${rawSecret}\n`);
    input.end();

    const ok = await runTerminalLogin({
      input,
      output,
      env: { HOME: home },
      fetchImpl: mockFetch,
    });

    expect(ok).toBe(true);
    expect(captured).toContain("[running]");
    expect(captured).not.toContain(rawSecret);

    const saved = JSON.parse(readFileSync(getConfigPath({ HOME: home }), "utf8")) as {
      serverUrl: string;
      apiKey: string;
    };
    expect(saved.serverUrl).toBe(DEFAULT_ELP_URL);
    expect(saved.apiKey).toBe(rawSecret);
  });
});
