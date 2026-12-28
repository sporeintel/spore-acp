import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

export const SESSION_DIR_ENV_VAR = "SPORE_ACP_SESSION_DIR";
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CANONICAL_SCOPE_RE = /^(?:(?:acct|user|local)_[0-9a-f]{24}|[a-z0-9][a-z0-9_-]{0,31})$/;

export interface PersistedSessionRecord {
  sessionId: string;
  sessionFile: string;
  cwd: string;
  modelId: string;
  accountId?: string;
  thinkingLevel?: string;
  title?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  createdAt: string;
  updatedAt: string;
}

export type PersistedSession = PersistedSessionRecord;

export interface ListSessionsOptions {
  cwd?: string;
  accountId?: string;
}

export interface SessionStoreOptions {
  dir?: string;
  env?: NodeJS.ProcessEnv;
  accountId?: string;
}

export function sanitizeAccountScope(accountId: string): string {
  const trimmed = accountId.trim();
  if (!trimmed) {
    throw new Error("Account scope must be a non-empty string.");
  }
  if (CANONICAL_SCOPE_RE.test(trimmed)) {
    return trimmed;
  }
  const digest = createHash("sha256").update(trimmed).digest("hex").slice(0, 24);
  return `acct_${digest}`;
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

function normalizeOptionalMetadataField(value: unknown): string | undefined {
  if (typeof value !== "string" || value.includes("\0")) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

export class SessionStore {
  private readonly baseDir: string;
  private readonly accountId?: string;
  private readonly dir: string;

  constructor(options: SessionStoreOptions = {}) {
    this.baseDir = resolve(options.dir ?? resolveSessionDir(options.env));
    if (options.accountId?.trim()) {
      this.accountId = sanitizeAccountScope(options.accountId);
      const scopedDir = resolve(this.baseDir, this.accountId);
      if (!isPathInsideDir(this.baseDir, scopedDir)) {
        throw new Error(`Invalid account scope: ${options.accountId}`);
      }
      this.dir = scopedDir;
    } else {
      this.dir = this.baseDir;
    }
  }

  getBaseDir(): string {
    return this.baseDir;
  }

  getAccountId(): string | undefined {
    return this.accountId;
  }

  getDir(): string {
    return this.dir;
  }

  forAccount(accountId: string): SessionStore {
    return new SessionStore({
      dir: this.baseDir,
      accountId,
    });
  }

  ensureDir(): string {
    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.baseDir, 0o700);
    } catch {
      // Ignore chmod errors on filesystems that do not support POSIX modes.
    }
    if (this.dir !== this.baseDir) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(this.dir, 0o700);
      } catch {
        // Ignore chmod errors on filesystems that do not support POSIX modes.
      }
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
    } catch (error) {
      if (!isErrnoException(error, "EEXIST")) {
        throw error;
      }
    }
    try {
      chmodSync(sessionFile, 0o600);
    } catch {
      // Ignore chmod errors on filesystems that do not support POSIX modes.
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
    if (existsSync(sessionFile)) {
      try {
        chmodSync(sessionFile, 0o600);
      } catch {
        // Ignore chmod errors on filesystems that do not support POSIX modes.
      }
    }

    const effectiveAccountId =
      this.accountId ?? (record.accountId?.trim() ? sanitizeAccountScope(record.accountId) : undefined);
    const worktreePath = normalizeOptionalMetadataField(record.worktreePath);
    const worktreeBranch = normalizeOptionalMetadataField(record.worktreeBranch);

    const normalized: PersistedSessionRecord = {
      sessionId: record.sessionId,
      sessionFile,
      cwd: record.cwd,
      modelId: record.modelId,
      ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
      ...(record.thinkingLevel ? { thinkingLevel: record.thinkingLevel } : {}),
      ...(typeof record.title === "string" && record.title.trim() ? { title: record.title.trim() } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(worktreeBranch ? { worktreeBranch } : {}),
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

    const recordAccountId =
      typeof record.accountId === "string" && record.accountId.trim()
        ? sanitizeAccountScope(record.accountId)
        : undefined;
    if (this.accountId && recordAccountId !== this.accountId) {
      return null;
    }

    const resolvedSessionFile = resolve(record.sessionFile);
    if (!isPathInsideDir(this.dir, resolvedSessionFile)) {
      return null;
    }

    const worktreePath = normalizeOptionalMetadataField(record.worktreePath);
    const worktreeBranch = normalizeOptionalMetadataField(record.worktreeBranch);

    return {
      sessionId: record.sessionId,
      sessionFile: resolvedSessionFile,
      cwd: record.cwd,
      modelId: record.modelId,
      ...(recordAccountId ? { accountId: recordAccountId } : {}),
      ...(typeof record.thinkingLevel === "string" && record.thinkingLevel
        ? { thinkingLevel: record.thinkingLevel }
        : {}),
      ...(typeof record.title === "string" && record.title.trim() ? { title: record.title.trim() } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(worktreeBranch ? { worktreeBranch } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  list(options?: ListSessionsOptions): PersistedSessionRecord[] {
    if (options?.accountId?.trim()) {
      const requestedScope = sanitizeAccountScope(options.accountId);
      if (this.accountId && this.accountId !== requestedScope) {
        return [];
      }
      if (!this.accountId) {
        return this.forAccount(requestedScope).list({ cwd: options.cwd });
      }
    }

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

  pruneOtherAccounts(activeAccountId: string): number {
    const activeScope = sanitizeAccountScope(activeAccountId);
    let entries: string[];
    try {
      entries = readdirSync(this.baseDir);
    } catch (error) {
      if (isErrnoException(error, "ENOENT")) {
        return 0;
      }
      throw error;
    }

    let removed = 0;
    for (const entry of entries) {
      if (entry === activeScope) {
        continue;
      }
      const entryPath = resolve(this.baseDir, entry);
      if (!isPathInsideDir(this.baseDir, entryPath)) {
        continue;
      }
      try {
        rmSync(entryPath, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Best-effort pruning of stale/cross-account entries.
      }
    }
    return removed;
  }

  pruneAll(): number {
    let entries: string[];
    try {
      entries = readdirSync(this.baseDir);
    } catch (error) {
      if (isErrnoException(error, "ENOENT")) {
        return 0;
      }
      throw error;
    }

    let removed = 0;
    for (const entry of entries) {
      const entryPath = resolve(this.baseDir, entry);
      if (!isPathInsideDir(this.baseDir, entryPath)) {
        continue;
      }
      try {
        rmSync(entryPath, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Best-effort pruning during logout.
      }
    }
    return removed;
  }

  update(
    sessionId: string,
    patch: Partial<
      Pick<
        PersistedSessionRecord,
        "cwd" | "modelId" | "thinkingLevel" | "title" | "worktreePath" | "worktreeBranch" | "updatedAt"
      >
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
