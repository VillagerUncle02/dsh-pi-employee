import {
  PI_TASK_CONFIRM_TIMEOUT_MS,
  REPORT_CAPTURE_MAX_BYTES,
  reportDiagnostic,
  truncateUtf8Scalar,
  type Clock,
  type ProtocolFrame,
  type Timers,
} from "@dsh-pi-employee/contracts";

import type { DiagnosticLogger, SafeLogFields } from "@dsh-pi-employee/diagnostics";

import { readBridgeConfig, type BridgeEnvConfig } from "./env.js";
import type {
  BridgeAgentSettledEvent,
  BridgeBeforeAgentStartEvent,
  BridgeConnection,
  BridgeInputEvent,
  BridgeMessageEndEvent,
  BridgePorts,
  BridgeTurnEndEvent,
  BridgeUiPromptEvent,
} from "./ports.js";

export interface CreateBridgeOptions {
  readonly ports: BridgePorts;
  readonly clock: Clock;
  readonly timers: Timers;
  readonly logger?: DiagnosticLogger;
}

export interface Bridge {
  readonly enabled: boolean;
  readonly config?: BridgeEnvConfig;
  dispose(): void;
}

interface PendingInjection {
  readonly intervalId: string;
  readonly messageId: string;
  readonly correlationId: string;
  readonly submittedContent: string;
  ownInputSeen: boolean;
  tainted: boolean;
  timer?: unknown;
}

interface LastAssistantMessage {
  readonly stopReason?: string;
  readonly text: string;
}

interface ActiveDshInterval {
  readonly intervalId: string;
  readonly messageId: string;
  readonly correlationId: string;
  lastAssistant?: LastAssistantMessage;
  outcomeSent: boolean;
}

type SeenMessageState = "deferred" | "pending" | "active" | "terminal";

const INERT_BRIDGE: Bridge = {
  enabled: false,
  dispose() {
    // No side effects when the bridge environment is not valid.
  },
};

function capturedTextInfo(rawText: string | undefined): {
  readonly text: string;
  readonly captureTruncated: boolean;
  readonly hasText: boolean;
} {
  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    return { text: "", captureTruncated: false, hasText: false };
  }
  const truncated = truncateUtf8Scalar(rawText, REPORT_CAPTURE_MAX_BYTES);
  return {
    text: truncated.text,
    captureTruncated: truncated.truncated,
    hasText: true,
  };
}

export function createBridge(options: CreateBridgeOptions): Bridge {
  const config = readBridgeConfig(options.ports.env);
  if (!config) return { ...INERT_BRIDGE };

  let disposed = false;
  let sessionActive = false;
  let sessionGeneration = 0;

  const log = (
    level: "debug" | "info" | "warn",
    eventCode: string,
    fields: SafeLogFields,
  ): void => {
    if (!options.logger) return;
    try {
      options.logger[level](eventCode, fields);
    } catch {
      // Diagnostics failures never affect bridge behavior.
    }
  };
  const baseFields = (): SafeLogFields => ({
    threadId: config.threadId,
    workerInstanceId: config.workerInstanceId,
  });
  let connection: BridgeConnection | undefined;
  let unsubscribeFrame: (() => void) | undefined;
  let unsubscribeClose: (() => void) | undefined;
  const hostUnsubscribers: Array<() => void> = [];

  let seenMessages = new Map<string, SeenMessageState>();
  let pendingInjection: PendingInjection | undefined;
  let activeDsh: ActiveDshInterval | undefined;
  let humanActive = false;
  let ignoredRunActive = false;
  let suppressLateOwnRun = false;

  const clearTimer = (handle: unknown): void => {
    if (handle === undefined) return;
    try {
      options.timers.clearTimeout(handle);
    } catch {
      // Timer may already have fired or been cleared.
    }
  };

  const unsubscribeHostObservers = (): void => {
    for (const unsubscribe of hostUnsubscribers.splice(0)) {
      try {
        unsubscribe();
      } catch {
        // Host listener cleanup is best effort.
      }
    }
  };

  const resetObservationState = (): void => {
    if (pendingInjection) {
      clearTimer(pendingInjection.timer);
      pendingInjection = undefined;
    }
    activeDsh = undefined;
    humanActive = false;
    ignoredRunActive = false;
    suppressLateOwnRun = false;
    seenMessages = new Map<string, SeenMessageState>();
    unsubscribeHostObservers();
  };

  const detachConnection = (closeConnection: boolean): void => {
    const current = connection;
    connection = undefined;
    unsubscribeFrame?.();
    unsubscribeFrame = undefined;
    unsubscribeClose?.();
    unsubscribeClose = undefined;
    if (closeConnection && current) {
      try {
        current.close();
      } catch {
        // Connection teardown is best effort.
      }
    }
  };

  const dropConnection = (target: BridgeConnection): void => {
    if (connection !== target) return;
    sessionGeneration += 1;
    sessionActive = false;
    detachConnection(false);
    resetObservationState();
    try {
      target.close();
    } catch {
      // Connection teardown is best effort.
    }
  };

  const sendFrame = (frame: ProtocolFrame): boolean => {
    const current = connection;
    if (!current) return false;
    try {
      current.send(frame);
      return true;
    } catch {
      dropConnection(current);
      return false;
    }
  };

  const clearPendingTimer = (pending: PendingInjection): void => {
    clearTimer(pending.timer);
    pending.timer = undefined;
  };

  const failPendingInjection = (pending: PendingInjection, lateOwnRun: boolean): void => {
    if (pendingInjection !== pending) return;
    clearPendingTimer(pending);
    pendingInjection = undefined;
    seenMessages.set(pending.messageId, "terminal");
    if (lateOwnRun) suppressLateOwnRun = true;
    log("warn", "pi.task_failed", {
      ...baseFields(),
      intervalId: pending.intervalId,
      messageId: pending.messageId,
      correlationId: pending.correlationId,
      code: "PI_INPUT_FAILED",
      category: "unavailable",
      reason: lateOwnRun ? "confirmation_timeout" : "injection_not_confirmed",
      ok: false,
    });
    sendFrame({
      type: "worker.outcome",
      intervalId: pending.intervalId,
      messageId: pending.messageId,
      workerInstanceId: config.workerInstanceId,
      correlationId: pending.correlationId,
      status: "failed",
      captureTruncated: false,
      diagnostic: reportDiagnostic("PI_INPUT_FAILED"),
    });
  };

  const isBusy = (): boolean => {
    if (pendingInjection || activeDsh || humanActive || ignoredRunActive) return true;
    if (options.ports.isIdle) {
      try {
        return options.ports.isIdle() !== true;
      } catch {
        return true;
      }
    }
    return false;
  };

  const handleTask = (frame: Extract<ProtocolFrame, { type: "worker.task" }>): void => {
    const seen = seenMessages.get(frame.messageId);
    if (seen === "pending" || seen === "active" || seen === "terminal") return;
    if (seen === "deferred" && isBusy()) return;
    if (isBusy()) {
      seenMessages.set(frame.messageId, "deferred");
      log("info", "pi.task_deferred", {
        ...baseFields(),
        intervalId: frame.intervalId,
        messageId: frame.messageId,
        correlationId: frame.correlationId,
        reason: "worker-busy",
        outcome: "deferred",
        ok: true,
      });
      sendFrame({
        type: "worker.taskDeferred",
        intervalId: frame.intervalId,
        messageId: frame.messageId,
        workerInstanceId: config.workerInstanceId,
        reason: "worker-busy",
      });
      return;
    }
    seenMessages.set(frame.messageId, "pending");
    log("info", "pi.task_received", {
      ...baseFields(),
      intervalId: frame.intervalId,
      messageId: frame.messageId,
      correlationId: frame.correlationId,
      outcome: "pending",
      ok: true,
    });
    const pending: PendingInjection = {
      intervalId: frame.intervalId,
      messageId: frame.messageId,
      correlationId: frame.correlationId,
      submittedContent: frame.content,
      ownInputSeen: false,
      tainted: false,
    };
    pendingInjection = pending;
    try {
      pending.timer = options.timers.setTimeout(() => {
        if (pendingInjection !== pending) return;
        failPendingInjection(pending, true);
      }, PI_TASK_CONFIRM_TIMEOUT_MS);
      if (!options.ports.sendUserMessage) {
        throw new Error("PI sendUserMessage is unavailable");
      }
      options.ports.sendUserMessage(frame.content);
    } catch {
      failPendingInjection(pending, false);
    }
  };

  const handleInput = (event: BridgeInputEvent): void => {
    if (!sessionActive || disposed) return;
    if (pendingInjection) {
      if (event.source === "interactive" || event.source === "rpc") {
        pendingInjection.tainted = true;
        failPendingInjection(pendingInjection, false);
        return;
      }
      if (event.source === "extension" && !pendingInjection.ownInputSeen) {
        pendingInjection.ownInputSeen = true;
      }
      return;
    }
    if (activeDsh) return;
    if (event.source === "interactive" || event.source === "rpc") {
      suppressLateOwnRun = false;
    }
  };

  const handleBeforeAgentStart = (event: BridgeBeforeAgentStartEvent): void => {
    if (!sessionActive || disposed) return;
    if (event.messageType !== "user") return;
    if (pendingInjection) {
      const pending = pendingInjection;
      if (pending.ownInputSeen && !pending.tainted) {
        clearPendingTimer(pending);
        pendingInjection = undefined;
        seenMessages.set(pending.messageId, "active");
        activeDsh = {
          intervalId: pending.intervalId,
          messageId: pending.messageId,
          correlationId: pending.correlationId,
          outcomeSent: false,
        };
        log("info", "pi.task_accepted", {
          ...baseFields(),
          intervalId: pending.intervalId,
          messageId: pending.messageId,
          correlationId: pending.correlationId,
          outcome: "accepted",
          ok: true,
        });
        sendFrame({
          type: "worker.taskAccepted",
          intervalId: pending.intervalId,
          messageId: pending.messageId,
          workerInstanceId: config.workerInstanceId,
        });
      }
      return;
    }
    if (activeDsh) return;
    if (ignoredRunActive) return;
    if (suppressLateOwnRun) {
      suppressLateOwnRun = false;
      ignoredRunActive = true;
      return;
    }
    humanActive = true;
  };

  const updateLastAssistant = (message: {
    readonly role: string;
    readonly stopReason?: string;
    readonly text?: string;
  }): void => {
    if (!activeDsh || message.role !== "assistant") return;
    // Classification follows the latest assistant message, but captured output
    // is the last non-empty assistant text in the interval. Tool turns and human
    // follow-ups can emit a later assistant message with empty text.
    const previous = activeDsh.lastAssistant;
    const messageText = typeof message.text === "string" ? message.text : "";
    const hasNonEmptyText = messageText.trim().length > 0;
    const stopReason = message.stopReason ?? previous?.stopReason;
    activeDsh.lastAssistant = {
      ...(stopReason !== undefined ? { stopReason } : {}),
      text: hasNonEmptyText ? messageText : (previous?.text ?? ""),
    };
  };

  const handleMessageEnd = (event: BridgeMessageEndEvent): void => {
    if (!sessionActive || disposed) return;
    updateLastAssistant(event.message);
  };

  const handleTurnEnd = (event: BridgeTurnEndEvent): void => {
    if (!sessionActive || disposed) return;
    updateLastAssistant(event.message);
  };

  const buildOutcomeFrame = (active: ActiveDshInterval, aborted: boolean): ProtocolFrame => {
    const base = {
      type: "worker.outcome" as const,
      intervalId: active.intervalId,
      messageId: active.messageId,
      workerInstanceId: config.workerInstanceId,
      correlationId: active.correlationId,
    };
    const stopReason = active.lastAssistant?.stopReason;
    const text = capturedTextInfo(active.lastAssistant?.text);
    if (stopReason === "error") {
      return {
        ...base,
        status: "failed",
        captureTruncated: false,
        diagnostic: reportDiagnostic("PI_RUNTIME_FAILED"),
      };
    }
    if (aborted || stopReason === "aborted") {
      return {
        ...base,
        status: "aborted",
        ...(text.hasText ? { capturedText: text.text } : {}),
        captureTruncated: text.captureTruncated,
        diagnostic: reportDiagnostic("PI_ABORTED"),
      };
    }
    if (stopReason === "stop" && text.hasText) {
      return {
        ...base,
        status: "completed",
        capturedText: text.text,
        captureTruncated: text.captureTruncated,
      };
    }
    if (active.lastAssistant === undefined || stopReason === "stop") {
      return {
        ...base,
        status: "incomplete",
        captureTruncated: false,
        diagnostic: reportDiagnostic("PI_NO_FINAL_TEXT"),
      };
    }
    return {
      ...base,
      status: "incomplete",
      ...(text.hasText ? { capturedText: text.text } : {}),
      captureTruncated: text.captureTruncated,
      diagnostic: reportDiagnostic("PI_INCOMPLETE_STOP"),
    };
  };

  const handleAgentSettled = (event: BridgeAgentSettledEvent): void => {
    if (!sessionActive || disposed) return;
    const active = activeDsh;
    if (active) {
      if (!active.outcomeSent) {
        active.outcomeSent = true;
        const frame = buildOutcomeFrame(active, event.aborted);
        activeDsh = undefined;
        seenMessages.set(active.messageId, "terminal");
        log("info", "pi.outcome_sent", {
          ...baseFields(),
          intervalId: active.intervalId,
          messageId: active.messageId,
          correlationId: active.correlationId,
          status: frame.type === "worker.outcome" ? frame.status : "failed",
          outcome: frame.type === "worker.outcome" ? frame.status : "failed",
          ok: true,
        });
        sendFrame(frame);
      }
      humanActive = false;
      ignoredRunActive = false;
      suppressLateOwnRun = false;
      return;
    }
    if (ignoredRunActive) {
      ignoredRunActive = false;
      return;
    }
    if (humanActive) {
      humanActive = false;
      log("info", "pi.idle", { ...baseFields(), outcome: "idle", ok: true });
      sendFrame({
        type: "worker.idle",
        workerInstanceId: config.workerInstanceId,
      });
    }
  };

  const handleUiPrompt = (state: "waiting" | "resolved", event: BridgeUiPromptEvent): void => {
    if (!sessionActive || disposed) return;
    log("info", "pi.human_attention", {
      ...baseFields(),
      ...(activeDsh
        ? { intervalId: activeDsh.intervalId, correlationId: activeDsh.correlationId }
        : {}),
      state,
      kind: event.kind,
      ok: true,
    });
    sendFrame({
      type: "worker.humanAttention",
      workerInstanceId: config.workerInstanceId,
      threadId: config.threadId,
      ...(activeDsh ? { intervalId: activeDsh.intervalId } : {}),
      state,
      kind: event.kind,
    });
  };

  const registerHostObservers = (generation: number): void => {
    const active = (): boolean => !disposed && sessionActive && sessionGeneration === generation;
    const subscribe = (registration: () => () => void): void => {
      try {
        const unsubscribe = registration();
        if (typeof unsubscribe === "function") hostUnsubscribers.push(unsubscribe);
      } catch {
        // Missing or failing host hooks leave that observation unavailable.
      }
    };
    if (options.ports.onInput) {
      subscribe(() =>
        options.ports.onInput!((event) => {
          if (active()) handleInput(event);
        }),
      );
    }
    if (options.ports.onBeforeAgentStart) {
      subscribe(() =>
        options.ports.onBeforeAgentStart!((event) => {
          if (active()) handleBeforeAgentStart(event);
        }),
      );
    }
    if (options.ports.onMessageEnd) {
      subscribe(() =>
        options.ports.onMessageEnd!((event) => {
          if (active()) handleMessageEnd(event);
        }),
      );
    }
    if (options.ports.onTurnEnd) {
      subscribe(() =>
        options.ports.onTurnEnd!((event) => {
          if (active()) handleTurnEnd(event);
        }),
      );
    }
    if (options.ports.onAgentSettled) {
      subscribe(() =>
        options.ports.onAgentSettled!((event) => {
          if (active()) handleAgentSettled(event);
        }),
      );
    }
    if (options.ports.onUiPromptStart) {
      subscribe(() =>
        options.ports.onUiPromptStart!((event) => {
          if (active()) handleUiPrompt("waiting", event);
        }),
      );
    }
    if (options.ports.onUiPromptEnd) {
      subscribe(() =>
        options.ports.onUiPromptEnd!((event) => {
          if (active()) handleUiPrompt("resolved", event);
        }),
      );
    }
  };

  const handleFrame = (frame: ProtocolFrame): void => {
    if (!sessionActive || disposed) return;
    if (frame.type === "worker.task") handleTask(frame);
  };

  const handleSessionStart = async (event: {
    readonly sessionId: string;
    readonly cwd: string;
  }): Promise<void> => {
    if (disposed) return;
    const generation = ++sessionGeneration;
    sessionActive = false;
    detachConnection(true);
    resetObservationState();
    sessionActive = true;
    registerHostObservers(generation);
    log("info", "pi.connecting", { ...baseFields(), ok: true });
    let nextConnection: BridgeConnection;
    try {
      nextConnection = await options.ports.connect(config, {
        clock: options.clock,
        timers: options.timers,
      });
    } catch {
      log("warn", "pi.connect_failed", { ...baseFields(), reason: "unavailable", ok: false });
      if (generation === sessionGeneration && !disposed) {
        sessionActive = false;
        resetObservationState();
      }
      return;
    }
    if (disposed || generation !== sessionGeneration || !sessionActive) {
      try {
        nextConnection.close();
      } catch {
        // Connection teardown is best effort.
      }
      return;
    }
    connection = nextConnection;
    log("info", "pi.connected", { ...baseFields(), ok: true });
    unsubscribeFrame = nextConnection.onFrame((frame) => {
      if (generation === sessionGeneration && sessionActive) handleFrame(frame);
    });
    unsubscribeClose = nextConnection.onClose(() => {
      if (connection === nextConnection) {
        log("warn", "pi.disconnected", { ...baseFields(), reason: "connection_closed", ok: false });
        sessionGeneration += 1;
        sessionActive = false;
        detachConnection(false);
        resetObservationState();
      }
    });
    try {
      log("info", "pi.register_sent", { ...baseFields(), ok: true });
      nextConnection.send({
        type: "worker.register",
        threadId: config.threadId,
        workerInstanceId: config.workerInstanceId,
        workerToken: config.workerToken,
        piSessionId: event.sessionId,
        cwd: event.cwd,
      });
    } catch {
      dropConnection(nextConnection);
    }
  };

  const unsubscribeStart = options.ports.onSessionStart((event) => {
    return handleSessionStart(event);
  });

  const unsubscribeShutdown = options.ports.onSessionShutdown(() => {
    sessionGeneration += 1;
    sessionActive = false;
    detachConnection(true);
    resetObservationState();
  });

  return {
    enabled: true,
    config,
    dispose() {
      if (disposed) return;
      disposed = true;
      log("info", "pi.disposed", { ...baseFields(), ok: true });
      sessionGeneration += 1;
      sessionActive = false;
      unsubscribeStart();
      unsubscribeShutdown();
      detachConnection(true);
      resetObservationState();
    },
  };
}
