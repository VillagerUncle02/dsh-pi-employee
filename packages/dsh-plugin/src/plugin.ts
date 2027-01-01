import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { FAILURE_REGISTRY, type Failure } from "@dsh-pi-employee/contracts";
import { createDiagnosticLogger, type DiagnosticLogger } from "@dsh-pi-employee/diagnostics";

import {
  assertDshPluginServices,
  createDshHostAdapter,
  type DshPluginContextLike,
} from "./dsh-host-adapter/real-ports.js";
import { createDshReportDelivery } from "./dsh-host-adapter/report-delivery.js";
import { HubLink, resolvePluginHubHome, type DelegateOutcome } from "./hub-link.js";

export const DSH_PLUGIN_NAME = "dsh-pi-employee";
export const DSH_PLUGIN_INJECT = ["tools", "agents", "sessions", "sessionQuery"] as const;
export const name = DSH_PLUGIN_NAME;
export const inject = DSH_PLUGIN_INJECT;

type ToolValue = string | boolean;
type ToolResult = Record<string, ToolValue>;

type DefineToolFn = (options: Record<string, unknown>) => unknown;

const ALLOWED_TOOL_ARGUMENTS = new Set(["content", "workdir", "description"]);

function failureResult(
  code: Failure["code"],
  options: {
    readonly retryable?: boolean;
    readonly messageId?: string;
  } = {},
): ToolResult {
  const definition = FAILURE_REGISTRY[code];
  return {
    ok: false,
    accepted: false,
    code,
    category: definition.category,
    retryable: options.retryable ?? definition.retryable,
    summary: definition.summary,
    ...(options.messageId !== undefined
      ? { message_id: options.messageId, messageId: options.messageId }
      : {}),
  };
}

function internalFailure(): ToolResult {
  return failureResult("INTERNAL");
}

function acceptedResult(outcome: Extract<DelegateOutcome, { ok: true }>): ToolResult {
  return {
    ok: true,
    accepted: true,
    status: "accepted",
    thread_id: outcome.threadId,
    threadId: outcome.threadId,
    message_id: outcome.messageId,
    messageId: outcome.messageId,
  };
}

function dshToolsCandidates(): string[] {
  const candidates: string[] = [];
  const addFromAncestor = (start: string): void => {
    let dir = start;
    for (let depth = 0; depth < 10; depth += 1) {
      candidates.push(
        path.join(dir, "node_modules", "@deepseek-ai", "dsh-tools", "lib", "index.js"),
      );
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  };
  const argv1 = process.argv[1];
  if (typeof argv1 === "string" && argv1.length > 0) addFromAncestor(path.dirname(argv1));
  const execDir = path.dirname(process.execPath);
  candidates.push(
    path.join(
      execDir,
      "resources",
      "app.asar",
      "dsh",
      "node_modules",
      "@deepseek-ai",
      "dsh-tools",
      "lib",
      "index.js",
    ),
    path.join(
      execDir,
      "resources",
      "app",
      "dsh",
      "node_modules",
      "@deepseek-ai",
      "dsh-tools",
      "lib",
      "index.js",
    ),
  );
  return [...new Set(candidates)];
}

async function importDefineTool(): Promise<unknown> {
  const specifier = "@deepseek-ai/dsh-tools";
  try {
    return await import(specifier);
  } catch {
    // A --patch overlay loaded outside a linked profile may not inherit the
    // profile's peer resolution; resolve the public package from the running DSH.
  }
  for (const candidate of dshToolsCandidates()) {
    try {
      if (!fs.existsSync(candidate)) continue;
      return await import(pathToFileURL(candidate).href);
    } catch {
      // Try the next installation candidate.
    }
  }
  return undefined;
}

async function loadDefineTool(): Promise<DefineToolFn> {
  const loaded = await importDefineTool();
  if (typeof loaded !== "object" || loaded === null) {
    throw new Error("dsh-pi-employee requires public @deepseek-ai/dsh-tools defineTool");
  }
  const defineTool = (loaded as Record<string, unknown>).defineTool;
  if (typeof defineTool !== "function") {
    throw new Error("dsh-pi-employee requires public @deepseek-ai/dsh-tools defineTool");
  }
  return defineTool as DefineToolFn;
}

function validArgs(args: unknown):
  | {
      readonly ok: true;
      readonly content: string;
      readonly workdir: string;
      readonly description?: string;
    }
  | {
      readonly ok: false;
      readonly code: Failure["code"];
    } {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { ok: false, code: "INVALID_INPUT" };
  }
  const record = args as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_TOOL_ARGUMENTS.has(key)) return { ok: false, code: "INVALID_INPUT" };
  }
  const content = record.content;
  if (
    typeof content !== "string" ||
    content.length === 0 ||
    content.trim().length === 0 ||
    content.includes("\u0000")
  ) {
    return { ok: false, code: "INVALID_INPUT" };
  }
  const workdir = record.workdir;
  if (
    typeof workdir !== "string" ||
    workdir.length === 0 ||
    workdir.includes("\u0000") ||
    !path.isAbsolute(workdir)
  ) {
    return { ok: false, code: "INVALID_WORKDIR" };
  }
  try {
    if (!fs.statSync(workdir).isDirectory()) return { ok: false, code: "INVALID_WORKDIR" };
  } catch {
    return { ok: false, code: "INVALID_WORKDIR" };
  }
  const description = record.description;
  if (description !== undefined) {
    if (typeof description !== "string" || description.length > 2000) {
      return { ok: false, code: "INVALID_INPUT" };
    }
  }
  return {
    ok: true,
    content,
    workdir,
    ...(description !== undefined ? { description } : {}),
  };
}

function safeLogger(home: string | undefined): DiagnosticLogger | undefined {
  if (home === undefined) return undefined;
  try {
    return createDiagnosticLogger({
      home,
      component: "dsh-plugin",
      env: process.env,
    });
  } catch {
    return undefined;
  }
}

export async function apply(rawCtx: unknown, config?: unknown): Promise<void> {
  void config;
  assertDshPluginServices(rawCtx);
  const ctx: DshPluginContextLike = rawCtx;
  const env = process.env;
  let home: string | undefined;
  try {
    home = resolvePluginHubHome(env);
  } catch {
    home = undefined;
  }
  const logger = safeLogger(home);
  const hubLink = new HubLink({
    env,
    ...(logger !== undefined ? { logger } : {}),
  });
  const logUnexpected = (event: string, error: unknown): void => {
    try {
      logger?.logUnexpectedError(event, error);
    } catch {
      // Ignore logging failures.
    }
  };
  const adapter = createDshHostAdapter(ctx, hubLink, logger, (error) => {
    logUnexpected("report.adapter_internal_error", error);
  });
  const coordinator = createDshReportDelivery(adapter.ports);

  let toolDisposer: (() => void) | undefined;
  let unsubscribeCreated: (() => void) | undefined;
  let unsubscribeConnect: (() => void) | undefined;
  let unsubscribeFrame: (() => void) | undefined;
  let cleanedUp = false;
  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      unsubscribeFrame?.();
    } catch {
      // Best-effort cleanup.
    }
    try {
      unsubscribeConnect?.();
    } catch {
      // Best-effort cleanup.
    }
    try {
      unsubscribeCreated?.();
    } catch {
      // Best-effort cleanup.
    }
    try {
      toolDisposer?.();
    } catch {
      // Best-effort cleanup.
    }
    coordinator.dispose();
    hubLink.dispose();
  };

  try {
    let defineTool: DefineToolFn;
    try {
      defineTool = await loadDefineTool();
    } catch (error) {
      cleanup();
      throw error;
    }

    const tool = defineTool({
      name: "pi_delegate",
      description:
        "Start a text task on a new hub-managed PI worker thread and return an accepted receipt for the calling DSH session. This tool does not wait for or report task completion.",
      parameters: {
        content: {
          type: "string",
          required: true,
          description: "Non-empty text task to deliver to the managed PI worker.",
        },
        workdir: {
          type: "string",
          required: true,
          description: "Existing absolute directory path for the managed PI worker.",
        },
        description: {
          type: "string",
          description: "Optional short description of the delegated task.",
        },
      },
      output: {
        schema: {
          type: "object",
          properties: {
            ok: { type: "boolean", required: true },
            accepted: { type: "boolean", required: true },
            status: { type: "string" },
            thread_id: { type: "string" },
            threadId: { type: "string" },
            message_id: { type: "string" },
            messageId: { type: "string" },
            code: { type: "string" },
            category: { type: "string" },
            retryable: { type: "boolean" },
            summary: { type: "string" },
          },
          additionalProperties: false,
        },
        render: (_args: unknown, value: unknown) => [
          {
            type: "text",
            text: JSON.stringify(value) ?? "null",
          },
        ],
      },
      async execute(args: unknown, exec: unknown): Promise<ToolResult> {
        try {
          const validated = validArgs(args);
          if (!validated.ok) {
            const failure = failureResult(validated.code);
            logger?.warn("delegation.rejected", {
              code: validated.code,
              category: FAILURE_REGISTRY[validated.code].category,
              retryable: FAILURE_REGISTRY[validated.code].retryable,
              ok: false,
              reason: "argument_validation",
            });
            return failure;
          }
          const execRecord =
            typeof exec === "object" && exec !== null
              ? (exec as Record<string, unknown>)
              : undefined;
          const agent = execRecord?.agent;
          const agentId =
            typeof agent === "object" &&
            agent !== null &&
            typeof (agent as Record<string, unknown>).id === "string"
              ? ((agent as Record<string, unknown>).id as string)
              : undefined;
          if (agentId === undefined || agentId.length === 0) {
            logger?.warn("delegation.rejected", {
              code: "INVALID_INPUT",
              category: FAILURE_REGISTRY.INVALID_INPUT.category,
              retryable: FAILURE_REGISTRY.INVALID_INPUT.retryable,
              ok: false,
              reason: "missing_agent",
            });
            return failureResult("INVALID_INPUT");
          }
          const messageId = randomUUID();
          const correlationId = randomUUID();
          const started = Date.now();
          logger?.info("delegation.requested", {
            correlationId,
            messageId,
            dshSessionId: agentId,
            ok: true,
          });
          const outcome = await hubLink.requestDelegation({
            messageId,
            correlationId,
            dshSessionId: agentId,
            workdir: validated.workdir,
            content: validated.content,
            ...(validated.description !== undefined ? { description: validated.description } : {}),
          });
          if (outcome.ok) {
            logger?.info("delegation.accepted", {
              correlationId,
              messageId,
              threadId: outcome.threadId,
              dshSessionId: agentId,
              status: "accepted",
              durationMs: Date.now() - started,
              ok: true,
            });
            return acceptedResult(outcome);
          }
          logger?.warn("delegation.failed", {
            correlationId,
            messageId,
            dshSessionId: agentId,
            code: outcome.code,
            category: outcome.category,
            retryable: outcome.retryable,
            durationMs: Date.now() - started,
            ok: false,
          });
          return failureResult(outcome.code, {
            retryable: outcome.retryable,
            messageId,
          });
        } catch (error) {
          logUnexpected("delegation.internal_error", error);
          return internalFailure();
        }
      },
    });
    const registered = ctx.tools.register(tool);
    if (typeof registered === "function") {
      toolDisposer = () => {
        (registered as () => void)();
      };
    }

    unsubscribeCreated = adapter.subscribeAgentCreated((agent) => {
      logger?.info("session.agent_created", { dshSessionId: agent.id });
      return coordinator.onAgentCreated(agent).catch((error: unknown) => {
        logUnexpected("report.adapter_internal_error", error);
      });
    });
    unsubscribeConnect = hubLink.onConnect(() => {
      logger?.info("session.sync_connected", { ok: true });
      return coordinator.syncLiveAgents().catch((error: unknown) => {
        logUnexpected("report.adapter_internal_error", error);
      });
    });
    unsubscribeFrame = hubLink.onFrame((frame) => {
      if (frame.type !== "report.deliver") return;
      void coordinator.deliver(frame).catch((error: unknown) => {
        logUnexpected("report.adapter_internal_error", error);
      });
    });
    if (typeof ctx.effect === "function") {
      ctx.effect(() => cleanup);
    }
    void hubLink.connectOrStart().catch(() => {
      logger?.warn("hub.connect_failed", {
        clientKind: "dsh-plugin",
        reason: "unavailable",
        ok: false,
      });
    });
  } catch (error) {
    cleanup();
    throw error;
  }
}
