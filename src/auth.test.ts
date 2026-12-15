import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserLoginError } from "./browser-auth.js";
import {
  checkAuth,
  DEFAULT_CLOUD_SERVER,
  DEFAULT_ELP_URL,
  detectElpHealth,
  getConfigPath,
  isElpUrl,
  isValidApiKey,
  openaiBaseUrl,
  redactApiKey,
  runTerminalLogin,
  saveSporeConfigAtomic,
  SPORE_KEY_DASHBOARD_URL,
} from "./auth.js";

const ELP_STARTUP_TIP =
  'Tip: Run "spore start" or open Spore Node to enable the Encrypted Local Proxy.';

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

    input.write(`2\nb\n${rawSecret}\n`);
    input.end();

    const ok = await runTerminalLogin({
      input,
      output,
      env: { HOME: home },
      fetchImpl: mockFetch,
    });

    expect(ok).toBe(true);
    expect(captured).toContain("https://app.sporeintel.com/auth/cli");
    expect(captured).toContain(`b) Paste an existing API key from ${SPORE_KEY_DASHBOARD_URL}`);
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
    expect(captured).not.toContain(ELP_STARTUP_TIP);
    expect(captured).toContain(
      `Find your local proxy key in Spore Node -> Encrypted Local Proxy (or run "spore proxy key"), or use a Spore API key from ${SPORE_KEY_DASHBOARD_URL}.`,
    );
    expect(captured).not.toContain(rawSecret);

    const saved = JSON.parse(readFileSync(getConfigPath({ HOME: home }), "utf8")) as {
      serverUrl: string;
      apiKey: string;
    };
    expect(saved.serverUrl).toBe(DEFAULT_ELP_URL);
    expect(saved.apiKey).toBe(rawSecret);
  });

  it("prints a startup tip when the encrypted local proxy is not detected", async () => {
    const home = makeTempHome();
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = "";
    output.on("data", (chunk) => {
      captured += chunk.toString();
    });

    const mockFetch: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:18790");
    };

    input.write("1\n");
    input.end();

    const ok = await runTerminalLogin({
      input,
      output,
      env: { HOME: home },
      fetchImpl: mockFetch,
    });

    expect(ok).toBe(false);
    expect(captured).toContain("[not detected]");
    expect(captured).toContain(ELP_STARTUP_TIP);
  });

  it("saves a key returned by browser sign-in without asking for a paste", async () => {
    const home = makeTempHome();
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = "";
    output.on("data", (chunk) => {
      captured += chunk.toString();
    });

    const rawSecret = "sk_spore_from_browser_42";
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/health")) return new Response("down", { status: 503 });
      if (u === `${DEFAULT_CLOUD_SERVER}/api/v1/models`) {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${rawSecret}`);
        return new Response(JSON.stringify({ data: [{ id: "qwen3-coder-30b:64k" }] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    input.write("2\n\n");
    input.end();

    const ok = await runTerminalLogin({
      input,
      output,
      env: { HOME: home },
      fetchImpl: mockFetch,
      browserLogin: async ({ log } = {}) => {
        log?.("https://app.sporeintel.com/auth/cli?port=54321&state=abc&client=Spore%20ACP");
        return rawSecret;
      },
    });

    expect(ok).toBe(true);
    expect(captured).toContain("https://app.sporeintel.com/auth/cli?port=54321&state=abc&client=Spore%20ACP");
    expect(captured).not.toContain("API key:");
    expect(captured).not.toContain(rawSecret);
    const saved = JSON.parse(readFileSync(getConfigPath({ HOME: home }), "utf8")) as { apiKey: string };
    expect(saved.apiKey).toBe(rawSecret);
  });

  it("falls back to pasting a key when browser sign-in times out", async () => {
    const home = makeTempHome();
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = "";
    output.on("data", (chunk) => {
      captured += chunk.toString();
    });

    const rawSecret = "sk_spore_pasted_after_timeout";
    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/health")) return new Response("down", { status: 503 });
      if (u === `${DEFAULT_CLOUD_SERVER}/api/v1/models`) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    input.write(`2\na\n${rawSecret}\n`);
    input.end();

    const ok = await runTerminalLogin({
      input,
      output,
      env: { HOME: home },
      fetchImpl: mockFetch,
      browserLogin: async () => {
        throw new BrowserLoginError("Browser sign-in timed out after 180s.", "timeout");
      },
    });

    expect(ok).toBe(true);
    expect(captured).toContain("Browser sign-in timed out after 180s.");
    expect(captured).toContain(`Paste an existing API key from ${SPORE_KEY_DASHBOARD_URL}`);
    expect(captured).not.toContain(rawSecret);
    const saved = JSON.parse(readFileSync(getConfigPath({ HOME: home }), "utf8")) as { apiKey: string };
    expect(saved.apiKey).toBe(rawSecret);
  });
});

describe("detectElpHealth", () => {
  it("returns true when /health is 200", async () => {
    const mockFetch: typeof fetch = async (url) => {
      expect(String(url)).toBe(`${DEFAULT_ELP_URL}/health`);
      return new Response("ok", { status: 200 });
    };

    await expect(detectElpHealth({ fetchImpl: mockFetch })).resolves.toBe(true);
  });

  it("returns true when /health is 404 and /v1/models is 401", async () => {
    const seen: string[] = [];
    const mockFetch: typeof fetch = async (url) => {
      const target = String(url);
      seen.push(target);
      if (target === `${DEFAULT_ELP_URL}/health`) {
        return new Response("missing", { status: 404 });
      }
      if (target === `${DEFAULT_ELP_URL}/v1/models`) {
        return new Response("Missing Authorization bearer token. Use sk_local_ or sk_spore_.", {
          status: 401,
        });
      }
      return new Response("unexpected", { status: 500 });
    };

    await expect(detectElpHealth({ fetchImpl: mockFetch })).resolves.toBe(true);
    expect(seen).toEqual([`${DEFAULT_ELP_URL}/health`, `${DEFAULT_ELP_URL}/v1/models`]);
  });

  it("returns true when /health is 404 and /v1/models is 200", async () => {
    const mockFetch: typeof fetch = async (url) => {
      const target = String(url);
      if (target === `${DEFAULT_ELP_URL}/health`) {
        return new Response("missing", { status: 404 });
      }
      if (target === `${DEFAULT_ELP_URL}/v1/models`) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    };

    await expect(detectElpHealth({ fetchImpl: mockFetch })).resolves.toBe(true);
  });

  it("returns false when the proxy connection is refused", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      throw new Error("connect ECONNREFUSED 127.0.0.1:18790");
    };

    await expect(detectElpHealth({ fetchImpl: mockFetch })).resolves.toBe(false);
    expect(calls).toBe(1);
  });

  it("returns false when the health probe times out", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = (_url, init) => {
      calls += 1;
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("expected AbortSignal"));
          return;
        }
        const onAbort = () => reject(signal.reason ?? new Error("aborted"));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      });
    };

    await expect(detectElpHealth({ fetchImpl: mockFetch, timeoutMs: 30 })).resolves.toBe(false);
    expect(calls).toBe(1);
  });
});
