import type { DiagnosticLogger, SafeLogFields } from "@dsh-pi-employee/diagnostics";

import type { HubLink } from "../hub-link.js";
import type {
  DshInboxMessageLike,
  DshReportAgent,
  DshReportDeliveryPorts,
} from "./report-delivery.js";

export interface DshAgentInboxLike {
  readonly nextTurn: readonly DshInboxMessageLike[];
  readonly nextStep: readonly DshInboxMessageLike[];
}

export interface DshAgentLike {
  readonly id: string;
  readonly session: unknown;
  readonly status: string;
  readonly inbox: DshAgentInboxLike;
  followup(message: unknown): void;
  wake(): void;
}

export interface DshAgentsServiceLike {
  list(): readonly DshAgentLike[];
  get(id: string): DshAgentLike | undefined;
}

export interface DshSessionsServiceLike {
  flush(session: unknown): Promise<boolean>;
}

export interface DshSessionQueryLike {
  readSession(sessionId: string): Promise<unknown>;
}

export interface DshToolsServiceLike {
  register(tool: unknown): unknown;
}

export interface DshPluginContextLike {
  readonly tools: DshToolsServiceLike;
  readonly agents: DshAgentsServiceLike;
  readonly sessions: DshSessionsServiceLike;
  readonly sessionQuery: DshSessionQueryLike;
  on?(event: string, listener: (payload: unknown) => unknown): unknown;
  effect?(callback: () => unknown): unknown;
}

export interface DshHostAdapter {
  readonly ports: DshReportDeliveryPorts;
  subscribeAgentCreated(handler: (agent: DshReportAgent) => void | Promise<void>): () => void;
}

const REQUIRED_SERVICES = ["tools", "agents", "sessions", "sessionQuery"] as const;

function serviceAvailable(record: Record<string, unknown>, name: string): boolean {
  try {
    return record[name] !== undefined && record[name] !== null;
  } catch {
    return false;
  }
}

export function assertDshPluginServices(value: unknown): asserts value is DshPluginContextLike {
  if (typeof value !== "object" || value === null) {
    throw new Error("dsh-pi-employee requires public DSH plugin context");
  }
  const record = value as Record<string, unknown>;
  const missing = REQUIRED_SERVICES.filter((name) => !serviceAvailable(record, name));
  if (missing.length > 0) {
    throw new Error(`dsh-pi-employee requires public DSH services: ${missing.join(", ")}`);
  }
  const tools = record.tools as Record<string, unknown> | undefined;
  const agents = record.agents as Record<string, unknown> | undefined;
  const sessions = record.sessions as Record<string, unknown> | undefined;
  const query = record.sessionQuery as Record<string, unknown> | undefined;
  if (
    typeof tools?.register !== "function" ||
    typeof agents?.list !== "function" ||
    typeof agents?.get !== "function" ||
    typeof sessions?.flush !== "function" ||
    typeof query?.readSession !== "function"
  ) {
    throw new Error("dsh-pi-employee requires public DSH service methods");
  }
}

function asAgentLike(agent: DshReportAgent): DshAgentLike {
  return agent as unknown as DshAgentLike;
}

function agentFromPayload(payload: unknown): DshReportAgent | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const record = payload as Record<string, unknown>;
  const agent = record.agent ?? payload;
  if (typeof agent !== "object" || agent === null) return undefined;
  const id = (agent as Record<string, unknown>).id;
  if (typeof id !== "string" || id.length === 0) return undefined;
  return agent as DshReportAgent;
}

export function createDshHostAdapter(
  ctx: DshPluginContextLike,
  hubLink: HubLink,
  logger: DiagnosticLogger | undefined,
  onUnexpected?: (error: unknown) => void,
): DshHostAdapter {
  const ports: DshReportDeliveryPorts = {
    readSession: (dshSessionId) => ctx.sessionQuery.readSession(dshSessionId),
    flush: async (session) => (await ctx.sessions.flush(session)) === true,
    agents: {
      list: () => ctx.agents.list().map((agent) => agent),
      get: (dshSessionId) => ctx.agents.get(dshSessionId),
    },
    isAgentIdle: (agent) => asAgentLike(agent).status === "idle",
    readInbox: (agent) => {
      const inbox = asAgentLike(agent).inbox;
      return {
        nextTurn: [...inbox.nextTurn],
        nextStep: [...inbox.nextStep],
      };
    },
    followup: (agent, message) => {
      asAgentLike(agent).followup(message);
    },
    wake: (agent) => {
      asAgentLike(agent).wake();
    },
    send: (frame) => {
      const sent = hubLink.sendNotification(frame);
      if (!sent) throw new Error("hub link is not connected");
      if (frame.type === "session.available") {
        logger?.info("session.available_sent", {
          count: frame.dshSessionIds.length,
          ...(frame.dshSessionIds.length === 1 ? { dshSessionId: frame.dshSessionIds[0] } : {}),
          ok: true,
        });
      } else if (frame.type === "report.ack") {
        logger?.info("report.ack_sent", {
          reportId: frame.reportId,
          attemptId: frame.attemptId,
          ok: true,
        });
      } else {
        logger?.info("report.not_delivered_sent", {
          reportId: frame.reportId,
          attemptId: frame.attemptId,
          reason: frame.reason,
          ok: true,
        });
      }
    },
    diagnostic: (event, fields: SafeLogFields) => {
      if (logger === undefined) return;
      try {
        logger.info(event, fields);
      } catch {
        // Logging failures never affect delivery.
      }
    },
  };

  const subscribeAgentCreated = (
    handler: (agent: DshReportAgent) => void | Promise<void>,
  ): (() => void) => {
    if (typeof ctx.on !== "function") return () => undefined;
    try {
      const result = ctx.on("agent/created", (payload) => {
        const agent = agentFromPayload(payload);
        if (agent === undefined) return undefined;
        try {
          const pending = handler(agent);
          if (pending !== undefined) {
            return Promise.resolve(pending).catch((error: unknown) => {
              onUnexpected?.(error);
            });
          }
        } catch (error) {
          onUnexpected?.(error);
        }
        return undefined;
      });
      if (typeof result === "function") {
        return () => {
          try {
            (result as () => void)();
          } catch {
            // Disposer failures are ignored during unload.
          }
        };
      }
    } catch (error) {
      onUnexpected?.(error);
    }
    return () => undefined;
  };

  return { ports, subscribeAgentCreated };
}
