/**
 * One-click browser login for `spore-acp --login`.
 *
 * The callback server binds only to 127.0.0.1. The page at /auth/cli mints a
 * key and POSTs `{ key, state }` to `http://127.0.0.1:<port>/callback`.
 * Callers never accept a callback host from the request. The state token is
 * the CSRF check.
 */

import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { platform } from "node:os";

export const DEFAULT_APP_URL = "https://app.sporeintel.com";
export const BROWSER_LOGIN_TIMEOUT_MS = 180_000;
export const CLI_CLIENT_NAME = "Spore ACP";

const ALLOWED_ORIGINS = new Set([
  "https://app.sporeintel.com",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
]);

const LOOPBACK_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 16 * 1024;

export type BrowserLoginFailureCode = "timeout" | "aborted" | "failed";

export class BrowserLoginError extends Error {
  readonly code: BrowserLoginFailureCode;

  constructor(message: string, code: BrowserLoginFailureCode) {
    super(message);
    this.name = "BrowserLoginError";
    this.code = code;
  }
}

export interface BrowserLoginOptions {
  appUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  openUrl?: (url: string) => void | Promise<void>;
  log?: (line: string) => void;
  /** When true (the default), Ctrl+C cancels the wait instead of exiting. */
  trapSigint?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface CliCallbackServer {
  port: number;
  address: string;
  family: string;
  state: string;
  authUrl: string;
  done: Promise<string>;
  close: () => Promise<void>;
}

export interface CliCallbackServerOptions {
  appUrl?: string;
  state: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

interface OpenerChild {
  on(event: "error", listener: (err: Error) => void): void;
  unref(): void;
}

export type OpenerSpawn = (command: string, args: string[]) => OpenerChild;

const SAFE_HTTPS_HOST_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])$/i;

export function parseSafeHttpUrl(raw: string, label = "App URL"): URL {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new Error(`${label} is not a valid URL: ${raw}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} is not a valid URL: ${raw}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain credentials.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "http:") {
    if (host !== "localhost" && host !== "127.0.0.1") {
      throw new Error(`${label} must use https unless targeting localhost or 127.0.0.1.`);
    }
    return parsed;
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} must use https (or http for localhost/127.0.0.1).`);
  }
  if (!SAFE_HTTPS_HOST_RE.test(host)) {
    throw new Error(`${label} has an invalid hostname: ${parsed.hostname}`);
  }
  return parsed;
}

export function resolveAppUrl(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw = explicit?.trim() || env.SPORE_APP_URL?.trim() || DEFAULT_APP_URL;
  return parseSafeHttpUrl(raw, "App URL").origin;
}

export function buildCliAuthUrl(appUrl: string, port: number, state: string): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid callback port: ${port}`);
  }
  const parsed = parseSafeHttpUrl(appUrl || DEFAULT_APP_URL, "App URL");
  const client = encodeURIComponent(CLI_CLIENT_NAME);
  return `${parsed.origin}/auth/cli?port=${port}&state=${encodeURIComponent(state)}&client=${client}`;
}

function appOrigin(appUrl: string): string | null {
  try {
    return parseSafeHttpUrl(appUrl, "App URL").origin;
  } catch {
    return null;
  }
}

function isAllowedOrigin(origin: string, allowedAppOrigin: string | null): boolean {
  if (ALLOWED_ORIGINS.has(origin)) return true;
  return allowedAppOrigin !== null && origin === allowedAppOrigin;
}

function defaultSpawn(command: string, args: string[]): OpenerChild {
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  return {
    on(event, listener) {
      child.on(event, listener);
    },
    unref() {
      child.unref();
    },
  };
}

export function openerCommand(platformName: NodeJS.Platform, url: string): [string, string[]] {
  parseSafeHttpUrl(url, "Browser URL");
  if (platformName === "darwin") return ["open", [url]];
  if (platformName === "win32") return ["rundll32.exe", ["url.dll,FileProtocolHandler", url]];
  return ["xdg-open", [url]];
}

export function openUrlBestEffort(
  url: string,
  spawnImpl: OpenerSpawn = defaultSpawn,
  platformName: NodeJS.Platform = platform(),
): void {
  let command: string;
  let args: string[];
  try {
    [command, args] = openerCommand(platformName, url);
  } catch {
    return;
  }
  try {
    const child = spawnImpl(command, args);
    child.on("error", () => {
      // The opener can fail after spawn returns (missing binary, no display).
    });
    child.unref();
  } catch {
    // Headless environment or a spawn failure. The printed URL is the fallback.
  }
}

function statesMatch(expected: string, received: unknown): boolean {
  if (typeof received !== "string") return false;
  const expectedBuf = Buffer.from(expected);
  const receivedBuf = Buffer.from(received);
  if (expectedBuf.length !== receivedBuf.length) return false;
  return timingSafeEqual(expectedBuf, receivedBuf);
}

function acceptedKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("sk_spore_") && trimmed.length > "sk_spore_".length) return trimmed;
  if (trimmed.startsWith("sk_local_") && trimmed.length > "sk_local_".length) return trimmed;
  return null;
}

function applyCors(
  req: IncomingMessage,
  res: ServerResponse,
  allowedAppOrigin: string | null,
): void {
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !isAllowedOrigin(origin, allowedAppOrigin)) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
}

function sendJson(res: ServerResponse, status: number, body: unknown, onFinish?: () => void): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload, () => onFinish?.());
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        finish(() => reject(new Error("body too large")));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => finish(() => resolve(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", (err) => finish(() => reject(err)));
  });
}

export async function startCliCallbackServer(options: CliCallbackServerOptions): Promise<CliCallbackServer> {
  const appUrl = resolveAppUrl(options.appUrl, options.env);
  const allowedAppOrigin = appOrigin(appUrl);
  const timeoutMs = options.timeoutMs ?? BROWSER_LOGIN_TIMEOUT_MS;
  const { state } = options;

  let resolveDone: (key: string) => void = () => {};
  let rejectDone: (err: Error) => void = () => {};
  const done = new Promise<string>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  done.catch(() => {
    // Callers await `done`. This keeps a timeout from becoming unhandled if they abandon it.
  });

  const server: Server = createServer((req, res) => {
    void onRequest(req, res);
  });

  let settled = false;
  let shutdownPromise: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;

  const shutdown = (): Promise<void> => {
    if (!shutdownPromise) {
      shutdownPromise = new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    return shutdownPromise;
  };

  const removeAbortListener = () => {
    options.signal?.removeEventListener("abort", onAbort);
  };

  const fail = (err: BrowserLoginError) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    removeAbortListener();
    rejectDone(err);
    void shutdown();
  };

  const succeed = (key: string) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    removeAbortListener();
    void shutdown().finally(() => resolveDone(key));
  };

  const onAbort = () => {
    fail(new BrowserLoginError("Browser sign-in cancelled.", "aborted"));
  };

  timer = setTimeout(() => {
    const seconds = Math.max(1, Math.round(timeoutMs / 1000));
    fail(new BrowserLoginError(`Browser sign-in timed out after ${seconds}s.`, "timeout"));
  }, timeoutMs);

  if (options.signal?.aborted) {
    fail(new BrowserLoginError("Browser sign-in cancelled.", "aborted"));
    await shutdown();
    throw new BrowserLoginError("Browser sign-in cancelled.", "aborted");
  }
  if (options.signal) {
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      applyCors(req, res, allowedAppOrigin);
      const pathname = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}`).pathname;
      if (pathname !== "/callback") {
        sendJson(res, 404, { ok: false, error: "not_found" });
        return;
      }

      if (req.method === "OPTIONS") {
        const origin = req.headers.origin;
        if (typeof origin === "string" && !isAllowedOrigin(origin, allowedAppOrigin)) {
          sendJson(res, 403, { ok: false, error: "origin_not_allowed" });
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method !== "POST") {
        res.setHeader("Allow", "POST, OPTIONS");
        sendJson(res, 405, { ok: false, error: "method_not_allowed" });
        return;
      }

      if (settled) {
        sendJson(res, 409, { ok: false, error: "closed" });
        return;
      }

      let parsed: unknown;
      try {
        const raw = await readBody(req);
        parsed = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        sendJson(res, 400, { ok: false, error: "invalid_body" });
        return;
      }

      const body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      if (!statesMatch(state, body.state)) {
        sendJson(res, 403, { ok: false, error: "state_mismatch" });
        return;
      }

      const key = acceptedKey(body.key);
      if (!key) {
        sendJson(res, 400, { ok: false, error: "invalid_key" });
        return;
      }

      sendJson(res, 200, { ok: true }, () => succeed(key));
    } catch {
      sendJson(res, 400, { ok: false, error: "bad_request" });
    }
  }

  const address = await new Promise<{ port: number; address: string; family: string }>((resolve, reject) => {
    const onListenError = (err: Error) => {
      fail(new BrowserLoginError(err.message, "failed"));
      reject(err);
    };
    server.once("error", onListenError);
    server.listen(0, LOOPBACK_HOST, () => {
      server.removeListener("error", onListenError);
      if (settled) {
        reject(new BrowserLoginError("Browser sign-in cancelled.", "aborted"));
        return;
      }
      const bound = server.address();
      if (!bound || typeof bound === "string") {
        const err = new Error("Loopback callback failed to bind.");
        fail(new BrowserLoginError(err.message, "failed"));
        reject(err);
        return;
      }
      resolve({ port: bound.port, address: bound.address, family: String(bound.family) });
    });
  }).catch(async (err: unknown) => {
    await shutdown();
    throw err;
  });

  server.on("error", (err) => {
    fail(new BrowserLoginError(err.message, "failed"));
  });

  return {
    port: address.port,
    address: address.address,
    family: address.family,
    state,
    authUrl: buildCliAuthUrl(appUrl, address.port, state),
    done,
    close: async () => {
      fail(new BrowserLoginError("Browser sign-in cancelled.", "aborted"));
      await shutdown();
    },
  };
}

export async function loginViaBrowser(options: BrowserLoginOptions = {}): Promise<string> {
  const appUrl = resolveAppUrl(options.appUrl, options.env);
  const timeoutMs = options.timeoutMs ?? BROWSER_LOGIN_TIMEOUT_MS;
  const state = randomBytes(16).toString("hex");
  const log =
    options.log ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });
  const openUrl = options.openUrl ?? openUrlBestEffort;

  const session = await startCliCallbackServer({
    appUrl,
    state,
    timeoutMs,
    signal: options.signal,
    env: options.env,
  });

  log("Sign in via your browser. If it does not open, use this link:");
  log(session.authUrl);

  try {
    await openUrl(session.authUrl);
  } catch {
    // Headless or no opener. The URL printed above is the manual path.
  }

  const trapSigint = options.trapSigint !== false;
  const onSigint = () => {
    void session.close();
  };
  if (trapSigint) process.once("SIGINT", onSigint);

  try {
    return await session.done;
  } finally {
    if (trapSigint) process.removeListener("SIGINT", onSigint);
  }
}
