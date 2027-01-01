import type { ReportDeliverFrame } from "@dsh-pi-employee/contracts";
import type { SafeLogFields } from "@dsh-pi-employee/diagnostics";

export const DSH_PI_REPORT_SOURCE_KIND = "dsh-pi-report" as const;

export interface DshReportContentBlock {
  readonly type: "text";
  readonly text: string;
}

export interface DshReportMessage {
  readonly id: string;
  readonly role: "user";
  readonly content: readonly DshReportContentBlock[];
  readonly source: { readonly kind: typeof DSH_PI_REPORT_SOURCE_KIND };
}

export interface DshInboxMessageLike {
  readonly id?: unknown;
  readonly role?: unknown;
  readonly content?: unknown;
  readonly source?: unknown;
}

export interface DshInboxSnapshot {
  readonly nextTurn: readonly DshInboxMessageLike[];
  readonly nextStep: readonly DshInboxMessageLike[];
}

export interface DshSessionEventLike {
  readonly type: string;
  readonly data?: unknown;
  readonly seq?: unknown;
  readonly time?: unknown;
}

export interface DshSessionLogSnapshotLike {
  readonly events: readonly DshSessionEventLike[];
}

export interface DshReportAgent {
  readonly id: string;
  readonly session: unknown;
}

export type DshReportOutboundFrame =
  | {
      readonly type: "report.ack";
      readonly attemptId: string;
      readonly reportId: string;
      readonly deliveryMessageId: string;
    }
  | {
      readonly type: "report.notDelivered";
      readonly attemptId: string;
      readonly reportId: string;
      readonly deliveryMessageId: string;
      readonly reason: "TARGET_NOT_LIVE";
    }
  | {
      readonly type: "session.available";
      readonly dshSessionIds: string[];
    };

export type DshReportDiagnosticEvent =
  | "report.delivered"
  | "report.deferred"
  | "report.not_delivered"
  | "report.pending_removed_after_accept"
  | "report.restore_wake";

export interface DshReportDeliveryPorts {
  readonly readSession: (dshSessionId: string) => unknown;
  readonly flush: (session: unknown) => Promise<boolean> | boolean;
  readonly agents: {
    readonly list: () => readonly DshReportAgent[] | Promise<readonly DshReportAgent[]>;
    readonly get: (
      dshSessionId: string,
    ) => DshReportAgent | undefined | Promise<DshReportAgent | undefined>;
  };
  readonly isAgentIdle: (agent: DshReportAgent) => boolean;
  readonly readInbox: (agent: DshReportAgent) => DshInboxSnapshot;
  readonly followup: (agent: DshReportAgent, message: DshReportMessage) => void | Promise<void>;
  readonly wake: (agent: DshReportAgent) => void | Promise<void>;
  readonly send: (frame: DshReportOutboundFrame) => void | Promise<void>;
  readonly diagnostic: (event: DshReportDiagnosticEvent, fields: SafeLogFields) => void;
}

export interface DshReportDelivery {
  deliver(frame: ReportDeliverFrame): Promise<void>;
  syncLiveAgents(): Promise<void>;
  onAgentCreated(agent: DshReportAgent): Promise<void>;
  dispose(): void;
}

interface Evidence {
  readonly consumed: boolean;
  readonly inserted: boolean;
}

const SAFE_DIAGNOSTIC_EVENTS = new Set<DshReportDiagnosticEvent>([
  "report.delivered",
  "report.deferred",
  "report.not_delivered",
  "report.pending_removed_after_accept",
  "report.restore_wake",
]);

const SAFE_DIAGNOSTIC_KEYS = new Set<string>([
  "correlationId",
  "threadId",
  "messageId",
  "intervalId",
  "reportId",
  "dshSessionId",
  "attemptId",
  "code",
  "category",
  "state",
  "kind",
  "reason",
  "outcome",
  "retryable",
  "truncated",
  "ok",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPluginMessage(message: unknown): message is { id: string; source: { kind: string } } {
  if (!isRecord(message)) return false;
  if (typeof message.id !== "string" || message.id.length === 0) return false;
  const source = message.source;
  return isRecord(source) && source.kind === DSH_PI_REPORT_SOURCE_KIND;
}

function eventsOf(rawLog: unknown): readonly DshSessionEventLike[] | undefined {
  if (Array.isArray(rawLog)) {
    return rawLog.every((item) => isRecord(item) && typeof item.type === "string")
      ? (rawLog as readonly DshSessionEventLike[])
      : undefined;
  }
  if (!isRecord(rawLog)) return undefined;
  if (
    rawLog.truncated === true ||
    rawLog.complete === false ||
    rawLog.partial === true ||
    rawLog.uncertain === true
  ) {
    return undefined;
  }
  if (!Array.isArray(rawLog.events)) return undefined;
  if (!rawLog.events.every((item) => isRecord(item) && typeof item.type === "string")) {
    return undefined;
  }
  return rawLog.events as readonly DshSessionEventLike[];
}

function findEvidence(events: readonly DshSessionEventLike[], deliveryMessageId: string): Evidence {
  let consumed = false;
  let inserted = false;
  for (const event of events) {
    if (!isRecord(event.data)) continue;
    if (event.type === "user/message") {
      const message = event.data;
      if (isPluginMessage(message) && message.id === deliveryMessageId) consumed = true;
      continue;
    }
    if (event.type === "agent/inbox/spliced") {
      const spliced = event.data;
      const insertedMessages = spliced.inserted;
      if (!Array.isArray(insertedMessages)) continue;
      for (const message of insertedMessages) {
        if (isPluginMessage(message) && message.id === deliveryMessageId) inserted = true;
      }
    }
  }
  return { consumed, inserted };
}

function formatHeader(frame: ReportDeliverFrame): string {
  const lines = [
    "DSH PI report",
    `thread_id: ${frame.threadId}`,
    `report_id: ${frame.reportId}`,
    `interval_id: ${frame.intervalId}`,
    `status: ${frame.status}`,
  ];
  if (frame.diagnostic !== undefined) {
    lines.push(`diagnostic_code: ${frame.diagnostic.code}`);
    lines.push(`diagnostic_summary: ${frame.diagnostic.summary}`);
  }
  lines.push(`truncated: ${frame.truncated ? "true" : "false"}`);
  return lines.join("\n");
}

export function buildDshReportMessage(frame: ReportDeliverFrame): DshReportMessage {
  return {
    id: frame.deliveryMessageId,
    role: "user",
    content: [
      { type: "text", text: formatHeader(frame) },
      { type: "text", text: frame.text },
    ],
    source: { kind: DSH_PI_REPORT_SOURCE_KIND },
  };
}

function inboxContains(inbox: DshInboxSnapshot, deliveryMessageId: string): boolean {
  const check = (messages: readonly DshInboxMessageLike[]): boolean =>
    messages.some((message) => isRecord(message) && message.id === deliveryMessageId);
  return check(inbox.nextTurn) || check(inbox.nextStep);
}

function pluginPendingIds(inbox: DshInboxSnapshot): Set<string> {
  const ids = new Set<string>();
  const collect = (messages: readonly DshInboxMessageLike[]): void => {
    for (const message of messages) {
      if (isPluginMessage(message)) ids.add(message.id);
    }
  };
  collect(inbox.nextTurn);
  collect(inbox.nextStep);
  return ids;
}

export function createDshReportDelivery(ports: DshReportDeliveryPorts): DshReportDelivery {
  let disposed = false;
  const queues = new Map<string, Promise<void>>();
  const wokenPending = new Map<string, Set<string>>();

  const wasWoken = (agentId: string, deliveryMessageId: string): boolean =>
    wokenPending.get(agentId)?.has(deliveryMessageId) === true;

  const markWoken = (agentId: string, deliveryMessageId: string): void => {
    let woken = wokenPending.get(agentId);
    if (woken === undefined) {
      woken = new Set<string>();
      wokenPending.set(agentId, woken);
    }
    woken.add(deliveryMessageId);
  };

  const forgetWoken = (agentId: string, deliveryMessageId: string): void => {
    const woken = wokenPending.get(agentId);
    if (woken === undefined) return;
    woken.delete(deliveryMessageId);
    if (woken.size === 0) wokenPending.delete(agentId);
  };

  const emit = (event: DshReportDiagnosticEvent, fields: SafeLogFields): void => {
    if (!SAFE_DIAGNOSTIC_EVENTS.has(event)) return;
    const safe: Record<string, string | boolean> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (!SAFE_DIAGNOSTIC_KEYS.has(key)) continue;
      if (typeof value === "string" || typeof value === "boolean") safe[key] = value;
    }
    try {
      ports.diagnostic(event, safe);
    } catch {
      // Diagnostic failures must never affect delivery decisions.
    }
  };

  const safeSend = async (frame: DshReportOutboundFrame): Promise<boolean> => {
    if (disposed) return false;
    try {
      await ports.send(frame);
      return true;
    } catch {
      return false;
    }
  };

  const ack = (frame: ReportDeliverFrame, outcome: string): Promise<boolean> =>
    safeSend({
      type: "report.ack",
      attemptId: frame.attemptId,
      reportId: frame.reportId,
      deliveryMessageId: frame.deliveryMessageId,
    }).then((ok) => {
      if (ok) {
        emit("report.delivered", {
          threadId: frame.threadId,
          intervalId: frame.intervalId,
          reportId: frame.reportId,
          dshSessionId: frame.dshSessionId,
          outcome,
          ok: true,
        });
      }
      return ok;
    });

  const notDelivered = (frame: ReportDeliverFrame): Promise<boolean> =>
    safeSend({
      type: "report.notDelivered",
      attemptId: frame.attemptId,
      reportId: frame.reportId,
      deliveryMessageId: frame.deliveryMessageId,
      reason: "TARGET_NOT_LIVE",
    }).then((ok) => {
      if (ok) {
        emit("report.not_delivered", {
          threadId: frame.threadId,
          intervalId: frame.intervalId,
          reportId: frame.reportId,
          dshSessionId: frame.dshSessionId,
          reason: "TARGET_NOT_LIVE",
          outcome: "not_delivered",
          ok: true,
        });
      }
      return ok;
    });

  const deferred = (frame: ReportDeliverFrame, reason: string): void => {
    emit("report.deferred", {
      threadId: frame.threadId,
      intervalId: frame.intervalId,
      reportId: frame.reportId,
      dshSessionId: frame.dshSessionId,
      reason,
      outcome: "deferred",
      ok: false,
    });
  };

  const handleConsumed = async (
    frame: ReportDeliverFrame,
    agent: DshReportAgent | undefined,
  ): Promise<void> => {
    if (agent !== undefined) {
      let flushed: unknown;
      try {
        flushed = await ports.flush(agent.session);
      } catch {
        deferred(frame, "flush_failed");
        return;
      }
      if (disposed) return;
      if (flushed !== true) {
        deferred(frame, "flush_not_confirmed");
        return;
      }
    }
    if (disposed) return;
    const acked = await ack(frame, agent === undefined ? "cold_consumed" : "consumed");
    if (acked && agent !== undefined) forgetWoken(agent.id, frame.deliveryMessageId);
  };

  const handleInserted = async (
    frame: ReportDeliverFrame,
    agent: DshReportAgent | undefined,
  ): Promise<void> => {
    if (agent === undefined) {
      if (disposed) return;
      await notDelivered(frame);
      return;
    }
    let flushed: unknown;
    try {
      flushed = await ports.flush(agent.session);
    } catch {
      deferred(frame, "flush_failed");
      return;
    }
    if (disposed) return;
    if (flushed !== true) {
      deferred(frame, "flush_not_confirmed");
      return;
    }
    let inbox: DshInboxSnapshot;
    try {
      inbox = ports.readInbox(agent);
    } catch {
      deferred(frame, "inbox_unreadable");
      return;
    }
    if (disposed) return;
    if (inboxContains(inbox, frame.deliveryMessageId)) {
      let idle: boolean;
      try {
        idle = ports.isAgentIdle(agent);
      } catch {
        deferred(frame, "idle_unavailable");
        return;
      }
      if (idle) {
        if (wasWoken(agent.id, frame.deliveryMessageId)) {
          await ack(frame, "inserted_idle_already_woken");
          return;
        }
        try {
          await ports.wake(agent);
        } catch {
          deferred(frame, "wake_failed");
          return;
        }
        if (disposed) return;
        markWoken(agent.id, frame.deliveryMessageId);
        emit("report.restore_wake", {
          threadId: frame.threadId,
          intervalId: frame.intervalId,
          reportId: frame.reportId,
          dshSessionId: frame.dshSessionId,
          outcome: "woke",
          kind: "pending_inbox",
        });
        await ack(frame, "inserted_idle_wake");
        return;
      }
      await ack(frame, "inserted_busy");
      return;
    }
    forgetWoken(agent.id, frame.deliveryMessageId);
    const removedOk = await ack(frame, "pending_removed");
    if (removedOk) {
      emit("report.pending_removed_after_accept", {
        threadId: frame.threadId,
        intervalId: frame.intervalId,
        reportId: frame.reportId,
        dshSessionId: frame.dshSessionId,
        outcome: "acked_after_removal",
      });
    }
  };

  const handleNoEvidence = async (
    frame: ReportDeliverFrame,
    agent: DshReportAgent | undefined,
    rechecked: boolean,
  ): Promise<void> => {
    if (agent === undefined) {
      if (disposed) return;
      await notDelivered(frame);
      return;
    }
    if (!rechecked) {
      let rawLog: unknown;
      try {
        rawLog = await ports.readSession(frame.dshSessionId);
      } catch {
        deferred(frame, "read_failed");
        return;
      }
      if (disposed) return;
      const events = eventsOf(rawLog);
      if (events === undefined) {
        deferred(frame, "read_uncertain");
        return;
      }
      const evidence = findEvidence(events, frame.deliveryMessageId);
      if (evidence.consumed) {
        await handleConsumed(frame, agent);
        return;
      }
      if (evidence.inserted) {
        await handleInserted(frame, agent);
        return;
      }
    }
    if (disposed) return;
    const message = buildDshReportMessage(frame);
    try {
      await ports.followup(agent, message);
    } catch {
      deferred(frame, "followup_failed");
      return;
    }
    if (disposed) return;
    let stillLive: DshReportAgent | undefined;
    try {
      stillLive = await ports.agents.get(frame.dshSessionId);
    } catch {
      deferred(frame, "agent_lookup_failed");
      return;
    }
    if (disposed) return;
    if (stillLive === undefined) {
      deferred(frame, "agent_missing");
      return;
    }
    let flushed: unknown;
    try {
      flushed = await ports.flush(agent.session);
    } catch {
      deferred(frame, "flush_failed");
      return;
    }
    if (disposed) return;
    if (flushed !== true) {
      deferred(frame, "flush_not_confirmed");
      return;
    }
    if (disposed) return;
    let liveAfterFlush: DshReportAgent | undefined;
    try {
      liveAfterFlush = await ports.agents.get(frame.dshSessionId);
    } catch {
      deferred(frame, "agent_lookup_failed");
      return;
    }
    if (disposed) return;
    if (liveAfterFlush === undefined) {
      deferred(frame, "agent_missing");
      return;
    }
    await ack(frame, "followup");
  };

  const runDeliver = async (frame: ReportDeliverFrame): Promise<void> => {
    if (disposed) return;
    let rawLog: unknown;
    try {
      rawLog = await ports.readSession(frame.dshSessionId);
    } catch {
      deferred(frame, "read_failed");
      return;
    }
    if (disposed) return;
    const events = eventsOf(rawLog);
    if (events === undefined) {
      deferred(frame, "read_uncertain");
      return;
    }
    const evidence = findEvidence(events, frame.deliveryMessageId);
    if (!evidence.consumed && !evidence.inserted) {
      // None branch still needs live lookup before deciding notDelivered.
    }
    let agent: DshReportAgent | undefined;
    try {
      const found = await ports.agents.get(frame.dshSessionId);
      agent = found ?? undefined;
    } catch {
      deferred(frame, "agent_lookup_failed");
      return;
    }
    if (disposed) return;
    if (evidence.consumed) {
      await handleConsumed(frame, agent);
      return;
    }
    if (evidence.inserted) {
      await handleInserted(frame, agent);
      return;
    }
    await handleNoEvidence(frame, agent, false);
  };

  const deliver = async (frame: ReportDeliverFrame): Promise<void> => {
    if (disposed) return;
    const key = `${frame.dshSessionId}\u0000${frame.deliveryMessageId}`;
    const previous = queues.get(key) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(() => runDeliver(frame));
    queues.set(key, task);
    try {
      await task;
    } finally {
      if (queues.get(key) === task) queues.delete(key);
    }
  };

  const checkRestore = async (agent: DshReportAgent): Promise<void> => {
    if (disposed) return;
    let inbox: DshInboxSnapshot;
    try {
      inbox = ports.readInbox(agent);
    } catch {
      return;
    }
    const pendingIds = pluginPendingIds(inbox);
    const woken = wokenPending.get(agent.id);
    if (pendingIds.size === 0) {
      if (woken !== undefined) wokenPending.delete(agent.id);
      return;
    }
    if (woken !== undefined) {
      for (const id of [...woken]) {
        if (!pendingIds.has(id)) woken.delete(id);
      }
    }
    const hasUnwoken = [...pendingIds].some((id) => woken === undefined || !woken.has(id));
    if (!hasUnwoken) return;
    let idle: boolean;
    try {
      idle = ports.isAgentIdle(agent);
    } catch {
      return;
    }
    if (!idle) return;
    try {
      await ports.wake(agent);
    } catch {
      return;
    }
    if (disposed) return;
    for (const id of pendingIds) {
      markWoken(agent.id, id);
      woken?.add(id);
    }
    emit("report.restore_wake", {
      dshSessionId: agent.id,
      outcome: "woke",
      kind: "restore_check",
    });
  };

  const listAgents = async (): Promise<readonly DshReportAgent[]> => {
    const listed = await ports.agents.list();
    if (!Array.isArray(listed)) return [];
    return listed.filter(
      (agent): agent is DshReportAgent =>
        typeof agent === "object" &&
        agent !== null &&
        typeof (agent as { readonly id?: unknown }).id === "string",
    );
  };

  const sendSnapshot = async (extraAgent?: DshReportAgent): Promise<void> => {
    if (disposed) return;
    const agents = await listAgents();
    const ids = new Set<string>();
    for (const agent of agents) {
      if (typeof agent?.id === "string" && agent.id.length > 0) ids.add(agent.id);
    }
    if (extraAgent !== undefined && typeof extraAgent.id === "string" && extraAgent.id.length > 0) {
      ids.add(extraAgent.id);
    }
    if (disposed) return;
    await safeSend({ type: "session.available", dshSessionIds: [...ids] });
  };

  const syncLiveAgents = async (): Promise<void> => {
    if (disposed) return;
    const agents = await listAgents();
    for (const agent of agents) {
      if (disposed) return;
      await checkRestore(agent);
    }
    if (disposed) return;
    await sendSnapshot();
  };

  const onAgentCreated = async (agent: DshReportAgent): Promise<void> => {
    if (disposed) return;
    await checkRestore(agent);
    if (disposed) return;
    await sendSnapshot(agent);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    queues.clear();
    wokenPending.clear();
  };

  return { deliver, syncLiveAgents, onAgentCreated, dispose };
}
