import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { AGENT_VERSION, createSporeAgent } from "./agent.js";
import { runTerminalLogin, runTerminalLogout } from "./auth.js";
import { cleanupAllMcpServersFiles } from "./mcp-config.js";
import { stopAllPiRpcSessions } from "./pi-bridge.js";

export {
  assertValidWorktreeBaseRef,
  assertValidWorktreeBranchName,
  createIsolatedWorktree,
  DEFAULT_GIT_TIMEOUT_MS,
  DEFAULT_WORKTREES_REL_DIR,
  deriveWorktreeDirectoryName,
  inspectGitRepository,
  isPathInsideCanonicalRoot,
  isPathStrictlyInsideCanonicalRoot,
  isValidWorktreeBaseRef,
  isValidWorktreeBranchName,
  MAX_BASE_REF_LENGTH,
  MAX_BRANCH_NAME_LENGTH,
  removeIsolatedWorktree,
  resolveContainedWorktreesDir,
  WorktreeIsolationError,
  type CreatedIsolatedWorktree,
  type CreateIsolatedWorktreeOptions,
  type GitRepositoryInspection,
  type InspectGitRepositoryOptions,
  type RemovedIsolatedWorktree,
  type RemoveIsolatedWorktreeOptions,
  type WorktreeIsolationErrorCode,
} from "./worktree-isolation.js";

function redirectConsoleToStderr(): void {
  const writeStderr = (...args: unknown[]) => {
    process.stderr.write(`${format(...args)}\n`);
  };
  console.log = writeStderr;
  console.info = writeStderr;
  console.warn = writeStderr;
  console.debug = writeStderr;
  console.error = writeStderr;
}

function printHelp(): void {
  process.stderr.write(
    [
      `spore-acp ${AGENT_VERSION}`,
      "",
      "ACP (Agent Client Protocol) server for Spore powered by Pi.",
      "",
      "Usage:",
      "  spore-acp            Start the ACP JSON-RPC server over stdio",
      "  spore-acp --login    Authenticate with Spore Desktop or Encrypted Local Proxy",
      "  spore-acp --logout   Sign out, reset daemon account state, and prune sessions",
      "  spore-acp --version  Print version",
      "  spore-acp --help     Show this help",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    process.exit(0);
  }

  if (args.includes("--version") || args.includes("-v")) {
    process.stdout.write(`${AGENT_VERSION}\n`);
    process.exit(0);
  }

  if (args.includes("--login")) {
    const ok = await runTerminalLogin();
    process.exit(ok ? 0 : 1);
  }

  if (args.includes("--logout")) {
    const ok = await runTerminalLogout();
    process.exit(ok ? 0 : 1);
  }

  // Strict ACP stdio rule: stdout is exclusively for JSON-RPC frames.
  redirectConsoleToStderr();

  const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
  const stream = ndJsonStream(output, input);

  const app = createSporeAgent({
    scriptPath: process.argv[1],
  });

  const connection = app.connect(stream);

  let shuttingDown = false;
  const handleShutdownSignal = (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    cleanupAllMcpServersFiles();
    void stopAllPiRpcSessions()
      .catch(() => {})
      .finally(() => {
        cleanupAllMcpServersFiles();
        process.exit(exitCode);
      });
  };

  const onSigTerm = () => handleShutdownSignal(143);
  const onSigInt = () => handleShutdownSignal(130);
  const onSigHup = () => handleShutdownSignal(129);
  process.once("SIGTERM", onSigTerm);
  process.once("SIGINT", onSigInt);
  process.once("SIGHUP", onSigHup);

  try {
    await connection.closed;
  } finally {
    process.off("SIGTERM", onSigTerm);
    process.off("SIGINT", onSigInt);
    process.off("SIGHUP", onSigHup);
    cleanupAllMcpServersFiles();
    await stopAllPiRpcSessions().catch(() => {});
  }
}

function isDirectEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(argv1) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectEntrypoint()) {
  main().catch((err) => {
    cleanupAllMcpServersFiles();
    process.stderr.write(`[spore-acp] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}
