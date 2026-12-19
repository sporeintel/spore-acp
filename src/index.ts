import { Readable, Writable } from "node:stream";
import { format } from "node:util";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { AGENT_VERSION, createSporeAgent } from "./agent.js";
import { runTerminalLogin } from "./auth.js";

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
      "  spore-acp --login    Authenticate with Spore Desktop, ELP, or Spore Cloud API",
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

  // Strict ACP stdio rule: stdout is exclusively for JSON-RPC frames.
  redirectConsoleToStderr();

  const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
  const stream = ndJsonStream(output, input);

  const app = createSporeAgent({
    scriptPath: process.argv[1],
  });

  const connection = app.connect(stream);
  await connection.closed;
}

main().catch((err) => {
  process.stderr.write(`[spore-acp] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
