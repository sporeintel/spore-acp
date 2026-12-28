import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertValidSessionId,
  InvalidSessionIdError,
  isValidSessionId,
  resolveSessionDir,
  sanitizeAccountScope,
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

  it("lists sessions sorted by updatedAt descending, supports cwd filtering, and ignores corrupt files", () => {
    const parent = makeTempDir();
    const missingDir = join(parent, "does-not-exist");
    expect(new SessionStore({ dir: missingDir }).list()).toEqual([]);

    const sessionDir = join(parent, "sessions");
    const store = new SessionStore({ dir: sessionDir });

    const s1File = store.ensureSessionFile("session-old");
    store.save({
      sessionId: "session-old",
      sessionFile: s1File,
      cwd: "/Users/dev/project-a",
      modelId: "m1",
      title: "Old session",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T01:00:00.000Z",
    });

    const s2File = store.ensureSessionFile("session-newest");
    store.save({
      sessionId: "session-newest",
      sessionFile: s2File,
      cwd: "/Users/dev/project-b",
      modelId: "m2",
      title: "Newest session",
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-03T05:00:00.000Z",
    });

    const s3File = store.ensureSessionFile("session-mid");
    store.save({
      sessionId: "session-mid",
      sessionFile: s3File,
      cwd: "/Users/dev/project-a/",
      modelId: "m1",
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T12:00:00.000Z",
    });

    // Write corrupt, tampered, hidden, and directory artifacts that must be ignored cleanly.
    writeFileSync(join(sessionDir, "corrupt-json.json"), "{not valid json", "utf8");
    writeFileSync(
      join(sessionDir, "wrong-id.json"),
      JSON.stringify({
        sessionId: "different-id",
        sessionFile: s1File,
        cwd: "/Users/dev/project-a",
        modelId: "m1",
        createdAt: "2026-01-04T00:00:00.000Z",
        updatedAt: "2026-01-04T00:00:00.000Z",
      }),
      "utf8",
    );
    writeFileSync(join(sessionDir, ".hidden.json"), "{}", "utf8");
    mkdirSync(join(sessionDir, "dir-entry.json"), { recursive: true });

    const all = store.list();
    expect(all.map((r) => r.sessionId)).toEqual(["session-newest", "session-mid", "session-old"]);
    expect(all[0]?.title).toBe("Newest session");
    expect(all[1]?.title).toBeUndefined();

    const filteredA = store.list({ cwd: "/Users/dev/project-a" });
    expect(filteredA.map((r) => r.sessionId)).toEqual(["session-mid", "session-old"]);

    const filteredB = store.list({ cwd: "/Users/dev/project-b" });
    expect(filteredB.map((r) => r.sessionId)).toEqual(["session-newest"]);

    expect(store.list({ cwd: "/Users/dev/other" })).toEqual([]);
  });

  it("W2-P1-20: scopes sessions per account with 0700/0600 permissions and prunes cross-account and legacy sessions", () => {
    const parent = makeTempDir();
    const baseDir = join(parent, "acp-sessions");
    const rootStore = new SessionStore({ dir: baseDir });

    const aliceScope = sanitizeAccountScope("user-alice@example.com");
    const bobScope = sanitizeAccountScope("user-bob@example.com");
    expect(aliceScope).toMatch(/^acct_[0-9a-f]{24}$/);
    expect(aliceScope).not.toBe(bobScope);

    const aliceStore = rootStore.forAccount("user-alice@example.com");
    const bobStore = rootStore.forAccount("user-bob@example.com");

    const aliceFile = aliceStore.ensureSessionFile("alice-sess");
    aliceStore.save({
      sessionId: "alice-sess",
      sessionFile: aliceFile,
      cwd: "/tmp/a",
      modelId: "m1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    const bobFile = bobStore.ensureSessionFile("bob-sess");
    bobStore.save({
      sessionId: "bob-sess",
      sessionFile: bobFile,
      cwd: "/tmp/b",
      modelId: "m1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    // Legacy unscoped files directly in baseDir
    writeFileSync(join(baseDir, "legacy-unscoped.json"), "{}", "utf8");
    writeFileSync(join(baseDir, "legacy-unscoped.jsonl"), "", "utf8");

    if (process.platform !== "win32") {
      // Tighten permissions even if existing file had loose mode.
      chmodSync(aliceFile, 0o644);
      aliceStore.ensureSessionFile("alice-sess");
      expect(statSync(baseDir).mode & 0o777).toBe(0o700);
      expect(statSync(aliceStore.getDir()).mode & 0o777).toBe(0o700);
      expect(statSync(aliceFile).mode & 0o777).toBe(0o600);
      expect(statSync(aliceStore.getMetadataPath("alice-sess")).mode & 0o777).toBe(0o600);
    }

    // Strict cross-account isolation on list and load.
    expect(aliceStore.list().map((r) => r.sessionId)).toEqual(["alice-sess"]);
    expect(bobStore.list().map((r) => r.sessionId)).toEqual(["bob-sess"]);
    expect(aliceStore.load("bob-sess")).toBeNull();
    expect(bobStore.load("alice-sess")).toBeNull();

    // Switching to Bob prunes Alice's directory and legacy unscoped files while keeping Bob's sessions.
    const removedOther = rootStore.pruneOtherAccounts("user-bob@example.com");
    expect(removedOther).toBeGreaterThanOrEqual(3);
    expect(existsSync(aliceStore.getDir())).toBe(false);
    expect(existsSync(join(baseDir, "legacy-unscoped.json"))).toBe(false);
    expect(bobStore.list().map((r) => r.sessionId)).toEqual(["bob-sess"]);

    // Logout prunes all remaining persisted sessions.
    const removedAll = rootStore.pruneAll();
    expect(removedAll).toBe(1);
    expect(bobStore.list()).toEqual([]);
    expect(readdirSync(baseDir)).toEqual([]);
  });

  it("persists optional worktreePath and worktreeBranch while remaining backwards-compatible with legacy JSON files", () => {
    const sessionDir = makeTempDir("spore-acp-wt-store-");
    const store = new SessionStore({ dir: sessionDir });

    const legacyId = "legacy-session-001";
    const legacyFile = store.ensureSessionFile(legacyId);
    writeFileSync(
      store.getMetadataPath(legacyId),
      JSON.stringify({
        sessionId: legacyId,
        sessionFile: legacyFile,
        cwd: "/Users/dev/project",
        modelId: "m1",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf8",
    );

    const legacyLoaded = store.load(legacyId);
    expect(legacyLoaded).toEqual({
      sessionId: legacyId,
      sessionFile: legacyFile,
      cwd: "/Users/dev/project",
      modelId: "m1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(legacyLoaded?.worktreePath).toBeUndefined();
    expect(legacyLoaded?.worktreeBranch).toBeUndefined();

    const wtSessionId = "worktree-session-001";
    const wtSessionFile = store.ensureSessionFile(wtSessionId);
    const saved = store.save({
      sessionId: wtSessionId,
      sessionFile: wtSessionFile,
      cwd: "/Users/dev/project/.spore/worktrees/feat--sp-271",
      modelId: "m1",
      worktreePath: "/Users/dev/project/.spore/worktrees/feat--sp-271",
      worktreeBranch: "feat/sp-271",
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    expect(saved.worktreePath).toBe("/Users/dev/project/.spore/worktrees/feat--sp-271");
    expect(saved.worktreeBranch).toBe("feat/sp-271");

    const reloaded = new SessionStore({ dir: sessionDir }).load(wtSessionId);
    expect(reloaded).toEqual({
      sessionId: wtSessionId,
      sessionFile: wtSessionFile,
      cwd: "/Users/dev/project/.spore/worktrees/feat--sp-271",
      modelId: "m1",
      worktreePath: "/Users/dev/project/.spore/worktrees/feat--sp-271",
      worktreeBranch: "feat/sp-271",
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });

    const patchedTitle = store.update(wtSessionId, {
      title: "Isolated cowork session",
      updatedAt: "2026-01-02T01:00:00.000Z",
    });
    expect(patchedTitle?.worktreePath).toBe("/Users/dev/project/.spore/worktrees/feat--sp-271");
    expect(patchedTitle?.worktreeBranch).toBe("feat/sp-271");

    const cleared = store.update(wtSessionId, {
      worktreePath: undefined,
      worktreeBranch: undefined,
      updatedAt: "2026-01-02T02:00:00.000Z",
    });
    expect(cleared?.worktreePath).toBeUndefined();
    expect(cleared?.worktreeBranch).toBeUndefined();
    expect(store.load(wtSessionId)?.worktreePath).toBeUndefined();
  });
});
