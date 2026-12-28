import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const DEFAULT_WORKTREES_REL_DIR = join(".spore", "worktrees");
export const DEFAULT_GIT_TIMEOUT_MS = 15_000;
export const MAX_GIT_TIMEOUT_MS = 120_000;
export const MIN_GIT_TIMEOUT_MS = 100;
export const MAX_BRANCH_NAME_LENGTH = 128;
export const MAX_BASE_REF_LENGTH = 256;

const SAFE_BRANCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const SAFE_BASE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*(?:[~^]\d*)*$/;

export type WorktreeIsolationErrorCode =
  | "INVALID_BRANCH_NAME"
  | "INVALID_BASE_REF"
  | "INVALID_PATH"
  | "NOT_A_GIT_REPOSITORY"
  | "SYMLINK_ESCAPE"
  | "PATH_OUTSIDE_CONTAINMENT"
  | "WORKTREE_ALREADY_EXISTS"
  | "PRIMARY_REPO_PROTECTION"
  | "GIT_COMMAND_FAILED"
  | "GIT_TIMEOUT";

export class WorktreeIsolationError extends Error {
  readonly code: WorktreeIsolationErrorCode;

  constructor(code: WorktreeIsolationErrorCode, message: string) {
    super(message);
    this.name = "WorktreeIsolationError";
    this.code = code;
  }
}

export interface InspectGitRepositoryOptions {
  timeoutMs?: number;
}

export interface GitRepositoryInspection {
  isGitRepository: boolean;
  cwd: string;
  repoRoot: string | null;
  primaryRepoRoot: string | null;
  branch: string | null;
  isWorktree: boolean;
  isDetachedHead: boolean;
  gitDir: string | null;
  gitCommonDir: string | null;
}

export interface CreateIsolatedWorktreeOptions {
  repoRoot: string;
  branchName: string;
  baseRef?: string;
  worktreesDir?: string;
  timeoutMs?: number;
}

export interface CreatedIsolatedWorktree {
  repoRoot: string;
  primaryRepoRoot: string;
  worktreesDir: string;
  worktreePath: string;
  branchName: string;
  baseRef: string;
}

export interface RemoveIsolatedWorktreeOptions {
  repoRoot: string;
  worktreePath: string;
  worktreesDir?: string;
  force?: boolean;
  timeoutMs?: number;
}

export interface RemovedIsolatedWorktree {
  repoRoot: string;
  primaryRepoRoot: string;
  worktreePath: string;
  removed: true;
}

interface GitExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    return DEFAULT_GIT_TIMEOUT_MS;
  }
  return Math.min(MAX_GIT_TIMEOUT_MS, Math.max(MIN_GIT_TIMEOUT_MS, Math.floor(timeoutMs)));
}

function isErrnoException(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

function assertNonEmptyPathString(value: unknown, fieldName: string): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new WorktreeIsolationError("INVALID_PATH", `${fieldName} must be a non-empty valid path.`);
  }
}

export function isPathInsideCanonicalRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  if (canonicalTarget === canonicalRoot) return true;
  const rootWithSep = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;
  if (!canonicalTarget.startsWith(rootWithSep)) return false;
  const rel = relative(canonicalRoot, canonicalTarget);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function isPathStrictlyInsideCanonicalRoot(
  canonicalRoot: string,
  canonicalTarget: string,
): boolean {
  if (canonicalTarget === canonicalRoot) return false;
  return isPathInsideCanonicalRoot(canonicalRoot, canonicalTarget);
}

export function isValidWorktreeBranchName(branchName: unknown): branchName is string {
  if (typeof branchName !== "string") return false;
  if (!branchName || branchName !== branchName.trim()) return false;
  if (branchName.length > MAX_BRANCH_NAME_LENGTH) return false;
  if (branchName.includes("\0")) return false;
  if (branchName === "HEAD") return false;
  if (!SAFE_BRANCH_NAME_RE.test(branchName)) return false;
  if (branchName.includes("..") || branchName.includes("//")) return false;
  if (branchName.endsWith("/") || branchName.endsWith(".")) return false;

  const segments = branchName.split("/");
  for (const segment of segments) {
    if (!segment) return false;
    if (segment === "." || segment === "..") return false;
    if (segment.startsWith(".") || segment.startsWith("-")) return false;
    if (segment.endsWith(".") || segment.endsWith(".lock")) return false;
  }

  return true;
}

export function assertValidWorktreeBranchName(branchName: unknown): asserts branchName is string {
  if (!isValidWorktreeBranchName(branchName)) {
    throw new WorktreeIsolationError(
      "INVALID_BRANCH_NAME",
      `Invalid git branch name: ${JSON.stringify(branchName)}`,
    );
  }
}

export function isValidWorktreeBaseRef(baseRef: unknown): baseRef is string {
  if (typeof baseRef !== "string") return false;
  if (!baseRef || baseRef !== baseRef.trim()) return false;
  if (baseRef.length > MAX_BASE_REF_LENGTH) return false;
  if (baseRef.includes("\0")) return false;
  if (!SAFE_BASE_REF_RE.test(baseRef)) return false;
  if (baseRef.includes("..") || baseRef.includes("//")) return false;
  if (baseRef.endsWith("/") || baseRef.endsWith(".")) return false;

  const refPrefix = baseRef.replace(/[~^].*$/, "");
  if (!refPrefix || refPrefix.endsWith("/") || refPrefix.endsWith(".")) return false;

  const segments = refPrefix.split("/");
  for (const segment of segments) {
    if (!segment) return false;
    if (segment === "." || segment === "..") return false;
    if (segment.startsWith(".") || segment.startsWith("-")) return false;
    if (segment.endsWith(".") || segment.endsWith(".lock")) return false;
  }

  return true;
}

export function assertValidWorktreeBaseRef(baseRef: unknown): asserts baseRef is string {
  if (!isValidWorktreeBaseRef(baseRef)) {
    throw new WorktreeIsolationError(
      "INVALID_BASE_REF",
      `Invalid git base ref: ${JSON.stringify(baseRef)}`,
    );
  }
}

export function deriveWorktreeDirectoryName(branchName: string): string {
  assertValidWorktreeBranchName(branchName);
  const dirName = branchName.replace(/\//g, "--");
  if (!dirName || dirName === "." || dirName === ".." || dirName.includes("/") || dirName.includes("\\")) {
    throw new WorktreeIsolationError(
      "INVALID_BRANCH_NAME",
      `Unable to derive safe worktree directory name from branch: ${JSON.stringify(branchName)}`,
    );
  }
  return dirName;
}

function runGit(args: readonly string[], cwd: string, timeoutMs: number): Promise<GitExecResult> {
  return new Promise((resolveResult) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        shell: false,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
        },
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : String(stdout ?? "");
        const err = typeof stderr === "string" ? stderr : String(stderr ?? "");
        if (!error) {
          resolveResult({ stdout: out, stderr: err, exitCode: 0, timedOut: false });
          return;
        }
        const execErr = error as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: NodeJS.Signals | null;
          code?: number | string;
        };
        const timedOut = Boolean(execErr.killed && execErr.signal === "SIGTERM") || execErr.code === "ETIMEDOUT";
        const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
        resolveResult({
          stdout: out,
          stderr: err || error.message,
          exitCode,
          timedOut,
        });
      },
    );
  });
}

function resolveCanonicalExistingDirectory(rawPath: string, fieldName: string): string {
  assertNonEmptyPathString(rawPath, fieldName);
  let canonical: string;
  try {
    canonical = realpathSync(rawPath);
  } catch {
    throw new WorktreeIsolationError("INVALID_PATH", `${fieldName} does not exist: ${rawPath}`);
  }
  let stats;
  try {
    stats = statSync(canonical);
  } catch {
    throw new WorktreeIsolationError("INVALID_PATH", `Unable to inspect ${fieldName}: ${rawPath}`);
  }
  if (!stats.isDirectory()) {
    throw new WorktreeIsolationError("INVALID_PATH", `${fieldName} is not a directory: ${rawPath}`);
  }
  return canonical;
}

function resolveExistingOrPendingCanonicalPath(
  canonicalBoundary: string,
  candidateAbsPath: string,
): { canonicalPath: string; traversedSymlink: boolean } {
  const missingSegments: string[] = [];
  let probe = resolve(candidateAbsPath);
  let traversedSymlink = false;

  while (true) {
    let lstat;
    try {
      lstat = lstatSync(probe);
    } catch (error) {
      if (isErrnoException(error, "ENOENT")) {
        const parent = dirname(probe);
        if (parent === probe) {
          break;
        }
        missingSegments.push(basename(probe));
        probe = parent;
        continue;
      }
      throw new WorktreeIsolationError("INVALID_PATH", `Unable to inspect path: ${candidateAbsPath}`);
    }

    if (lstat.isSymbolicLink()) {
      traversedSymlink = true;
    }

    let canonicalExisting: string;
    try {
      canonicalExisting = realpathSync(probe);
    } catch {
      throw new WorktreeIsolationError(
        "SYMLINK_ESCAPE",
        `Refusing dangling or unreadable symlink in path: ${candidateAbsPath}`,
      );
    }

    if (isPathInsideCanonicalRoot(canonicalBoundary, canonicalExisting)) {
      let walkPath = canonicalBoundary;
      const rel = relative(canonicalBoundary, probe);
      if (rel && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)) {
        for (const segment of rel.split(sep)) {
          if (!segment) continue;
          walkPath = join(walkPath, segment);
          try {
            const segStat = lstatSync(walkPath);
            if (segStat.isSymbolicLink()) {
              traversedSymlink = true;
              const segReal = realpathSync(walkPath);
              if (!isPathInsideCanonicalRoot(canonicalBoundary, segReal)) {
                throw new WorktreeIsolationError(
                  "SYMLINK_ESCAPE",
                  `Symlink component escapes repository root: ${walkPath}`,
                );
              }
            }
          } catch (err) {
            if (err instanceof WorktreeIsolationError) throw err;
            throw new WorktreeIsolationError(
              "SYMLINK_ESCAPE",
              `Refusing unreadable symlink component in path: ${walkPath}`,
            );
          }
        }
      }
    } else if (traversedSymlink) {
      throw new WorktreeIsolationError(
        "SYMLINK_ESCAPE",
        `Symlink target escapes allowed root ${canonicalBoundary}: ${candidateAbsPath}`,
      );
    }

    const reconstructed =
      missingSegments.length > 0
        ? join(canonicalExisting, ...missingSegments.reverse())
        : canonicalExisting;

    return { canonicalPath: reconstructed, traversedSymlink };
  }

  return { canonicalPath: resolve(candidateAbsPath), traversedSymlink };
}

function assertNoSymlinkInsideBoundary(canonicalBoundary: string, rawPath: string): void {
  const rel = relative(canonicalBoundary, rawPath);
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return;
  }

  let current = canonicalBoundary;
  for (const segment of rel.split(sep)) {
    if (!segment) continue;
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (isErrnoException(error, "ENOENT")) {
        break;
      }
      throw new WorktreeIsolationError("INVALID_PATH", `Unable to inspect path component: ${current}`);
    }
    if (stat.isSymbolicLink()) {
      throw new WorktreeIsolationError(
        "SYMLINK_ESCAPE",
        `Refusing symbolic link component inside containment root: ${current}`,
      );
    }
  }
}

function rebaseCandidateOntoCanonicalRoot(
  rawRoot: string,
  canonicalRoot: string,
  candidateAbsPath: string,
): string {
  const resolvedRawRoot = resolve(rawRoot);
  if (
    resolvedRawRoot !== canonicalRoot &&
    isPathInsideCanonicalRoot(resolvedRawRoot, candidateAbsPath)
  ) {
    const relFromRaw = relative(resolvedRawRoot, candidateAbsPath);
    return relFromRaw ? join(canonicalRoot, relFromRaw) : canonicalRoot;
  }
  return candidateAbsPath;
}

export function resolveContainedWorktreesDir(
  repoRoot: string,
  worktreesDir?: string,
  options: { createIfMissing?: boolean } = {},
): string {
  const canonicalRepoRoot = resolveCanonicalExistingDirectory(repoRoot, "repoRoot");

  let candidateAbsPath: string;
  if (worktreesDir === undefined) {
    candidateAbsPath = join(canonicalRepoRoot, DEFAULT_WORKTREES_REL_DIR);
  } else {
    assertNonEmptyPathString(worktreesDir, "worktreesDir");
    candidateAbsPath = isAbsolute(worktreesDir)
      ? resolve(worktreesDir)
      : resolve(canonicalRepoRoot, worktreesDir);
    candidateAbsPath = rebaseCandidateOntoCanonicalRoot(
      repoRoot,
      canonicalRepoRoot,
      candidateAbsPath,
    );
  }

  assertNoSymlinkInsideBoundary(canonicalRepoRoot, candidateAbsPath);
  const { canonicalPath, traversedSymlink } = resolveExistingOrPendingCanonicalPath(
    canonicalRepoRoot,
    candidateAbsPath,
  );

  if (!isPathStrictlyInsideCanonicalRoot(canonicalRepoRoot, canonicalPath)) {
    throw new WorktreeIsolationError(
      traversedSymlink ? "SYMLINK_ESCAPE" : "PATH_OUTSIDE_CONTAINMENT",
      `worktreesDir must stay strictly inside repository root (${canonicalRepoRoot}): ${candidateAbsPath}`,
    );
  }

  const relSegments = relative(canonicalRepoRoot, canonicalPath).split(sep);
  if (relSegments[0] === ".git") {
    throw new WorktreeIsolationError(
      "PATH_OUTSIDE_CONTAINMENT",
      `worktreesDir cannot be inside .git metadata directory: ${candidateAbsPath}`,
    );
  }

  if (options.createIfMissing) {
    try {
      const existingStat = lstatSync(canonicalPath);
      if (existingStat.isSymbolicLink()) {
        throw new WorktreeIsolationError(
          "SYMLINK_ESCAPE",
          `worktreesDir cannot be a symbolic link: ${candidateAbsPath}`,
        );
      }
      if (!existingStat.isDirectory()) {
        throw new WorktreeIsolationError(
          "INVALID_PATH",
          `worktreesDir exists and is not a directory: ${candidateAbsPath}`,
        );
      }
    } catch (error) {
      if (error instanceof WorktreeIsolationError) throw error;
      if (!isErrnoException(error, "ENOENT")) {
        throw new WorktreeIsolationError("INVALID_PATH", `Unable to inspect worktreesDir: ${candidateAbsPath}`);
      }
      mkdirSync(canonicalPath, { recursive: true });
    }

    const postCreateCanonical = realpathSync(canonicalPath);
    if (!isPathStrictlyInsideCanonicalRoot(canonicalRepoRoot, postCreateCanonical)) {
      throw new WorktreeIsolationError(
        "SYMLINK_ESCAPE",
        `worktreesDir resolved outside repository root after creation: ${postCreateCanonical}`,
      );
    }
    return postCreateCanonical;
  }

  return canonicalPath;
}

export async function inspectGitRepository(
  cwd: string,
  options: InspectGitRepositoryOptions = {},
): Promise<GitRepositoryInspection> {
  const canonicalCwd = resolveCanonicalExistingDirectory(cwd, "cwd");
  const timeoutMs = clampTimeoutMs(options.timeoutMs);

  const notRepo: GitRepositoryInspection = {
    isGitRepository: false,
    cwd: canonicalCwd,
    repoRoot: null,
    primaryRepoRoot: null,
    branch: null,
    isWorktree: false,
    isDetachedHead: false,
    gitDir: null,
    gitCommonDir: null,
  };

  const insideCheck = await runGit(["rev-parse", "--is-inside-work-tree"], canonicalCwd, timeoutMs);
  if (insideCheck.timedOut) {
    throw new WorktreeIsolationError("GIT_TIMEOUT", `git rev-parse timed out after ${timeoutMs}ms.`);
  }
  if (insideCheck.exitCode !== 0 || insideCheck.stdout.trim() !== "true") {
    return notRepo;
  }

  const pathsCheck = await runGit(
    ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
    canonicalCwd,
    timeoutMs,
  );
  if (pathsCheck.timedOut) {
    throw new WorktreeIsolationError("GIT_TIMEOUT", `git rev-parse timed out after ${timeoutMs}ms.`);
  }
  if (pathsCheck.exitCode !== 0) {
    return notRepo;
  }

  const lines = pathsCheck.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 3) {
    return notRepo;
  }

  const [rawTopLevel, rawGitDir, rawGitCommonDir] = lines;
  const repoRoot = realpathSync(resolve(canonicalCwd, rawTopLevel));
  const gitDir = realpathSync(resolve(canonicalCwd, rawGitDir));
  const gitCommonDir = realpathSync(resolve(canonicalCwd, rawGitCommonDir));
  const isWorktree = gitDir !== gitCommonDir;

  let primaryRepoRoot = repoRoot;
  if (isWorktree && basename(gitCommonDir) === ".git") {
    try {
      primaryRepoRoot = realpathSync(dirname(gitCommonDir));
    } catch {
      primaryRepoRoot = dirname(gitCommonDir);
    }
  }

  const branchCheck = await runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], canonicalCwd, timeoutMs);
  if (branchCheck.timedOut) {
    throw new WorktreeIsolationError("GIT_TIMEOUT", `git symbolic-ref timed out after ${timeoutMs}ms.`);
  }

  let branch: string | null = null;
  let isDetachedHead = false;
  if (branchCheck.exitCode === 0 && branchCheck.stdout.trim()) {
    branch = branchCheck.stdout.trim();
  } else {
    const headVerify = await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], canonicalCwd, timeoutMs);
    if (headVerify.timedOut) {
      throw new WorktreeIsolationError("GIT_TIMEOUT", `git rev-parse timed out after ${timeoutMs}ms.`);
    }
    isDetachedHead = headVerify.exitCode === 0 && Boolean(headVerify.stdout.trim());
  }

  return {
    isGitRepository: true,
    cwd: canonicalCwd,
    repoRoot,
    primaryRepoRoot,
    branch,
    isWorktree,
    isDetachedHead,
    gitDir,
    gitCommonDir,
  };
}

export async function createIsolatedWorktree(
  options: CreateIsolatedWorktreeOptions,
): Promise<CreatedIsolatedWorktree> {
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  assertValidWorktreeBranchName(options.branchName);

  const effectiveBaseRef = options.baseRef ?? "HEAD";
  assertValidWorktreeBaseRef(effectiveBaseRef);

  const inspection = await inspectGitRepository(options.repoRoot, { timeoutMs });
  if (!inspection.isGitRepository || !inspection.repoRoot || !inspection.primaryRepoRoot) {
    throw new WorktreeIsolationError(
      "NOT_A_GIT_REPOSITORY",
      `Path is not inside a git repository: ${options.repoRoot}`,
    );
  }

  const canonicalRepoRoot = inspection.repoRoot;
  const canonicalWorktreesDir = resolveContainedWorktreesDir(
    canonicalRepoRoot,
    options.worktreesDir,
    { createIfMissing: true },
  );

  const dirName = deriveWorktreeDirectoryName(options.branchName);
  const targetWorktreePath = join(canonicalWorktreesDir, dirName);

  if (!isPathStrictlyInsideCanonicalRoot(canonicalWorktreesDir, targetWorktreePath)) {
    throw new WorktreeIsolationError(
      "PATH_OUTSIDE_CONTAINMENT",
      `Target worktree path escapes worktrees directory: ${targetWorktreePath}`,
    );
  }

  try {
    const existing = lstatSync(targetWorktreePath);
    if (existing.isSymbolicLink()) {
      throw new WorktreeIsolationError(
        "SYMLINK_ESCAPE",
        `Refusing to create worktree over symbolic link: ${targetWorktreePath}`,
      );
    }
    throw new WorktreeIsolationError(
      "WORKTREE_ALREADY_EXISTS",
      `Target worktree path already exists: ${targetWorktreePath}`,
    );
  } catch (error) {
    if (error instanceof WorktreeIsolationError) throw error;
    if (!isErrnoException(error, "ENOENT")) {
      throw new WorktreeIsolationError(
        "INVALID_PATH",
        `Unable to inspect target worktree path: ${targetWorktreePath}`,
      );
    }
  }

  const addResult = await runGit(
    ["worktree", "add", "-b", options.branchName, "--", targetWorktreePath, effectiveBaseRef],
    canonicalRepoRoot,
    timeoutMs,
  );
  if (addResult.timedOut) {
    throw new WorktreeIsolationError(
      "GIT_TIMEOUT",
      `git worktree add timed out after ${timeoutMs}ms.`,
    );
  }
  if (addResult.exitCode !== 0) {
    throw new WorktreeIsolationError(
      "GIT_COMMAND_FAILED",
      `git worktree add failed: ${addResult.stderr.trim() || `exit code ${addResult.exitCode}`}`,
    );
  }

  const canonicalWorktreePath = realpathSync(targetWorktreePath);
  if (!isPathStrictlyInsideCanonicalRoot(canonicalWorktreesDir, canonicalWorktreePath)) {
    throw new WorktreeIsolationError(
      "SYMLINK_ESCAPE",
      `Created worktree resolved outside allowed worktrees directory: ${canonicalWorktreePath}`,
    );
  }

  return {
    repoRoot: canonicalRepoRoot,
    primaryRepoRoot: inspection.primaryRepoRoot,
    worktreesDir: canonicalWorktreesDir,
    worktreePath: canonicalWorktreePath,
    branchName: options.branchName,
    baseRef: effectiveBaseRef,
  };
}

export async function removeIsolatedWorktree(
  options: RemoveIsolatedWorktreeOptions,
): Promise<RemovedIsolatedWorktree> {
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  assertNonEmptyPathString(options.worktreePath, "worktreePath");

  const inspection = await inspectGitRepository(options.repoRoot, { timeoutMs });
  if (!inspection.isGitRepository || !inspection.repoRoot || !inspection.primaryRepoRoot) {
    throw new WorktreeIsolationError(
      "NOT_A_GIT_REPOSITORY",
      `Path is not inside a git repository: ${options.repoRoot}`,
    );
  }

  const canonicalRepoRoot = inspection.repoRoot;
  const primaryRepoRoot = inspection.primaryRepoRoot;

  const rawCandidateAbsPath = isAbsolute(options.worktreePath)
    ? resolve(options.worktreePath)
    : resolve(canonicalRepoRoot, options.worktreePath);
  const candidateAbsPath = rebaseCandidateOntoCanonicalRoot(
    options.repoRoot,
    canonicalRepoRoot,
    rawCandidateAbsPath,
  );

  if (candidateAbsPath === canonicalRepoRoot || candidateAbsPath === primaryRepoRoot) {
    throw new WorktreeIsolationError(
      "PRIMARY_REPO_PROTECTION",
      `Refusing to remove primary repository checkout: ${candidateAbsPath}`,
    );
  }

  let targetStat;
  try {
    targetStat = lstatSync(candidateAbsPath);
  } catch (error) {
    if (isErrnoException(error, "ENOENT")) {
      const canonicalWorktreesDir = resolveContainedWorktreesDir(
        canonicalRepoRoot,
        options.worktreesDir,
        { createIfMissing: false },
      );
      const { canonicalPath } = resolveExistingOrPendingCanonicalPath(
        canonicalWorktreesDir,
        candidateAbsPath,
      );
      if (canonicalPath === canonicalRepoRoot || canonicalPath === primaryRepoRoot) {
        throw new WorktreeIsolationError(
          "PRIMARY_REPO_PROTECTION",
          `Refusing to remove primary repository checkout: ${candidateAbsPath}`,
        );
      }
      if (!isPathStrictlyInsideCanonicalRoot(canonicalWorktreesDir, canonicalPath)) {
        throw new WorktreeIsolationError(
          "PATH_OUTSIDE_CONTAINMENT",
          `worktreePath is outside allowed worktrees directory (${canonicalWorktreesDir}): ${candidateAbsPath}`,
        );
      }
      throw new WorktreeIsolationError(
        "INVALID_PATH",
        `Worktree path does not exist: ${candidateAbsPath}`,
      );
    }
    throw new WorktreeIsolationError("INVALID_PATH", `Unable to inspect worktreePath: ${candidateAbsPath}`);
  }

  let canonicalTargetPath: string;
  try {
    canonicalTargetPath = realpathSync(candidateAbsPath);
  } catch {
    throw new WorktreeIsolationError(
      "SYMLINK_ESCAPE",
      `Refusing to remove dangling or unreadable symlink: ${candidateAbsPath}`,
    );
  }

  if (canonicalTargetPath === canonicalRepoRoot || canonicalTargetPath === primaryRepoRoot) {
    throw new WorktreeIsolationError(
      "PRIMARY_REPO_PROTECTION",
      `Refusing to remove primary repository checkout: ${canonicalTargetPath}`,
    );
  }

  if (targetStat.isSymbolicLink()) {
    throw new WorktreeIsolationError(
      "SYMLINK_ESCAPE",
      `Refusing to remove symbolic link worktree path: ${candidateAbsPath}`,
    );
  }

  const canonicalWorktreesDir = resolveContainedWorktreesDir(
    canonicalRepoRoot,
    options.worktreesDir,
    { createIfMissing: false },
  );

  let worktreesDirStat;
  try {
    worktreesDirStat = lstatSync(canonicalWorktreesDir);
  } catch {
    throw new WorktreeIsolationError(
      "PATH_OUTSIDE_CONTAINMENT",
      `Allowed worktrees directory does not exist: ${canonicalWorktreesDir}`,
    );
  }
  if (worktreesDirStat.isSymbolicLink() || !worktreesDirStat.isDirectory()) {
    throw new WorktreeIsolationError(
      "SYMLINK_ESCAPE",
      `Allowed worktrees directory is invalid or a symbolic link: ${canonicalWorktreesDir}`,
    );
  }

  const resolvedWorktreesDir = realpathSync(canonicalWorktreesDir);
  if (!isPathStrictlyInsideCanonicalRoot(canonicalRepoRoot, resolvedWorktreesDir)) {
    throw new WorktreeIsolationError(
      "SYMLINK_ESCAPE",
      `Allowed worktrees directory escapes repository root: ${resolvedWorktreesDir}`,
    );
  }

  assertNoSymlinkInsideBoundary(resolvedWorktreesDir, candidateAbsPath);

  if (!isPathStrictlyInsideCanonicalRoot(resolvedWorktreesDir, canonicalTargetPath)) {
    throw new WorktreeIsolationError(
      "PATH_OUTSIDE_CONTAINMENT",
      `worktreePath must be strictly inside allowed worktrees directory (${resolvedWorktreesDir}): ${canonicalTargetPath}`,
    );
  }

  const removeArgs = options.force
    ? ["worktree", "remove", "--force", "--", canonicalTargetPath]
    : ["worktree", "remove", "--", canonicalTargetPath];

  const removeResult = await runGit(removeArgs, canonicalRepoRoot, timeoutMs);
  if (removeResult.timedOut) {
    throw new WorktreeIsolationError(
      "GIT_TIMEOUT",
      `git worktree remove timed out after ${timeoutMs}ms.`,
    );
  }
  if (removeResult.exitCode !== 0) {
    throw new WorktreeIsolationError(
      "GIT_COMMAND_FAILED",
      `git worktree remove failed: ${removeResult.stderr.trim() || `exit code ${removeResult.exitCode}`}`,
    );
  }

  const pruneResult = await runGit(["worktree", "prune"], canonicalRepoRoot, timeoutMs);
  if (pruneResult.timedOut) {
    throw new WorktreeIsolationError(
      "GIT_TIMEOUT",
      `git worktree prune timed out after ${timeoutMs}ms.`,
    );
  }
  if (pruneResult.exitCode !== 0) {
    throw new WorktreeIsolationError(
      "GIT_COMMAND_FAILED",
      `git worktree prune failed: ${pruneResult.stderr.trim() || `exit code ${pruneResult.exitCode}`}`,
    );
  }

  return {
    repoRoot: canonicalRepoRoot,
    primaryRepoRoot,
    worktreePath: canonicalTargetPath,
    removed: true,
  };
}
