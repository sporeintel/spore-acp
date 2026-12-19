import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertValidSessionId,
  InvalidSessionIdError,
  isValidSessionId,
  resolveSessionDir,
  SESSION_DIR_ENV_VAR,
  SessionStore,
} from "./session-store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "spore-acp-store-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SessionStore", () => {
  it("resolves SPORE_ACP_SESSION_DIR first and falls back to ~/.spore/acp-sessions", () => {
    expect(
      resolveSessionDir({
        [SESSION_DIR_ENV_VAR]: "/tmp/custom-spore-sessions",
        HOME: "/tmp/ignored-home",
      }),
    ).toBe(resolve("/tmp/custom-spore-sessions"));

    expect(
      resolveSessionDir({
        HOME: "/tmp/fake-home",
      }),
    ).toBe(resolve("/tmp/fake-home/.spore/acp-sessions"));
  });

  it("validates sessionId strictly and rejects path traversal attempts", () => {
    expect(isValidSessionId("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isValidSessionId("session_123-abc")).toBe(true);

    const invalidIds = [
      "",
      ".",
      "..",
      "../evil",
      "..\\evil",
      "foo/bar",
      "foo\\bar",
      "abc\0def",
      "-leading-dash",
      ".hidden",
      "has space",
      "a".repeat(200),
    ];

    for (const bad of invalidIds) {
      expect(isValidSessionId(bad)).toBe(false);
      expect(() => assertValidSessionId(bad)).toThrow(InvalidSessionIdError);
    }
  });

  it("persists and reloads metadata atomically with 0700 dir and 0600 file permissions", () => {
    const parent = makeTempDir();
    const sessionDir = join(parent, "sessions");
    const store1 = new SessionStore({ dir: sessionDir });

    const sessionId = "550e8400-e29b-41d4-a716-446655440000";
    const sessionFile = store1.ensureSessionFile(sessionId);
    const createdAt = "2026-01-01T00:00:00.000Z";

    store1.save({
      sessionId,
      sessionFile,
      cwd: "/Users/dev/project",
      modelId: "qwen4-35b-a3b:128k:personal",
      thinkingLevel: "high",
      createdAt,
      updatedAt: createdAt,
    });

    if (process.platform !== "win32") {
      expect(statSync(sessionDir).mode & 0o777).toBe(0o700);
      expect(statSync(store1.getMetadataPath(sessionId)).mode & 0o777).toBe(0o600);
      expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
    }

    // No temp files left behind after atomic rename.
    const entries = readdirSync(sessionDir);
    expect(entries.some((name) => name.endsWith(".tmp"))).toBe(false);

    // Reload from a brand-new SessionStore instance.
    const store2 = new SessionStore({ dir: sessionDir });
    const loaded = store2.load(sessionId);
    expect(loaded).toEqual({
      sessionId,
      sessionFile,
      cwd: "/Users/dev/project",
      modelId: "qwen4-35b-a3b:128k:personal",
      thinkingLevel: "high",
      createdAt,
      updatedAt: createdAt,
    });

    const updated = store2.update(sessionId, {
      modelId: "qwen3-coder-30b:64k",
      updatedAt: "2026-01-01T01:00:00.000Z",
    });
    expect(updated?.modelId).toBe("qwen3-coder-30b:64k");
    expect(updated?.updatedAt).toBe("2026-01-01T01:00:00.000Z");
    expect(store1.load(sessionId)?.modelId).toBe("qwen3-coder-30b:64k");
  });

  it("returns null for unknown sessionId and rejects metadata pointing outside the store dir", () => {
    const sessionDir = makeTempDir();
    const store = new SessionStore({ dir: sessionDir });

    expect(store.load("nonexistent-session")).toBeNull();
    expect(() => store.load("../evil")).toThrow(InvalidSessionIdError);

    const escapedMetaPath = store.getMetadataPath("tampered-session");
    writeFileSync(
      escapedMetaPath,
      JSON.stringify({
        sessionId: "tampered-session",
        sessionFile: "/etc/passwd",
        cwd: "/tmp",
        modelId: "m1",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf8",
    );

    expect(store.load("tampered-session")).toBeNull();
  });
});
