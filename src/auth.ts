import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { loginViaBrowser, resolveAppUrl, type BrowserLoginOptions } from "./browser-auth.js";

export const DEFAULT_CLOUD_SERVER = "https://api.sporeintel.com";
export const DEFAULT_ELP_URL = "http://127.0.0.1:18790";
export const DEFAULT_DIRECT_URL = "http://127.0.0.1:18791";
export const DAEMON_TOKEN_FILENAME = "daemon_token";
export const DAEMON_TOKEN_PREFIX = "spore_daemon_";
export const SPORE_KEY_DASHBOARD_URL = "https://app.sporeintel.com/code";
export const ELP_HEALTH_TIMEOUT_MS = 1500;
export const DIRECT_HEALTH_TIMEOUT_MS = 1000;
export const KEY_VALIDATE_TIMEOUT_MS = 10000;

export interface SporeConfig {
  serverUrl?: string;
  apiKey?: string;
}

export interface AuthCheckResult {
  authenticated: boolean;
  source?: "env" | "config" | "desktop-daemon";
  serverUrl?: string;
  isElp?: boolean;
  isDirectGateway?: boolean;
}

export interface CheckAuthAsyncOptions {
  directUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
}

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  return trimmed.replace(/\/(?:api\/)?v1$/i, "");
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

export function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(normalizeServerUrl(url));
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isLoopbackHost(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function isElpUrl(url: string): boolean {
  try {
    const parsed = new URL(normalizeServerUrl(url));
    return isLoopbackHost(parsed.hostname) && parsed.port === "18790";
  } catch {
    return false;
  }
}

export function isDirectGatewayUrl(url: string): boolean {
  try {
    const parsed = new URL(normalizeServerUrl(url));
    return isLoopbackHost(parsed.hostname) && parsed.port === "18791";
  } catch {
    return false;
  }
}

export function openaiBaseUrl(
  serverUrl: string,
  isLocal = isElpUrl(serverUrl) || isDirectGatewayUrl(serverUrl),
): string {
  const root = normalizeServerUrl(serverUrl);
  return isLocal ? `${root}/v1` : `${root}/api/v1`;
}

export function isValidApiKey(key: string): boolean {
  const trimmed = key.trim();
  return (
    (trimmed.startsWith("sk_spore_") && trimmed.length > "sk_spore_".length) ||
    (trimmed.startsWith("sk_local_") && trimmed.length > "sk_local_".length)
  );
}

export function redactApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.startsWith("sk_spore_")) return "sk_spore_****";
  if (trimmed.startsWith("sk_local_")) return "sk_local_****";
  if (trimmed.startsWith(DAEMON_TOKEN_PREFIX)) return `${DAEMON_TOKEN_PREFIX}****`;
  return "****";
}

export function getDaemonTokenPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const dataDir = env.SPORE_DATA_DIR?.trim();
  if (dataDir) {
    return join(dataDir, DAEMON_TOKEN_FILENAME);
  }
  const home =
    platform === "win32"
      ? env.USERPROFILE?.trim() || env.HOME?.trim() || homedir()
      : env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "spore", DAEMON_TOKEN_FILENAME);
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, "spore", DAEMON_TOKEN_FILENAME);
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  const configDir = xdgConfig && isAbsolute(xdgConfig) ? xdgConfig : join(home, ".config");
  return join(configDir, "spore", DAEMON_TOKEN_FILENAME);
}

export function readLocalDaemonToken(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const tokenPath = getDaemonTokenPath(env, platform);
  try {
    if (existsSync(tokenPath)) {
      const raw = readFileSync(tokenPath, "utf8").trim();
      if (raw.length > 0) return raw;
    }
  } catch {
    // Ignore unreadable token file and fall back to SPORE_DIRECT_TOKEN.
  }
  const envDirectToken = env.SPORE_DIRECT_TOKEN?.trim();
  return envDirectToken ? envDirectToken : null;
}

export function getConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, ".pi", "agent", "spore.json");
}

export function loadSporeConfig(env: NodeJS.ProcessEnv = process.env): SporeConfig {
  const configPath = getConfigPath(env);
  try {
    if (!existsSync(configPath)) return {};
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.serverUrl === "string" ? { serverUrl: record.serverUrl } : {}),
      ...(typeof record.apiKey === "string" ? { apiKey: record.apiKey } : {}),
    };
  } catch {
    return {};
  }
}

export function saveSporeConfigAtomic(config: SporeConfig, env: NodeJS.ProcessEnv = process.env): string {
  const configPath = getConfigPath(env);
  const dir = dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort permission tightening on platforms that support POSIX modes.
  }

  const tmpPath = join(dir, `.spore.json.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const content = `${JSON.stringify(config, null, 2)}\n`;
  writeFileSync(tmpPath, content, { mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort permission tightening.
  }
  renameSync(tmpPath, configPath);
  return configPath;
}

export function checkAuth(env: NodeJS.ProcessEnv = process.env): AuthCheckResult {
  const envKey = env.SPORE_API_KEY?.trim();
  if (envKey && isValidApiKey(envKey)) {
    const serverUrl = env.SPORE_SERVER_URL?.trim()
      ? normalizeServerUrl(env.SPORE_SERVER_URL)
      : envKey.startsWith("sk_local_")
        ? DEFAULT_ELP_URL
        : DEFAULT_CLOUD_SERVER;
    return {
      authenticated: true,
      source: "env",
      serverUrl,
      isElp: isElpUrl(serverUrl),
      isDirectGateway: isDirectGatewayUrl(serverUrl),
    };
  }

  const config = loadSporeConfig(env);
  const storedKey = config.apiKey?.trim();
  if (storedKey && isValidApiKey(storedKey)) {
    const serverUrl = config.serverUrl?.trim()
      ? normalizeServerUrl(config.serverUrl)
      : storedKey.startsWith("sk_local_")
        ? DEFAULT_ELP_URL
        : DEFAULT_CLOUD_SERVER;
    return {
      authenticated: true,
      source: "config",
      serverUrl,
      isElp: isElpUrl(serverUrl),
      isDirectGateway: isDirectGatewayUrl(serverUrl),
    };
  }

  return { authenticated: false };
}

export async function detectDirectGatewayHealth(options?: {
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const base = normalizeServerUrl(options?.url ?? DEFAULT_DIRECT_URL);
  const timeoutMs = options?.timeoutMs ?? DIRECT_HEALTH_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${base}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const raw = (await res.text()).trim();
    if (!raw) return true;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if ("ok" in record || "status" in record) {
          return record.ok === true || record.status === "ok";
        }
      }
      return true;
    } catch {
      return true;
    }
  } catch {
    return false;
  }
}

export async function checkAuthAsync(
  env: NodeJS.ProcessEnv = process.env,
  options?: CheckAuthAsyncOptions,
): Promise<AuthCheckResult> {
  const syncResult = checkAuth(env);
  if (syncResult.authenticated) {
    return syncResult;
  }

  const daemonToken = readLocalDaemonToken(env, options?.platform);
  if (!daemonToken) {
    return { authenticated: false };
  }

  const config = loadSporeConfig(env);
  const configDirectUrl =
    config.serverUrl?.trim() &&
    isLoopbackUrl(config.serverUrl) &&
    !isElpUrl(config.serverUrl)
      ? config.serverUrl.trim()
      : undefined;

  const directUrl = normalizeServerUrl(
    options?.directUrl?.trim() ||
      env.SPORE_DAEMON_URL?.trim() ||
      configDirectUrl ||
      DEFAULT_DIRECT_URL,
  );
  const healthy = await detectDirectGatewayHealth({
    url: directUrl,
    timeoutMs: options?.timeoutMs,
    fetchImpl: options?.fetchImpl,
  });
  if (!healthy) {
    return { authenticated: false };
  }

  return {
    authenticated: true,
    source: "desktop-daemon",
    serverUrl: directUrl,
    isElp: false,
    isDirectGateway: true,
  };
}

export async function detectElpHealth(options?: {
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const base = normalizeServerUrl(options?.url ?? DEFAULT_ELP_URL);
  const timeoutMs = options?.timeoutMs ?? ELP_HEALTH_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    const health = await fetchImpl(`${base}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (health.ok) return true;
    // spore CLI 0.7.9 and earlier do not expose /health.
    if (health.status !== 404) return false;
  } catch {
    return false;
  }

  try {
    const models = await fetchImpl(`${base}/v1/models`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    // A live ELP rejects missing auth with 401: "Missing Authorization bearer token. Use sk_local_ or sk_spore_."
    return models.ok || models.status === 401;
  } catch {
    return false;
  }
}

export async function validateSporeKey(
  baseUrl: string,
  apiKey: string,
  options?: {
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<{ modelCount: number }> {
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const timeoutMs = options?.timeoutMs ?? KEY_VALIDATE_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;

  const res = await fetchImpl(`${trimmedBase}/models`, {
    headers: {
      Authorization: `Bearer ${apiKey.trim()}`,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.status === 401 || res.status === 403) {
    throw new Error(`Authentication failed (${res.status}) for key ${redactApiKey(apiKey)}.`);
  }
  if (!res.ok) {
    throw new Error(`Endpoint check failed (${res.status}) at ${trimmedBase}/models.`);
  }

  try {
    const payload = (await res.json()) as { data?: unknown[] };
    return { modelCount: Array.isArray(payload.data) ? payload.data.length : 0 };
  } catch {
    return { modelCount: 0 };
  }
}

export interface TerminalLoginOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  browserLogin?: (options?: BrowserLoginOptions) => Promise<string>;
  signal?: AbortSignal;
}

export async function runTerminalLogin(options: TerminalLoginOptions = {}): Promise<boolean> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stderr;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;

  const write = (line: string) => {
    output.write(`${line}\n`);
  };

  const directUrl = normalizeServerUrl(env.SPORE_DAEMON_URL?.trim() || DEFAULT_DIRECT_URL);
  const [directHealthy, elpHealthy] = await Promise.all([
    detectDirectGatewayHealth({ url: directUrl, fetchImpl }),
    detectElpHealth({ fetchImpl }),
  ]);
  const daemonToken = readLocalDaemonToken(env);

  write("Sign in to Spore");
  write("");
  write(
    `1) Spore Desktop Local Daemon (${directUrl}/v1) [${directHealthy ? "running" : "not detected"}]`,
  );
  write(`2) Encrypted Local Proxy (${DEFAULT_ELP_URL}/v1) [${elpHealthy ? "running" : "not detected"}]`);
  write(`3) Spore Cloud API (${DEFAULT_CLOUD_SERVER}/api/v1)`);
  if (!directHealthy && !elpHealthy) {
    write('Tip: Open Spore Desktop or run "spore start" to enable local zero-login inference.');
  }
  write("");

  const rl = createInterface({ input, terminal: false });
  const queuedLines: string[] = [];
  const waitingResolvers: Array<(line: string | null) => void> = [];
  let closed = false;

  rl.on("line", (line) => {
    const resolver = waitingResolvers.shift();
    if (resolver) {
      resolver(line);
    } else {
      queuedLines.push(line);
    }
  });
  rl.on("close", () => {
    closed = true;
    while (waitingResolvers.length > 0) {
      waitingResolvers.shift()!(null);
    }
  });

  const ask = (prompt: string): Promise<string> => {
    output.write(prompt);
    if (queuedLines.length > 0) {
      return Promise.resolve(queuedLines.shift()!);
    }
    if (closed) {
      return Promise.resolve("");
    }
    return new Promise((resolve) => {
      waitingResolvers.push((line) => resolve(line ?? ""));
    });
  };

  try {
    const defaultChoice = directHealthy && daemonToken ? "1" : elpHealthy ? "2" : "3";
    const choiceRaw = (await ask(`Choose connection [1/2/3] (default ${defaultChoice}): `)).trim();
    const choice = choiceRaw || defaultChoice;

    if (choice !== "1" && choice !== "2" && choice !== "3") {
      write("Invalid selection. Expected 1, 2, or 3.");
      return false;
    }

    if (choice === "1") {
      if (!directHealthy) {
        write(
          `Spore Desktop Local Daemon was not detected at ${directUrl}. Open Spore Desktop or run "spore start --daemon" and try again.`,
        );
        return false;
      }
      if (!daemonToken) {
        write(
          "Spore Desktop Local Daemon is running, but no local daemon token was found. Restart Spore Desktop and try again.",
        );
        return false;
      }
      const directBaseUrl = openaiBaseUrl(directUrl, true);
      write(`Connecting to Spore Desktop Local Daemon at ${directBaseUrl}...`);
      const { modelCount } = await validateSporeKey(directBaseUrl, daemonToken, { fetchImpl });
      saveSporeConfigAtomic({ serverUrl: directUrl }, env);
      write(
        `Connected to Spore Desktop Local Daemon (${directBaseUrl}, ${modelCount} models available). Zero-login auto-connect is active.`,
      );
      return true;
    }

    const useElp = choice === "2";
    const serverUrl = useElp ? DEFAULT_ELP_URL : DEFAULT_CLOUD_SERVER;
    const baseUrl = openaiBaseUrl(serverUrl, useElp);

    let apiKey = "";
    if (useElp) {
      write(`Using Encrypted Local Proxy at ${baseUrl}`);
      write(
        `Find your local proxy key in Spore Node -> Encrypted Local Proxy (or run "spore proxy key"), or use a Spore API key from ${SPORE_KEY_DASHBOARD_URL}.`,
      );
      write("Paste your local proxy key (starts with sk_local_).");
      apiKey = (await ask("API key: ")).trim();
    } else {
      const appUrl = resolveAppUrl(undefined, env);
      write(`Using Spore Cloud API at ${baseUrl}`);
      write(`a) Sign in via browser (opens ${appUrl}/auth/cli) (default)`);
      write(`b) Paste an existing API key from ${SPORE_KEY_DASHBOARD_URL}`);
      const methodRaw = (await ask("Choose sign-in method [a/b] (default a): ")).trim().toLowerCase();
      const method = methodRaw || "a";
      if (method !== "a" && method !== "b") {
        write("Invalid selection. Expected a or b.");
        return false;
      }
      if (method === "b") {
        apiKey = (await ask("API key: ")).trim();
      } else {
        try {
          const browserLogin = options.browserLogin ?? loginViaBrowser;
          apiKey = (
            await browserLogin({
              appUrl,
              env,
              log: write,
              signal: options.signal,
            })
          ).trim();
        } catch (err) {
          write(err instanceof Error ? err.message : String(err));
          apiKey = "";
        }
        if (!apiKey) {
          write(`Paste an existing API key from ${SPORE_KEY_DASHBOARD_URL}`);
          apiKey = (await ask("API key: ")).trim();
        }
      }
    }
    if (!apiKey) {
      write("No API key entered. Login cancelled.");
      return false;
    }

    if (useElp && !apiKey.startsWith("sk_local_")) {
      write(`Expected a local proxy key starting with sk_local_ (got ${redactApiKey(apiKey)}).`);
      return false;
    }
    if (!useElp && !apiKey.startsWith("sk_spore_")) {
      write(`Expected a Spore Cloud key starting with sk_spore_ (got ${redactApiKey(apiKey)}).`);
      return false;
    }
    if (!isValidApiKey(apiKey)) {
      write(`Invalid API key format (${redactApiKey(apiKey)}).`);
      return false;
    }

    write(`Validating ${redactApiKey(apiKey)} against ${baseUrl}/models...`);
    const { modelCount } = await validateSporeKey(baseUrl, apiKey, { fetchImpl });

    const savedPath = saveSporeConfigAtomic({ serverUrl, apiKey }, env);
    write(`Saved credentials (${redactApiKey(apiKey)}) to ${savedPath} (${modelCount} models available).`);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    write(`Login failed: ${msg}`);
    return false;
  } finally {
    rl.close();
  }
}
