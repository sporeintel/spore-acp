import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { McpServer } from "@agentclientprotocol/sdk";

export const MCP_SERVERS_FILE_ENV_VAR = "SPORE_ACP_MCP_SERVERS_FILE";
export const MCP_EXPOSURE_ENV_VAR = "SPORE_ACP_MCP_EXPOSURE";
export const MCP_SERVERS_FILE_PREFIX = ".spore-acp-mcp-";
export const DEFAULT_STALE_MCP_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const MCP_SERVERS_FILE_PID_RE = /^\.spore-acp-mcp-(\d+)-.+\.json$/;

export type PiMcpExposure = "direct" | "deferred" | "codemode";

export interface PiMcpStdioServerConfig {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  exposure?: PiMcpExposure;
}

export interface PiMcpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
  exposure?: PiMcpExposure;
}

export type PiMcpServerConfig = PiMcpStdioServerConfig | PiMcpHttpServerConfig;

export interface PiMcpServerEntry {
  name: string;
  config: PiMcpServerConfig;
}

export interface McpServersFilePayload {
  version: 1;
  servers: PiMcpServerEntry[];
}

const VALID_EXPOSURES = new Set<PiMcpExposure>(["direct", "deferred", "codemode"]);
const activeMcpServersFiles = new Set<string>();
let mcpExitCleanupRegistered = false;

function ensureMcpExitCleanup(): void {
  if (mcpExitCleanupRegistered) return;
  mcpExitCleanupRegistered = true;
  process.on("exit", cleanupAllMcpServersFiles);
}

export function resolveDefaultMcpExposure(env: NodeJS.ProcessEnv = process.env): PiMcpExposure {
  const configured = env[MCP_EXPOSURE_ENV_VAR]?.trim().toLowerCase();
  if (configured && VALID_EXPOSURES.has(configured as PiMcpExposure)) {
    return configured as PiMcpExposure;
  }
  return "deferred";
}

/**
 * Escape literal values so Pi's `resolveConfigValue` never interprets `$VAR`
 * as environment interpolation or a leading `!` as a shell command.
 */
export function escapePiConfigLiteral(value: string): string {
  return value.replace(/\$/g, () => "$$").replace(/^!/, () => "$!");
}

/**
 * Sanitize an ACP human-readable server name to match Pi's `[A-Za-z0-9_-]+` rule.
 */
export function sanitizeMcpServerName(rawName: string): string {
  const sanitized = rawName
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return sanitized || "mcp_server";
}

function mcpNamespaceKey(name: string): string {
  return name.replace(/-/g, "_");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function convertKeyValueList(
  entries: unknown,
  label: string,
  serverName: string,
  warn?: (message: string) => void,
): Record<string, string> | undefined {
  if (entries === undefined || entries === null) {
    return undefined;
  }
  if (!Array.isArray(entries)) {
    warn?.(`MCP server "${serverName}": ignoring non-array ${label}.`);
    return undefined;
  }

  const record: Record<string, string> = {};
  for (const item of entries) {
    if (!isRecord(item)) {
      warn?.(`MCP server "${serverName}": ignoring invalid entry in ${label}.`);
      continue;
    }
    const key = typeof item.name === "string" ? item.name.trim() : "";
    const value = item.value;
    if (!key || typeof value !== "string") {
      warn?.(`MCP server "${serverName}": ignoring malformed entry in ${label}.`);
      continue;
    }
    record[key] = escapePiConfigLiteral(value);
  }

  return Object.keys(record).length > 0 ? record : undefined;
}

export function translateAcpMcpServers(
  mcpServers: readonly McpServer[] | undefined,
  options: {
    defaultExposure?: PiMcpExposure;
    warn?: (message: string) => void;
  } = {},
): PiMcpServerEntry[] {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) {
    return [];
  }

  const exposure = options.defaultExposure ?? "deferred";
  const warn = options.warn;
  const result: PiMcpServerEntry[] = [];
  const indexByRawName = new Map<string, number>();
  const usedNamespaces = new Set<string>();

  for (const raw of mcpServers as readonly unknown[]) {
    if (!isRecord(raw)) {
      warn?.("Skipping non-object MCP server entry.");
      continue;
    }

    const rawName = typeof raw.name === "string" ? raw.name.trim() : "";
    if (!rawName) {
      warn?.("Skipping MCP server entry with missing name.");
      continue;
    }

    const type = raw.type;
    let config: PiMcpServerConfig | null = null;

    if (type === "sse") {
      warn?.(
        `Skipping MCP server "${rawName}": legacy SSE transport is not supported by Pi (use Streamable HTTP).`,
      );
      continue;
    }

    if (type === "http") {
      const url = typeof raw.url === "string" ? raw.url.trim() : "";
      if (!url || !URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
        warn?.(`Skipping MCP server "${rawName}": invalid HTTP URL.`);
        continue;
      }
      const headers = convertKeyValueList(raw.headers, "headers", rawName, warn);
      config = {
        type: "http",
        url,
        ...(headers ? { headers } : {}),
        exposure,
      };
    } else if (type === undefined || type === "stdio") {
      const command = typeof raw.command === "string" ? raw.command.trim() : "";
      if (!command) {
        warn?.(`Skipping MCP server "${rawName}": missing stdio command.`);
        continue;
      }
      let args: string[] | undefined;
      if (raw.args !== undefined && raw.args !== null) {
        if (!Array.isArray(raw.args) || !raw.args.every((arg) => typeof arg === "string")) {
          warn?.(`Skipping MCP server "${rawName}": stdio args must be an array of strings.`);
          continue;
        }
        if (raw.args.length > 0) {
          args = [...raw.args];
        }
      }
      const env = convertKeyValueList(raw.env, "env", rawName, warn);
      config = {
        type: "stdio",
        command,
        ...(args ? { args } : {}),
        ...(env ? { env } : {}),
        exposure,
      };
    } else {
      warn?.(`Skipping MCP server "${rawName}": unsupported transport type "${String(type)}".`);
      continue;
    }

    const existingIdx = indexByRawName.get(rawName);
    if (existingIdx !== undefined) {
      result[existingIdx] = { name: result[existingIdx].name, config };
      continue;
    }

    const baseName = sanitizeMcpServerName(rawName);
    let candidate = baseName;
    let suffix = 2;
    while (usedNamespaces.has(mcpNamespaceKey(candidate))) {
      candidate = `${baseName}_${suffix++}`;
    }

    usedNamespaces.add(mcpNamespaceKey(candidate));
    indexByRawName.set(rawName, result.length);
    result.push({ name: candidate, config });
  }

  return result;
}

export function fingerprintMcpServers(servers: readonly PiMcpServerEntry[]): string {
  return createHash("sha256").update(JSON.stringify(servers)).digest("hex");
}

export function writeMcpServersFile(
  servers: readonly PiMcpServerEntry[],
  options: { dir?: string } = {},
): string {
  const targetDir = options.dir ? resolve(options.dir) : tmpdir();
  if (options.dir) {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(targetDir, 0o700);
    } catch {
      // Ignore chmod errors on filesystems without POSIX modes.
    }
  }

  const filePath = join(targetDir, `.spore-acp-mcp-${process.pid}-${randomUUID()}.json`);
  const payload: McpServersFilePayload = {
    version: 1,
    servers: [...servers],
  };

  writeFileSync(filePath, `${JSON.stringify(payload)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  activeMcpServersFiles.add(filePath);
  ensureMcpExitCleanup();
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore chmod errors on filesystems without POSIX modes.
  }

  return filePath;
}

export function readMcpServersFile(filePath: string): PiMcpServerEntry[] {
  const raw = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.servers)) {
    return [];
  }

  const entries: PiMcpServerEntry[] = [];
  for (const item of parsed.servers) {
    if (!isRecord(item) || typeof item.name !== "string" || !isRecord(item.config)) {
      continue;
    }
    entries.push({
      name: item.name,
      config: item.config as unknown as PiMcpServerConfig,
    });
  }
  return entries;
}

export function cleanupMcpServersFile(filePath: string | null | undefined): void {
  if (!filePath) return;
  activeMcpServersFiles.delete(filePath);
  try {
    unlinkSync(filePath);
  } catch {
    // Best-effort cleanup.
  }
}

export function cleanupAllMcpServersFiles(): void {
  for (const filePath of [...activeMcpServersFiles]) {
    cleanupMcpServersFile(filePath);
  }
}

export interface SweepStaleMcpFilesOptions {
  dirs?: readonly string[];
  recursiveDirs?: readonly string[];
  maxAgeMs?: number;
  nowMs?: number;
  isPidAlive?: (pid: number) => boolean;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function isMcpTempFilename(name: string): boolean {
  return name.startsWith(MCP_SERVERS_FILE_PREFIX) && name.endsWith(".json");
}

function sweepSingleDirectory(
  dirPath: string,
  options: {
    maxAgeMs: number;
    nowMs: number;
    isPidAlive: (pid: number) => boolean;
    scanSubdirs: boolean;
  },
): number {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    const fullPath = resolve(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (options.scanSubdirs) {
        removed += sweepSingleDirectory(fullPath, { ...options, scanSubdirs: false });
      }
      continue;
    }

    if (!isMcpTempFilename(entry.name)) {
      continue;
    }
    if (activeMcpServersFiles.has(fullPath)) {
      continue;
    }

    let stat;
    try {
      stat = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      continue;
    }

    const match = MCP_SERVERS_FILE_PID_RE.exec(entry.name);
    const ownerPid = match ? Number.parseInt(match[1], 10) : null;
    const isExpired = options.maxAgeMs > 0 && options.nowMs - stat.mtimeMs >= options.maxAgeMs;
    const isOrphanedOwner = ownerPid !== null && !options.isPidAlive(ownerPid);

    if (isOrphanedOwner || isExpired) {
      try {
        unlinkSync(fullPath);
        removed += 1;
      } catch {
        // Best-effort sweep.
      }
    }
  }

  return removed;
}

export function sweepStaleMcpServersFiles(options: SweepStaleMcpFilesOptions = {}): number {
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_STALE_MCP_FILE_MAX_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const flatDirs = options.dirs ?? [tmpdir()];
  const recursiveDirs = options.recursiveDirs ?? [];

  const seenFlat = new Set<string>();
  const seenRecursive = new Set<string>();
  let removed = 0;

  for (const dir of recursiveDirs) {
    if (!dir) continue;
    const resolved = resolve(dir);
    if (seenRecursive.has(resolved)) continue;
    seenRecursive.add(resolved);
    seenFlat.add(resolved);
    removed += sweepSingleDirectory(resolved, {
      maxAgeMs,
      nowMs,
      isPidAlive,
      scanSubdirs: true,
    });
  }

  for (const dir of flatDirs) {
    if (!dir) continue;
    const resolved = resolve(dir);
    if (seenFlat.has(resolved)) continue;
    seenFlat.add(resolved);
    removed += sweepSingleDirectory(resolved, {
      maxAgeMs,
      nowMs,
      isPidAlive,
      scanSubdirs: false,
    });
  }

  return removed;
}
