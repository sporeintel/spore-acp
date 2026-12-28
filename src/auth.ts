import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { loginViaBrowser, resolveAppUrl, type BrowserLoginOptions } from "./browser-auth.js";
import { SessionStore } from "./session-store.js";

export const DEFAULT_CLOUD_SERVER = "https://api.sporeintel.com";
export const DEFAULT_ELP_URL = "http://127.0.0.1:18790";
export const DEFAULT_DIRECT_URL = "http://127.0.0.1:18791";
export const DAEMON_TOKEN_FILENAME = "daemon_token";
export const PROXY_KEYS_FILENAME = "proxy_keys.json";
export const DAEMON_TOKEN_PREFIX = "spore_daemon_";
export const LOCAL_KEY_PREFIX = "sk_local_";
export const ALLOW_PLAINTEXT_CLOUD_ENV_VAR = "SPORE_ALLOW_PLAINTEXT_CLOUD";
export const SPORE_KEY_DASHBOARD_URL = "https://app.sporeintel.com/code";
export const ELP_HEALTH_TIMEOUT_MS = 1500;
export const DIRECT_HEALTH_TIMEOUT_MS = 1000;
export const KEY_VALIDATE_TIMEOUT_MS = 10000;

export const ELP_UNAVAILABLE_ERROR =
  'Encrypted Local Proxy (http://127.0.0.1:18790) is unavailable, so Spore refused to fall back to plaintext cloud inference. Start and unlock ELP with "spore proxy start" or open Spore Desktop, or opt into explicit local-only mode with Spore Desktop DirectGateway (http://127.0.0.1:18791).';

export const MISSING_SCOPED_INFERENCE_KEY_ERROR =
  'Spore Desktop DirectGateway is running, but no scoped sk_local_ proxy key was found in proxy_keys.json. Spore ACP never exports daemon_token to child processes. Restart Spore Desktop or run "spore proxy start" to provision a scoped sk_local_ key.';

export interface SporeConfig {
  serverUrl?: string;
  apiKey?: string;
}

export type AuthFailureReason =
  | "unauthenticated"
  | "elp_unavailable"
  | "direct_unavailable"
  | "plaintext_cloud_blocked"
  | "missing_scoped_inference_key";

export interface AuthCheckResult {
  authenticated: boolean;
  source?: "env" | "config" | "desktop-daemon";
  serverUrl?: string;
  isElp?: boolean;
  isDirectGateway?: boolean;
  accountId?: string;
  reason?: AuthFailureReason;
  error?: string;
}

export interface CheckAuthAsyncOptions {
  directUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
}

export function isPlaintextCloudAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[ALLOW_PLAINTEXT_CLOUD_ENV_VAR]?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function deriveAccountId(kind: "key" | "direct" | "user", material: string): string {
  const prefix = kind === "user" ? "user" : kind === "direct" ? "local" : "acct";
  const digest = createHash("sha256").update(`${kind}\0${material}`).digest("hex").slice(0, 24);
  return `${prefix}_${digest}`;
}

export function plaintextCloudBlockedError(serverUrl: string): string {
  return `Refused plaintext cloud connection to ${serverUrl}. Start Encrypted Local Proxy ("spore proxy start" or open Spore Desktop) and connect via ${DEFAULT_ELP_URL}, or use explicit local-only mode with Spore Desktop DirectGateway (${DEFAULT_DIRECT_URL}). Set ${ALLOW_PLAINTEXT_CLOUD_ENV_VAR}=1 only to opt into unencrypted cloud inference explicitly.`;
}

export function directGatewayUnavailableError(directUrl: string): string {
  return `Spore Desktop DirectGateway is not reachable at ${directUrl}. Open Spore Desktop or run "spore start --daemon".`;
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

export function isValidLocalKey(key: string): boolean {
  const trimmed = key.trim();
  return trimmed.startsWith(LOCAL_KEY_PREFIX) && trimmed.length > LOCAL_KEY_PREFIX.length;
}

export function isValidApiKey(key: string): boolean {
  const trimmed = key.trim();
  return (
    (trimmed.startsWith("sk_spore_") && trimmed.length > "sk_spore_".length) ||
    isValidLocalKey(trimmed)
  );
}

export function redactApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.startsWith("sk_spore_")) return "sk_spore_****";
  if (trimmed.startsWith(LOCAL_KEY_PREFIX)) return "sk_local_****";
  if (trimmed.startsWith(DAEMON_TOKEN_PREFIX)) return `${DAEMON_TOKEN_PREFIX}****`;
  return "****";
}

export function getSporeDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const dataDir = env.SPORE_DATA_DIR?.trim();
  if (dataDir) {
    return dataDir;
  }
  const home =
    platform === "win32"
      ? env.USERPROFILE?.trim() || env.HOME?.trim() || homedir()
      : env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "spore");
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, "spore");
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  const configDir = xdgConfig && isAbsolute(xdgConfig) ? xdgConfig : join(home, ".config");
  return join(configDir, "spore");
}

export function getDaemonTokenPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(getSporeDataDir(env, platform), DAEMON_TOKEN_FILENAME);
}

export function getProxyKeysPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(getSporeDataDir(env, platform), PROXY_KEYS_FILENAME);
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

export function readScopedLocalInferenceKey(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const proxyKeysPath = getProxyKeysPath(env, platform);
  try {
    if (existsSync(proxyKeysPath)) {
      const parsed = JSON.parse(readFileSync(proxyKeysPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const raw = (parsed as Record<string, unknown>).local_api_key;
        if (typeof raw === "string" && isValidLocalKey(raw)) {
          return raw.trim();
        }
      }
    }
  } catch {
    // Ignore unreadable proxy_keys.json and check SPORE_LOCAL_API_KEY.
  }
  const envLocalKey = env.SPORE_LOCAL_API_KEY?.trim();
  if (envLocalKey && isValidLocalKey(envLocalKey)) {
    return envLocalKey;
  }
  return null;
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
  const allowPlaintextCloud = isPlaintextCloudAllowed(env);

  const envKey = env.SPORE_API_KEY?.trim();
  if (envKey && isValidApiKey(envKey)) {
    const serverUrl = normalizeServerUrl(
      env.SPORE_SERVER_URL?.trim() || env.SPORE_DAEMON_URL?.trim() || DEFAULT_ELP_URL,
    );
    if (!isLoopbackUrl(serverUrl) && !allowPlaintextCloud) {
      return {
        authenticated: false,
        reason: "plaintext_cloud_blocked",
        error: plaintextCloudBlockedError(serverUrl),
      };
    }
    return {
      authenticated: true,
      source: "env",
      serverUrl,
      isElp: isElpUrl(serverUrl),
      isDirectGateway: isDirectGatewayUrl(serverUrl),
      accountId: deriveAccountId("key", `${serverUrl}\0${envKey}`),
    };
  }

  const config = loadSporeConfig(env);
  const storedKey = config.apiKey?.trim();
  if (storedKey && isValidApiKey(storedKey)) {
    const serverUrl = normalizeServerUrl(
      env.SPORE_SERVER_URL?.trim() ||
        env.SPORE_DAEMON_URL?.trim() ||
        config.serverUrl?.trim() ||
        DEFAULT_ELP_URL,
    );
    if (!isLoopbackUrl(serverUrl) && !allowPlaintextCloud) {
      return {
        authenticated: false,
        reason: "plaintext_cloud_blocked",
        error: plaintextCloudBlockedError(serverUrl),
      };
    }
    return {
      authenticated: true,
      source: "config",
      serverUrl,
      isElp: isElpUrl(serverUrl),
      isDirectGateway: isDirectGatewayUrl(serverUrl),
      accountId: deriveAccountId("key", `${serverUrl}\0${storedKey}`),
    };
  }

  return { authenticated: false, reason: "unauthenticated" };
}

interface DirectGatewayProbe {
  healthy: boolean;
  linked?: boolean;
}

async function probeDirectGateway(options?: {
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<DirectGatewayProbe> {
  const base = normalizeServerUrl(options?.url ?? DEFAULT_DIRECT_URL);
  const timeoutMs = options?.timeoutMs ?? DIRECT_HEALTH_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${base}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { healthy: false };
    const raw = (await res.text()).trim();
    if (!raw) return { healthy: true };
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const linked = typeof record.linked === "boolean" ? record.linked : undefined;
        if ("ok" in record || "status" in record) {
          const healthy = record.ok === true || record.status === "ok";
          return { healthy, linked };
        }
        return { healthy: true, linked };
      }
      return { healthy: true };
    } catch {
      return { healthy: true };
    }
  } catch {
    return { healthy: false };
  }
}

export async function detectDirectGatewayHealth(options?: {
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const result = await probeDirectGateway(options);
  return result.healthy;
}

async function fetchDaemonLinkedUserId(options: {
  directUrl: string;
  daemonToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<string | null> {
  const root = normalizeServerUrl(options.directUrl);
  if (!isLoopbackUrl(root)) return null;
  const timeoutMs = options.timeoutMs ?? DIRECT_HEALTH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${root}/v1/daemon/status`, {
      headers: { Authorization: `Bearer ${options.daemonToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as Record<string, unknown>;
    if (payload.linked === true && typeof payload.user_id === "string" && payload.user_id.trim()) {
      return payload.user_id.trim();
    }
    return null;
  } catch {
    return null;
  }
}

export async function notifyLocalDaemonReset(options?: {
  directUrl?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const env = options?.env ?? process.env;
  const daemonToken = readLocalDaemonToken(env, options?.platform);
  if (!daemonToken) return false;
  const root = normalizeServerUrl(
    options?.directUrl?.trim() || env.SPORE_DAEMON_URL?.trim() || DEFAULT_DIRECT_URL,
  );
  if (!isLoopbackUrl(root)) return false;
  const timeoutMs = options?.timeoutMs ?? DIRECT_HEALTH_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${root}/v1/daemon/reset-account-state`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemonToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ keep_local_only: true }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function resolveConfiguredDirectUrl(
  env: NodeJS.ProcessEnv,
  config: SporeConfig,
  explicitDirectUrl?: string,
): string | null {
  const configDirectUrl =
    config.serverUrl?.trim() &&
    isLoopbackUrl(config.serverUrl) &&
    !isElpUrl(config.serverUrl)
      ? config.serverUrl.trim()
      : undefined;
  const envDirectUrl =
    env.SPORE_DAEMON_URL?.trim() && isLoopbackUrl(env.SPORE_DAEMON_URL)
      ? env.SPORE_DAEMON_URL.trim()
      : undefined;
  const directUrl = normalizeServerUrl(
    explicitDirectUrl?.trim() || envDirectUrl || configDirectUrl || DEFAULT_DIRECT_URL,
  );
  return isLoopbackUrl(directUrl) ? directUrl : null;
}

async function tryDirectGatewayFallback(
  env: NodeJS.ProcessEnv,
  syncResult: AuthCheckResult,
  options?: CheckAuthAsyncOptions,
): Promise<AuthCheckResult | null> {
  const config = loadSporeConfig(env);
  const directUrl = resolveConfiguredDirectUrl(env, config, options?.directUrl);
  if (!directUrl) {
    return null;
  }

  const probe = await probeDirectGateway({
    url: directUrl,
    timeoutMs: options?.timeoutMs,
    fetchImpl: options?.fetchImpl,
  });
  if (!probe.healthy) {
    return null;
  }

  const scopedInferenceKey = readScopedLocalInferenceKey(env, options?.platform);
  const configuredKey = env.SPORE_API_KEY?.trim() || config.apiKey?.trim();
  const effectiveLocalKey =
    scopedInferenceKey ??
    (configuredKey && isValidLocalKey(configuredKey) ? configuredKey : null);
  if (!effectiveLocalKey) {
    const daemonToken = readLocalDaemonToken(env, options?.platform);
    if (daemonToken) {
      return {
        authenticated: false,
        reason: "missing_scoped_inference_key",
        error: MISSING_SCOPED_INFERENCE_KEY_ERROR,
      };
    }
    return null;
  }

  return {
    authenticated: true,
    source: scopedInferenceKey ? "desktop-daemon" : syncResult.source,
    serverUrl: directUrl,
    isElp: false,
    isDirectGateway: true,
    accountId: syncResult.accountId,
  };
}

export async function checkAuthAsync(
  env: NodeJS.ProcessEnv = process.env,
  options?: CheckAuthAsyncOptions,
): Promise<AuthCheckResult> {
  const syncResult = checkAuth(env);
  if (syncResult.reason === "plaintext_cloud_blocked") {
    return syncResult;
  }
  if (syncResult.authenticated) {
    if (syncResult.isElp && syncResult.serverUrl) {
      const elpHealthy = await detectElpHealth({
        url: syncResult.serverUrl,
        timeoutMs: options?.timeoutMs,
        fetchImpl: options?.fetchImpl,
      });
      if (!elpHealthy) {
        const directFallback = await tryDirectGatewayFallback(env, syncResult, options);
        if (directFallback) {
          return directFallback;
        }
        return {
          authenticated: false,
          reason: "elp_unavailable",
          error: ELP_UNAVAILABLE_ERROR,
        };
      }
    } else if (syncResult.isDirectGateway && syncResult.serverUrl) {
      const directHealthy = await detectDirectGatewayHealth({
        url: syncResult.serverUrl,
        timeoutMs: options?.timeoutMs,
        fetchImpl: options?.fetchImpl,
      });
      if (!directHealthy) {
        return {
          authenticated: false,
          reason: "direct_unavailable",
          error: directGatewayUnavailableError(syncResult.serverUrl),
        };
      }
    }
    return syncResult;
  }

  const scopedInferenceKey = readScopedLocalInferenceKey(env, options?.platform);
  const daemonToken = readLocalDaemonToken(env, options?.platform);
  const config = loadSporeConfig(env);
  const configDirectUrl =
    config.serverUrl?.trim() &&
    isLoopbackUrl(config.serverUrl) &&
    !isElpUrl(config.serverUrl)
      ? config.serverUrl.trim()
      : undefined;
  const envDirectUrl =
    env.SPORE_DAEMON_URL?.trim() && isLoopbackUrl(env.SPORE_DAEMON_URL)
      ? env.SPORE_DAEMON_URL.trim()
      : undefined;

  if (!scopedInferenceKey && !daemonToken && !envDirectUrl && !configDirectUrl) {
    return { authenticated: false, reason: "unauthenticated" };
  }

  const directUrl = normalizeServerUrl(
    options?.directUrl?.trim() ||
      env.SPORE_DAEMON_URL?.trim() ||
      configDirectUrl ||
      DEFAULT_DIRECT_URL,
  );
  if (!isLoopbackUrl(directUrl)) {
    return { authenticated: false, reason: "unauthenticated" };
  }

  const probe = await probeDirectGateway({
    url: directUrl,
    timeoutMs: options?.timeoutMs,
    fetchImpl: options?.fetchImpl,
  });
  if (!probe.healthy) {
    return {
      authenticated: false,
      reason: "direct_unavailable",
      error: directGatewayUnavailableError(directUrl),
    };
  }

  if (!scopedInferenceKey) {
    return {
      authenticated: false,
      reason: "missing_scoped_inference_key",
      error: MISSING_SCOPED_INFERENCE_KEY_ERROR,
    };
  }

  let accountId = deriveAccountId("direct", `${directUrl}\0${scopedInferenceKey}`);
  if (probe.linked === true && daemonToken) {
    const userId = await fetchDaemonLinkedUserId({
      directUrl,
      daemonToken,
      timeoutMs: options?.timeoutMs,
      fetchImpl: options?.fetchImpl,
    });
    if (!userId) {
      return {
        authenticated: false,
        reason: "direct_unavailable",
        error: `Spore Desktop DirectGateway at ${directUrl} reported a linked account, but /v1/daemon/status did not return a user ID. Retry once the daemon is ready.`,
      };
    }
    accountId = deriveAccountId("user", userId);
  }

  return {
    authenticated: true,
    source: "desktop-daemon",
    serverUrl: directUrl,
    isElp: false,
    isDirectGateway: true,
    accountId,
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
  sessionDir?: string;
  fetchImpl?: typeof fetch;
  browserLogin?: (options?: BrowserLoginOptions) => Promise<string>;
  signal?: AbortSignal;
}

export interface TerminalLogoutOptions {
  output?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
  sessionDir?: string;
  fetchImpl?: typeof fetch;
}

export async function runTerminalLogout(options: TerminalLogoutOptions = {}): Promise<boolean> {
  const output = options.output ?? process.stderr;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const write = (line: string) => {
    output.write(`${line}\n`);
  };

  const config = loadSporeConfig(env);
  const configDirectUrl =
    config.serverUrl?.trim() && isLoopbackUrl(config.serverUrl) && !isElpUrl(config.serverUrl)
      ? config.serverUrl.trim()
      : undefined;
  const directUrl = normalizeServerUrl(
    env.SPORE_DAEMON_URL?.trim() || configDirectUrl || DEFAULT_DIRECT_URL,
  );

  const daemonReset = await notifyLocalDaemonReset({
    directUrl,
    env,
    fetchImpl,
  });
  saveSporeConfigAtomic({}, env);
  const store = new SessionStore({ dir: options.sessionDir, env });
  const pruned = store.pruneAll();

  if (env.SPORE_API_KEY?.trim()) {
    write(
      `Cleared saved Spore credentials and pruned ${pruned} session entries, but SPORE_API_KEY is still set in your environment.`,
    );
  } else if (daemonReset) {
    write(
      `Signed out of Spore, reset local daemon account state, and pruned ${pruned} persisted session entries.`,
    );
  } else {
    write(`Signed out of Spore and pruned ${pruned} persisted session entries.`);
  }
  return true;
}

export async function runTerminalLogin(options: TerminalLoginOptions = {}): Promise<boolean> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stderr;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const allowPlaintextCloud = isPlaintextCloudAllowed(env);

  const write = (line: string) => {
    output.write(`${line}\n`);
  };

  const directUrl = normalizeServerUrl(env.SPORE_DAEMON_URL?.trim() || DEFAULT_DIRECT_URL);
  const [directProbe, elpHealthy] = await Promise.all([
    probeDirectGateway({ url: directUrl, fetchImpl }),
    detectElpHealth({ fetchImpl }),
  ]);
  const directHealthy = directProbe.healthy;
  const scopedInferenceKey = readScopedLocalInferenceKey(env);
  const daemonToken = readLocalDaemonToken(env);

  write("Sign in to Spore");
  write("");
  write(
    `1) Spore Desktop Local Daemon (${directUrl}/v1) [${directHealthy ? "running" : "not detected"}]`,
  );
  write(`2) Encrypted Local Proxy (${DEFAULT_ELP_URL}/v1) [${elpHealthy ? "running" : "not detected"}]`);
  if (allowPlaintextCloud) {
    write(`3) Spore Cloud API (${DEFAULT_CLOUD_SERVER}/api/v1) [plaintext opt-in]`);
  }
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
    const defaultChoice = directHealthy && scopedInferenceKey ? "1" : "2";
    const promptChoices = allowPlaintextCloud ? "[1/2/3]" : "[1/2]";
    const choiceRaw = (await ask(`Choose connection ${promptChoices} (default ${defaultChoice}): `)).trim();
    const choice = choiceRaw || defaultChoice;

    if (choice !== "1" && choice !== "2" && choice !== "3") {
      write(allowPlaintextCloud ? "Invalid selection. Expected 1, 2, or 3." : "Invalid selection. Expected 1 or 2.");
      return false;
    }

    if (choice === "3" && !allowPlaintextCloud) {
      write(plaintextCloudBlockedError(DEFAULT_CLOUD_SERVER));
      return false;
    }

    if (choice === "1") {
      if (!directHealthy) {
        write(
          `Spore Desktop Local Daemon was not detected at ${directUrl}. Open Spore Desktop or run "spore start --daemon" and try again.`,
        );
        return false;
      }
      if (!scopedInferenceKey) {
        write(MISSING_SCOPED_INFERENCE_KEY_ERROR);
        return false;
      }
      const directBaseUrl = openaiBaseUrl(directUrl, true);
      write(`Connecting to Spore Desktop Local Daemon at ${directBaseUrl}...`);
      const { modelCount } = await validateSporeKey(directBaseUrl, scopedInferenceKey, { fetchImpl });
      saveSporeConfigAtomic({ serverUrl: directUrl }, env);

      let nextAccountId: string | null = deriveAccountId(
        "direct",
        `${directUrl}\0${scopedInferenceKey}`,
      );
      if (directProbe.linked === true && daemonToken) {
        const userId = await fetchDaemonLinkedUserId({ directUrl, daemonToken, fetchImpl });
        nextAccountId = userId ? deriveAccountId("user", userId) : null;
      }
      if (nextAccountId) {
        new SessionStore({ dir: options.sessionDir, env }).pruneOtherAccounts(nextAccountId);
      }

      write(
        `Connected to Spore Desktop Local Daemon (${directBaseUrl}, ${modelCount} models available). Zero-login auto-connect is active.`,
      );
      return true;
    }

    const useElp = choice === "2";
    if (useElp && !elpHealthy) {
      write(ELP_UNAVAILABLE_ERROR);
      return false;
    }

    const serverUrl = useElp ? DEFAULT_ELP_URL : DEFAULT_CLOUD_SERVER;
    const baseUrl = openaiBaseUrl(serverUrl, useElp);

    let apiKey = "";
    if (useElp) {
      write(`Using Encrypted Local Proxy at ${baseUrl}`);
      write(
        `Find your local proxy key in Spore Node -> Encrypted Local Proxy (or run "spore proxy key"), or use a Spore API key from ${SPORE_KEY_DASHBOARD_URL}.`,
      );
      write("Paste your local proxy key (starts with sk_local_) or Spore API key (sk_spore_).");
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

    if (useElp && !isValidApiKey(apiKey)) {
      write(`Expected a local proxy key (sk_local_) or Spore API key (sk_spore_), got ${redactApiKey(apiKey)}.`);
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

    const savedConfig: SporeConfig = useElp ? { apiKey } : { serverUrl, apiKey };
    const savedPath = saveSporeConfigAtomic(savedConfig, env);
    const nextAccountId = deriveAccountId("key", `${serverUrl}\0${apiKey}`);
    new SessionStore({ dir: options.sessionDir, env }).pruneOtherAccounts(nextAccountId);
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
