import { randomUUID } from "node:crypto";
import {
  agent,
  type AgentApp,
  type AuthMethod,
  PROTOCOL_VERSION,
  RequestError,
  type SessionConfigOption,
  type SessionConfigSelectOption,
} from "@agentclientprotocol/sdk";
import { type AuthCheckResult, checkAuth } from "./auth.js";
import { type PiModelInfo, PiRpcSession, type PiSession } from "./pi-bridge.js";
import { promptBlocksToPiInput, translatePiEventToAcpUpdates } from "./translate.js";

export const AGENT_NAME = "spore-acp";
export const AGENT_TITLE = "Spore";
export const AGENT_VERSION = "0.1.0";
export const TERMINAL_AUTH_METHOD_ID = "spore-terminal-login";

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
  cwd: string;
  pi: PiSession;
  models: PiModelInfo[];
  currentModelId: string;
  thinkingLevels: string[];
  currentThinkingLevel: string;
  activeTurn: ActiveTurn | null;
}

export interface SporeAgentOptions {
  env?: NodeJS.ProcessEnv;
  scriptPath?: string;
  checkAuthFn?: (env?: NodeJS.ProcessEnv) => AuthCheckResult;
  createPiSession?: (cwd: string, env: NodeJS.ProcessEnv) => PiSession;
}

function formatModelLabel(m: PiModelInfo): string {
  const base = m.name || m.id;
  const parts = m.id.split(":");
  if (parts.length < 2) return base;
  const tier = parts[1];
  if (!tier || base.toLowerCase().includes(tier.toLowerCase())) return base;
  const personalIdx = base.indexOf(" (personal)");
  if (personalIdx !== -1) {
    return `${base.slice(0, personalIdx)} (${tier} · personal)`;
  }
  const communityIdx = base.indexOf(" (community)");
  if (communityIdx !== -1) {
    return `${base.slice(0, communityIdx)} (${tier} · community)`;
  }
  return `${base} (${tier})`;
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

export function buildTerminalAuthMethod(scriptPath: string): AuthMethod {
  return {
    id: TERMINAL_AUTH_METHOD_ID,
    name: "Sign in to Spore",
    description: "Connect your Spore Encrypted Local Proxy or Spore Cloud API key",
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
  const authCheck = options.checkAuthFn ?? checkAuth;
  const createPiSession =
    options.createPiSession ?? ((cwd, sessionEnv) => new PiRpcSession({ cwd, env: sessionEnv }));

  const sessions = new Map<string, ManagedSession>();

  const cleanupAllSessions = async () => {
    const active = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(active.map((s) => s.pi.stop()));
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
        promptCapabilities: {
          image: true,
          embeddedContext: true,
        },
      },
      authMethods: [buildTerminalAuthMethod(scriptPath)],
    };
  });

  app.onRequest("auth/status", async () => {
    const auth = authCheck(env);
    return {
      state: auth.authenticated ? "authenticated" : "unauthenticated",
    };
  });

  app.onRequest("session/new", async ({ params }) => {
    const auth = authCheck(env);
    if (!auth.authenticated) {
      throw RequestError.authRequired(
        { authMethods: [TERMINAL_AUTH_METHOD_ID] },
        "Spore authentication required. Run `spore-acp --login` or set SPORE_API_KEY.",
      );
    }

    const pi = createPiSession(params.cwd, env);
    await pi.start();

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

    const sporeModels = allModels.filter((m) => m.provider === "spore");
    const models = sporeModels.length > 0 ? sporeModels : allModels;
    let currentModelId =
      state.model?.provider === "spore" && state.model.id
        ? state.model.id
        : (models[0]?.id ?? "");

    if (currentModelId && state.model?.id !== currentModelId && sporeModels.length > 0) {
      const switched = await pi.setModel("spore", currentModelId).catch(() => null);
      if (switched?.id) {
        currentModelId = switched.id;
      }
      thinkingLevels = await pi.getAvailableThinkingLevels().catch(() => thinkingLevels);
    }

    const currentThinkingLevel = state.thinkingLevel ?? thinkingLevels[0] ?? "";

    const sessionId = randomUUID();
    const managed: ManagedSession = {
      id: sessionId,
      cwd: params.cwd,
      pi,
      models,
      currentModelId,
      thinkingLevels,
      currentThinkingLevel,
      activeTurn: null,
    };
    sessions.set(sessionId, managed);

    return {
      sessionId,
      configOptions: buildConfigOptions(managed),
      ...(models.length > 0
        ? {
            models: {
              currentModelId,
              availableModels: models.map((m) => ({
                modelId: m.id,
                name: formatModelLabel(m),
              })),
            },
          }
        : {}),
    };
  });

  app.onRequest("session/set_config_option", async ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) {
      throw RequestError.sessionNotFound(params.sessionId);
    }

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
      return {
        configOptions: buildConfigOptions(session),
      };
    }

    if (params.configId === "thought_level") {
      await session.pi.setThinkingLevel(value);
      session.currentThinkingLevel = value;
      return {
        configOptions: buildConfigOptions(session),
      };
    }

    throw RequestError.invalidParams(`Unknown config option: ${params.configId}`);
  });

  app.onRequest("session/prompt", async ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) {
      throw RequestError.sessionNotFound(params.sessionId);
    }

    const { message, images } = promptBlocksToPiInput(params.prompt);
    if (!message && images.length === 0) {
      return { stopReason: "end_turn" as const };
    }

    return new Promise<{ stopReason: "end_turn" | "cancelled" }>((resolve, reject) => {
      let settled = false;
      let notifyChain: Promise<void> = Promise.resolve();

      const finish = (stopReason: "end_turn" | "cancelled") => {
        if (settled) return;
        settled = true;
        unsubscribe();
        session.activeTurn = null;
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

    if (session.activeTurn) {
      session.activeTurn.cancelled = true;
    }

    try {
      await session.pi.abort();
    } catch (err) {
      process.stderr.write(
        `[spore-acp] abort failed for session ${params.sessionId}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  });

  app.onRequest("session/close", async ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) {
      throw RequestError.sessionNotFound(params.sessionId);
    }
    sessions.delete(params.sessionId);
    await session.pi.stop();
    return {};
  });

  return app;
}
