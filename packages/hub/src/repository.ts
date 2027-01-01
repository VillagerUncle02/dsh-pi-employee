import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  REPORT_CAPTURE_MAX_BYTES,
  REPORT_DELIVERY_MAX_BYTES,
  fail,
  isDiagnosticAllowedForStatus,
  ok,
  reportDiagnostic,
  truncateUtf8Scalar,
  utf8ByteLength,
  type Clock,
  type Failure,
  type HumanAttentionKind,
  type ReportDiagnostic,
  type Result,
  type TerminalStatus,
} from "@dsh-pi-employee/contracts";

export type DispatchState = "queued" | "offered" | "injected" | "closed";

export type IntervalState =
  | "queued"
  | "running"
  | "waiting_human"
  | "completed"
  | "incomplete"
  | "failed"
  | "aborted"
  | "interrupted";

export const NON_TERMINAL_STATES = ["queued", "running", "waiting_human"] as const;

export type NonTerminalState = (typeof NON_TERMINAL_STATES)[number];

export interface ThreadRow {
  readonly thread_id: string;
  readonly dsh_session_id: string;
  readonly pi_session_id: string | null;
  readonly cwd: string;
  readonly ownership: string;
  readonly status: string;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface MessageRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly correlation_id: string;
  readonly kind: string;
  readonly content: string;
  readonly description: string | null;
  readonly dispatch_state: DispatchState;
  readonly accepted_at: number;
  readonly updated_at: number;
}

export interface IntervalRow {
  readonly interval_id: string;
  readonly thread_id: string;
  readonly message_id: string;
  readonly correlation_id: string;
  readonly state: IntervalState;
  readonly worker_instance_id: string | null;
  readonly created_at: number;
  readonly started_at: number | null;
  readonly terminal_at: number | null;
  readonly attention_kind: HumanAttentionKind | null;
}

export interface ReportRow {
  readonly report_id: string;
  readonly interval_id: string;
  readonly thread_id: string;
  readonly source_message_id: string;
  readonly delivery_message_id: string;
  readonly correlation_id: string;
  readonly status: TerminalStatus;
  readonly body: string;
  readonly truncated: number;
  readonly diagnostic_code: string | null;
  readonly diagnostic_summary: string | null;
  readonly created_at: number;
  readonly delivered_at: number | null;
}

export interface AcceptedDelegation {
  readonly threadId: string;
  readonly messageId: string;
  readonly intervalId: string;
  readonly status: "accepted";
  readonly created: boolean;
}

export interface TransitionResult {
  readonly outcome: "applied" | "idempotent" | "ignored";
  readonly reason?: string;
}

export interface AcceptDelegationInput {
  readonly messageId: string;
  readonly correlationId: string;
  readonly dshSessionId: string;
  readonly workdir: string;
  readonly content: string;
  readonly description?: string;
}

export interface OutcomeInput {
  readonly intervalId: string;
  readonly messageId: string;
  readonly workerInstanceId: string;
  readonly correlationId: string;
  readonly status: TerminalStatus;
  readonly capturedText?: string;
  readonly captureTruncated: boolean;
  readonly diagnostic?: ReportDiagnostic;
}

export interface WorkerFailureInput {
  readonly threadId: string;
  readonly workerInstanceId: string;
  readonly diagnostic: ReportDiagnostic;
  readonly capturedText?: string;
  readonly captureTruncated?: boolean;
}

export interface HumanAttentionInput {
  readonly workerInstanceId: string;
  readonly threadId: string;
  readonly intervalId?: string;
  readonly state: "waiting" | "resolved";
  readonly kind: HumanAttentionKind;
}

export interface RecoveryResult {
  readonly reports: readonly ReportRow[];
}

export interface HubRepositoryOptions {
  readonly clock: Clock;
  readonly newId?: () => string;
}

type Row = Record<string, unknown>;

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return "";
}

function nullableText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return null;
}

function asThread(row: Row): ThreadRow {
  return {
    thread_id: text(row.thread_id),
    dsh_session_id: text(row.dsh_session_id),
    pi_session_id: nullableText(row.pi_session_id),
    cwd: text(row.cwd),
    ownership: text(row.ownership),
    status: text(row.status),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

function asMessage(row: Row): MessageRow {
  return {
    message_id: text(row.message_id),
    thread_id: text(row.thread_id),
    correlation_id: text(row.correlation_id),
    kind: text(row.kind),
    content: text(row.content),
    description: nullableText(row.description),
    dispatch_state: text(row.dispatch_state) as DispatchState,
    accepted_at: Number(row.accepted_at),
    updated_at: Number(row.updated_at),
  };
}

function asInterval(row: Row): IntervalRow {
  return {
    interval_id: text(row.interval_id),
    thread_id: text(row.thread_id),
    message_id: text(row.message_id),
    correlation_id: text(row.correlation_id),
    state: text(row.state) as IntervalState,
    worker_instance_id: nullableText(row.worker_instance_id),
    created_at: Number(row.created_at),
    started_at: row.started_at === null ? null : Number(row.started_at),
    terminal_at: row.terminal_at === null ? null : Number(row.terminal_at),
    attention_kind:
      row.attention_kind === null || row.attention_kind === undefined
        ? null
        : (text(row.attention_kind) as HumanAttentionKind),
  };
}

function asReport(row: Row): ReportRow {
  return {
    report_id: text(row.report_id),
    interval_id: text(row.interval_id),
    thread_id: text(row.thread_id),
    source_message_id: text(row.source_message_id),
    delivery_message_id: text(row.delivery_message_id),
    correlation_id: text(row.correlation_id),
    status: text(row.status) as TerminalStatus,
    body: text(row.body),
    truncated: Number(row.truncated),
    diagnostic_code: nullableText(row.diagnostic_code),
    diagnostic_summary: nullableText(row.diagnostic_summary),
    created_at: Number(row.created_at),
    delivered_at: row.delivered_at === null ? null : Number(row.delivered_at),
  };
}

function isTerminalState(state: IntervalState): boolean {
  return !(NON_TERMINAL_STATES as readonly string[]).includes(state);
}

export class HubRepository {
  private readonly db: DatabaseSync;
  private readonly clock: Clock;
  private readonly newId: () => string;

  constructor(db: DatabaseSync, options: HubRepositoryOptions) {
    this.db = db;
    this.clock = options.clock;
    this.newId = options.newId ?? randomUUID;
  }

  acceptDelegation(input: AcceptDelegationInput): Result<AcceptedDelegation> {
    if (input.content.trim().length === 0) {
      return fail("INVALID_INPUT", { field: "content" });
    }
    if (!path.isAbsolute(input.workdir)) {
      return fail("INVALID_WORKDIR");
    }
    if (input.messageId.length === 0 || input.dshSessionId.length === 0) {
      return fail("INVALID_INPUT");
    }
    const existing = this.findDelegation(input.messageId);
    if (existing) {
      const samePayload =
        existing.message.content === input.content &&
        existing.thread.cwd === input.workdir &&
        existing.thread.dsh_session_id === input.dshSessionId &&
        existing.message.description === (input.description ?? null) &&
        existing.message.correlation_id === input.correlationId;
      if (!samePayload) {
        return fail("DELEGATION_CONFLICT");
      }
      return ok({
        threadId: existing.thread.thread_id,
        messageId: existing.message.message_id,
        intervalId: existing.interval.interval_id,
        status: "accepted",
        created: false,
      });
    }
    const now = this.clock.now();
    const threadId = this.newId();
    const intervalId = this.newId();
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .prepare(
            "INSERT INTO threads (thread_id, dsh_session_id, pi_session_id, cwd, ownership, status, created_at, updated_at) VALUES (?, ?, NULL, ?, 'hub-managed', 'active', ?, ?)",
          )
          .run(threadId, input.dshSessionId, input.workdir, now, now);
        this.db
          .prepare(
            "INSERT INTO messages (message_id, thread_id, correlation_id, kind, content, description, dispatch_state, accepted_at, updated_at) VALUES (?, ?, ?, 'text', ?, ?, 'queued', ?, ?)",
          )
          .run(
            input.messageId,
            threadId,
            input.correlationId,
            input.content,
            input.description ?? null,
            now,
            now,
          );
        this.db
          .prepare(
            "INSERT INTO interval_runs (interval_id, thread_id, message_id, correlation_id, state, created_at) VALUES (?, ?, ?, ?, 'queued', ?)",
          )
          .run(intervalId, threadId, input.messageId, input.correlationId, now);
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch {
      return fail("INTERNAL");
    }
    return ok({
      threadId,
      messageId: input.messageId,
      intervalId,
      status: "accepted",
      created: true,
    });
  }

  findDelegation(
    messageId: string,
  ):
    | { readonly thread: ThreadRow; readonly message: MessageRow; readonly interval: IntervalRow }
    | undefined {
    const row = this.db
      .prepare(
        `SELECT t.*, m.message_id AS m_message_id, m.correlation_id AS m_correlation_id,
                m.kind AS m_kind, m.content AS m_content, m.description AS m_description,
                m.dispatch_state AS m_dispatch_state, m.accepted_at AS m_accepted_at,
                m.updated_at AS m_updated_at,
                i.interval_id AS i_interval_id, i.state AS i_state,
                i.worker_instance_id AS i_worker_instance_id, i.created_at AS i_created_at,
                i.started_at AS i_started_at, i.terminal_at AS i_terminal_at,
                i.attention_kind AS i_attention_kind
         FROM messages m
         JOIN threads t ON t.thread_id = m.thread_id
         JOIN interval_runs i ON i.message_id = m.message_id
         WHERE m.message_id = ?`,
      )
      .get(messageId) as Row | undefined;
    if (!row) return undefined;
    const thread = asThread(row);
    const message: MessageRow = {
      ...asMessage(row),
      message_id: text(row.m_message_id),
      thread_id: text(row.thread_id),
      correlation_id: text(row.m_correlation_id),
      kind: text(row.m_kind),
      content: text(row.m_content),
      description: nullableText(row.m_description),
      dispatch_state: text(row.m_dispatch_state) as DispatchState,
      accepted_at: Number(row.m_accepted_at),
      updated_at: Number(row.m_updated_at),
    };
    const interval: IntervalRow = {
      interval_id: text(row.i_interval_id),
      thread_id: text(row.thread_id),
      message_id: text(row.m_message_id),
      correlation_id: text(row.m_correlation_id),
      state: text(row.i_state) as IntervalState,
      worker_instance_id: nullableText(row.i_worker_instance_id),
      created_at: Number(row.i_created_at),
      started_at: row.i_started_at === null ? null : Number(row.i_started_at),
      terminal_at: row.i_terminal_at === null ? null : Number(row.i_terminal_at),
      attention_kind:
        row.i_attention_kind === null || row.i_attention_kind === undefined
          ? null
          : (text(row.i_attention_kind) as HumanAttentionKind),
    };
    return { thread, message, interval };
  }

  getThread(threadId: string): ThreadRow | undefined {
    const row = this.db.prepare("SELECT * FROM threads WHERE thread_id = ?").get(threadId) as
      Row | undefined;
    return row ? asThread(row) : undefined;
  }

  getMessage(messageId: string): MessageRow | undefined {
    const row = this.db.prepare("SELECT * FROM messages WHERE message_id = ?").get(messageId) as
      Row | undefined;
    return row ? asMessage(row) : undefined;
  }

  getInterval(intervalId: string): IntervalRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM interval_runs WHERE interval_id = ?")
      .get(intervalId) as Row | undefined;
    return row ? asInterval(row) : undefined;
  }

  getIntervalByThread(threadId: string): IntervalRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM interval_runs WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(threadId) as Row | undefined;
    return row ? asInterval(row) : undefined;
  }

  getMessageByThread(threadId: string): MessageRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM messages WHERE thread_id = ? ORDER BY accepted_at DESC LIMIT 1")
      .get(threadId) as Row | undefined;
    return row ? asMessage(row) : undefined;
  }

  getQueuedTaskForThread(
    threadId: string,
  ): { readonly message: MessageRow; readonly interval: IntervalRow } | undefined {
    const message = this.db
      .prepare(
        "SELECT * FROM messages WHERE thread_id = ? AND dispatch_state = 'queued' ORDER BY accepted_at ASC LIMIT 1",
      )
      .get(threadId) as Row | undefined;
    if (!message) return undefined;
    const interval = this.db
      .prepare(
        "SELECT * FROM interval_runs WHERE message_id = ? AND thread_id = ? AND state = 'queued' LIMIT 1",
      )
      .get(String(message.message_id), threadId) as Row | undefined;
    if (!interval) return undefined;
    return { message: asMessage(message), interval: asInterval(interval) };
  }

  getReport(reportId: string): ReportRow | undefined {
    const row = this.db.prepare("SELECT * FROM reports WHERE report_id = ?").get(reportId) as
      Row | undefined;
    return row ? asReport(row) : undefined;
  }

  getReportByInterval(intervalId: string): ReportRow | undefined {
    const row = this.db.prepare("SELECT * FROM reports WHERE interval_id = ?").get(intervalId) as
      Row | undefined;
    return row ? asReport(row) : undefined;
  }

  listPendingReports(): ReportRow[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM reports WHERE delivered_at IS NULL ORDER BY created_at ASC, report_id ASC",
        )
        .all() as Row[]
    ).map(asReport);
  }

  listActiveIntervals(): IntervalRow[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM interval_runs WHERE state IN ('queued','running','waiting_human') ORDER BY created_at ASC",
        )
        .all() as Row[]
    ).map(asInterval);
  }

  hasActiveIntervals(): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS present FROM interval_runs WHERE state IN ('queued','running','waiting_human') LIMIT 1",
      )
      .get() as Row | undefined;
    return row !== undefined;
  }

  setPiSessionId(threadId: string, piSessionId: string): void {
    this.db
      .prepare("UPDATE threads SET pi_session_id = ?, updated_at = ? WHERE thread_id = ?")
      .run(piSessionId, this.clock.now(), threadId);
  }

  setThreadRetired(threadId: string): void {
    this.db
      .prepare("UPDATE threads SET status = 'retired', updated_at = ? WHERE thread_id = ?")
      .run(this.clock.now(), threadId);
  }

  markTaskOffered(
    intervalId: string,
    messageId: string,
    workerInstanceId?: string,
  ): TransitionResult {
    const interval = this.getInterval(intervalId);
    const message = this.getMessage(messageId);
    if (!interval || !message) return { outcome: "ignored", reason: "not_found" };
    if (interval.message_id !== message.message_id || interval.thread_id !== message.thread_id) {
      return { outcome: "ignored", reason: "mismatch" };
    }
    if (message.dispatch_state === "offered" && interval.state === "queued") {
      return { outcome: "idempotent" };
    }
    if (message.dispatch_state !== "queued" || interval.state !== "queued") {
      return { outcome: "ignored", reason: "invalid_state" };
    }
    const now = this.clock.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db
        .prepare(
          "UPDATE messages SET dispatch_state = 'offered', updated_at = ? WHERE message_id = ? AND dispatch_state = 'queued'",
        )
        .run(now, messageId);
      if (Number(result.changes) !== 1) {
        this.db.exec("ROLLBACK");
        return { outcome: "ignored", reason: "invalid_state" };
      }
      if (workerInstanceId) {
        this.db
          .prepare(
            "UPDATE interval_runs SET worker_instance_id = ? WHERE interval_id = ? AND worker_instance_id IS NULL",
          )
          .run(workerInstanceId, intervalId);
      }
      this.db.exec("COMMIT");
    } catch {
      this.db.exec("ROLLBACK");
      throw new Error("markTaskOffered transaction failed");
    }
    return { outcome: "applied" };
  }

  recordTaskAccepted(
    intervalId: string,
    messageId: string,
    workerInstanceId: string,
  ): TransitionResult {
    const interval = this.getInterval(intervalId);
    const message = this.getMessage(messageId);
    if (!interval || !message) return { outcome: "ignored", reason: "not_found" };
    if (interval.message_id !== message.message_id || interval.thread_id !== message.thread_id) {
      return { outcome: "ignored", reason: "mismatch" };
    }
    if (interval.worker_instance_id !== null && interval.worker_instance_id !== workerInstanceId) {
      return { outcome: "ignored", reason: "worker_mismatch" };
    }
    if (isTerminalState(interval.state) || message.dispatch_state === "closed") {
      return { outcome: "ignored", reason: "terminal" };
    }
    if (
      message.dispatch_state === "injected" &&
      (interval.state === "running" || interval.state === "waiting_human")
    ) {
      return { outcome: "idempotent" };
    }
    if (message.dispatch_state !== "offered" || interval.state !== "queued") {
      return { outcome: "ignored", reason: "invalid_state" };
    }
    const now = this.clock.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "UPDATE messages SET dispatch_state = 'injected', updated_at = ? WHERE message_id = ? AND dispatch_state = 'offered'",
        )
        .run(now, messageId);
      this.db
        .prepare(
          "UPDATE interval_runs SET state = 'running', started_at = ?, worker_instance_id = ? WHERE interval_id = ? AND state = 'queued'",
        )
        .run(now, workerInstanceId, intervalId);
      this.db.exec("COMMIT");
    } catch {
      this.db.exec("ROLLBACK");
      throw new Error("recordTaskAccepted transaction failed");
    }
    return { outcome: "applied" };
  }

  recordTaskDeferred(
    intervalId: string,
    messageId: string,
    workerInstanceId: string,
  ): TransitionResult {
    const interval = this.getInterval(intervalId);
    const message = this.getMessage(messageId);
    if (!interval || !message) return { outcome: "ignored", reason: "not_found" };
    if (interval.message_id !== message.message_id || interval.thread_id !== message.thread_id) {
      return { outcome: "ignored", reason: "mismatch" };
    }
    if (interval.worker_instance_id !== null && interval.worker_instance_id !== workerInstanceId) {
      return { outcome: "ignored", reason: "worker_mismatch" };
    }
    if (isTerminalState(interval.state) || message.dispatch_state === "closed") {
      return { outcome: "ignored", reason: "terminal" };
    }
    if (message.dispatch_state === "queued" && interval.state === "queued") {
      return { outcome: "idempotent" };
    }
    if (message.dispatch_state !== "offered" || interval.state !== "queued") {
      return { outcome: "ignored", reason: "invalid_state" };
    }
    const now = this.clock.now();
    const result = this.db
      .prepare(
        "UPDATE messages SET dispatch_state = 'queued', updated_at = ? WHERE message_id = ? AND dispatch_state = 'offered'",
      )
      .run(now, messageId);
    return Number(result.changes) === 1
      ? { outcome: "applied" }
      : { outcome: "ignored", reason: "invalid_state" };
  }

  recordHumanAttention(input: HumanAttentionInput): TransitionResult {
    if (!input.intervalId) {
      return { outcome: "ignored", reason: "no_interval" };
    }
    const interval = this.getInterval(input.intervalId);
    if (!interval) return { outcome: "ignored", reason: "not_found" };
    const message = this.getMessage(interval.message_id);
    if (!message) return { outcome: "ignored", reason: "not_found" };
    if (interval.thread_id !== input.threadId) {
      return { outcome: "ignored", reason: "thread_mismatch" };
    }
    if (
      interval.worker_instance_id !== null &&
      interval.worker_instance_id !== input.workerInstanceId
    ) {
      return { outcome: "ignored", reason: "worker_mismatch" };
    }
    if (isTerminalState(interval.state) || message.dispatch_state === "closed") {
      return { outcome: "ignored", reason: "terminal" };
    }
    const isInjected = message.dispatch_state === "injected";
    if (input.state === "waiting") {
      if (interval.state === "waiting_human") {
        return { outcome: "idempotent" };
      }
      if (interval.state !== "running" || !isInjected) {
        return { outcome: "ignored", reason: "invalid_state" };
      }
      const result = this.db
        .prepare(
          "UPDATE interval_runs SET state = 'waiting_human', attention_kind = ? WHERE interval_id = ? AND state = 'running'",
        )
        .run(input.kind, interval.interval_id);
      return Number(result.changes) === 1
        ? { outcome: "applied" }
        : { outcome: "ignored", reason: "invalid_state" };
    }
    if (interval.state === "running" && isInjected) {
      return { outcome: "idempotent" };
    }
    if (interval.state !== "waiting_human" || !isInjected) {
      return { outcome: "ignored", reason: "invalid_state" };
    }
    const result = this.db
      .prepare(
        "UPDATE interval_runs SET state = 'running', attention_kind = NULL WHERE interval_id = ? AND state = 'waiting_human'",
      )
      .run(interval.interval_id);
    return Number(result.changes) === 1
      ? { outcome: "applied" }
      : { outcome: "ignored", reason: "invalid_state" };
  }

  recordOutcome(input: OutcomeInput): Result<ReportRow> {
    const interval = this.getInterval(input.intervalId);
    const message = this.getMessage(input.messageId);
    if (!interval || !message) return fail("THREAD_NOT_FOUND");
    if (interval.message_id !== message.message_id || interval.thread_id !== message.thread_id) {
      return fail("PROTOCOL_ERROR", { issue: "task_mismatch" });
    }
    if (interval.correlation_id !== input.correlationId) {
      return fail("PROTOCOL_ERROR", { issue: "correlation_mismatch" });
    }
    if (
      interval.worker_instance_id !== null &&
      interval.worker_instance_id !== input.workerInstanceId
    ) {
      return fail("PROTOCOL_ERROR", { issue: "worker_mismatch" });
    }
    if (isTerminalState(interval.state) || message.dispatch_state === "closed") {
      return fail("PROTOCOL_ERROR", { issue: "terminal" });
    }
    if (input.status === "completed") {
      if (input.diagnostic !== undefined) {
        return fail("PROTOCOL_ERROR", { issue: "unexpected_diagnostic" });
      }
    } else {
      if (!input.diagnostic) {
        return fail("PROTOCOL_ERROR", { issue: "missing_diagnostic" });
      }
      if (!isDiagnosticAllowedForStatus(input.status, input.diagnostic)) {
        return fail("PROTOCOL_ERROR", { issue: "invalid_diagnostic" });
      }
    }
    const normalEligible =
      interval.state === "running" &&
      message.dispatch_state === "injected" &&
      interval.worker_instance_id !== null;
    const offeredFailureEligible =
      interval.state === "queued" &&
      message.dispatch_state === "offered" &&
      input.status === "failed" &&
      input.diagnostic?.code === "PI_INPUT_FAILED";
    if (!normalEligible && !offeredFailureEligible) {
      return fail("PROTOCOL_ERROR", { issue: "invalid_state" });
    }
    const rawCapture = input.capturedText ?? "";
    const storedText = truncateUtf8Scalar(rawCapture, REPORT_CAPTURE_MAX_BYTES);
    const body = storedText.text;
    const truncated =
      input.captureTruncated ||
      storedText.truncated ||
      utf8ByteLength(body) > REPORT_DELIVERY_MAX_BYTES;
    const now = this.clock.now();
    const reportId = this.newId();
    const deliveryMessageId = this.newId();
    const diagnostic = input.diagnostic;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .prepare("UPDATE interval_runs SET state = ?, terminal_at = ? WHERE interval_id = ?")
          .run(input.status, now, interval.interval_id);
        this.db
          .prepare(
            "UPDATE messages SET dispatch_state = 'closed', updated_at = ? WHERE message_id = ?",
          )
          .run(now, message.message_id);
        this.db
          .prepare(
            `INSERT INTO reports (report_id, interval_id, thread_id, source_message_id, delivery_message_id, correlation_id, status, body, truncated, diagnostic_code, diagnostic_summary, created_at, delivered_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            reportId,
            interval.interval_id,
            interval.thread_id,
            message.message_id,
            deliveryMessageId,
            interval.correlation_id,
            input.status,
            body,
            truncated ? 1 : 0,
            diagnostic?.code ?? null,
            diagnostic?.summary ?? null,
            now,
          );
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch {
      return fail("INTERNAL");
    }
    const report = this.getReport(reportId);
    if (!report) return fail("INTERNAL");
    return ok(report);
  }

  recordWorkerFailure(input: WorkerFailureInput): Result<ReportRow | undefined> {
    if (!isDiagnosticAllowedForStatus("failed", input.diagnostic)) {
      return fail("PROTOCOL_ERROR", { issue: "invalid_diagnostic" });
    }
    const interval = this.getIntervalByThread(input.threadId);
    if (!interval) return ok(undefined);
    if (this.getReportByInterval(interval.interval_id)) return ok(undefined);
    if (isTerminalState(interval.state)) return ok(undefined);
    if (
      interval.worker_instance_id !== null &&
      interval.worker_instance_id !== input.workerInstanceId
    ) {
      return ok(undefined);
    }
    const message = this.getMessage(interval.message_id);
    if (!message) return fail("THREAD_NOT_FOUND");
    const rawCapture = input.capturedText ?? "";
    const storedText = truncateUtf8Scalar(rawCapture, REPORT_CAPTURE_MAX_BYTES);
    const body = storedText.text;
    const truncated =
      (input.captureTruncated ?? false) ||
      storedText.truncated ||
      utf8ByteLength(body) > REPORT_DELIVERY_MAX_BYTES;
    const now = this.clock.now();
    const reportId = this.newId();
    const deliveryMessageId = this.newId();
    const diagnostic = input.diagnostic;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const updated = this.db
          .prepare(
            "UPDATE interval_runs SET state = 'failed', terminal_at = ?, attention_kind = NULL, worker_instance_id = COALESCE(worker_instance_id, ?) WHERE interval_id = ? AND state IN ('queued','running','waiting_human')",
          )
          .run(now, input.workerInstanceId, interval.interval_id);
        if (Number(updated.changes) !== 1) {
          this.db.exec("ROLLBACK");
          return ok(undefined);
        }
        this.db
          .prepare(
            "UPDATE messages SET dispatch_state = 'closed', updated_at = ? WHERE message_id = ?",
          )
          .run(now, message.message_id);
        this.db
          .prepare(
            `INSERT INTO reports (report_id, interval_id, thread_id, source_message_id, delivery_message_id, correlation_id, status, body, truncated, diagnostic_code, diagnostic_summary, created_at, delivered_at)
             VALUES (?, ?, ?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            reportId,
            interval.interval_id,
            interval.thread_id,
            message.message_id,
            deliveryMessageId,
            interval.correlation_id,
            body,
            truncated ? 1 : 0,
            diagnostic.code,
            diagnostic.summary,
            now,
          );
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch {
      return fail("INTERNAL");
    }
    const report = this.getReport(reportId);
    if (!report) return fail("INTERNAL");
    return ok(report);
  }

  markReportDelivered(
    reportId: string,
    deliveryMessageId: string,
    nowMs: number,
  ): { readonly updated: boolean; readonly alreadyDelivered: boolean; readonly found: boolean } {
    const report = this.getReport(reportId);
    if (!report || report.delivery_message_id !== deliveryMessageId) {
      return { updated: false, alreadyDelivered: false, found: false };
    }
    if (report.delivered_at !== null) {
      return { updated: false, alreadyDelivered: true, found: true };
    }
    const result = this.db
      .prepare(
        "UPDATE reports SET delivered_at = ? WHERE report_id = ? AND delivery_message_id = ? AND delivered_at IS NULL",
      )
      .run(nowMs, reportId, deliveryMessageId);
    return {
      updated: Number(result.changes) === 1,
      alreadyDelivered: Number(result.changes) !== 1,
      found: true,
    };
  }

  recoverInterrupted(): RecoveryResult {
    const now = this.clock.now();
    const created: ReportRow[] = [];
    try {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const eligible = this.db
          .prepare(
            `SELECT i.* FROM interval_runs i
             WHERE i.state IN ('queued','running','waiting_human')
               AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.interval_id = i.interval_id)
             ORDER BY i.created_at ASC`,
          )
          .all() as Row[];
        for (const raw of eligible) {
          const interval = asInterval(raw);
          const reportId = this.newId();
          const deliveryMessageId = this.newId();
          this.db
            .prepare(
              "UPDATE interval_runs SET state = 'interrupted', terminal_at = ?, attention_kind = NULL WHERE interval_id = ?",
            )
            .run(now, interval.interval_id);
          this.db
            .prepare(
              "UPDATE messages SET dispatch_state = 'closed', updated_at = ? WHERE message_id = ?",
            )
            .run(now, interval.message_id);
          const diagnostic = reportDiagnostic("HUB_INTERRUPTED");
          this.db
            .prepare(
              `INSERT INTO reports (report_id, interval_id, thread_id, source_message_id, delivery_message_id, correlation_id, status, body, truncated, diagnostic_code, diagnostic_summary, created_at, delivered_at)
               VALUES (?, ?, ?, ?, ?, ?, 'interrupted', '', 0, ?, ?, ?, NULL)`,
            )
            .run(
              reportId,
              interval.interval_id,
              interval.thread_id,
              interval.message_id,
              deliveryMessageId,
              interval.correlation_id,
              diagnostic.code,
              diagnostic.summary,
              now,
            );
          created.push({
            report_id: reportId,
            interval_id: interval.interval_id,
            thread_id: interval.thread_id,
            source_message_id: interval.message_id,
            delivery_message_id: deliveryMessageId,
            correlation_id: interval.correlation_id,
            status: "interrupted",
            body: "",
            truncated: 0,
            diagnostic_code: diagnostic.code,
            diagnostic_summary: diagnostic.summary,
            created_at: now,
            delivered_at: null,
          });
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    } catch {
      throw new Error("recoverInterrupted transaction failed");
    }
    return { reports: created };
  }
}

export type { Failure };
