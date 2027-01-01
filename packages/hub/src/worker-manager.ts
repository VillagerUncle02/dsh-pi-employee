import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_TASK_ACK_FALLBACK_MS,
  PROTOCOL_VERSION,
  reportDiagnostic,
  workerHumanAttentionFrameSchema,
  workerIdleFrameSchema,
  workerOutcomeFrameSchema,
  workerRegisterFrameSchema,
  workerTaskAcceptedFrameSchema,
  workerTaskDeferredFrameSchema,
  type Clock,
  type ProtocolFrame,
  type Timers,
  type WorkerHumanAttentionFrame,
  type WorkerIdleFrame,
  type WorkerOutcomeFrame,
  type WorkerRegisterFrame,
  type WorkerTaskAcceptedFrame,
  type WorkerTaskDeferredFrame,
} from "@dsh-pi-employee/contracts";
import type { DiagnosticLogger, SafeLogFields } from "@dsh-pi-employee/diagnostics";

import { validateHubConfig, type HubConfig } from "./config.js";
import {
  HUB_PTY_DEFAULT_COLS,
  HUB_PTY_DEFAULT_ROWS,
  HubPtyHost,
  type HubPtyChunk,
  type HubPtyExit,
  type HubPtyHostOptions,
} from "./pty-host.js";
import type { HubRepository, ReportRow, ThreadRow } from "./repository.js";
import type { HubRouter, RouteContext, RouterConnection } from "./router.js";
import type { HubRuntimeInfo } from "./runtime-file.js";
import type { OutboxDeliveryScheduler } from "./scheduler.js";
import { TerminalMirror } from "./terminal-mirror.js";

export const WORKER_OFFERED_FALLBACK_TIMEOUT_MS = DEFAULT_TASK_ACK_FALLBACK_MS;

export interface WorkerPtyHost {
  readonly cols: number;
  readonly rows: number;
  onOutput(listener: (chunk: HubPtyChunk) => void): () => void;
  onExit(listener: (exit: HubPtyExit) => void): () => void;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  terminate(): Promise<HubPtyExit>;
}

export type WorkerPtyFactory = (options: HubPtyHostOptions) => WorkerPtyHost;

export interface WorkerCommand {
  readonly file: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly name?: string;
}

export interface WorkerCommandRequest {
  readonly threadId: string;
  readonly workerInstanceId: string;
  readonly cwd: string;
  readonly home: string;
  readonly hubPipe: string;
  readonly bridgeEntry: string;
}

export type WorkerCommandResolver = (request: WorkerCommandRequest) => WorkerCommand;

export interface WorkerManagerOptions {
  readonly repository: HubRepository;
  readonly router: HubRouter;
  readonly scheduler: OutboxDeliveryScheduler;
  readonly clock: Clock;
  readonly timers: Timers;
  readonly config: HubConfig;
  readonly home: string;
  readonly runtimeInfo: HubRuntimeInfo;
  readonly bridgeEntry?: string;
  readonly resolveWorkerCommand?: WorkerCommandResolver;
  readonly createPtyHost?: WorkerPtyFactory;
  readonly logger?: DiagnosticLogger;
}

interface PendingTask {
  readonly intervalId: string;
  readonly messageId: string;
  readonly fallbackTimer: unknown;
}

interface WorkerInstance {
  readonly threadId: string;
  readonly workerInstanceId: string;
  readonly cwd: string;
  readonly mirror: TerminalMirror;
  workerToken: string;
  pty?: WorkerPtyHost;
  registered: boolean;
  retired: boolean;
  connection?: RouterConnection;
  connectionId?: string;
  idle: boolean;
  registerTimer?: unknown;
  pendingTask?: PendingTask;
}

function hashToken(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function tokensEqual(expected: string, actual: string): boolean {
  if (expected.length === 0) return false;
  return timingSafeEqual(hashToken(expected), hashToken(actual));
}

function sanitizeEnv(source: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

function sameFilesystemPath(left: string, right: string): boolean {
  const leftResolved = path.resolve(left);
  const rightResolved = path.resolve(right);
  if (process.platform === "win32") {
    return leftResolved.toLowerCase() === rightResolved.toLowerCase();
  }
  return leftResolved === rightResolved;
}

function defaultBridgeEntryPath(): string {
  return fileURLToPath(new URL("../../pi-bridge/dist/index.js", import.meta.url));
}

const defaultWorkerCommandResolver: WorkerCommandResolver = (request) => ({
  file: "pi",
  args: ["--extension", request.bridgeEntry],
  cwd: request.cwd,
  env: process.env,
});

export class WorkerManager {
  private readonly repository: HubRepository;
  private readonly router: HubRouter;
  private readonly scheduler: OutboxDeliveryScheduler;
  private readonly timers: Timers;
  private readonly config: HubConfig;
  private readonly home: string;
  private readonly runtimeInfo: HubRuntimeInfo;
  private readonly bridgeEntry: string;
  private readonly resolveWorkerCommand: WorkerCommandResolver;
  private readonly createPtyHost: WorkerPtyFactory;
  private readonly logger: DiagnosticLogger | undefined;
  private readonly workersByInstanceId = new Map<string, WorkerInstance>();
  private readonly workersByThread = new Map<string, WorkerInstance>();
  private readonly connectionToWorker = new Map<string, string>();
  private readonly unsubscribeClose: () => void;
  private shuttingDown = false;

  constructor(options: WorkerManagerOptions) {
    validateHubConfig(options.config);
    this.repository = options.repository;
    this.router = options.router;
    this.scheduler = options.scheduler;
    this.timers = options.timers;
    this.config = options.config;
    this.home = path.resolve(options.home);
    this.runtimeInfo = options.runtimeInfo;
    this.bridgeEntry = options.bridgeEntry ?? defaultBridgeEntryPath();
    this.resolveWorkerCommand = options.resolveWorkerCommand ?? defaultWorkerCommandResolver;
    this.createPtyHost = options.createPtyHost ?? ((ptyOptions) => new HubPtyHost(ptyOptions));
    this.logger = options.logger;
    this.unsubscribeClose = this.router.onConnectionClose((connection) => {
      this.handleConnectionClose(connection);
    });
    this.router.registerHandler(
      "worker.register",
      "pi-bridge",
      workerRegisterFrameSchema,
      (context, frame) => this.handleRegister(context, frame),
    );
    this.router.registerHandler(
      "worker.taskAccepted",
      "pi-bridge",
      workerTaskAcceptedFrameSchema,
      (context, frame) => this.handleTaskAccepted(context, frame),
    );
    this.router.registerHandler(
      "worker.taskDeferred",
      "pi-bridge",
      workerTaskDeferredFrameSchema,
      (context, frame) => this.handleTaskDeferred(context, frame),
    );
    this.router.registerHandler(
      "worker.idle",
      "pi-bridge",
      workerIdleFrameSchema,
      (context, frame) => this.handleIdle(context, frame),
    );
    this.router.registerHandler(
      "worker.humanAttention",
      "pi-bridge",
      workerHumanAttentionFrameSchema,
      (context, frame) => this.handleHumanAttention(context, frame),
    );
    this.router.registerHandler(
      "worker.outcome",
      "pi-bridge",
      workerOutcomeFrameSchema,
      (context, frame) => this.handleOutcome(context, frame),
    );
  }

  onDelegationAccepted(accepted: { readonly threadId: string }): void {
    this.handleDelegationAccepted(accepted.threadId);
  }

  ensureWorker(threadId: string): void {
    this.handleDelegationAccepted(threadId);
  }

  handleDelegationAccepted(threadId: string): void {
    if (this.shuttingDown) return;
    if (this.workersByThread.has(threadId)) return;
    const thread = this.repository.getThread(threadId);
    if (!thread) return;
    this.spawnWorker(thread);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const activeThreads = new Set(
      this.repository.listActiveIntervals().map((interval) => interval.thread_id),
    );
    const pending: Promise<void>[] = [];
    for (const instance of [...this.workersByInstanceId.values()]) {
      if (instance.retired) continue;
      if (activeThreads.has(instance.threadId)) continue;
      const pty = instance.pty;
      instance.pty = undefined;
      this.claimRetirement(instance);
      instance.mirror.close();
      this.markThreadRetired(instance);
      this.info("worker.retired_idle", {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
      });
      if (pty) {
        pending.push(
          pty.terminate().then(
            () => undefined,
            (error: unknown) => {
              this.logUnexpected("worker.terminate_failed", error, {
                threadId: instance.threadId,
                workerInstanceId: instance.workerInstanceId,
              });
            },
          ),
        );
      }
    }
    await Promise.all(pending);
  }

  async close(): Promise<void> {
    await this.shutdown();
    try {
      this.unsubscribeClose();
    } catch {
      // Best-effort listener cleanup.
    }
  }

  private spawnWorker(thread: ThreadRow): void {
    const workerInstanceId = randomUUID();
    const workerToken = randomBytes(32).toString("base64url");
    const mirror = new TerminalMirror({
      cols: HUB_PTY_DEFAULT_COLS,
      rows: HUB_PTY_DEFAULT_ROWS,
    });
    const instance: WorkerInstance = {
      threadId: thread.thread_id,
      workerInstanceId,
      cwd: thread.cwd,
      mirror,
      workerToken,
      registered: false,
      retired: false,
      idle: false,
    };
    this.workersByInstanceId.set(workerInstanceId, instance);
    this.workersByThread.set(thread.thread_id, instance);
    instance.registerTimer = this.timers.setTimeout(() => {
      this.handleRegisterTimeout(instance);
    }, this.config.workerRegisterTimeoutMs);

    try {
      const command = this.resolveWorkerCommand({
        threadId: thread.thread_id,
        workerInstanceId,
        cwd: thread.cwd,
        home: this.home,
        hubPipe: this.runtimeInfo.pipeName,
        bridgeEntry: this.bridgeEntry,
      });
      const env: Record<string, string> = {
        ...sanitizeEnv(command.env ?? process.env),
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        DSH_PI_EMPLOYEE_HOME: this.home,
        DSH_PI_HUB_PIPE: this.runtimeInfo.pipeName,
        DSH_PI_HUB_TOKEN: this.runtimeInfo.token,
        DSH_PI_HUB_PROTOCOL_VERSION: String(PROTOCOL_VERSION),
        DSH_PI_THREAD_ID: thread.thread_id,
        DSH_PI_WORKER_INSTANCE_ID: workerInstanceId,
        DSH_PI_WORKER_TOKEN: workerToken,
      };
      const pty = this.createPtyHost({
        file: command.file,
        ...(command.args !== undefined ? { args: command.args } : {}),
        cwd: command.cwd ?? thread.cwd,
        env,
        cols: HUB_PTY_DEFAULT_COLS,
        rows: HUB_PTY_DEFAULT_ROWS,
        ...(command.name !== undefined ? { name: command.name } : {}),
        onOutput: (chunk) => {
          if (instance.retired) return;
          void instance.mirror.write(chunk).catch((error: unknown) => {
            this.logUnexpected("worker.mirror_write_failed", error, {
              threadId: instance.threadId,
              workerInstanceId: instance.workerInstanceId,
              seq: chunk.seq,
            });
          });
        },
        onExit: (exit) => {
          this.handlePtyExit(instance, exit);
        },
      });
      if (instance.retired) {
        void pty.terminate().catch((error: unknown) => {
          this.logUnexpected("worker.terminate_failed", error, {
            threadId: instance.threadId,
            workerInstanceId: instance.workerInstanceId,
          });
        });
        return;
      }
      instance.pty = pty;
      this.info("worker.spawned", {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
      });
    } catch (error) {
      this.logUnexpected("worker.spawn_failed", error, {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
      });
      this.failAndRetire(instance, "PI_START_FAILED", { terminate: false });
    }
  }

  private handleRegisterTimeout(instance: WorkerInstance): void {
    instance.registerTimer = undefined;
    if (instance.retired || instance.registered) return;
    this.warn("worker.register_timeout", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
    });
    this.failAndRetire(instance, "PI_START_FAILED", { terminate: true });
  }

  private handleRegister(context: RouteContext, frame: WorkerRegisterFrame): void {
    if (this.shuttingDown) return;
    const instance = this.workersByInstanceId.get(frame.workerInstanceId);
    if (!instance) {
      this.logIgnored(undefined, "unknown_worker", frame.workerInstanceId);
      return;
    }
    if (instance.retired) {
      this.logIgnored(instance, "retired_worker", frame.workerInstanceId);
      return;
    }
    if (!tokensEqual(instance.workerToken, frame.workerToken)) {
      this.logIgnored(instance, "worker_token_mismatch", frame.workerInstanceId);
      return;
    }
    if (frame.threadId !== instance.threadId) {
      this.logIgnored(instance, "thread_mismatch", frame.workerInstanceId);
      return;
    }
    const thread = this.repository.getThread(instance.threadId);
    if (!thread || !sameFilesystemPath(frame.cwd, thread.cwd)) {
      this.logIgnored(instance, "cwd_mismatch", frame.workerInstanceId);
      return;
    }
    if (instance.registered) {
      this.warn("worker.register_duplicate", {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
      });
      this.failAndRetire(instance, "BRIDGE_DISCONNECTED", { terminate: true });
      return;
    }
    const existingBinding = this.connectionToWorker.get(context.connection.id);
    if (existingBinding !== undefined && existingBinding !== instance.workerInstanceId) {
      this.logIgnored(instance, "connection_already_bound", frame.workerInstanceId);
      return;
    }

    this.clearTimer(instance.registerTimer);
    instance.registerTimer = undefined;
    try {
      this.repository.setPiSessionId(instance.threadId, frame.piSessionId);
    } catch (error) {
      this.logUnexpected("worker.pi_session_store_failed", error, {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
      });
      this.failAndRetire(instance, "PI_START_FAILED", { terminate: true });
      return;
    }
    instance.registered = true;
    instance.connection = context.connection;
    instance.connectionId = context.connection.id;
    instance.idle = true;
    this.connectionToWorker.set(context.connection.id, instance.workerInstanceId);
    this.info("worker.registered", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
    });
    this.dispatchQueuedTask(instance);
  }

  private dispatchQueuedTask(instance: WorkerInstance): void {
    if (
      instance.retired ||
      !instance.registered ||
      !instance.connection ||
      instance.connection.isClosed ||
      !instance.idle ||
      instance.pendingTask !== undefined
    ) {
      return;
    }
    const task = this.repository.getQueuedTaskForThread(instance.threadId);
    if (!task) return;
    if (
      task.interval.worker_instance_id !== null &&
      task.interval.worker_instance_id !== instance.workerInstanceId
    ) {
      this.warn("worker.task_worker_mismatch", {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
        intervalId: task.interval.interval_id,
      });
      return;
    }
    const offered = this.repository.markTaskOffered(
      task.interval.interval_id,
      task.message.message_id,
      instance.workerInstanceId,
    );
    if (offered.outcome === "idempotent") {
      this.info("worker.task_offer_idempotent", {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
        intervalId: task.interval.interval_id,
      });
      return;
    }
    if (offered.outcome !== "applied") {
      this.logIgnored(instance, offered.reason ?? "offer_ignored", instance.workerInstanceId);
      return;
    }
    const intervalId = task.interval.interval_id;
    const messageId = task.message.message_id;
    const fallbackTimer = this.timers.setTimeout(() => {
      this.handleOfferedFallback(instance, intervalId, messageId);
    }, WORKER_OFFERED_FALLBACK_TIMEOUT_MS);
    instance.pendingTask = { intervalId, messageId, fallbackTimer };
    instance.idle = false;
    const frame: ProtocolFrame = {
      type: "worker.task",
      intervalId,
      messageId,
      correlationId: task.interval.correlation_id,
      content: task.message.content,
    };
    const sent = instance.connection.sendFrame(frame);
    if (!sent) {
      this.warn("worker.task_send_failed", {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
        intervalId,
        messageId,
      });
      this.failAndRetire(instance, "BRIDGE_DISCONNECTED", { terminate: true });
      return;
    }
    this.info("worker.task_offered", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
      intervalId,
      messageId,
    });
  }

  private handleTaskAccepted(context: RouteContext, frame: WorkerTaskAcceptedFrame): void {
    const instance = this.resolveWorkerForFrame(
      context.connection,
      frame.workerInstanceId,
      "worker.task_accepted",
    );
    if (!instance) return;
    const pending = instance.pendingTask;
    const matchesPending =
      pending !== undefined &&
      pending.intervalId === frame.intervalId &&
      pending.messageId === frame.messageId;
    const transition = this.repository.recordTaskAccepted(
      frame.intervalId,
      frame.messageId,
      frame.workerInstanceId,
    );
    if (transition.outcome === "applied" || transition.outcome === "idempotent") {
      if (matchesPending) this.clearPendingTask(instance);
      instance.idle = false;
      if (transition.outcome === "applied") {
        this.info("worker.task_accepted", {
          threadId: instance.threadId,
          workerInstanceId: instance.workerInstanceId,
          intervalId: frame.intervalId,
          messageId: frame.messageId,
          outcome: "applied",
        });
      } else {
        this.debug("worker.task_accepted", {
          threadId: instance.threadId,
          workerInstanceId: instance.workerInstanceId,
          intervalId: frame.intervalId,
          messageId: frame.messageId,
          outcome: "idempotent",
        });
      }
      return;
    }
    this.warn("worker.task_accepted_ignored", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
      intervalId: frame.intervalId,
      messageId: frame.messageId,
      reason: transition.reason ?? "ignored",
    });
  }

  private handleTaskDeferred(context: RouteContext, frame: WorkerTaskDeferredFrame): void {
    const instance = this.resolveWorkerForFrame(
      context.connection,
      frame.workerInstanceId,
      "worker.task_deferred",
    );
    if (!instance) return;
    const pending = instance.pendingTask;
    const matchesPending =
      pending !== undefined &&
      pending.intervalId === frame.intervalId &&
      pending.messageId === frame.messageId;
    const transition = this.repository.recordTaskDeferred(
      frame.intervalId,
      frame.messageId,
      frame.workerInstanceId,
    );
    if (transition.outcome === "applied" || transition.outcome === "idempotent") {
      if (matchesPending) this.clearPendingTask(instance);
      instance.idle = false;
      this.info("worker.task_deferred", {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
        intervalId: frame.intervalId,
        messageId: frame.messageId,
        reason: "worker-busy",
        outcome: transition.outcome,
      });
      return;
    }
    this.warn("worker.task_deferred_ignored", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
      intervalId: frame.intervalId,
      messageId: frame.messageId,
      reason: transition.reason ?? "ignored",
    });
  }

  private handleIdle(context: RouteContext, frame: WorkerIdleFrame): void {
    const instance = this.resolveWorkerForFrame(
      context.connection,
      frame.workerInstanceId,
      "worker.idle",
    );
    if (!instance) return;
    instance.idle = true;
    this.info("worker.idle", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
    });
    if (instance.pendingTask === undefined) this.dispatchQueuedTask(instance);
  }

  private handleHumanAttention(context: RouteContext, frame: WorkerHumanAttentionFrame): void {
    const instance = this.resolveWorkerForFrame(
      context.connection,
      frame.workerInstanceId,
      "worker.human_attention",
    );
    if (!instance) return;
    if (frame.threadId !== instance.threadId) {
      this.logIgnored(instance, "thread_mismatch", frame.workerInstanceId);
      return;
    }
    const transition = this.repository.recordHumanAttention({
      workerInstanceId: frame.workerInstanceId,
      threadId: frame.threadId,
      ...(frame.intervalId !== undefined ? { intervalId: frame.intervalId } : {}),
      state: frame.state,
      kind: frame.kind,
    });
    if (transition.outcome === "applied") {
      this.info("worker.human_attention", {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
        ...(frame.intervalId !== undefined ? { intervalId: frame.intervalId } : {}),
        state: frame.state,
        kind: frame.kind,
        outcome: "applied",
      });
    } else {
      this.debug("worker.human_attention", {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
        ...(frame.intervalId !== undefined ? { intervalId: frame.intervalId } : {}),
        kind: frame.kind,
        outcome: transition.outcome,
        reason: transition.reason ?? "ignored",
      });
    }
  }

  private handleOutcome(context: RouteContext, frame: WorkerOutcomeFrame): void {
    const instance = this.resolveWorkerForFrame(
      context.connection,
      frame.workerInstanceId,
      "worker.outcome",
    );
    if (!instance) return;
    const pending = instance.pendingTask;
    const matchesPending =
      pending !== undefined &&
      pending.intervalId === frame.intervalId &&
      pending.messageId === frame.messageId;
    const result = this.repository.recordOutcome({
      intervalId: frame.intervalId,
      messageId: frame.messageId,
      workerInstanceId: frame.workerInstanceId,
      correlationId: frame.correlationId,
      status: frame.status,
      ...(frame.capturedText !== undefined ? { capturedText: frame.capturedText } : {}),
      captureTruncated: frame.captureTruncated,
      ...(frame.diagnostic !== undefined ? { diagnostic: frame.diagnostic } : {}),
    });
    if (!result.ok) {
      this.warn("worker.outcome_ignored", {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
        intervalId: frame.intervalId,
        messageId: frame.messageId,
        status: frame.status,
        code: result.code,
        category: result.category,
      });
      return;
    }
    if (matchesPending) this.clearPendingTask(instance);
    instance.idle = true;
    this.info("worker.outcome", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
      intervalId: frame.intervalId,
      messageId: frame.messageId,
      reportId: result.value.report_id,
      status: frame.status,
      outcome: frame.status,
    });
    this.notifyReportCommitted(result.value);
    this.dispatchQueuedTask(instance);
  }

  private handleOfferedFallback(
    instance: WorkerInstance,
    intervalId: string,
    messageId: string,
  ): void {
    const pending = instance.pendingTask;
    if (
      instance.retired ||
      pending === undefined ||
      pending.intervalId !== intervalId ||
      pending.messageId !== messageId
    ) {
      return;
    }
    const interval = this.repository.getInterval(intervalId);
    if (!interval) {
      this.failAndRetire(instance, "PI_INPUT_FAILED", { terminate: true });
      return;
    }
    this.warn("worker.task_offer_fallback_timeout", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
      intervalId,
      messageId,
    });
    this.claimRetirement(instance);
    let report: ReportRow | undefined;
    try {
      const result = this.repository.recordOutcome({
        intervalId,
        messageId,
        workerInstanceId: instance.workerInstanceId,
        correlationId: interval.correlation_id,
        status: "failed",
        capturedText: "",
        captureTruncated: false,
        diagnostic: reportDiagnostic("PI_INPUT_FAILED"),
      });
      if (result.ok) report = result.value;
      else {
        this.warn("worker.task_offer_fallback_ignored", {
          threadId: instance.threadId,
          workerInstanceId: instance.workerInstanceId,
          intervalId,
          messageId,
          code: result.code,
          category: result.category,
        });
      }
    } catch (error) {
      this.logUnexpected("worker.task_offer_fallback_failed", error, {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
        intervalId,
        messageId,
      });
    }
    this.finalizeRetirement(instance, { terminate: true, markThreadRetired: true });
    this.warn("worker.retired", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
      reason: "PI_INPUT_FAILED",
    });
    if (report) this.notifyReportCommitted(report);
  }

  private handlePtyExit(instance: WorkerInstance, exit: HubPtyExit): void {
    if (instance.retired) return;
    const diagnostic = instance.registered ? "BRIDGE_DISCONNECTED" : "PI_START_FAILED";
    this.warn("worker.pty_exit", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
      code: diagnostic,
      status: exit.exitCode === 0 ? "exited" : "failed",
    });
    this.failAndRetire(instance, diagnostic, { terminate: true });
  }

  private handleConnectionClose(connection: RouterConnection): void {
    const workerId = this.connectionToWorker.get(connection.id);
    if (!workerId) return;
    this.connectionToWorker.delete(connection.id);
    const instance = this.workersByInstanceId.get(workerId);
    if (!instance || instance.retired) return;
    if (instance.connectionId !== connection.id) return;
    this.warn("worker.bridge_disconnected", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
    });
    this.failAndRetire(instance, "BRIDGE_DISCONNECTED", { terminate: true });
  }

  private failAndRetire(
    instance: WorkerInstance,
    diagnostic: "PI_START_FAILED" | "BRIDGE_DISCONNECTED" | "PI_INPUT_FAILED",
    options: { readonly terminate: boolean },
  ): void {
    if (instance.retired) return;
    this.claimRetirement(instance);
    let report: ReportRow | undefined;
    try {
      const result = this.repository.recordWorkerFailure({
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
        diagnostic: reportDiagnostic(diagnostic),
      });
      if (result.ok) report = result.value;
      else {
        this.warn("worker.failure_report_failed", {
          threadId: instance.threadId,
          workerInstanceId: instance.workerInstanceId,
          code: result.code,
          category: result.category,
        });
      }
    } catch (error) {
      this.logUnexpected("worker.failure_report_failed", error, {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
      });
    }
    this.finalizeRetirement(instance, { terminate: options.terminate, markThreadRetired: true });
    this.warn("worker.retired", {
      threadId: instance.threadId,
      workerInstanceId: instance.workerInstanceId,
      reason: diagnostic,
    });
    if (report) this.notifyReportCommitted(report);
  }

  private claimRetirement(instance: WorkerInstance): void {
    if (instance.retired) return;
    instance.retired = true;
    instance.idle = false;
    instance.workerToken = "";
    this.clearTimer(instance.registerTimer);
    instance.registerTimer = undefined;
    if (instance.pendingTask) {
      this.clearTimer(instance.pendingTask.fallbackTimer);
      instance.pendingTask = undefined;
    }
    if (instance.connectionId !== undefined) {
      const mapped = this.connectionToWorker.get(instance.connectionId);
      if (mapped === instance.workerInstanceId) {
        this.connectionToWorker.delete(instance.connectionId);
      }
      instance.connectionId = undefined;
    }
    instance.connection = undefined;
    const threadWorker = this.workersByThread.get(instance.threadId);
    if (threadWorker === instance) this.workersByThread.delete(instance.threadId);
  }

  private finalizeRetirement(
    instance: WorkerInstance,
    options: { readonly terminate: boolean; readonly markThreadRetired: boolean },
  ): void {
    instance.mirror.close();
    if (options.markThreadRetired) this.markThreadRetired(instance);
    const pty = instance.pty;
    instance.pty = undefined;
    if (options.terminate && pty) {
      void pty.terminate().catch((error: unknown) => {
        this.logUnexpected("worker.terminate_failed", error, {
          threadId: instance.threadId,
          workerInstanceId: instance.workerInstanceId,
        });
      });
    }
  }

  private markThreadRetired(instance: WorkerInstance): void {
    try {
      this.repository.setThreadRetired(instance.threadId);
    } catch (error) {
      this.logUnexpected("worker.thread_retire_failed", error, {
        threadId: instance.threadId,
        workerInstanceId: instance.workerInstanceId,
      });
    }
  }

  private resolveWorkerForFrame(
    connection: RouterConnection,
    workerInstanceId: string,
    event: string,
  ): WorkerInstance | undefined {
    const instance = this.workersByInstanceId.get(workerInstanceId);
    if (!instance) {
      this.warn("worker.frame_ignored", {
        workerInstanceId,
        reason: "unknown_worker",
        outcome: event,
      });
      return undefined;
    }
    if (instance.retired) {
      this.logIgnored(instance, "retired_worker", workerInstanceId);
      return undefined;
    }
    if (!instance.registered || instance.connectionId !== connection.id) {
      this.logIgnored(instance, "connection_mismatch", workerInstanceId);
      return undefined;
    }
    return instance;
  }

  private clearPendingTask(instance: WorkerInstance): void {
    const pending = instance.pendingTask;
    if (!pending) return;
    this.clearTimer(pending.fallbackTimer);
    instance.pendingTask = undefined;
  }

  private notifyReportCommitted(report: ReportRow): void {
    try {
      this.scheduler.onReportCommitted(report.report_id);
    } catch (error) {
      this.logUnexpected("worker.scheduler_notify_failed", error, {
        threadId: report.thread_id,
        intervalId: report.interval_id,
        reportId: report.report_id,
      });
    }
  }

  private clearTimer(handle: unknown): void {
    if (handle === undefined) return;
    try {
      this.timers.clearTimeout(handle);
    } catch {
      // Timer may already have fired.
    }
  }

  private logIgnored(
    instance: WorkerInstance | undefined,
    reason: string,
    workerInstanceId: string,
  ): void {
    this.warn("worker.frame_ignored", {
      workerInstanceId,
      ...(instance ? { threadId: instance.threadId } : {}),
      reason,
    });
  }

  private debug(eventCode: string, fields: SafeLogFields): void {
    this.emit("debug", eventCode, fields);
  }

  private info(eventCode: string, fields: SafeLogFields): void {
    this.emit("info", eventCode, fields);
  }

  private warn(eventCode: string, fields: SafeLogFields): void {
    this.emit("warn", eventCode, fields);
  }

  private logUnexpected(eventCode: string, error: unknown, fields: SafeLogFields): void {
    if (!this.logger) return;
    try {
      this.logger.logUnexpectedError(eventCode, error, fields);
    } catch {
      // Diagnostics must not affect worker operations.
    }
  }

  private emit(level: "debug" | "info" | "warn", eventCode: string, fields: SafeLogFields): void {
    if (!this.logger) return;
    try {
      this.logger[level](eventCode, fields);
    } catch {
      // Diagnostics must not affect worker operations.
    }
  }
}
