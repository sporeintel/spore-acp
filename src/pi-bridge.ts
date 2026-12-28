import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
import { DAEMON_TOKEN_PREFIX } from "./auth.js";
import {
  cleanupMcpServersFile,
  MCP_SERVERS_FILE_ENV_VAR,
  type PiMcpServerEntry,
  writeMcpServersFile,
} from "./mcp-config.js";
import type { PiImageContent } from "./translate.js";

export interface PiModelInfo {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
}

export interface PiSessionState {
  model?: PiModelInfo;
  thinkingLevel?: string;
  isStreaming?: boolean;
  sessionId?: string;
  sessionFile?: string;
}

export interface PiTextContent {
  type: "text";
  text: string;
}

export interface PiThinkingContent {
  type: "thinking";
  thinking: string;
  redacted?: boolean;
}

export interface PiToolCallContent {
  type: "toolCall";
  id: string;
  name: string;
  arguments?: unknown;
}

export type PiMessageContentPart =
  | PiTextContent
  | PiThinkingContent
  | PiImageContent
  | PiToolCallContent
  | Record<string, unknown>;

export interface PiSessionMessage {
  role: string;
  content?: string | PiMessageContentPart[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: number;
}

export type PiEventListener = (event: Record<string, unknown>) => void;

export interface PiSession {
  start(): Promise<void>;
  stop(): Promise<void>;
  isRunning?(): boolean;
  onEvent(listener: PiEventListener): () => void;
  getState(): Promise<PiSessionState>;
  getMessages(): Promise<PiSessionMessage[]>;
  getAvailableModels(): Promise<PiModelInfo[]>;
  getAvailableThinkingLevels(): Promise<string[]>;
  setModel(provider: string, modelId: string): Promise<PiModelInfo>;
  setThinkingLevel(level: string): Promise<void>;
  prompt(message: string, images?: PiImageContent[]): Promise<void>;
  abort(): Promise<void>;
}

export const DEFAULT_RPC_COMMAND_TIMEOUT_MS = 15_000;

export interface PiRpcSessionOptions {
  cwd: string;
  sessionFile?: string;
  env?: NodeJS.ProcessEnv;
  piEntryPath?: string;
  piSporeExtensionPath?: string;
  mcpServers?: PiMcpServerEntry[];
  mcpExtensionPath?: string;
  commandTimeoutMs?: number;
}

export function buildPiRpcArgs(options: {
  piEntry: string;
  extPath: string;
  sessionFile?: string;
  mcpExtensionPath?: string;
}): string[] {
  return [
    options.piEntry,
    "--mode",
    "rpc",
    ...(options.sessionFile ? ["--session", options.sessionFile] : ["--no-session"]),
    "--no-extensions",
    "-e",
    options.extPath,
    ...(options.mcpExtensionPath ? ["-e", options.mcpExtensionPath] : []),
  ];
}

export function readPiSessionMessagesFromFile(sessionFile: string): PiSessionMessage[] {
  if (!sessionFile || !existsSync(sessionFile)) {
    return [];
  }

  let raw: string;
  try {
    raw = readFileSync(sessionFile, "utf8");
  } catch {
    return [];
  }

  const messages: PiSessionMessage[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as Record<string, unknown>;
      if (entry.type === "message" && entry.message && typeof entry.message === "object") {
        const msg = entry.message as Record<string, unknown>;
        if (typeof msg.role === "string") {
          messages.push(msg as unknown as PiSessionMessage);
        }
      }
    } catch {
      // Skip malformed JSONL lines.
    }
  }
  return messages;
}

export function resolvePiEntryPath(): string {
  return fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));
}

export function resolvePiSporeExtensionPath(): string {
  return fileURLToPath(import.meta.resolve("pi-spore/extensions/spore.ts"));
}

export function resolveMcpExtensionPath(): string {
  const dir = dirname(fileURLToPath(import.meta.url));
  const jsPath = join(dir, "mcp-extension.js");
  if (existsSync(jsPath)) {
    return jsPath;
  }
  const tsPath = join(dir, "mcp-extension.ts");
  if (existsSync(tsPath)) {
    return tsPath;
  }
  return jsPath;
}

interface PendingRpcRequest {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

const activePiRpcSessions = new Set<PiRpcSession>();
let piSessionExitHookRegistered = false;

function isChildRunning(child: ChildProcess | null): boolean {
  return child !== null && child.exitCode === null && child.signalCode === null;
}

function signalProcessGroup(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (process.platform === "win32" || typeof pid !== "number" || pid <= 0) {
    return false;
  }
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

function signalChildProcessTree(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (signalProcessGroup(child.pid, signal)) {
    return true;
  }
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}

function ensurePiSessionExitHook(): void {
  if (piSessionExitHookRegistered) return;
  piSessionExitHookRegistered = true;
  process.on("exit", () => {
    for (const session of [...activePiRpcSessions]) {
      session.cleanupSyncOnExit();
    }
  });
}

export async function stopAllPiRpcSessions(): Promise<void> {
  const sessions = [...activePiRpcSessions];
  await Promise.allSettled(sessions.map((session) => session.stop()));
}

export class PiRpcSession implements PiSession {
  private readonly options: PiRpcSessionOptions;
  private child: ChildProcess | null = null;
  private rl: Interface | null = null;
  private listeners = new Set<PiEventListener>();
  private pending = new Map<string, PendingRpcRequest>();
  private nextId = 0;
  private stderrBuffer = "";
  private exitError: Error | null = null;
  private mcpServersFile: string | null = null;
  private emitChildExit: ((payload: Record<string, unknown>, error: Error) => void) | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(options: PiRpcSessionOptions) {
    this.options = options;
  }

  isRunning(): boolean {
    return isChildRunning(this.child);
  }

  async start(): Promise<void> {
    if (this.child) return;

    const piEntry = this.options.piEntryPath ?? resolvePiEntryPath();
    const extPath = this.options.piSporeExtensionPath ?? resolvePiSporeExtensionPath();
    const hasMcpServers = Boolean(this.options.mcpServers && this.options.mcpServers.length > 0);
    let mcpExtensionPath: string | undefined;
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...this.options.env };
    delete childEnv.SPORE_DIRECT_TOKEN;
    if (childEnv.SPORE_API_KEY?.trim().startsWith(DAEMON_TOKEN_PREFIX)) {
      delete childEnv.SPORE_API_KEY;
    }

    if (hasMcpServers && this.options.mcpServers) {
      this.mcpServersFile = writeMcpServersFile(this.options.mcpServers, {
        dir: this.options.sessionFile ? dirname(this.options.sessionFile) : undefined,
      });
      mcpExtensionPath = this.options.mcpExtensionPath ?? resolveMcpExtensionPath();
      childEnv[MCP_SERVERS_FILE_ENV_VAR] = this.mcpServersFile;
    } else {
      delete childEnv[MCP_SERVERS_FILE_ENV_VAR];
    }

    const args = buildPiRpcArgs({
      piEntry,
      extPath,
      sessionFile: this.options.sessionFile,
      mcpExtensionPath,
    });

    let child: ChildProcess;
    try {
      child = spawn(process.execPath, args, {
        cwd: this.options.cwd,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        ...(process.platform !== "win32" ? { detached: true } : {}),
      });
    } catch (err) {
      this.cleanupMcpFile();
      throw err;
    }
    this.child = child;
    activePiRpcSessions.add(this);
    ensurePiSessionExitHook();

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      this.stderrBuffer += text;
      if (this.stderrBuffer.length > 8192) {
        this.stderrBuffer = this.stderrBuffer.slice(-8192);
      }
      process.stderr.write(`[pi] ${text}`);
    });

    child.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
        return;
      }
      process.stderr.write(`[spore-acp] Pi RPC stdin error: ${err.message}\n`);
    });

    let childExited = false;
    const notifyChildExit = (payload: Record<string, unknown>, error: Error) => {
      if (childExited) return;
      childExited = true;
      if (this.child === child) {
        this.child = null;
      }
      if (this.emitChildExit === notifyChildExit) {
        this.emitChildExit = null;
      }
      this.exitError = error;
      activePiRpcSessions.delete(this);
      this.cleanupMcpFile();
      signalProcessGroup(child.pid, "SIGTERM");
      this.rejectAllPending(error);
      this.emit({ type: "process_exit", ...payload });
    };
    this.emitChildExit = notifyChildExit;

    child.once("error", (err) => {
      const wrapped = new Error(`Pi RPC process error: ${err.message}`);
      notifyChildExit({ error: wrapped.message }, wrapped);
    });

    child.once("exit", (code, signal) => {
      const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`;
      const wrapped = new Error(`Pi RPC process exited (${reason})`);
      notifyChildExit({ code, signal }, wrapped);
    });

    if (child.stdout) {
      this.rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl.on("line", (line) => {
        this.handleLine(line);
      });
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
    if (!isChildRunning(child)) {
      activePiRpcSessions.delete(this);
      this.cleanupMcpFile();
      const reason =
        child.signalCode !== null ? `signal ${child.signalCode}` : `code ${child.exitCode}`;
      throw this.exitError ?? new Error(`Pi RPC process exited early with ${reason}.`);
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    activePiRpcSessions.delete(this);
    this.cleanupMcpFile();
    const child = this.child;
    const notifyExit = this.emitChildExit;
    if (!child) {
      return;
    }
    this.child = null;

    this.rl?.close();
    this.rl = null;
    const stopError = new Error("Pi RPC session stopped.");
    this.rejectAllPending(stopError);

    let pendingStop: Promise<void> | null = null;
    pendingStop = (async () => {
      let sentSigkill = false;
      try {
        if (isChildRunning(child)) {
          const signaled = signalChildProcessTree(child, "SIGTERM");
          if (signaled && isChildRunning(child)) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                if (isChildRunning(child)) {
                  sentSigkill = true;
                  signalChildProcessTree(child, "SIGKILL");
                }
                resolve();
              }, 1500);
              timer.unref?.();
              child.once("exit", () => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
        }
        notifyExit?.(
          {
            code: child.exitCode,
            signal: child.signalCode ?? (sentSigkill ? "SIGKILL" : "SIGTERM"),
            stopped: true,
          },
          stopError,
        );
      } finally {
        if (this.stopPromise === pendingStop) {
          this.stopPromise = null;
        }
      }
    })();

    this.stopPromise = pendingStop;
    return pendingStop;
  }

  onEvent(listener: PiEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getState(): Promise<PiSessionState> {
    const data = await this.sendCommand({ type: "get_state" });
    return (data ?? {}) as PiSessionState;
  }

  async getMessages(): Promise<PiSessionMessage[]> {
    const data = (await this.sendCommand({ type: "get_messages" })) as
      | { messages?: PiSessionMessage[] }
      | undefined;
    return Array.isArray(data?.messages) ? data.messages : [];
  }

  async getAvailableModels(): Promise<PiModelInfo[]> {
    const data = (await this.sendCommand({ type: "get_available_models" })) as
      | { models?: PiModelInfo[] }
      | undefined;
    return Array.isArray(data?.models) ? data.models : [];
  }

  async getAvailableThinkingLevels(): Promise<string[]> {
    const data = (await this.sendCommand({ type: "get_available_thinking_levels" })) as
      | { levels?: string[] }
      | undefined;
    return Array.isArray(data?.levels) ? data.levels : [];
  }

  async setModel(provider: string, modelId: string): Promise<PiModelInfo> {
    const data = await this.sendCommand({ type: "set_model", provider, modelId });
    return (data ?? { provider, id: modelId }) as PiModelInfo;
  }

  async setThinkingLevel(level: string): Promise<void> {
    await this.sendCommand({ type: "set_thinking_level", level });
  }

  async prompt(message: string, images?: PiImageContent[]): Promise<void> {
    await this.sendCommand({
      type: "prompt",
      message,
      ...(images && images.length > 0 ? { images } : {}),
    });
  }

  async abort(): Promise<void> {
    await this.sendCommand({ type: "abort" });
  }

  private sendCommand(command: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    const stdin = this.child?.stdin;
    if (!isChildRunning(this.child) || !stdin || stdin.destroyed || stdin.writableEnded) {
      return Promise.reject(this.exitError ?? new Error("Pi RPC process is not running."));
    }

    const id = `rpc_${++this.nextId}`;
    const commandType = typeof command.type === "string" ? command.type : "unknown";
    const payload = JSON.stringify({ ...command, id });
    const effectiveTimeoutMs =
      timeoutMs ?? this.options.commandTimeoutMs ?? DEFAULT_RPC_COMMAND_TIMEOUT_MS;

    return new Promise((resolve, reject) => {
      const entry: PendingRpcRequest = { resolve, reject };
      if (effectiveTimeoutMs > 0 && Number.isFinite(effectiveTimeoutMs)) {
        entry.timer = setTimeout(() => {
          const current = this.pending.get(id);
          if (!current) return;
          this.pending.delete(id);
          current.reject(
            new Error(`Pi RPC command "${commandType}" timed out after ${effectiveTimeoutMs}ms.`),
          );
        }, effectiveTimeoutMs);
        entry.timer.unref?.();
      }

      this.pending.set(id, entry);

      try {
        stdin.write(`${payload}\n`, (err) => {
          if (!err) return;
          const current = this.pending.get(id);
          if (!current) return;
          this.pending.delete(id);
          if (current.timer) clearTimeout(current.timer);
          current.reject(err);
        });
      } catch (err) {
        const current = this.pending.get(id);
        if (!current) return;
        this.pending.delete(id);
        if (current.timer) clearTimeout(current.timer);
        current.reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      process.stderr.write(`[pi-non-json] ${trimmed}\n`);
      return;
    }

    if (msg.type === "response" && typeof msg.id === "string") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.success === true) {
        pending.resolve(msg.data);
      } else {
        const errorText = typeof msg.error === "string" ? msg.error : "Pi RPC command failed.";
        pending.reject(new Error(errorText));
      }
      return;
    }

    if (msg.type === "extension_ui_request" && typeof msg.id === "string") {
      const method = typeof msg.method === "string" ? msg.method : "";
      if (method === "notify") {
        if (typeof msg.message === "string" && msg.message.trim()) {
          const level = typeof msg.notifyType === "string" ? msg.notifyType : "info";
          process.stderr.write(`[pi:${level}] ${msg.message}\n`);
        }
        return;
      }
      if (
        method === "setStatus" ||
        method === "setWidget" ||
        method === "setTitle" ||
        method === "set_editor_text"
      ) {
        return;
      }
      this.writeRaw({ type: "extension_ui_response", id: msg.id, cancelled: true });
      return;
    }

    this.emit(msg);
  }

  private writeRaw(payload: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!isChildRunning(this.child) || !stdin || stdin.destroyed || stdin.writableEnded) return;
    try {
      stdin.write(`${JSON.stringify(payload)}\n`, (err) => {
        if (!err) return;
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EPIPE" || code === "ERR_STREAM_DESTROYED") {
          return;
        }
        process.stderr.write(`[spore-acp] Pi RPC stdin write error: ${err.message}\n`);
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EPIPE" || code === "ERR_STREAM_DESTROYED") {
        return;
      }
      process.stderr.write(
        `[spore-acp] Pi RPC stdin write error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  private emit(event: Record<string, unknown>): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        process.stderr.write(
          `[spore-acp] event listener error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  cleanupSyncOnExit(): void {
    activePiRpcSessions.delete(this);
    this.cleanupMcpFile();
    for (const [, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this.pending.clear();
    const child = this.child;
    this.child = null;
    this.emitChildExit = null;
    if (child && isChildRunning(child)) {
      signalChildProcessTree(child, "SIGTERM");
    }
  }

  private cleanupMcpFile(): void {
    if (!this.mcpServersFile) return;
    const filePath = this.mcpServersFile;
    this.mcpServersFile = null;
    cleanupMcpServersFile(filePath);
  }
}
