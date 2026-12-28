import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertValidWorktreeBaseRef,
  assertValidWorktreeBranchName,
  createIsolatedWorktree,
  DEFAULT_WORKTREES_REL_DIR,
  deriveWorktreeDirectoryName,
  inspectGitRepository,
  isValidWorktreeBaseRef,
  isValidWorktreeBranchName,
  removeIsolatedWorktree,
  WorktreeIsolationError,
} from "./worktree-isolation.js";
import * as indexExports from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "spore-acp-wt-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeGitRepo(prefix = "spore-acp-repo-"): {
  repoRoot: string;
  canonicalRepoRoot: string;
  initialCommit: string;
  defaultBranch: string;
} {
  const repoRoot = makeTempDir(prefix);
  runGitSync(["init", "-b", "main"], repoRoot);
  runGitSync(["config", "user.email", "test@spore.local"], repoRoot);
  runGitSync(["config", "user.name", "Spore Test"], repoRoot);
  writeFileSync(join(repoRoot, "README.md"), "# Test Repo\n", "utf8");
  runGitSync(["add", "README.md"], repoRoot);
  runGitSync(["commit", "-m", "Initial commit"], repoRoot);

  const canonicalRepoRoot = realpathSync(repoRoot);
  const initialCommit = runGitSync(["rev-parse", "HEAD"], repoRoot);
  const defaultBranch = runGitSync(["symbolic-ref", "--short", "HEAD"], repoRoot);
  return { repoRoot, canonicalRepoRoot, initialCommit, defaultBranch };
}

async function expectWorktreeError(
  promise: Promise<unknown>,
  expectedCode: WorktreeIsolationError["code"],
): Promise<WorktreeIsolationError> {
  try {
    await promise;
    throw new Error(`Expected WorktreeIsolationError(${expectedCode}), but promise resolved.`);
  } catch (err) {
    expect(err).toBeInstanceOf(WorktreeIsolationError);
    const wtErr = err as WorktreeIsolationError;
    expect(wtErr.code).toBe(expectedCode);
    return wtErr;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("worktree-isolation", () => {
  it("re-exports worktree helpers from src/index.ts without launching the CLI entrypoint", () => {
    expect(indexExports.inspectGitRepository).toBe(inspectGitRepository);
    expect(indexExports.createIsolatedWorktree).toBe(createIsolatedWorktree);
    expect(indexExports.removeIsolatedWorktree).toBe(removeIsolatedWorktree);
    expect(indexExports.WorktreeIsolationError).toBe(WorktreeIsolationError);
  });

  it("validates branch names strictly against safe git ref rules", () => {
    const validBranches = [
      "main",
      "feat/sp-271-cowork",
      "fix/auth_v2.1",
      "cowork/session-550e8400",
      "release/v1.0.0",
      "a".repeat(128),
    ];
    for (const branch of validBranches) {
      expect(isValidWorktreeBranchName(branch)).toBe(true);
      expect(() => assertValidWorktreeBranchName(branch)).not.toThrow();
    }

    const invalidBranches = [
      "",
      "   ",
      " leading-space",
      "trailing-space ",
      "-leading-dash",
      "--force",
      ".leading-dot",
      "..",
      "feat/../escape",
      "feat/..hidden",
      "a..b",
      "feat//double-slash",
      "feat/trailing/",
      "feat/trailing.",
      "feat/name.lock",
      "feat.lock/sub",
      "feat/.hidden",
      "feat/-dash",
      "HEAD",
      "feat;rm -rf /",
      "feat$(whoami)",
      "feat`id`",
      "feat|cat",
      "feat&bg",
      "feat name",
      "feat\nnewline",
      "feat\rreturn",
      "feat\tTab",
      "feat\0null",
      "feat\\backslash",
      "feat:colon",
      "feat~1",
      "feat^2",
      "feat@{0}",
      "a".repeat(129),
    ];

    for (const branch of invalidBranches) {
      expect(isValidWorktreeBranchName(branch)).toBe(false);
      expect(() => assertValidWorktreeBranchName(branch)).toThrow(WorktreeIsolationError);
    }

    expect(deriveWorktreeDirectoryName("feat/sp-271-cowork")).toBe("feat--sp-271-cowork");
    expect(deriveWorktreeDirectoryName("simple-branch")).toBe("simple-branch");
  });

  it("validates base refs strictly against flag injection and shell metacharacters", () => {
    const validRefs = ["HEAD", "main", "origin/main", "refs/heads/main", "HEAD~1", "HEAD^", "8ff0867"];
    for (const ref of validRefs) {
      expect(isValidWorktreeBaseRef(ref)).toBe(true);
      expect(() => assertValidWorktreeBaseRef(ref)).not.toThrow();
    }

    const invalidRefs = [
      "",
      "-b",
      "--orphan",
      "main..HEAD",
      "HEAD@{0}",
      "main;echo hi",
      "main$(id)",
      "main\0null",
      "a".repeat(257),
    ];
    for (const ref of invalidRefs) {
      expect(isValidWorktreeBaseRef(ref)).toBe(false);
      expect(() => assertValidWorktreeBaseRef(ref)).toThrow(WorktreeIsolationError);
    }
  });

  it("inspectGitRepository returns non-repo metadata for plain directories and repo metadata for git checkouts", async () => {
    const plainDir = makeTempDir("spore-acp-plain-");
    const plainResult = await inspectGitRepository(plainDir);
    expect(plainResult).toEqual({
      isGitRepository: false,
      cwd: realpathSync(plainDir),
      repoRoot: null,
      primaryRepoRoot: null,
      branch: null,
      isWorktree: false,
      isDetachedHead: false,
      gitDir: null,
      gitCommonDir: null,
    });

    const { repoRoot, canonicalRepoRoot, initialCommit, defaultBranch } = makeGitRepo();
    const nestedDir = join(repoRoot, "packages", "sub");
    mkdirSync(nestedDir, { recursive: true });

    const repoInspection = await inspectGitRepository(nestedDir);
    expect(repoInspection.isGitRepository).toBe(true);
    expect(repoInspection.cwd).toBe(realpathSync(nestedDir));
    expect(repoInspection.repoRoot).toBe(canonicalRepoRoot);
    expect(repoInspection.primaryRepoRoot).toBe(canonicalRepoRoot);
    expect(repoInspection.branch).toBe(defaultBranch);
    expect(repoInspection.isWorktree).toBe(false);
    expect(repoInspection.isDetachedHead).toBe(false);
    expect(repoInspection.gitDir).toBe(join(canonicalRepoRoot, ".git"));
    expect(repoInspection.gitCommonDir).toBe(join(canonicalRepoRoot, ".git"));

    runGitSync(["checkout", "--detach", initialCommit], repoRoot);
    const detachedInspection = await inspectGitRepository(repoRoot);
    expect(detachedInspection.isGitRepository).toBe(true);
    expect(detachedInspection.branch).toBeNull();
    expect(detachedInspection.isDetachedHead).toBe(true);
    expect(detachedInspection.isWorktree).toBe(false);
  });

  it("creates, inspects, and removes an isolated worktree through the full lifecycle", async () => {
    const { repoRoot, canonicalRepoRoot } = makeGitRepo();

    const created = await createIsolatedWorktree({
      repoRoot,
      branchName: "feat/sp-271-isolated",
      baseRef: "HEAD",
    });

    const expectedWorktreesDir = join(canonicalRepoRoot, DEFAULT_WORKTREES_REL_DIR);
    expect(created.repoRoot).toBe(canonicalRepoRoot);
    expect(created.primaryRepoRoot).toBe(canonicalRepoRoot);
    expect(created.worktreesDir).toBe(expectedWorktreesDir);
    expect(created.worktreePath).toBe(join(expectedWorktreesDir, "feat--sp-271-isolated"));
    expect(created.branchName).toBe("feat/sp-271-isolated");
    expect(created.baseRef).toBe("HEAD");
    expect(existsSync(join(created.worktreePath, "README.md"))).toBe(true);

    const wtInspection = await inspectGitRepository(created.worktreePath);
    expect(wtInspection.isGitRepository).toBe(true);
    expect(wtInspection.repoRoot).toBe(created.worktreePath);
    expect(wtInspection.primaryRepoRoot).toBe(canonicalRepoRoot);
    expect(wtInspection.branch).toBe("feat/sp-271-isolated");
    expect(wtInspection.isWorktree).toBe(true);
    expect(wtInspection.isDetachedHead).toBe(false);

    writeFileSync(join(created.worktreePath, "untracked.txt"), "dirty\n", "utf8");
    await expectWorktreeError(
      removeIsolatedWorktree({
        repoRoot,
        worktreePath: created.worktreePath,
      }),
      "GIT_COMMAND_FAILED",
    );
    expect(existsSync(created.worktreePath)).toBe(true);

    const removed = await removeIsolatedWorktree({
      repoRoot,
      worktreePath: created.worktreePath,
      force: true,
    });
    expect(removed).toEqual({
      repoRoot: canonicalRepoRoot,
      primaryRepoRoot: canonicalRepoRoot,
      worktreePath: created.worktreePath,
      removed: true,
    });
    expect(existsSync(created.worktreePath)).toBe(false);
    expect(existsSync(join(canonicalRepoRoot, "README.md"))).toBe(true);

    const worktreeList = runGitSync(["worktree", "list", "--porcelain"], repoRoot);
    expect(worktreeList).not.toContain(created.worktreePath);
  });

  it("supports a custom contained worktreesDir inside repoRoot and refuses overwriting existing directories", async () => {
    const { repoRoot, canonicalRepoRoot } = makeGitRepo();
    const customDir = join(repoRoot, ".custom-worktrees");

    const created = await createIsolatedWorktree({
      repoRoot,
      branchName: "cowork-task-1",
      worktreesDir: customDir,
    });
    expect(created.worktreesDir).toBe(join(canonicalRepoRoot, ".custom-worktrees"));
    expect(created.worktreePath).toBe(join(canonicalRepoRoot, ".custom-worktrees", "cowork-task-1"));

    const existingTarget = join(customDir, "existing-dir");
    mkdirSync(existingTarget, { recursive: true });
    writeFileSync(join(existingTarget, "keep.txt"), "keep", "utf8");

    await expectWorktreeError(
      createIsolatedWorktree({
        repoRoot,
        branchName: "existing-dir",
        worktreesDir: customDir,
      }),
      "WORKTREE_ALREADY_EXISTS",
    );
    expect(existsSync(join(existingTarget, "keep.txt"))).toBe(true);

    await removeIsolatedWorktree({
      repoRoot,
      worktreePath: created.worktreePath,
      worktreesDir: customDir,
    });
    expect(existsSync(created.worktreePath)).toBe(false);
  });

  it("refuses invalid branch names, outside worktreesDir paths, and symlink escapes on create", async () => {
    const { repoRoot } = makeGitRepo();
    const outsideDir = makeTempDir("spore-acp-outside-");

    await expectWorktreeError(
      createIsolatedWorktree({
        repoRoot,
        branchName: "../escape",
      }),
      "INVALID_BRANCH_NAME",
    );

    await expectWorktreeError(
      createIsolatedWorktree({
        repoRoot,
        branchName: "feat;rm -rf /",
      }),
      "INVALID_BRANCH_NAME",
    );

    await expectWorktreeError(
      createIsolatedWorktree({
        repoRoot,
        branchName: "valid-branch",
        worktreesDir: outsideDir,
      }),
      "PATH_OUTSIDE_CONTAINMENT",
    );

    await expectWorktreeError(
      createIsolatedWorktree({
        repoRoot,
        branchName: "valid-branch",
        worktreesDir: repoRoot,
      }),
      "PATH_OUTSIDE_CONTAINMENT",
    );

    await expectWorktreeError(
      createIsolatedWorktree({
        repoRoot,
        branchName: "valid-branch",
        worktreesDir: join(repoRoot, ".git", "worktrees"),
      }),
      "PATH_OUTSIDE_CONTAINMENT",
    );

    symlinkSync(outsideDir, join(repoRoot, ".spore"));
    await expectWorktreeError(
      createIsolatedWorktree({
        repoRoot,
        branchName: "symlink-escape-parent",
      }),
      "SYMLINK_ESCAPE",
    );
    rmSync(join(repoRoot, ".spore"), { force: true });

    mkdirSync(join(repoRoot, ".spore"), { recursive: true });
    symlinkSync(outsideDir, join(repoRoot, ".spore", "worktrees"));
    await expectWorktreeError(
      createIsolatedWorktree({
        repoRoot,
        branchName: "symlink-escape-dir",
      }),
      "SYMLINK_ESCAPE",
    );
    rmSync(join(repoRoot, ".spore", "worktrees"), { force: true });

    symlinkSync(join(outsideDir, "dangling-target"), join(repoRoot, ".spore", "worktrees"));
    await expectWorktreeError(
      createIsolatedWorktree({
        repoRoot,
        branchName: "dangling-symlink-dir",
      }),
      "SYMLINK_ESCAPE",
    );
    rmSync(join(repoRoot, ".spore", "worktrees"), { force: true });

    mkdirSync(join(repoRoot, ".spore", "worktrees"), { recursive: true });
    symlinkSync(outsideDir, join(repoRoot, ".spore", "worktrees", "preplanted-link"));
    await expectWorktreeError(
      createIsolatedWorktree({
        repoRoot,
        branchName: "preplanted-link",
      }),
      "SYMLINK_ESCAPE",
    );

    const plainDir = makeTempDir("spore-acp-not-git-");
    await expectWorktreeError(
      createIsolatedWorktree({
        repoRoot: plainDir,
        branchName: "not-a-repo-branch",
      }),
      "NOT_A_GIT_REPOSITORY",
    );
  });

  it("refuses deleting the primary repo checkout, worktreesDir itself, outside paths, or symlink targets", async () => {
    const { repoRoot, canonicalRepoRoot } = makeGitRepo();
    const outsideDir = makeTempDir("spore-acp-outside-rm-");

    const created = await createIsolatedWorktree({
      repoRoot,
      branchName: "safe-worktree",
    });

    await expectWorktreeError(
      removeIsolatedWorktree({
        repoRoot,
        worktreePath: repoRoot,
        force: true,
      }),
      "PRIMARY_REPO_PROTECTION",
    );
    await expectWorktreeError(
      removeIsolatedWorktree({
        repoRoot: created.worktreePath,
        worktreePath: canonicalRepoRoot,
        force: true,
      }),
      "PRIMARY_REPO_PROTECTION",
    );

    await expectWorktreeError(
      removeIsolatedWorktree({
        repoRoot,
        worktreePath: created.worktreesDir,
        force: true,
      }),
      "PATH_OUTSIDE_CONTAINMENT",
    );

    await expectWorktreeError(
      removeIsolatedWorktree({
        repoRoot,
        worktreePath: outsideDir,
        force: true,
      }),
      "PATH_OUTSIDE_CONTAINMENT",
    );

    await expectWorktreeError(
      removeIsolatedWorktree({
        repoRoot,
        worktreePath: join(".spore", "worktrees", "..", "..", ".."),
        force: true,
      }),
      "PATH_OUTSIDE_CONTAINMENT",
    );

    const nonWorktreeDir = join(created.worktreesDir, "plain-subdir");
    mkdirSync(nonWorktreeDir, { recursive: true });
    writeFileSync(join(nonWorktreeDir, "note.txt"), "keep", "utf8");
    await expectWorktreeError(
      removeIsolatedWorktree({
        repoRoot,
        worktreePath: nonWorktreeDir,
        force: true,
      }),
      "GIT_COMMAND_FAILED",
    );
    expect(existsSync(join(nonWorktreeDir, "note.txt"))).toBe(true);

    const evilOutsideLink = join(created.worktreesDir, "evil-outside-link");
    symlinkSync(outsideDir, evilOutsideLink);
    await expectWorktreeError(
      removeIsolatedWorktree({
        repoRoot,
        worktreePath: evilOutsideLink,
        force: true,
      }),
      "SYMLINK_ESCAPE",
    );
    expect(existsSync(outsideDir)).toBe(true);

    const evilPrimaryLink = join(created.worktreesDir, "evil-primary-link");
    symlinkSync(canonicalRepoRoot, evilPrimaryLink);
    await expectWorktreeError(
      removeIsolatedWorktree({
        repoRoot,
        worktreePath: evilPrimaryLink,
        force: true,
      }),
      "PRIMARY_REPO_PROTECTION",
    );
    expect(existsSync(join(canonicalRepoRoot, "README.md"))).toBe(true);

    await removeIsolatedWorktree({
      repoRoot,
      worktreePath: created.worktreePath,
    });
    expect(existsSync(created.worktreePath)).toBe(false);
    expect(existsSync(join(canonicalRepoRoot, "README.md"))).toBe(true);
  });
});
