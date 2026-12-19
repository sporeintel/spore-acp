import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

export const SESSION_DIR_ENV_VAR = "SPORE_ACP_SESSION_DIR";
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface PersistedSessionRecord {
  sessionId: string;
  sessionFile: string;
  cwd: string;
  modelId: string;
  thinkingLevel?: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ListSessionsOptions {
  cwd?: string;
}

export interface SessionStoreOptions {
  dir?: string;
  env?: NodeJS.ProcessEnv;
}

export class InvalidSessionIdError extends Error {
  constructor(sessionId: string) {
    super(`Invalid sessionId: ${JSON.stringify(sessionId)}`);
    this.name = "InvalidSessionIdError";
  }
}

export function isValidSessionId(sessionId: unknown): sessionId is string {
  return (
    typeof sessionId === "string" &&
    !sessionId.includes("\0") &&
    SAFE_SESSION_ID_RE.test(sessionId)
  );
}

export function assertValidSessionId(sessionId: unknown): asserts sessionId is string {
  if (!isValidSessionId(sessionId)) {
    throw new InvalidSessionIdError(typeof sessionId === "string" ? sessionId : String(sessionId));
  }
}

export function resolveSessionDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[SESSION_DIR_ENV_VAR]?.trim();
  if (configured) {
    return resolve(configured);
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return resolve(join(home, ".spore", "acp-sessions"));
}

function isErrnoException(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function isPathInsideDir(baseDir: string, candidatePath: string): boolean {
  const normalizedBase = resolve(baseDir);
  const normalizedCandidate = resolve(candidatePath);
  const prefix = normalizedBase.endsWith(sep) ? normalizedBase : `${normalizedBase}${sep}`;
  return normalizedCandidate.startsWith(prefix);
}

export class SessionStore {
  private readonly dir: string;

  constructor(options: SessionStoreOptions = {}) {
    this.dir = resolve(options.dir ?? resolveSessionDir(options.env));
  }

  getDir(): string {
    return this.dir;
  }

  ensureDir(): string {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dir, 0o700);
    } catch {
      // Ignore chmod errors on filesystems that do not support POSIX modes.
    }
    return this.dir;
  }

  getMetadataPath(sessionId: string): string {
    assertValidSessionId(sessionId);
    const metaPath = resolve(this.dir, `${sessionId}.json`);
    if (!isPathInsideDir(this.dir, metaPath)) {
      throw new InvalidSessionIdError(sessionId);
    }
    return metaPath;
  }

  getSessionFilePath(sessionId: string): string {
    assertValidSessionId(sessionId);
    const sessionFile = resolve(this.dir, `${sessionId}.jsonl`);
    if (!isPathInsideDir(this.dir, sessionFile)) {
      throw new InvalidSessionIdError(sessionId);
    }
    return sessionFile;
  }

  ensureSessionFile(sessionId: string): string {
    this.ensureDir();
    const sessionFile = this.getSessionFilePath(sessionId);
    try {
      const fd = openSync(sessionFile, "wx", 0o600);
      closeSync(fd);
      try {
        chmodSync(sessionFile, 0o600);
      } catch {
        // Ignore chmod errors on filesystems that do not support POSIX modes.
      }
    } catch (error) {
      if (!isErrnoException(error, "EEXIST")) {
        throw error;
      }
    }
    return sessionFile;
  }

  save(record: PersistedSessionRecord): PersistedSessionRecord {
    assertValidSessionId(record.sessionId);
    this.ensureDir();

    const metaPath = this.getMetadataPath(record.sessionId);
    const sessionFile = resolve(record.sessionFile);
    if (!isPathInsideDir(this.dir, sessionFile)) {
      throw new InvalidSessionIdError(record.sessionId);
    }

    const normalized: PersistedSessionRecord = {
      sessionId: record.sessionId,
      sessionFile,
      cwd: record.cwd,
      modelId: record.modelId,
      ...(record.thinkingLevel ? { thinkingLevel: record.thinkingLevel } : {}),
      ...(typeof record.title === "string" && record.title.trim() ? { title: record.title.trim() } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };

    const tmpPath = resolve(this.dir, `.${record.sessionId}.${process.pid}.${randomUUID()}.tmp`);
    const payload = `${JSON.stringify(normalized, null, 2)}\n`;

    try {
      writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Ignore chmod errors on filesystems that do not support POSIX modes.
      }
      renameSync(tmpPath, metaPath);
    } catch (error) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup of temp file.
      }
      throw error;
    }

    return normalized;
  }

  load(sessionId: string): PersistedSessionRecord | null {
    assertValidSessionId(sessionId);
    const metaPath = this.getMetadataPath(sessionId);

    let raw: string;
    try {
      raw = readFileSync(metaPath, "utf8");
    } catch (error) {
      if (isErrnoException(error, "ENOENT")) {
        return null;
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }

    const record = parsed as Record<string, unknown>;
    if (
      record.sessionId !== sessionId ||
      typeof record.sessionFile !== "string" ||
      typeof record.cwd !== "string" ||
      typeof record.modelId !== "string" ||
      typeof record.createdAt !== "string" ||
      typeof record.updatedAt !== "string"
    ) {
      return null;
    }

    const resolvedSessionFile = resolve(record.sessionFile);
    if (!isPathInsideDir(this.dir, resolvedSessionFile)) {
      return null;
    }

    return {
      sessionId: record.sessionId,
      sessionFile: resolvedSessionFile,
      cwd: record.cwd,
      modelId: record.modelId,
      ...(typeof record.thinkingLevel === "string" && record.thinkingLevel
        ? { thinkingLevel: record.thinkingLevel }
        : {}),
      ...(typeof record.title === "string" && record.title.trim() ? { title: record.title.trim() } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  list(options?: ListSessionsOptions): PersistedSessionRecord[] {
    let entries: string[];
    try {
      entries = readdirSync(this.dir);
    } catch (error) {
      if (isErrnoException(error, "ENOENT")) {
        return [];
      }
      throw error;
    }

    const cwdFilter = options?.cwd?.trim() ? resolve(options.cwd.trim()) : undefined;
    const records: PersistedSessionRecord[] = [];

    for (const entry of entries) {
      if (!entry.endsWith(".json") || entry.startsWith(".")) {
        continue;
      }
      const sessionId = entry.slice(0, -".json".length);
      if (!isValidSessionId(sessionId)) {
        continue;
      }

      let record: PersistedSessionRecord | null;
      try {
        record = this.load(sessionId);
      } catch {
        continue;
      }
      if (!record) {
        continue;
      }
      if (cwdFilter && resolve(record.cwd) !== cwdFilter) {
        continue;
      }
      records.push(record);
    }

    records.sort((a, b) => {
      const aTime = Date.parse(a.updatedAt);
      const bTime = Date.parse(b.updatedAt);
      if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) {
        return bTime - aTime;
      }
      const lexical = b.updatedAt.localeCompare(a.updatedAt);
      if (lexical !== 0) {
        return lexical;
      }
      return a.sessionId.localeCompare(b.sessionId);
    });

    return records;
  }

  update(
    sessionId: string,
    patch: Partial<
      Pick<PersistedSessionRecord, "cwd" | "modelId" | "thinkingLevel" | "title" | "updatedAt">
    >,
  ): PersistedSessionRecord | null {
    const existing = this.load(sessionId);
    if (!existing) {
      return null;
    }

    return this.save({
      ...existing,
      ...patch,
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    });
  }
}
