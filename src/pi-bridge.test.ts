import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PiRpcSession } from "./pi-bridge.js";

const tempDirs: string[] = [];
const sessions: PiRpcSession[] = [];

function makeMockPiScript(source: string): { dir: string; entryPath: string; extPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "spore-acp-pi-bridge-test-"));
  tempDirs.push(dir);
  const entryPath = join(dir, "mock-pi.mjs");
  const extPath = join(dir, "mock-ext.mjs");
  writeFileSync(entryPath, source, "utf8");
  writeFileSync(extPath, "export {};\n", "utf8");
  return { dir, entryPath, extPath };
}

afterEach(async () => {
  while (sessions.length > 0) {
    const session = sessions.pop()!;
    await session.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("PiRpcSession", () => {
  it("times out hung control RPC commands and keeps the session usable for responding commands", async () => {
    const { dir, entryPath, extPath } = makeMockPiScript(`
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "get_available_models") {
    process.stdout.write(JSON.stringify({
      type: "response",
      id: msg.id,
      success: true,
      data: { models: [{ provider: "spore", id: "qwen3-coder-30b:64k" }] },
    }) + "\\n");
  }
});
`);

    const session = new PiRpcSession({
      cwd: dir,
      piEntryPath: entryPath,
      piSporeExtensionPath: extPath,
      commandTimeoutMs: 80,
    });
    sessions.push(session);
    await session.start();

    await expect(session.getState()).rejects.toThrow(/get_state.*timed out after 80ms/i);
    await expect(session.abort()).rejects.toThrow(/abort.*timed out after 80ms/i);
    await expect(session.getAvailableModels()).resolves.toEqual([
      { provider: "spore", id: "qwen3-coder-30b:64k" },
    ]);
  });

  it("handles EPIPE on child.stdin and writeRaw without crashing when the Pi child exits", async () => {
    const { dir, entryPath, extPath } = makeMockPiScript(`
setTimeout(() => {
  process.stdout.write(JSON.stringify({
    type: "extension_ui_request",
    id: "ui_1",
    method: "confirm",
    message: "Continue?",
  }) + "\\n");
  process.exit(0);
}, 80);
`);

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on("uncaughtException", onUncaught);

    try {
      const session = new PiRpcSession({
        cwd: dir,
        piEntryPath: entryPath,
        piSporeExtensionPath: extPath,
        commandTimeoutMs: 500,
      });
      sessions.push(session);

      const exitSeen = new Promise<void>((resolve) => {
        session.onEvent((event) => {
          if (event.type === "process_exit") {
            resolve();
          }
        });
      });

      await session.start();

      // Emit EPIPE directly on child.stdin to verify the error listener absorbs it.
      const internalChild = (
        session as unknown as {
          child: { stdin: { emit: (event: string, err: Error) => boolean } } | null;
        }
      ).child;
      expect(internalChild).not.toBeNull();
      const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      expect(() => internalChild!.stdin.emit("error", epipe)).not.toThrow();

      await exitSeen;
      await expect(session.getState()).rejects.toThrow(/Pi RPC process/i);
      expect(uncaught).toEqual([]);
    } finally {
      process.removeListener("uncaughtException", onUncaught);
    }
  });

  it("fails fast without writing to stdin when the child was terminated by a signal (signalCode = SIGKILL)", async () => {
    const { dir, entryPath, extPath } = makeMockPiScript(`
setInterval(() => {}, 10_000);
`);

    const session = new PiRpcSession({
      cwd: dir,
      piEntryPath: entryPath,
      piSporeExtensionPath: extPath,
      commandTimeoutMs: 500,
    });
    sessions.push(session);
    await session.start();

    const internal = session as unknown as {
      child: {
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdin: { write: (...args: unknown[]) => boolean };
        kill: (signal: NodeJS.Signals) => boolean;
      } | null;
      writeRaw: (payload: Record<string, unknown>) => void;
    };
    expect(internal.child).not.toBeNull();

    let writesAfterSignal = 0;
    const origWrite = internal.child!.stdin.write.bind(internal.child!.stdin);
    internal.child!.stdin.write = (...args: unknown[]) => {
      writesAfterSignal += 1;
      return origWrite(...args);
    };

    // Simulate a signal-terminated child where exitCode is null and signalCode is SIGKILL.
    Object.defineProperty(internal.child!, "exitCode", { value: null, configurable: true });
    Object.defineProperty(internal.child!, "signalCode", { value: "SIGKILL", configurable: true });

    await expect(session.getState()).rejects.toThrow(/Pi RPC process is not running/i);
    internal.writeRaw({ type: "extension_ui_response", id: "ui_sigkill", cancelled: true });
    expect(writesAfterSignal).toBe(0);

    // Cleanly terminate the real child process before teardown.
    internal.child!.kill("SIGKILL");
  });

  it("W3-P1-29: emits process_exit exactly once when stop() terminates a live child", async () => {
    const { dir, entryPath, extPath } = makeMockPiScript(`
setInterval(() => {}, 10_000);
`);

    const session = new PiRpcSession({
      cwd: dir,
      piEntryPath: entryPath,
      piSporeExtensionPath: extPath,
      commandTimeoutMs: 500,
    });
    sessions.push(session);

    const exitEvents: Array<Record<string, unknown>> = [];
    session.onEvent((event) => {
      if (event.type === "process_exit") {
        exitEvents.push(event);
      }
    });

    await session.start();
    await Promise.all([session.stop(), session.stop()]);
    await session.stop();

    expect(exitEvents).toHaveLength(1);
    expect(exitEvents[0]?.type).toBe("process_exit");
  });

  it("W3-P1-29: emits process_exit once when stop() falls back to SIGKILL on a child ignoring SIGTERM", async () => {
    const { dir, entryPath, extPath } = makeMockPiScript(`
process.on("SIGTERM", () => {});
setInterval(() => {}, 10_000);
`);

    const session = new PiRpcSession({
      cwd: dir,
      piEntryPath: entryPath,
      piSporeExtensionPath: extPath,
      commandTimeoutMs: 500,
    });
    sessions.push(session);

    const exitEvents: Array<Record<string, unknown>> = [];
    session.onEvent((event) => {
      if (event.type === "process_exit") {
        exitEvents.push(event);
      }
    });

    await session.start();
    await session.stop();
    // Wait briefly to confirm late OS exit does not emit a duplicate process_exit.
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(exitEvents).toHaveLength(1);
    expect(exitEvents[0]?.type).toBe("process_exit");
  });
});
