import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import {
  agent,
  type AgentApp,
  type AuthMethod,
  type McpServer,
  PROTOCOL_VERSION,
  RequestError,
  type SessionConfigOption,
  type SessionConfigSelectOption,
} from "@agentclientprotocol/sdk";
import pkg from "../package.json" with { type: "json" };
import {
  type AuthCheckResult,
  type AuthFailureReason,
  checkAuthAsync,
  DAEMON_TOKEN_PREFIX,
  DEFAULT_DIRECT_URL,
  isValidLocalKey,
  loadSporeConfig,
  MISSING_SCOPED_INFERENCE_KEY_ERROR,
  readLocalDaemonToken,
  readScopedLocalInferenceKey,
} from "./auth.js";
import {
  fingerprintMcpServers,
  type PiMcpServerEntry,
  resolveDefaultMcpExposure,
  sweepStaleMcpServersFiles,
  translateAcpMcpServers,
} from "./mcp-config.js";
import {
  type PiModelInfo,
  PiRpcSession,
  type PiSession,
  type PiSessionMessage,
  readPiSessionMessagesFromFile,
} from "./pi-bridge.js";
import { isValidSessionId, sanitizeAccountScope, SessionStore } from "./session-store.js";
import {
  promptBlocksToPiInput,
  translatePiEventToAcpUpdates,
  translatePiMessagesToAcpReplayUpdates,
} from "./translate.js";

export const AGENT_NAME = "spore-acp";
export const AGENT_TITLE = "Spore";
export const AGENT_VERSION: string = pkg.version;
export const TERMINAL_AUTH_METHOD_ID = "spore-terminal-login";

const CONTEXT_TIER_RE = /^\d+(?:k|m)$/i;

const THINKING_LEVEL_LABELS: Record<string, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
};

interface ActiveTurn {
  cancelled: boolean;
  settle: (stopReason: "end_turn" | "cancelled") => void;
}

interface ManagedSession {
  id: string;
  accountId: string;
  cwd: string;
  sessionFile: string;
  mcpServers: PiMcpServerEntry[];
  mcpServersFingerprint: string;
  envFingerprint: string;
  pi: PiSession;
  models: PiModelInfo[];
  currentModelId: string;
  thinkingLevels: string[];
  currentThinkingLevel: string;
  title?: string;
  activeTurn: ActiveTurn | null;
  exited: boolean;
  unsubscribeExit: () => void;
}

function fingerprintSessionEnv(sessionEnv: NodeJS.ProcessEnv): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        serverUrl: sessionEnv.SPORE_SERVER_URL ?? "",
        apiKey: sessionEnv.SPORE_API_KEY ?? "",
        directGateway: sessionEnv.SPORE_DIRECT_GATEWAY ?? "",
        daemonUrl: sessionEnv.SPORE_DAEMON_URL ?? "",
      }),
    )
    .digest("hex");
}

export interface CreatePiSessionContext {
  sessionId: string;
  sessionFile: string;
  mcpServers: PiMcpServerEntry[];
}

export interface SporeAgentOptions {
  env?: NodeJS.ProcessEnv;
  scriptPath?: string;
  sessionDir?: string;
  sessionStore?: SessionStore;
  fetchImpl?: typeof fetch;
  checkAuthFn?: (env?: NodeJS.ProcessEnv) => AuthCheckResult | Promise<AuthCheckResult>;
  createPiSession?: (
    cwd: string,
    env: NodeJS.ProcessEnv,
    context: CreatePiSessionContext,
  ) => PiSession;
}

export function formatModelLabel(m: PiModelInfo): string {
  const base = m.name?.trim() || m.id;
  const parts = m.id.split(":");
  if (parts.length < 2) return base;
  const tier = parts.slice(1).find((part) => CONTEXT_TIER_RE.test(part));
  if (!tier || base.toLowerCase().includes(tier.toLowerCase())) return base;
  for (const variant of ["personal", "community", "local"] as const) {
    const suffix = ` (${variant})`;
    const idx = base.indexOf(suffix);
    if (idx !== -1) {
      return `${base.slice(0, idx)} (${tier} · ${variant})`;
    }
  }
  return `${base} (${tier})`;
}

function deriveSessionTitle(message: string): string | undefined {
  const normalized = message.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function buildConfigOptions(session: ManagedSession): SessionConfigOption[] {
  const options: SessionConfigOption[] = [];

  if (session.models.length > 0) {
    const modelChoices: SessionConfigSelectOption[] = session.models.map((m) => ({
      value: m.id,
      name: formatModelLabel(m),
    }));
    const currentValue =
      session.currentModelId && modelChoices.some((c) => c.value === session.currentModelId)
        ? session.currentModelId
        : modelChoices[0].value;

    options.push({
      id: "model",
      name: "Model",
      description: "Spore model for this session",
      category: "model",
      type: "select",
      currentValue,
      options: modelChoices,
    });
  }

  if (session.thinkingLevels.length > 0) {
    const thinkingChoices: SessionConfigSelectOption[] = session.thinkingLevels.map((level) => ({
      value: level,
      name: THINKING_LEVEL_LABELS[level] ?? level,
    }));
    const currentValue =
      session.currentThinkingLevel &&
      thinkingChoices.some((c) => c.value === session.currentThinkingLevel)
        ? session.currentThinkingLevel
        : thinkingChoices[0].value;

    options.push({
      id: "thought_level",
      name: "Thinking",
      description: "Reasoning effort level",
      category: "thought_level",
      type: "select",
      currentValue,
      options: thinkingChoices,
    });
  }

  return options;
}

function buildSessionStatePayload(session: ManagedSession) {
  return {
    configOptions: buildConfigOptions(session),
    ...(session.models.length > 0
      ? {
          models: {
            currentModelId: session.currentModelId,
            availableModels: session.models.map((m) => ({
              modelId: m.id,
              name: formatModelLabel(m),
            })),
          },
        }
      : {}),
  };
}

export function buildTerminalAuthMethod(scriptPath: string): AuthMethod {
  return {
    id: TERMINAL_AUTH_METHOD_ID,
    name: "Sign in to Spore",
    description: "Connect Spore Desktop Local Daemon or Encrypted Local Proxy",
    type: "terminal",
    args: ["--login"],
    env: {},
    _meta: {
      "terminal-auth": {
        command: process.execPath,
        args: [scriptPath, "--login"],
        label: "Sign in to Spore",
      },
    },
  };
}

export function createSporeAgent(options: SporeAgentOptions = {}): AgentApp {
  const env = options.env ?? process.env;
  const scriptPath = options.scriptPath ?? process.argv[1] ?? "spore-acp";
  const authCheck =
    options.checkAuthFn ?? ((targetEnv?: NodeJS.ProcessEnv) => checkAuthAsync(targetEnv, { fetchImpl: options.fetchImpl }));
  const sessionStore = options.sessionStore ?? new SessionStore({ dir: options.sessionDir, env });
  const createPiSession =
    options.createPiSession ??
    ((cwd, sessionEnv, context) =>
      new PiRpcSession({
        cwd,
        env: sessionEnv,
        sessionFile: context.sessionFile,
        mcpServers: context.mcpServers,
      }));

  const sessions = new Map<string, ManagedSession>();
  const pendingLoads = new Map<string, Promise<ManagedSession>>();
  const inFlightPis = new Set<PiSession>();
  const inFlightStarts = new Set<Promise<unknown>>();
  let cleanupEpoch = 0;
  let activeAccountId: string | null = null;

  sweepStaleMcpServersFiles({
    dirs: [tmpdir()],
    recursiveDirs: [sessionStore.getBaseDir()],
  });

  const isTransientAuthUnavailable = (reason?: AuthFailureReason): boolean =>
    reason === "elp_unavailable" || reason === "direct_unavailable";

  const cleanupAllSessions = async () => {
    cleanupEpoch += 1;
    const active = [...sessions.values()];
    const startingPis = [...inFlightPis];
    const startingPromises = [...inFlightStarts];
    sessions.clear();
    pendingLoads.clear();
    inFlightPis.clear();
    for (const s of active) {
      const turn = s.activeTurn;
      if (turn) {
        turn.cancelled = true;
        turn.settle("cancelled");
      }
      s.unsubscribeExit();
    }
    await Promise.allSettled([
      ...active.map((s) => s.pi.stop()),
      ...startingPis.map((pi) => pi.stop()),
      ...startingPromises,
    ]);
  };

  const resolveAuthAccountId = (auth: AuthCheckResult): string => {
    if (auth.accountId?.trim()) {
      return sanitizeAccountScope(auth.accountId.trim());
    }
    return sanitizeAccountScope(auth.source ? `default_${auth.source}` : "default");
  };

  const reconcileAuthState = async (auth: AuthCheckResult): Promise<string | null> => {
    if (!auth.authenticated) {
      if (isTransientAuthUnavailable(auth.reason)) {
        return null;
      }
      if (sessions.size > 0 || pendingLoads.size > 0 || inFlightPis.size > 0) {
        await cleanupAllSessions();
      }
      const isExplicitLogout = auth.reason === undefined || auth.reason === "unauthenticated";
      const hasLocalDaemonToken = !options.checkAuthFn && Boolean(readLocalDaemonToken(env));
      if (isExplicitLogout && !hasLocalDaemonToken && activeAccountId !== null) {
        sessionStore.pruneAll();
      }
      activeAccountId = null;
      return null;
    }

    const nextAccountId = resolveAuthAccountId(auth);
    if (activeAccountId !== nextAccountId) {
      if (activeAccountId !== null) {
        await cleanupAllSessions();
      }
      sessionStore.pruneOtherAccounts(nextAccountId);
      activeAccountId = nextAccountId;
    }
    return nextAccountId;
  };

  const ensureAuthenticated = async (): Promise<{
    auth: AuthCheckResult;
    accountId: string;
    store: SessionStore;
  }> => {
    const auth = await authCheck(env);
    const accountId = await reconcileAuthState(auth);
    if (!auth.authenticated || !accountId) {
      throw RequestError.authRequired(
        {
          authMethods: [TERMINAL_AUTH_METHOD_ID],
          ...(auth.reason ? { reason: auth.reason } : {}),
        },
        auth.error ??
          "Spore authentication required. Run `spore-acp --login`, open Spore Desktop, or set SPORE_API_KEY.",
      );
    }
    return {
      auth,
      accountId,
      store: sessionStore.forAccount(accountId),
    };
  };

  const resolveSessionEnv = (auth: AuthCheckResult): NodeJS.ProcessEnv => {
    const sanitizedEnv: NodeJS.ProcessEnv = { ...env };
    delete sanitizedEnv.SPORE_DIRECT_TOKEN;
    if (sanitizedEnv.SPORE_API_KEY?.trim().startsWith(DAEMON_TOKEN_PREFIX)) {
      delete sanitizedEnv.SPORE_API_KEY;
    }

    const liveScopedKey = readScopedLocalInferenceKey(env);

    if (auth.source === "desktop-daemon" || auth.isDirectGateway) {
      const envKey = sanitizedEnv.SPORE_API_KEY?.trim();
      const configKey = loadSporeConfig(env).apiKey?.trim();
      const fallbackConfiguredLocalKey =
        auth.source !== "desktop-daemon"
          ? envKey && isValidLocalKey(envKey)
            ? envKey
            : configKey && isValidLocalKey(configKey)
              ? configKey
              : null
          : null;
      const scopedKey = liveScopedKey ?? fallbackConfiguredLocalKey;
      if (!scopedKey) {
        throw RequestError.authRequired(
          {
            authMethods: [TERMINAL_AUTH_METHOD_ID],
            reason: "missing_scoped_inference_key",
          },
          MISSING_SCOPED_INFERENCE_KEY_ERROR,
        );
      }
      const serverUrl = auth.serverUrl ?? DEFAULT_DIRECT_URL;
      return {
        ...sanitizedEnv,
        SPORE_SERVER_URL: serverUrl,
        SPORE_API_KEY: scopedKey,
        SPORE_DIRECT_GATEWAY: "1",
        SPORE_DAEMON_URL: serverUrl,
      };
    }

    if (auth.isElp && liveScopedKey) {
      const envKey = sanitizedEnv.SPORE_API_KEY?.trim();
      const configKey = loadSporeConfig(env).apiKey?.trim();
      const activeConfiguredKey = envKey || configKey;
      if (!activeConfiguredKey || isValidLocalKey(activeConfiguredKey)) {
        sanitizedEnv.SPORE_API_KEY = liveScopedKey;
      }
    }

    if (auth.serverUrl) {
      sanitizedEnv.SPORE_SERVER_URL = auth.serverUrl;
    }
    return sanitizedEnv;
  };

  const translateSessionMcpServers = (
    mcpServers: readonly McpServer[] | undefined,
  ): PiMcpServerEntry[] =>
    translateAcpMcpServers(mcpServers, {
      defaultExposure: resolveDefaultMcpExposure(env),
      warn: (msg) => {
        process.stderr.write(`[spore-acp] ${msg}\n`);
      },
    });

  const startManagedSession = async (params: {
    sessionId: string;
    accountId: string;
    store: SessionStore;
    cwd: string;
    sessionFile: string;
    mcpServers: PiMcpServerEntry[];
    sessionEnv: NodeJS.ProcessEnv;
    preferredModelId?: string;
    preferredThinkingLevel?: string;
    title?: string;
    worktreePath?: string;
    worktreeBranch?: string;
    createdAt?: string;
  }): Promise<ManagedSession> => {
    const startEpoch = cleanupEpoch;
    const pi = createPiSession(params.cwd, params.sessionEnv, {
      sessionId: params.sessionId,
      sessionFile: params.sessionFile,
      mcpServers: params.mcpServers,
    });
    inFlightPis.add(pi);

    const abortIfStale = async (): Promise<void> => {
      if (cleanupEpoch !== startEpoch) {
        await pi.stop().catch(() => {});
        throw RequestError.internalError(
          { reason: "session_startup_aborted" },
          "Session startup was cancelled because the agent is shutting down or switching accounts.",
        );
      }
    };

    const startPromise = (async (): Promise<ManagedSession> => {
      try {
        await pi.start();
        await abortIfStale();

        let allModels: PiModelInfo[] = [];
        let state: { model?: PiModelInfo; thinkingLevel?: string } = {};
        let thinkingLevels: string[] = [];

        try {
          [allModels, state, thinkingLevels] = await Promise.all([
            pi.getAvailableModels().catch(() => []),
            pi.getState().catch(() => ({})),
            pi.getAvailableThinkingLevels().catch(() => []),
          ]);
        } catch (err) {
          await pi.stop().catch(() => {});
          throw RequestError.internalError(
            err instanceof Error ? err.message : String(err),
            "Failed to initialize Spore session.",
          );
        }

        await abortIfStale();

        const models = allModels.filter((m) => m.provider === "spore");
        if (models.length === 0) {
          await pi.stop().catch(() => {});
          throw RequestError.internalError(
            { reason: "no_spore_models" },
            "No Spore models are currently available. Start a local model in Spore Desktop or check your Spore connection and try again.",
          );
        }

        const activeSporeModelId =
          state.model?.provider === "spore" && state.model.id ? state.model.id : "";
        const candidateModelIds: string[] = [];
        for (const id of [params.preferredModelId, activeSporeModelId, models[0]?.id]) {
          if (id && !candidateModelIds.includes(id)) {
            candidateModelIds.push(id);
          }
        }

        let currentModelId = "";
        let modelSelectionError: string | undefined;

        for (const candidateId of candidateModelIds) {
          if (state.model?.provider === "spore" && state.model.id === candidateId) {
            currentModelId = candidateId;
            break;
          }
          try {
            const switched = await pi.setModel("spore", candidateId);
            if (switched?.id && (!switched.provider || switched.provider === "spore")) {
              currentModelId = switched.id;
              thinkingLevels = await pi.getAvailableThinkingLevels().catch(() => thinkingLevels);
              break;
            }
            modelSelectionError = `Pi returned non-Spore model "${switched?.provider ?? "unknown"}/${switched?.id ?? ""}" when activating "${candidateId}".`;
          } catch (err) {
            modelSelectionError = err instanceof Error ? err.message : String(err);
          }
        }

        await abortIfStale();

        if (!currentModelId) {
          await pi.stop().catch(() => {});
          throw RequestError.internalError(
            { reason: "spore_model_activation_failed", detail: modelSelectionError },
            "Failed to activate a Spore model for this session. Start a local model in Spore Desktop or check your Spore connection and try again.",
          );
        }

        let currentThinkingLevel = state.thinkingLevel ?? thinkingLevels[0] ?? "";
        if (
          params.preferredThinkingLevel &&
          currentThinkingLevel !== params.preferredThinkingLevel &&
          (thinkingLevels.length === 0 || thinkingLevels.includes(params.preferredThinkingLevel))
        ) {
          try {
            await pi.setThinkingLevel(params.preferredThinkingLevel);
            currentThinkingLevel = params.preferredThinkingLevel;
          } catch {
            // Keep Pi's active thinking level if restoring the saved level fails.
          }
        }

        await abortIfStale();

        const managed: ManagedSession = {
          id: params.sessionId,
          accountId: params.accountId,
          cwd: params.cwd,
          sessionFile: params.sessionFile,
          mcpServers: [...params.mcpServers],
          mcpServersFingerprint: fingerprintMcpServers(params.mcpServers),
          envFingerprint: fingerprintSessionEnv(params.sessionEnv),
          pi,
          models,
          currentModelId,
          thinkingLevels,
          currentThinkingLevel,
          ...(params.title ? { title: params.title } : {}),
          activeTurn: null,
          exited: false,
          unsubscribeExit: () => {},
        };

        managed.unsubscribeExit = pi.onEvent((event) => {
          if (event.type === "process_exit") {
            managed.exited = true;
          }
        });

        const now = new Date().toISOString();
        params.store.save({
          sessionId: params.sessionId,
          sessionFile: params.sessionFile,
          cwd: params.cwd,
          modelId: currentModelId,
          accountId: params.accountId,
          ...(currentThinkingLevel ? { thinkingLevel: currentThinkingLevel } : {}),
          ...(params.title ? { title: params.title } : {}),
          ...(params.worktreePath ? { worktreePath: params.worktreePath } : {}),
          ...(params.worktreeBranch ? { worktreeBranch: params.worktreeBranch } : {}),
          createdAt: params.createdAt ?? now,
          updatedAt: now,
        });

        sessions.set(params.sessionId, managed);
        return managed;
      } finally {
        inFlightPis.delete(pi);
      }
    })();

    inFlightStarts.add(startPromise);
    try {
      return await startPromise;
    } finally {
      inFlightStarts.delete(startPromise);
    }
  };

  const ensureLiveSession = async (
    session: ManagedSession,
    auth: AuthCheckResult,
    accountId: string,
    store: SessionStore,
  ): Promise<ManagedSession> => {
    const freshSessionEnv = resolveSessionEnv(auth);
    const freshEnvFingerprint = fingerprintSessionEnv(freshSessionEnv);
    const isDead = session.exited || session.pi.isRunning?.() === false;
    const envChanged = session.envFingerprint !== freshEnvFingerprint;

    if (!isDead && !envChanged) {
      return session;
    }

    const inFlight = pendingLoads.get(session.id);
    if (inFlight) {
      return inFlight;
    }

    const respawnEpoch = cleanupEpoch;
    const wasExited = session.exited;
    session.exited = true;
    session.unsubscribeExit();
    if (!wasExited) {
      await session.pi.stop().catch(() => {});
    }

    if (cleanupEpoch !== respawnEpoch) {
      throw RequestError.internalError(
        { reason: "session_startup_aborted" },
        "Session respawn was cancelled because the agent is shutting down or switching accounts.",
      );
    }

    const persisted = store.load(session.id);
    const respawnPromise = startManagedSession({
      sessionId: session.id,
      accountId,
      store,
      cwd: persisted?.cwd ?? session.cwd,
      sessionFile: persisted?.sessionFile ?? session.sessionFile,
      mcpServers: session.mcpServers,
      sessionEnv: freshSessionEnv,
      preferredModelId: persisted?.modelId ?? session.currentModelId,
      preferredThinkingLevel: persisted?.thinkingLevel ?? session.currentThinkingLevel,
      title: persisted?.title ?? session.title,
      worktreePath: persisted?.worktreePath,
      worktreeBranch: persisted?.worktreeBranch,
      createdAt: persisted?.createdAt,
    })
      .catch((err) => {
        if (err instanceof RequestError) {
          throw err;
        }
        const detail = err instanceof Error ? err.message : String(err);
        throw RequestError.internalError(
          { reason: "session_respawn_failed", detail },
          `Failed to respawn Spore session after process exit: ${detail}. Retry the prompt or start a new session.`,
        );
      })
      .finally(() => {
        if (pendingLoads.get(session.id) === respawnPromise) {
          pendingLoads.delete(session.id);
        }
      });

    pendingLoads.set(session.id, respawnPromise);
    return respawnPromise;
  };

  const loadOrResumeSession = async (
    sessionId: string,
    requestedCwd: string,
    rawMcpServers: readonly McpServer[] | undefined,
  ): Promise<ManagedSession> => {
    const { auth, accountId, store } = await ensureAuthenticated();

    if (!isValidSessionId(sessionId)) {
      throw RequestError.invalidParams({ sessionId }, "Invalid sessionId.");
    }

    const loadEpoch = cleanupEpoch;
    const translatedMcpServers =
      rawMcpServers !== undefined ? translateSessionMcpServers(rawMcpServers) : undefined;
    const sessionEnv = resolveSessionEnv(auth);
    const envFingerprint = fingerprintSessionEnv(sessionEnv);

    const existing = sessions.get(sessionId);
    const existingAlive = Boolean(existing && !existing.exited && existing.pi.isRunning?.() !== false);
    if (existing && existingAlive && existing.accountId === accountId) {
      const mcpServersUnchanged =
        translatedMcpServers === undefined ||
        fingerprintMcpServers(translatedMcpServers) === existing.mcpServersFingerprint;
      if (mcpServersUnchanged && existing.envFingerprint === envFingerprint) {
        store.update(sessionId, { updatedAt: new Date().toISOString() });
        return existing;
      }

      const turn = existing.activeTurn;
      if (turn) {
        turn.cancelled = true;
        await existing.pi.abort().catch(() => {});
        turn.settle("cancelled");
      }
      sessions.delete(sessionId);
      existing.unsubscribeExit();
      await existing.pi.stop().catch(() => {});
    }
    if (existing && (!existingAlive || existing.accountId !== accountId)) {
      const turn = existing.activeTurn;
      if (turn) {
        turn.cancelled = true;
        turn.settle("cancelled");
      }
      existing.unsubscribeExit();
      sessions.delete(sessionId);
      if (!existing.exited) {
        await existing.pi.stop().catch(() => {});
      }
    }

    if (cleanupEpoch !== loadEpoch) {
      throw RequestError.internalError(
        { reason: "session_startup_aborted" },
        "Session startup was cancelled because the agent is shutting down or switching accounts.",
      );
    }

    const inFlight = pendingLoads.get(sessionId);
    if (inFlight) {
      return inFlight;
    }

    const persisted = store.load(sessionId);
    if (!persisted) {
      throw RequestError.sessionNotFound(sessionId);
    }

    const loadPromise = startManagedSession({
      sessionId: persisted.sessionId,
      accountId,
      store,
      cwd: requestedCwd || persisted.cwd,
      sessionFile: persisted.sessionFile,
      mcpServers: translatedMcpServers ?? existing?.mcpServers ?? [],
      sessionEnv,
      preferredModelId: persisted.modelId,
      preferredThinkingLevel: persisted.thinkingLevel,
      title: persisted.title,
      worktreePath: persisted.worktreePath,
      worktreeBranch: persisted.worktreeBranch,
      createdAt: persisted.createdAt,
    }).finally(() => {
      if (pendingLoads.get(sessionId) === loadPromise) {
        pendingLoads.delete(sessionId);
      }
    });

    pendingLoads.set(sessionId, loadPromise);
    return loadPromise;
  };

  const app = agent();

  app.onConnect((connection) => {
    connection.closed.finally(() => {
      void cleanupAllSessions();
    });
  });

  app.onRequest("initialize", async () => {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: {
        name: AGENT_NAME,
        title: AGENT_TITLE,
        version: AGENT_VERSION,
      },
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: {
          http: true,
          sse: false,
        },
        promptCapabilities: {
          image: true,
          embeddedContext: true,
        },
        sessionCapabilities: {
          resume: {},
          list: {},
        },
      },
      authMethods: [buildTerminalAuthMethod(scriptPath)],
    };
  });

  app.onRequest("auth/status", async () => {
    const auth = await authCheck(env);
    await reconcileAuthState(auth);
    return {
      state: auth.authenticated ? "authenticated" : "unauthenticated",
    };
  });

  app.onRequest("session/list", async ({ params }) => {
    const { store } = await ensureAuthenticated();
    const cwdFilter =
      typeof params?.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : undefined;
    const records = store.list(cwdFilter ? { cwd: cwdFilter } : undefined);
    return {
      sessions: records.map((record) => ({
        sessionId: record.sessionId,
        cwd: record.cwd,
        updatedAt: record.updatedAt,
        ...(record.title ? { title: record.title } : {}),
      })),
    };
  });

  app.onRequest("session/new", async ({ params }) => {
    const { auth, accountId, store } = await ensureAuthenticated();

    const sessionId = randomUUID();
    const sessionFile = store.ensureSessionFile(sessionId);
    const mcpServers = translateSessionMcpServers(params.mcpServers);
    const managed = await startManagedSession({
      sessionId,
      accountId,
      store,
      cwd: params.cwd,
      sessionFile,
      mcpServers,
      sessionEnv: resolveSessionEnv(auth),
    });

    return {
      sessionId,
      ...buildSessionStatePayload(managed),
    };
  });

  app.onRequest("session/load", async ({ params, client }) => {
    const managed = await loadOrResumeSession(params.sessionId, params.cwd, params.mcpServers);

    let messages: PiSessionMessage[] = [];
    try {
      messages = await managed.pi.getMessages();
    } catch {
      messages = readPiSessionMessagesFromFile(managed.sessionFile);
    }
    if (messages.length === 0) {
      messages = readPiSessionMessagesFromFile(managed.sessionFile);
    }

    const replayUpdates = translatePiMessagesToAcpReplayUpdates(messages);
    for (const update of replayUpdates) {
      await client.notify("session/update", {
        sessionId: managed.id,
        update,
      });
    }

    return buildSessionStatePayload(managed);
  });

  app.onRequest("session/resume", async ({ params }) => {
    const managed = await loadOrResumeSession(params.sessionId, params.cwd, params.mcpServers);
    return buildSessionStatePayload(managed);
  });

  app.onRequest("session/set_config_option", async ({ params }) => {
    const { auth, accountId, store } = await ensureAuthenticated();
    let session = sessions.get(params.sessionId);
    if (!session || session.accountId !== accountId) {
      throw RequestError.sessionNotFound(params.sessionId);
    }
    session = await ensureLiveSession(session, auth, accountId, store);

    const value = typeof params.value === "string" ? params.value : String(params.value);

    if (params.configId === "model") {
      const updated = await session.pi.setModel("spore", value);
      session.currentModelId = updated.id || value;
      session.thinkingLevels = await session.pi
        .getAvailableThinkingLevels()
        .catch(() => session.thinkingLevels);
      const state = await session.pi.getState().catch(() => ({}) as { thinkingLevel?: string });
      if (state.thinkingLevel) {
        session.currentThinkingLevel = state.thinkingLevel;
      }
      store.update(session.id, {
        modelId: session.currentModelId,
        ...(session.currentThinkingLevel ? { thinkingLevel: session.currentThinkingLevel } : {}),
      });
      return {
        configOptions: buildConfigOptions(session),
      };
    }

    if (params.configId === "thought_level") {
      await session.pi.setThinkingLevel(value);
      session.currentThinkingLevel = value;
      store.update(session.id, {
        thinkingLevel: session.currentThinkingLevel,
      });
      return {
        configOptions: buildConfigOptions(session),
      };
    }

    throw RequestError.invalidParams(`Unknown config option: ${params.configId}`);
  });

  app.onRequest("session/prompt", async ({ params, client }) => {
    const { auth, accountId, store } = await ensureAuthenticated();
    let session = sessions.get(params.sessionId);
    if (!session || session.accountId !== accountId) {
      throw RequestError.sessionNotFound(params.sessionId);
    }

    if (session.activeTurn !== null) {
      throw RequestError.invalidParams(
        { sessionId: session.id },
        "A prompt is already active on this session",
      );
    }

    const { message, images } = promptBlocksToPiInput(params.prompt);
    if (!message && images.length === 0) {
      return { stopReason: "end_turn" as const };
    }

    session = await ensureLiveSession(session, auth, accountId, store);

    if (session.activeTurn !== null) {
      throw RequestError.invalidParams(
        { sessionId: session.id },
        "A prompt is already active on this session",
      );
    }

    if (!session.title) {
      const derived = deriveSessionTitle(message);
      if (derived) {
        session.title = derived;
        store.update(session.id, { title: derived });
      }
    }

    return new Promise<{ stopReason: "end_turn" | "cancelled" }>((resolve, reject) => {
      let settled = false;
      let notifyChain: Promise<void> = Promise.resolve();

      const finish = (stopReason: "end_turn" | "cancelled") => {
        if (settled) return;
        settled = true;
        unsubscribe();
        session.activeTurn = null;
        store.update(session.id, { updatedAt: new Date().toISOString() });
        void notifyChain.finally(() => resolve({ stopReason }));
      };

      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        session.activeTurn = null;
        reject(
          error instanceof RequestError
            ? error
            : RequestError.internalError(error instanceof Error ? error.message : String(error)),
        );
      };

      const activeTurn: ActiveTurn = {
        cancelled: false,
        settle: finish,
      };
      session.activeTurn = activeTurn;

      const unsubscribe = session.pi.onEvent((event) => {
        if (settled) return;

        const updates = translatePiEventToAcpUpdates(event);
        for (const update of updates) {
          notifyChain = notifyChain
            .then(() =>
              client.notify("session/update", {
                sessionId: session.id,
                update,
              }),
            )
            .catch((err) => {
              process.stderr.write(
                `[spore-acp] failed to send session/update: ${err instanceof Error ? err.message : String(err)}\n`,
              );
            });
        }

        if (event.type === "agent_settled") {
          const aborted = event.aborted === true || activeTurn.cancelled;
          finish(aborted ? "cancelled" : "end_turn");
          return;
        }

        if (event.type === "agent_end" && event.willRetry !== true) {
          // Wait briefly for agent_settled if it follows on the next tick, otherwise finish cleanly.
          queueMicrotask(() => {
            if (!settled) {
              finish(activeTurn.cancelled ? "cancelled" : "end_turn");
            }
          });
          return;
        }

        if (event.type === "process_exit") {
          if (activeTurn.cancelled) {
            finish("cancelled");
          } else {
            fail(new Error("Spore agent process exited unexpectedly during turn."));
          }
        }
      });

      session.pi.prompt(message, images).catch((err) => {
        if (activeTurn.cancelled) {
          finish("cancelled");
        } else {
          fail(err);
        }
      });
    });
  });

  app.onNotification("session/cancel", async ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) return;

    const turn = session.activeTurn;
    if (turn) {
      turn.cancelled = true;
    }

    try {
      await session.pi.abort();
    } catch (err) {
      process.stderr.write(
        `[spore-acp] abort failed for session ${params.sessionId}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      turn?.settle("cancelled");
      session.exited = true;
      if (sessions.get(params.sessionId) === session) {
        sessions.delete(params.sessionId);
      }
      session.unsubscribeExit();
      await session.pi.stop().catch(() => {});
    }
  });

  app.onRequest("session/close", async ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) {
      throw RequestError.sessionNotFound(params.sessionId);
    }
    const turn = session.activeTurn;
    if (turn) {
      turn.cancelled = true;
      await session.pi.abort().catch(() => {});
      turn.settle("cancelled");
    }
    sessions.delete(params.sessionId);
    session.unsubscribeExit();
    await session.pi.stop();
    return {};
  });

  return app;
}
