import { type ChildProcess, spawn } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { fileURLToPath } from "node:url";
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
}

export type PiEventListener = (event: Record<string, unknown>) => void;

export interface PiSession {
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: PiEventListener): () => void;
  getState(): Promise<PiSessionState>;
  getAvailableModels(): Promise<PiModelInfo[]>;
  getAvailableThinkingLevels(): Promise<string[]>;
  setModel(provider: string, modelId: string): Promise<PiModelInfo>;
  setThinkingLevel(level: string): Promise<void>;
  prompt(message: string, images?: PiImageContent[]): Promise<void>;
  abort(): Promise<void>;
}

export interface PiRpcSessionOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  piEntryPath?: string;
  piSporeExtensionPath?: string;
}

export function resolvePiEntryPath(): string {
  return fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));
}

export function resolvePiSporeExtensionPath(): string {
  return fileURLToPath(import.meta.resolve("pi-spore/extensions/spore.ts"));
}

interface PendingRpcRequest {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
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

  constructor(options: PiRpcSessionOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.child) return;

    const piEntry = this.options.piEntryPath ?? resolvePiEntryPath();
    const extPath = this.options.piSporeExtensionPath ?? resolvePiSporeExtensionPath();
    const args = [piEntry, "--mode", "rpc", "-e", extPath, "--provider", "spore"];

    const child = spawn(process.execPath, args, {
      cwd: this.options.cwd,
      env: { ...process.env, ...this.options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = chunk.toString();
      this.stderrBuffer += text;
      if (this.stderrBuffer.length > 8192) {
        this.stderrBuffer = this.stderrBuffer.slice(-8192);
      }
      process.stderr.write(`[pi] ${text}`);
    });

    child.once("error", (err) => {
      const wrapped = new Error(`Pi RPC process error: ${err.message}`);
      this.exitError = wrapped;
      this.rejectAllPending(wrapped);
      this.emit({ type: "process_exit", error: wrapped.message });
    });

    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`;
      const wrapped = new Error(`Pi RPC process exited (${reason})`);
      this.exitError = wrapped;
      this.rejectAllPending(wrapped);
      this.emit({ type: "process_exit", code, signal });
    });

    if (child.stdout) {
      this.rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.rl.on("line", (line) => {
        this.handleLine(line);
      });
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
    if (child.exitCode !== null) {
      throw this.exitError ?? new Error(`Pi RPC process exited early with code ${child.exitCode}.`);
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;

    this.rl?.close();
    this.rl = null;
    this.rejectAllPending(new Error("Pi RPC session stopped."));

    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) {
            child.kill("SIGKILL");
          }
          resolve();
        }, 1500);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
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

  private sendCommand(command: Record<string, unknown>): Promise<unknown> {
    if (!this.child?.stdin || this.child.exitCode !== null) {
      return Promise.reject(this.exitError ?? new Error("Pi RPC process is not running."));
    }

    const id = `rpc_${++this.nextId}`;
    const payload = JSON.stringify({ ...command, id });

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child!.stdin!.write(`${payload}\n`, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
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
      if (msg.success === true) {
        pending.resolve(msg.data);
      } else {
        const errorText = typeof msg.error === "string" ? msg.error : "Pi RPC command failed.";
        pending.reject(new Error(errorText));
      }
      return;
    }

    if (msg.type === "extension_ui_request" && typeof msg.id === "string") {
      this.writeRaw({ type: "extension_ui_response", id: msg.id, cancelled: true });
      return;
    }

    this.emit(msg);
  }

  private writeRaw(payload: Record<string, unknown>): void {
    if (!this.child?.stdin || this.child.exitCode !== null) return;
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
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
      pending.reject(error);
    }
    this.pending.clear();
  }
}
