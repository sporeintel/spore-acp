import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserLoginError } from "./browser-auth.js";
import {
  checkAuth,
  checkAuthAsync,
  DAEMON_TOKEN_FILENAME,
  DEFAULT_CLOUD_SERVER,
  DEFAULT_DIRECT_URL,
  DEFAULT_ELP_URL,
  detectDirectGatewayHealth,
  detectElpHealth,
  getConfigPath,
  getDaemonTokenPath,
  isDirectGatewayUrl,
  isElpUrl,
  isLoopbackUrl,
  isValidApiKey,
  openaiBaseUrl,
  readLocalDaemonToken,
  redactApiKey,
  runTerminalLogin,
  saveSporeConfigAtomic,
  SPORE_KEY_DASHBOARD_URL,
} from "./auth.js";

const LOCAL_STARTUP_TIP =
  'Tip: Open Spore Desktop or run "spore start" to enable local zero-login inference.';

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
    expect(redactApiKey("spore_daemon_secret123")).toBe("spore_daemon_****");
    expect(redactApiKey("other")).toBe("****");
  });

  it("identifies ELP, DirectGateway, and OpenAI base URLs", () => {
    expect(isElpUrl("http://127.0.0.1:18790")).toBe(true);
    expect(isElpUrl("http://localhost:18790/v1")).toBe(true);
    expect(isElpUrl("http://127.0.0.1:18791")).toBe(false);
    expect(isElpUrl("https://api.sporeintel.com")).toBe(false);

    expect(isDirectGatewayUrl("http://127.0.0.1:18791")).toBe(true);
    expect(isDirectGatewayUrl("http://localhost:18791/v1")).toBe(true);
    expect(isDirectGatewayUrl("http://[::1]:18791")).toBe(true);
    expect(isDirectGatewayUrl("http://127.0.0.1:18790")).toBe(false);
    expect(isDirectGatewayUrl("https://api.sporeintel.com")).toBe(false);

    expect(isLoopbackUrl("http://127.0.0.1:28791")).toBe(true);
    expect(isLoopbackUrl("http://localhost:28791/v1")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:28791")).toBe(true);
    expect(isLoopbackUrl("https://127.0.0.1:28791")).toBe(true);
    expect(isLoopbackUrl("https://api.sporeintel.com")).toBe(false);
    expect(isLoopbackUrl("file://localhost/tmp")).toBe(false);
    expect(isLoopbackUrl("not-a-url")).toBe(false);

    expect(openaiBaseUrl("http://127.0.0.1:18790")).toBe("http://127.0.0.1:18790/v1");
    expect(openaiBaseUrl("http://127.0.0.1:18791")).toBe("http://127.0.0.1:18791/v1");
    expect(openaiBaseUrl("https://api.sporeintel.com")).toBe("https://api.sporeintel.com/api/v1");
  });

  it("resolves daemon_token path per platform and reads trimmed local daemon tokens", () => {
    expect(getDaemonTokenPath({ SPORE_DATA_DIR: "/custom/spore-data", HOME: "/ignored" }, "darwin")).toBe(
      join("/custom/spore-data", DAEMON_TOKEN_FILENAME),
    );
    expect(getDaemonTokenPath({ HOME: "/Users/alice" }, "darwin")).toBe(
      join("/Users/alice", "Library", "Application Support", "spore", DAEMON_TOKEN_FILENAME),
    );
    expect(getDaemonTokenPath({ HOME: "/home/alice", XDG_CONFIG_HOME: "/xdg/cfg" }, "linux")).toBe(
      join("/xdg/cfg", "spore", DAEMON_TOKEN_FILENAME),
    );
    expect(
      getDaemonTokenPath({ HOME: "/home/alice", XDG_CONFIG_HOME: "relative/cfg" }, "linux"),
    ).toBe(join("/home/alice", ".config", "spore", DAEMON_TOKEN_FILENAME));
    expect(
      getDaemonTokenPath({ HOME: "/home/alice", XDG_CONFIG_HOME: "./cfg" }, "linux"),
    ).toBe(join("/home/alice", ".config", "spore", DAEMON_TOKEN_FILENAME));
    expect(getDaemonTokenPath({ HOME: "/home/alice" }, "linux")).toBe(
      join("/home/alice", ".config", "spore", DAEMON_TOKEN_FILENAME),
    );
    expect(getDaemonTokenPath({ APPDATA: "/Users/alice/AppData/Roaming", HOME: "/ignored" }, "win32")).toBe(
      join("/Users/alice/AppData/Roaming", "spore", DAEMON_TOKEN_FILENAME),
    );
    expect(
      getDaemonTokenPath({ USERPROFILE: "/Users/alice", HOME: "/msys/alice" }, "win32"),
    ).toBe(join("/Users/alice", "AppData", "Roaming", "spore", DAEMON_TOKEN_FILENAME));

    const dataDir = makeTempHome();
    expect(readLocalDaemonToken({ SPORE_DATA_DIR: dataDir })).toBeNull();
    expect(
      readLocalDaemonToken({ SPORE_DATA_DIR: dataDir, SPORE_DIRECT_TOKEN: "  spore_daemon_env_123  " }),
    ).toBe("spore_daemon_env_123");

    const tokenFile = join(dataDir, DAEMON_TOKEN_FILENAME);
    writeFileSync(tokenFile, "   \n", "utf8");
    expect(readLocalDaemonToken({ SPORE_DATA_DIR: dataDir })).toBeNull();
    expect(
      readLocalDaemonToken({ SPORE_DATA_DIR: dataDir, SPORE_DIRECT_TOKEN: "spore_daemon_env_fallback" }),
    ).toBe("spore_daemon_env_fallback");

    writeFileSync(tokenFile, "  spore_daemon_abc123  \n", "utf8");
    expect(readLocalDaemonToken({ SPORE_DATA_DIR: dataDir })).toBe("spore_daemon_abc123");
    expect(
      readLocalDaemonToken({ SPORE_DATA_DIR: dataDir, SPORE_DIRECT_TOKEN: "spore_daemon_env_ignored" }),
    ).toBe("spore_daemon_abc123");
  });

  it("authenticates via SPORE_DIRECT_TOKEN env fallback when no daemon_token file exists", async () => {
    const home = makeTempHome();
    const emptyDataDir = join(home, "empty-data");
    mkdirSync(emptyDataDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      SPORE_DATA_DIR: emptyDataDir,
      SPORE_DIRECT_TOKEN: "spore_daemon_from_env",
    };

    const healthyFetch: typeof fetch = async (url) => {
      expect(String(url)).toBe(`${DEFAULT_DIRECT_URL}/healthz`);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const result = await checkAuthAsync(env, { fetchImpl: healthyFetch });
    expect(result).toEqual({
      authenticated: true,
      source: "desktop-daemon",
      serverUrl: DEFAULT_DIRECT_URL,
      isElp: false,
      isDirectGateway: true,
    });
  });

  it("honors custom loopback DirectGateway serverUrl saved in spore.json on restart", async () => {
    const home = makeTempHome();
    const dataDir = join(home, "daemon-data");
    mkdirSync(dataDir, { recursive: true });
    const customDirectUrl = "http://127.0.0.1:28791";
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), "spore_daemon_custom_port\n", "utf8");
    const env: NodeJS.ProcessEnv = { HOME: home, SPORE_DATA_DIR: dataDir };

    // Simulate --login Option 1 saving custom loopback serverUrl without apiKey.
    saveSporeConfigAtomic({ serverUrl: customDirectUrl }, env);

    const probedUrls: string[] = [];
    const customHealthyFetch: typeof fetch = async (url) => {
      const target = String(url);
      probedUrls.push(target);
      if (target === `${customDirectUrl}/healthz`) {
        return new Response(JSON.stringify({ ok: true, mode: "direct", status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("down", { status: 503 });
    };

    const fromSavedCustom = await checkAuthAsync(env, { fetchImpl: customHealthyFetch });
    expect(fromSavedCustom).toEqual({
      authenticated: true,
      source: "desktop-daemon",
      serverUrl: customDirectUrl,
      isElp: false,
      isDirectGateway: true,
    });
    expect(probedUrls).toEqual([`${customDirectUrl}/healthz`]);

    // SPORE_DAEMON_URL overrides saved config.serverUrl.
    const overrideUrl = "http://127.0.0.1:28792";
    const overrideFetch: typeof fetch = async (url) => {
      expect(String(url)).toBe(`${overrideUrl}/healthz`);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const fromEnvOverride = await checkAuthAsync(
      { ...env, SPORE_DAEMON_URL: overrideUrl },
      { fetchImpl: overrideFetch },
    );
    expect(fromEnvOverride.serverUrl).toBe(overrideUrl);

    // Non-loopback or ELP serverUrl in spore.json (without apiKey) falls back to DEFAULT_DIRECT_URL.
    for (const ignoredUrl of [DEFAULT_CLOUD_SERVER, DEFAULT_ELP_URL]) {
      saveSporeConfigAtomic({ serverUrl: ignoredUrl }, env);
      const fallbackFetch: typeof fetch = async (url) => {
        expect(String(url)).toBe(`${DEFAULT_DIRECT_URL}/healthz`);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      };
      const result = await checkAuthAsync(env, { fetchImpl: fallbackFetch });
      expect(result.authenticated).toBe(true);
      expect(result.serverUrl).toBe(DEFAULT_DIRECT_URL);
    }
  });

  it("supports zero-login DirectGateway auto-auth when healthy and rejects stale daemon_token files", async () => {
    const home = makeTempHome();
    const dataDir = join(home, "daemon-data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), "spore_daemon_live_token\n", "utf8");
    const env: NodeJS.ProcessEnv = { HOME: home, SPORE_DATA_DIR: dataDir };

    // Sync checkAuth does not falsely authenticate from a token file alone.
    expect(checkAuth(env).authenticated).toBe(false);

    // Stale token file when Spore Desktop is NOT running -> unauthenticated.
    const downFetch: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:18791");
    };
    await expect(checkAuthAsync(env, { fetchImpl: downFetch })).resolves.toEqual({
      authenticated: false,
    });

    // Live DirectGateway (/healthz 200 OK) + daemon_token -> authenticated via desktop-daemon.
    const healthyFetch: typeof fetch = async (url) => {
      expect(String(url)).toBe(`${DEFAULT_DIRECT_URL}/healthz`);
      return new Response(
        JSON.stringify({ ok: true, mode: "direct", status: "ok", version: "0.9.0", linked: true }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const autoAuth = await checkAuthAsync(env, { fetchImpl: healthyFetch });
    expect(autoAuth).toEqual({
      authenticated: true,
      source: "desktop-daemon",
      serverUrl: DEFAULT_DIRECT_URL,
      isElp: false,
      isDirectGateway: true,
    });
    expect(JSON.stringify(autoAuth)).not.toContain("spore_daemon_live_token");

    // Priority: saved spore.json beats desktop-daemon without probing /healthz.
    let probeCalls = 0;
    const countingFetch: typeof fetch = async () => {
      probeCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    saveSporeConfigAtomic({ serverUrl: DEFAULT_CLOUD_SERVER, apiKey: "sk_spore_saved123" }, env);
    const fromConfig = await checkAuthAsync(env, { fetchImpl: countingFetch });
    expect(fromConfig.source).toBe("config");
    expect(probeCalls).toBe(0);

    // Priority: SPORE_API_KEY env var beats saved spore.json and desktop-daemon.
    const fromEnv = await checkAuthAsync(
      { ...env, SPORE_API_KEY: "sk_local_envkey999" },
      { fetchImpl: countingFetch },
    );
    expect(fromEnv.source).toBe("env");
    expect(fromEnv.isElp).toBe(true);
    expect(probeCalls).toBe(0);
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
      if (u.endsWith("/health") || u.endsWith("/healthz")) {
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

    input.write(`3\nb\n${rawSecret}\n`);
    input.end();

    const ok = await runTerminalLogin({
      input,
      output,
      env: { HOME: home },
      fetchImpl: mockFetch,
    });

    expect(ok).toBe(true);
    expect(captured).toContain(`1) Spore Desktop Local Daemon (${DEFAULT_DIRECT_URL}/v1) [not detected]`);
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

  it("connects to Spore Desktop Local Daemon in --login with zero manual API key pasting", async () => {
    const home = makeTempHome();
    const dataDir = join(home, "daemon-data");
    mkdirSync(dataDir, { recursive: true });
    const rawDaemonToken = "spore_daemon_super_secret_999";
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), `${rawDaemonToken}\n`, "utf8");
    const env: NodeJS.ProcessEnv = { HOME: home, SPORE_DATA_DIR: dataDir };

    // Pre-existing cloud credentials should be cleared when switching to Local Desktop.
    saveSporeConfigAtomic({ serverUrl: DEFAULT_CLOUD_SERVER, apiKey: "sk_spore_old_cloud_key" }, env);

    const input = new PassThrough();
    const output = new PassThrough();
    let captured = "";
    output.on("data", (chunk) => {
      captured += chunk.toString();
    });

    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u === `${DEFAULT_DIRECT_URL}/healthz`) {
        return new Response(JSON.stringify({ ok: true, mode: "direct", status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u === `${DEFAULT_DIRECT_URL}/v1/models`) {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${rawDaemonToken}`);
        return new Response(JSON.stringify({ data: [{ id: "qwen3-coder-30b:64k:personal" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("down", { status: 503 });
    };

    // Press Enter to accept default choice 1 (Spore Desktop Local Daemon).
    input.write("\n");
    input.end();

    const ok = await runTerminalLogin({
      input,
      output,
      env,
      fetchImpl: mockFetch,
    });

    expect(ok).toBe(true);
    expect(captured).toContain(`1) Spore Desktop Local Daemon (${DEFAULT_DIRECT_URL}/v1) [running]`);
    expect(captured).toContain("Choose connection [1/2/3] (default 1):");
    expect(captured).toContain("Zero-login auto-connect is active.");
    expect(captured).not.toContain("API key:");
    expect(captured).not.toContain(rawDaemonToken);

    const saved = JSON.parse(readFileSync(getConfigPath(env), "utf8")) as {
      serverUrl?: string;
      apiKey?: string;
    };
    expect(saved).toEqual({ serverUrl: DEFAULT_DIRECT_URL });
    expect(JSON.stringify(saved)).not.toContain(rawDaemonToken);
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
      if (u === `${DEFAULT_DIRECT_URL}/healthz`) {
        return new Response("down", { status: 503 });
      }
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

    input.write(`2\n${rawSecret}\n`);
    input.end();

    const ok = await runTerminalLogin({
      input,
      output,
      env: { HOME: home },
      fetchImpl: mockFetch,
    });

    expect(ok).toBe(true);
    expect(captured).toContain("[running]");
    expect(captured).not.toContain(LOCAL_STARTUP_TIP);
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

  it("prints a startup tip when neither local daemon nor encrypted local proxy is detected", async () => {
    const home = makeTempHome();
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = "";
    output.on("data", (chunk) => {
      captured += chunk.toString();
    });

    const mockFetch: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED");
    };

    input.write("2\n");
    input.end();

    const ok = await runTerminalLogin({
      input,
      output,
      env: { HOME: home },
      fetchImpl: mockFetch,
    });

    expect(ok).toBe(false);
    expect(captured).toContain("[not detected]");
    expect(captured).toContain(LOCAL_STARTUP_TIP);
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
      if (u.endsWith("/health") || u.endsWith("/healthz")) return new Response("down", { status: 503 });
      if (u === `${DEFAULT_CLOUD_SERVER}/api/v1/models`) {
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${rawSecret}`);
        return new Response(JSON.stringify({ data: [{ id: "qwen3-coder-30b:64k" }] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    input.write("3\n\n");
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
      if (u.endsWith("/health") || u.endsWith("/healthz")) return new Response("down", { status: 503 });
      if (u === `${DEFAULT_CLOUD_SERVER}/api/v1/models`) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    input.write(`3\na\n${rawSecret}\n`);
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

describe("detectDirectGatewayHealth", () => {
  it("returns true when /healthz responds 200 with ok payload", async () => {
    const mockFetch: typeof fetch = async (url) => {
      expect(String(url)).toBe(`${DEFAULT_DIRECT_URL}/healthz`);
      return new Response(
        JSON.stringify({ ok: true, mode: "direct", status: "ok", version: "0.9.0", linked: true }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    await expect(detectDirectGatewayHealth({ fetchImpl: mockFetch })).resolves.toBe(true);
  });

  it("returns false when /healthz responds 200 with ok: false or non-200 status", async () => {
    const badBodyFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: false, status: "degraded" }), { status: 200 });
    await expect(detectDirectGatewayHealth({ fetchImpl: badBodyFetch })).resolves.toBe(false);

    const errorStatusFetch: typeof fetch = async () => new Response("unavailable", { status: 503 });
    await expect(detectDirectGatewayHealth({ fetchImpl: errorStatusFetch })).resolves.toBe(false);
  });

  it("returns false when connection is refused or probe times out", async () => {
    const refusedFetch: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:18791");
    };
    await expect(detectDirectGatewayHealth({ fetchImpl: refusedFetch })).resolves.toBe(false);

    const timeoutFetch: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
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

    await expect(
      detectDirectGatewayHealth({ fetchImpl: timeoutFetch, timeoutMs: 30 }),
    ).resolves.toBe(false);
  });
});
