import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserLoginError } from "./browser-auth.js";
import {
  ALLOW_PLAINTEXT_CLOUD_ENV_VAR,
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
  getProxyKeysPath,
  isDirectGatewayUrl,
  isElpUrl,
  isLoopbackUrl,
  isPlaintextCloudAllowed,
  isValidApiKey,
  isValidLocalKey,
  openaiBaseUrl,
  PROXY_KEYS_FILENAME,
  readLocalDaemonToken,
  readScopedLocalInferenceKey,
  redactApiKey,
  runTerminalLogin,
  runTerminalLogout,
  saveSporeConfigAtomic,
  SPORE_KEY_DASHBOARD_URL,
} from "./auth.js";
import { SessionStore } from "./session-store.js";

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

  it("resolves proxy_keys.json, requires scoped sk_local_ for DirectGateway, and refuses daemon_token-only auth", async () => {
    const home = makeTempHome();
    const dataDir = join(home, "empty-data");
    mkdirSync(dataDir, { recursive: true });
    expect(getProxyKeysPath({ SPORE_DATA_DIR: dataDir })).toBe(join(dataDir, PROXY_KEYS_FILENAME));
    expect(isValidLocalKey("sk_local_abc")).toBe(true);
    expect(isValidLocalKey("spore_daemon_abc")).toBe(false);

    const healthyFetch: typeof fetch = async (url) => {
      expect(String(url)).toBe(`${DEFAULT_DIRECT_URL}/healthz`);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    // SPORE_DIRECT_TOKEN / daemon_token alone must fail closed and never authenticate Pi inference.
    const daemonOnlyEnv: NodeJS.ProcessEnv = {
      HOME: home,
      SPORE_DATA_DIR: dataDir,
      SPORE_DIRECT_TOKEN: "spore_daemon_from_env",
    };
    const daemonOnlyResult = await checkAuthAsync(daemonOnlyEnv, { fetchImpl: healthyFetch });
    expect(daemonOnlyResult.authenticated).toBe(false);
    expect(daemonOnlyResult.reason).toBe("missing_scoped_inference_key");
    expect(daemonOnlyResult.error).toContain("sk_local_");

    // Scoped SPORE_LOCAL_API_KEY env fallback authenticates DirectGateway without exposing daemon_token.
    const scopedEnv: NodeJS.ProcessEnv = {
      HOME: home,
      SPORE_DATA_DIR: dataDir,
      SPORE_LOCAL_API_KEY: "sk_local_scoped_from_env",
    };
    expect(readScopedLocalInferenceKey(scopedEnv)).toBe("sk_local_scoped_from_env");
    const result = await checkAuthAsync(scopedEnv, { fetchImpl: healthyFetch });
    expect(result).toMatchObject({
      authenticated: true,
      source: "desktop-daemon",
      serverUrl: DEFAULT_DIRECT_URL,
      isElp: false,
      isDirectGateway: true,
    });
    expect(result.accountId).toMatch(/^local_[0-9a-f]{24}$/);
  });

  it("honors custom loopback DirectGateway serverUrl saved in spore.json on restart", async () => {
    const home = makeTempHome();
    const dataDir = join(home, "daemon-data");
    mkdirSync(dataDir, { recursive: true });
    const customDirectUrl = "http://127.0.0.1:28791";
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), "spore_daemon_custom_port\n", "utf8");
    writeFileSync(
      join(dataDir, PROXY_KEYS_FILENAME),
      JSON.stringify({ local_api_key: "sk_local_custom_port_key" }),
      "utf8",
    );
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
    expect(fromSavedCustom).toMatchObject({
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

  it("supports zero-login DirectGateway auto-auth with scoped sk_local_ and fails closed when ELP is down", async () => {
    const home = makeTempHome();
    const dataDir = join(home, "daemon-data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), "spore_daemon_live_token\n", "utf8");
    writeFileSync(
      join(dataDir, PROXY_KEYS_FILENAME),
      JSON.stringify({ local_api_key: "sk_local_live_scoped_token" }),
      "utf8",
    );
    const env: NodeJS.ProcessEnv = { HOME: home, SPORE_DATA_DIR: dataDir };

    // Sync checkAuth does not falsely authenticate from a token file alone.
    expect(checkAuth(env).authenticated).toBe(false);

    // Stale token files when Spore Desktop is NOT running -> direct_unavailable (transient, not logged out).
    const downFetch: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:18791");
    };
    await expect(checkAuthAsync(env, { fetchImpl: downFetch })).resolves.toMatchObject({
      authenticated: false,
      reason: "direct_unavailable",
    });

    // Live DirectGateway (/healthz 200 OK) + proxy_keys.json sk_local_ -> authenticated via desktop-daemon.
    const healthyFetch: typeof fetch = async (url) => {
      const target = String(url);
      if (target === `${DEFAULT_DIRECT_URL}/healthz`) {
        return new Response(
          JSON.stringify({ ok: true, mode: "direct", status: "ok", version: "0.9.0", linked: true }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (target === `${DEFAULT_DIRECT_URL}/v1/daemon/status`) {
        return new Response(JSON.stringify({ running: true, linked: true, user_id: "usr_alice" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };
    const autoAuth = await checkAuthAsync(env, { fetchImpl: healthyFetch });
    expect(autoAuth).toMatchObject({
      authenticated: true,
      source: "desktop-daemon",
      serverUrl: DEFAULT_DIRECT_URL,
      isElp: false,
      isDirectGateway: true,
    });
    expect(autoAuth.accountId).toMatch(/^user_[0-9a-f]{24}$/);
    expect(JSON.stringify(autoAuth)).not.toContain("spore_daemon_live_token");
    expect(JSON.stringify(autoAuth)).not.toContain("sk_local_live_scoped_token");

    // W2-P0-12: Saved plaintext cloud serverUrl fails closed without SPORE_ALLOW_PLAINTEXT_CLOUD=1.
    saveSporeConfigAtomic({ serverUrl: DEFAULT_CLOUD_SERVER, apiKey: "sk_spore_saved123" }, env);
    const blockedCloud = await checkAuthAsync(env, { fetchImpl: healthyFetch });
    expect(blockedCloud.authenticated).toBe(false);
    expect(blockedCloud.reason).toBe("plaintext_cloud_blocked");

    // W2-P0-12: Saved ELP config verifies ELP health and fails closed when ELP is unavailable.
    saveSporeConfigAtomic({ serverUrl: DEFAULT_ELP_URL, apiKey: "sk_local_saved123" }, env);
    const elpDown = await checkAuthAsync(env, { fetchImpl: downFetch });
    expect(elpDown.authenticated).toBe(false);
    expect(elpDown.reason).toBe("elp_unavailable");
    expect(elpDown.error).toContain("Encrypted Local Proxy");

    const elpHealthyFetch: typeof fetch = async (url) => {
      if (String(url) === `${DEFAULT_ELP_URL}/health`) {
        return new Response("ok", { status: 200 });
      }
      return new Response("down", { status: 503 });
    };
    const fromConfig = await checkAuthAsync(env, { fetchImpl: elpHealthyFetch });
    expect(fromConfig.authenticated).toBe(true);
    expect(fromConfig.source).toBe("config");
    expect(fromConfig.isElp).toBe(true);

    // Priority: SPORE_API_KEY env var beats saved spore.json and defaults to ELP (never plaintext cloud).
    const fromEnv = await checkAuthAsync(
      { ...env, SPORE_API_KEY: "sk_spore_envkey999" },
      { fetchImpl: elpHealthyFetch },
    );
    expect(fromEnv.authenticated).toBe(true);
    expect(fromEnv.source).toBe("env");
    expect(fromEnv.serverUrl).toBe(DEFAULT_ELP_URL);
    expect(fromEnv.isElp).toBe(true);
  });

  it("saves config atomically with 0600 mode, defaults keys to ELP, and blocks plaintext cloud without opt-in", () => {
    const home = makeTempHome();
    const env: NodeJS.ProcessEnv = { HOME: home };

    expect(checkAuth(env).authenticated).toBe(false);
    expect(isPlaintextCloudAllowed(env)).toBe(false);

    // Explicit plaintext cloud URL is blocked by default.
    const savedPath = saveSporeConfigAtomic(
      { serverUrl: DEFAULT_CLOUD_SERVER, apiKey: "sk_spore_testkey123" },
      env,
    );
    expect(savedPath).toBe(getConfigPath(env));
    expect(statSync(savedPath).mode & 0o777).toBe(0o600);

    const blocked = checkAuth(env);
    expect(blocked.authenticated).toBe(false);
    expect(blocked.reason).toBe("plaintext_cloud_blocked");

    // Explicit opt-in allows plaintext cloud.
    const optedIn = checkAuth({ ...env, [ALLOW_PLAINTEXT_CLOUD_ENV_VAR]: "1" });
    expect(optedIn.authenticated).toBe(true);
    expect(optedIn.source).toBe("config");

    // Saving ELP config or setting SPORE_API_KEY without SPORE_SERVER_URL defaults to ELP.
    saveSporeConfigAtomic({ serverUrl: DEFAULT_ELP_URL, apiKey: "sk_local_testkey123" }, env);
    const fromFile = checkAuth(env);
    expect(fromFile.authenticated).toBe(true);
    expect(fromFile.source).toBe("config");
    expect(fromFile.isElp).toBe(true);

    const fromEnv = checkAuth({ HOME: home, SPORE_API_KEY: "sk_spore_envkey999" });
    expect(fromEnv.authenticated).toBe(true);
    expect(fromEnv.source).toBe("env");
    expect(fromEnv.serverUrl).toBe(DEFAULT_ELP_URL);
    expect(fromEnv.isElp).toBe(true);
  });

  it("blocks non-loopback SPORE_SERVER_URL when key comes from spore.json unless plaintext cloud opt-in is set", async () => {
    const home = makeTempHome();
    const baseEnv: NodeJS.ProcessEnv = { HOME: home };
    saveSporeConfigAtomic({ serverUrl: DEFAULT_ELP_URL, apiKey: "sk_spore_configkey123" }, baseEnv);

    const envWithCloudUrl: NodeJS.ProcessEnv = {
      HOME: home,
      SPORE_SERVER_URL: DEFAULT_CLOUD_SERVER,
    };

    const syncBlocked = checkAuth(envWithCloudUrl);
    expect(syncBlocked.authenticated).toBe(false);
    expect(syncBlocked.reason).toBe("plaintext_cloud_blocked");
    expect(syncBlocked.error).toContain(DEFAULT_CLOUD_SERVER);

    const asyncBlocked = await checkAuthAsync(envWithCloudUrl, {
      fetchImpl: async () => {
        throw new Error("should not probe network when plaintext cloud is blocked");
      },
    });
    expect(asyncBlocked.authenticated).toBe(false);
    expect(asyncBlocked.reason).toBe("plaintext_cloud_blocked");

    const optedIn = checkAuth({
      ...envWithCloudUrl,
      [ALLOW_PLAINTEXT_CLOUD_ENV_VAR]: "1",
    });
    expect(optedIn.authenticated).toBe(true);
    expect(optedIn.source).toBe("config");
    expect(optedIn.serverUrl).toBe(DEFAULT_CLOUD_SERVER);
    expect(optedIn.isElp).toBe(false);
    expect(optedIn.isDirectGateway).toBe(false);

    // Loopback SPORE_SERVER_URL overrides a cloud URL saved in spore.json.
    saveSporeConfigAtomic(
      { serverUrl: DEFAULT_CLOUD_SERVER, apiKey: "sk_spore_configkey123" },
      baseEnv,
    );
    const loopbackOverride = checkAuth({
      HOME: home,
      SPORE_SERVER_URL: DEFAULT_ELP_URL,
    });
    expect(loopbackOverride.authenticated).toBe(true);
    expect(loopbackOverride.source).toBe("config");
    expect(loopbackOverride.serverUrl).toBe(DEFAULT_ELP_URL);
    expect(loopbackOverride.isElp).toBe(true);
  });

  it("blocks non-loopback SPORE_DAEMON_URL with spore.json config key or SPORE_API_KEY unless plaintext cloud opt-in is set", async () => {
    const home = makeTempHome();
    saveSporeConfigAtomic(
      { serverUrl: DEFAULT_ELP_URL, apiKey: "sk_spore_configkey123" },
      { HOME: home },
    );

    const daemonCloudEnv: NodeJS.ProcessEnv = {
      HOME: home,
      SPORE_DAEMON_URL: DEFAULT_CLOUD_SERVER,
    };

    const syncBlocked = checkAuth(daemonCloudEnv);
    expect(syncBlocked.authenticated).toBe(false);
    expect(syncBlocked.reason).toBe("plaintext_cloud_blocked");
    expect(syncBlocked.error).toContain(DEFAULT_CLOUD_SERVER);

    const asyncBlocked = await checkAuthAsync(daemonCloudEnv, {
      fetchImpl: async () => {
        throw new Error("should not probe network when plaintext cloud is blocked");
      },
    });
    expect(asyncBlocked.authenticated).toBe(false);
    expect(asyncBlocked.reason).toBe("plaintext_cloud_blocked");

    const envKeyBlocked = checkAuth({
      HOME: home,
      SPORE_API_KEY: "sk_spore_envkey123",
      SPORE_DAEMON_URL: DEFAULT_CLOUD_SERVER,
    });
    expect(envKeyBlocked.authenticated).toBe(false);
    expect(envKeyBlocked.reason).toBe("plaintext_cloud_blocked");

    const optedIn = checkAuth({
      ...daemonCloudEnv,
      [ALLOW_PLAINTEXT_CLOUD_ENV_VAR]: "1",
    });
    expect(optedIn.authenticated).toBe(true);
    expect(optedIn.source).toBe("config");
    expect(optedIn.serverUrl).toBe(DEFAULT_CLOUD_SERVER);

    // SPORE_SERVER_URL takes precedence over SPORE_DAEMON_URL.
    const serverWins = checkAuth({
      HOME: home,
      SPORE_SERVER_URL: DEFAULT_ELP_URL,
      SPORE_DAEMON_URL: DEFAULT_CLOUD_SERVER,
    });
    expect(serverWins.authenticated).toBe(true);
    expect(serverWins.source).toBe("config");
    expect(serverWins.serverUrl).toBe(DEFAULT_ELP_URL);
    expect(serverWins.isElp).toBe(true);
  });

  it("W2-P0-12: refuses plaintext cloud in --login by default and allows it only with SPORE_ALLOW_PLAINTEXT_CLOUD=1", async () => {
    const home = makeTempHome();

    // Without SPORE_ALLOW_PLAINTEXT_CLOUD=1, selecting option 3 fails closed without contacting cloud.
    {
      const input = new PassThrough();
      const output = new PassThrough();
      let captured = "";
      output.on("data", (chunk) => {
        captured += chunk.toString();
      });

      const neverCloudFetch: typeof fetch = async (url) => {
        const u = String(url);
        if (u.endsWith("/health") || u.endsWith("/healthz")) {
          return new Response("down", { status: 503 });
        }
        throw new Error(`Unexpected cloud fetch: ${u}`);
      };

      input.write("3\n");
      input.end();

      const ok = await runTerminalLogin({
        input,
        output,
        env: { HOME: home },
        fetchImpl: neverCloudFetch,
      });

      expect(ok).toBe(false);
      expect(captured).toContain("Refused plaintext cloud connection");
      expect(captured).toContain(ALLOW_PLAINTEXT_CLOUD_ENV_VAR);
    }

    // With explicit SPORE_ALLOW_PLAINTEXT_CLOUD=1, option 3 works and redacts key in output.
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
      env: { HOME: home, [ALLOW_PLAINTEXT_CLOUD_ENV_VAR]: "1" },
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

  it("connects to Spore Desktop Local Daemon in --login using scoped sk_local_ (never daemon_token)", async () => {
    const home = makeTempHome();
    const dataDir = join(home, "daemon-data");
    mkdirSync(dataDir, { recursive: true });
    const rawDaemonToken = "spore_daemon_super_secret_999";
    const rawScopedKey = "sk_local_scoped_proxy_key_888";
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), `${rawDaemonToken}\n`, "utf8");
    writeFileSync(
      join(dataDir, PROXY_KEYS_FILENAME),
      JSON.stringify({ local_api_key: rawScopedKey }),
      "utf8",
    );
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
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${rawScopedKey}`);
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
    expect(captured).toContain("Choose connection [1/2] (default 1):");
    expect(captured).toContain("Zero-login auto-connect is active.");
    expect(captured).not.toContain("API key:");
    expect(captured).not.toContain(rawDaemonToken);
    expect(captured).not.toContain(rawScopedKey);

    const saved = JSON.parse(readFileSync(getConfigPath(env), "utf8")) as {
      serverUrl?: string;
      apiKey?: string;
    };
    expect(saved).toEqual({ serverUrl: DEFAULT_DIRECT_URL });
    expect(JSON.stringify(saved)).not.toContain(rawDaemonToken);
    expect(JSON.stringify(saved)).not.toContain(rawScopedKey);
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
      serverUrl?: string;
      apiKey: string;
    };
    expect(saved.serverUrl).toBeUndefined();
    expect(saved.apiKey).toBe(rawSecret);

    const authCheck = checkAuth({ HOME: home });
    expect(authCheck).toMatchObject({
      authenticated: true,
      source: "config",
      serverUrl: DEFAULT_ELP_URL,
      isElp: true,
    });
  });

  it("W3-P1-30: falls back from unreachable ELP (18790) to healthy loopback DirectGateway (18791) when apiKey is configured", async () => {
    const home = makeTempHome();
    const dataDir = join(home, "spore-data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), "spore_daemon_fallback_tok\n", "utf8");
    writeFileSync(
      join(dataDir, PROXY_KEYS_FILENAME),
      JSON.stringify({ local_api_key: "sk_local_live_fallback_key" }),
      "utf8",
    );

    const elpDownDirectHealthyFetch: typeof fetch = async (url) => {
      const target = String(url);
      if (target.startsWith(DEFAULT_ELP_URL)) {
        throw new Error("connect ECONNREFUSED 127.0.0.1:18790");
      }
      if (target === `${DEFAULT_DIRECT_URL}/healthz`) {
        return new Response(JSON.stringify({ ok: true, mode: "direct", status: "ok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    // 1) Env SPORE_API_KEY (sk_spore_) with ELP down and DirectGateway healthy -> clean DirectGateway fallback
    // preserving the key's accountId so persisted sessions are not pruned during cloud outage.
    const envWithCloudKey: NodeJS.ProcessEnv = {
      HOME: home,
      SPORE_DATA_DIR: dataDir,
      SPORE_API_KEY: "sk_spore_cloud_key_123",
    };
    const expectedAccountId = checkAuth(envWithCloudKey).accountId;
    const envFallback = await checkAuthAsync(envWithCloudKey, {
      fetchImpl: elpDownDirectHealthyFetch,
    });
    expect(envFallback).toMatchObject({
      authenticated: true,
      source: "desktop-daemon",
      serverUrl: DEFAULT_DIRECT_URL,
      isElp: false,
      isDirectGateway: true,
      accountId: expectedAccountId,
    });

    // 2) Saved spore.json (both modern { apiKey } and legacy { serverUrl: DEFAULT_ELP_URL, apiKey })
    // falls back cleanly when ELP is down.
    const configEnv: NodeJS.ProcessEnv = { HOME: home, SPORE_DATA_DIR: dataDir };
    for (const cfg of [
      { apiKey: "sk_spore_saved_key_456" },
      { serverUrl: DEFAULT_ELP_URL, apiKey: "sk_local_saved_legacy_789" },
    ]) {
      saveSporeConfigAtomic(cfg, configEnv);
      const syncAccountId = checkAuth(configEnv).accountId;
      const cfgFallback = await checkAuthAsync(configEnv, {
        fetchImpl: elpDownDirectHealthyFetch,
      });
      expect(cfgFallback).toMatchObject({
        authenticated: true,
        source: "desktop-daemon",
        serverUrl: DEFAULT_DIRECT_URL,
        isElp: false,
        isDirectGateway: true,
        accountId: syncAccountId,
      });
    }

    // 3) When ELP is down and DirectGateway is healthy, sk_spore_ + daemon_token WITHOUT proxy_keys.json
    // fails closed with missing_scoped_inference_key (never leaks daemon_token).
    const noProxyKeysDir = join(home, "no-proxy-keys");
    mkdirSync(noProxyKeysDir, { recursive: true });
    writeFileSync(join(noProxyKeysDir, DAEMON_TOKEN_FILENAME), "spore_daemon_only\n", "utf8");
    const missingKeyRes = await checkAuthAsync(
      {
        HOME: home,
        SPORE_DATA_DIR: noProxyKeysDir,
        SPORE_API_KEY: "sk_spore_cloud_key_123",
      },
      { fetchImpl: elpDownDirectHealthyFetch },
    );
    expect(missingKeyRes.authenticated).toBe(false);
    expect(missingKeyRes.reason).toBe("missing_scoped_inference_key");

    // 4) When BOTH ELP and DirectGateway are down -> fails closed with elp_unavailable (never plaintext cloud).
    const allDownRes = await checkAuthAsync(envWithCloudKey, {
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    expect(allDownRes.authenticated).toBe(false);
    expect(allDownRes.reason).toBe("elp_unavailable");
  });

  it("fails closed with startup tip when neither local daemon nor encrypted local proxy is detected", async () => {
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
    expect(captured).toContain("Encrypted Local Proxy");
  });

  it("saves a key returned by browser sign-in when plaintext cloud opt-in is enabled", async () => {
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
      env: { HOME: home, [ALLOW_PLAINTEXT_CLOUD_ENV_VAR]: "1" },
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

  it("falls back to pasting a key when browser sign-in times out under plaintext cloud opt-in", async () => {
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
      env: { HOME: home, [ALLOW_PLAINTEXT_CLOUD_ENV_VAR]: "1" },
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

  it("rejects unsafe SPORE_APP_URL values during cloud login without invoking browserLogin", async () => {
    const home = makeTempHome();
    let browserCalled = false;

    for (const badAppUrl of [
      "http://evil.example",
      "file:///tmp/app",
      "https://app.sporeintel.com&calc.exe",
    ]) {
      const input = new PassThrough();
      const output = new PassThrough();
      let captured = "";
      output.on("data", (chunk) => {
        captured += chunk.toString();
      });
      input.write("3\na\n");
      input.end();

      const ok = await runTerminalLogin({
        input,
        output,
        env: {
          HOME: home,
          [ALLOW_PLAINTEXT_CLOUD_ENV_VAR]: "1",
          SPORE_APP_URL: badAppUrl,
        },
        fetchImpl: async () => new Response("down", { status: 503 }),
        browserLogin: async () => {
          browserCalled = true;
          return "sk_spore_should_not_run";
        },
      });

      expect(ok).toBe(false);
      expect(captured).toContain("Login failed:");
    }
    expect(browserCalled).toBe(false);
  });

  it("W2-P1-20: runTerminalLogout clears saved config, notifies daemon reset, and prunes persisted sessions", async () => {
    const home = makeTempHome();
    const dataDir = join(home, "spore-data");
    const sessionDir = join(home, "acp-sessions");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), "spore_daemon_reset_tok\n", "utf8");
    const env: NodeJS.ProcessEnv = { HOME: home, SPORE_DATA_DIR: dataDir };
    saveSporeConfigAtomic({ serverUrl: DEFAULT_ELP_URL, apiKey: "sk_local_old" }, env);

    const store = new SessionStore({ dir: sessionDir, accountId: "user_alice" });
    const file = store.ensureSessionFile("sess-1");
    store.save({
      sessionId: "sess-1",
      sessionFile: file,
      cwd: "/tmp/work",
      modelId: "m1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    let resetCalled = 0;
    const output = new PassThrough();
    let captured = "";
    output.on("data", (chunk) => {
      captured += chunk.toString();
    });

    const ok = await runTerminalLogout({
      output,
      env,
      sessionDir,
      fetchImpl: async (url, init) => {
        if (String(url) === `${DEFAULT_DIRECT_URL}/v1/daemon/reset-account-state`) {
          resetCalled += 1;
          expect(init?.method).toBe("POST");
          expect((init?.headers as Record<string, string>)?.Authorization).toBe(
            "Bearer spore_daemon_reset_tok",
          );
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    expect(ok).toBe(true);
    expect(resetCalled).toBe(1);
    expect(captured).toContain("reset local daemon account state");
    expect(JSON.parse(readFileSync(getConfigPath(env), "utf8"))).toEqual({});
    expect(store.list()).toEqual([]);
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

  it("W3-P0-5: returns direct_unavailable on DirectGateway health failure or /v1/daemon/status hiccup instead of falling back to local accountId", async () => {
    const home = makeTempHome();
    const dataDir = join(home, "daemon-data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, DAEMON_TOKEN_FILENAME), "spore_daemon_blip_tok\n", "utf8");
    writeFileSync(
      join(dataDir, PROXY_KEYS_FILENAME),
      JSON.stringify({ local_api_key: "sk_local_blip_scoped_key" }),
      "utf8",
    );
    const env: NodeJS.ProcessEnv = { HOME: home, SPORE_DATA_DIR: dataDir };

    // 1) /healthz timeout (e.g. GGUF mmap stall > 1s) -> direct_unavailable, not unauthenticated.
    const stallFetch: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        const onAbort = () => reject(signal?.reason ?? new Error("aborted"));
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    const stalled = await checkAuthAsync(env, { fetchImpl: stallFetch, timeoutMs: 25 });
    expect(stalled.authenticated).toBe(false);
    expect(stalled.reason).toBe("direct_unavailable");

    // 2) Explicit DirectGateway API key config with unreachable daemon -> direct_unavailable.
    const directKeyDown = await checkAuthAsync(
      {
        HOME: home,
        SPORE_API_KEY: "sk_local_direct_key",
        SPORE_SERVER_URL: DEFAULT_DIRECT_URL,
      },
      {
        fetchImpl: async () => {
          throw new Error("connect ECONNREFUSED 127.0.0.1:18791");
        },
      },
    );
    expect(directKeyDown.authenticated).toBe(false);
    expect(directKeyDown.reason).toBe("direct_unavailable");

    // 3) SPORE_DAEMON_URL configured without token files yet while daemon is restarting -> direct_unavailable.
    const emptyDataDir = join(home, "empty-daemon-data");
    mkdirSync(emptyDataDir, { recursive: true });
    const daemonUrlDown = await checkAuthAsync(
      {
        HOME: home,
        SPORE_DATA_DIR: emptyDataDir,
        SPORE_DAEMON_URL: DEFAULT_DIRECT_URL,
      },
      {
        fetchImpl: async () => {
          throw new Error("connect ECONNREFUSED 127.0.0.1:18791");
        },
      },
    );
    expect(daemonUrlDown.authenticated).toBe(false);
    expect(daemonUrlDown.reason).toBe("direct_unavailable");

    // 4) /healthz returns 200 { ok: true, linked: true } while /v1/daemon/status fails (503) ->
    // MUST return direct_unavailable and NEVER silently fall back to deriveAccountId("direct", ...).
    const status503Fetch: typeof fetch = async (url) => {
      const target = String(url);
      if (target === `${DEFAULT_DIRECT_URL}/healthz`) {
        return new Response(JSON.stringify({ ok: true, linked: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target === `${DEFAULT_DIRECT_URL}/v1/daemon/status`) {
        return new Response("temporarily unavailable", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    };
    const statusFailed = await checkAuthAsync(env, { fetchImpl: status503Fetch });
    expect(statusFailed.authenticated).toBe(false);
    expect(statusFailed.reason).toBe("direct_unavailable");
    expect(statusFailed.accountId).toBeUndefined();

    // 5) /healthz returns 200 { ok: true, linked: true } while /v1/daemon/status times out -> direct_unavailable.
    const statusTimeoutFetch: typeof fetch = (url, init) => {
      const target = String(url);
      if (target === `${DEFAULT_DIRECT_URL}/healthz`) {
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, linked: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return stallFetch(url, init);
    };
    const statusTimedOut = await checkAuthAsync(env, {
      fetchImpl: statusTimeoutFetch,
      timeoutMs: 25,
    });
    expect(statusTimedOut.authenticated).toBe(false);
    expect(statusTimedOut.reason).toBe("direct_unavailable");
    expect(statusTimedOut.accountId).toBeUndefined();
  });
});
