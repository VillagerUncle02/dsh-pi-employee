import { randomUUID } from "node:crypto";

import {
  DEFAULT_REPORT_ACK_TIMEOUT_MS,
  DEFAULT_REPORT_RETRY_BASE_MS,
  DEFAULT_REPORT_RETRY_MAX_MS,
  REPORT_ACK_TIMEOUT_BOUNDS,
  REPORT_DELIVERY_MAX_BYTES,
  REPORT_RETRY_BASE_BOUNDS,
  REPORT_RETRY_MAX_BOUNDS,
  fail,
  reportAckFrameSchema,
  reportDeliverFrameSchema,
  reportNotDeliveredFrameSchema,
  sessionAvailableFrameSchema,
  truncateUtf8Scalar,
  type Clock,
  type Failure,
  type ProtocolFrame,
  type ReportAckFrame,
  type ReportDeliverFrame,
  type ReportDiagnostic,
  type ReportNotDeliveredFrame,
  type SessionAvailableFrame,
  type Timers,
} from "@dsh-pi-employee/contracts";

import type { HubRepository, ReportRow } from "./repository.js";
import type { HubRouter, RouterConnection } from "./router.js";

export interface OutboxSchedulerConfig {
  readonly reportAckTimeoutMs: number;
  readonly reportRetryBaseMs: number;
  readonly reportRetryMaxMs: number;
}

export const DEFAULT_OUTBOX_SCHEDULER_CONFIG: OutboxSchedulerConfig = {
  reportAckTimeoutMs: DEFAULT_REPORT_ACK_TIMEOUT_MS,
  reportRetryBaseMs: DEFAULT_REPORT_RETRY_BASE_MS,
  reportRetryMaxMs: DEFAULT_REPORT_RETRY_MAX_MS,
};

export interface OutboxDeliverySchedulerOptions {
  readonly repository: HubRepository;
  readonly router: HubRouter;
  readonly clock: Clock;
  readonly timers: Timers;
  readonly config?: Partial<OutboxSchedulerConfig>;
}

interface ConnectionAttempts {
  deliveryMessageId: string;
  readonly attemptIds: Set<string>;
}

interface DeliveryConnection {
  readonly connection: RouterConnection;
  readonly liveSessions: Set<string>;
  readonly attempts: Map<string, ConnectionAttempts>;
}

interface InFlightDelivery {
  readonly connId: string;
  readonly attemptId: string;
  readonly reportId: string;
  readonly deliveryMessageId: string;
  readonly dshSessionId: string;
  readonly retryCount: number;
  readonly timer: unknown;
}

interface RetryDelivery {
  readonly connId: string;
  readonly reportId: string;
  readonly dshSessionId: string;
  readonly retryCount: number;
  readonly timer: unknown;
}

function validateInteger(
  name: string,
  value: number,
  bounds: { readonly min: number; readonly max: number },
): void {
  if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
    throw new RangeError(`${name} must be an integer in [${bounds.min}, ${bounds.max}]`);
  }
}

function resolveConfig(config: Partial<OutboxSchedulerConfig> | undefined): OutboxSchedulerConfig {
  const merged: OutboxSchedulerConfig = {
    reportAckTimeoutMs: config?.reportAckTimeoutMs ?? DEFAULT_REPORT_ACK_TIMEOUT_MS,
    reportRetryBaseMs: config?.reportRetryBaseMs ?? DEFAULT_REPORT_RETRY_BASE_MS,
    reportRetryMaxMs: config?.reportRetryMaxMs ?? DEFAULT_REPORT_RETRY_MAX_MS,
  };
  validateInteger("reportAckTimeoutMs", merged.reportAckTimeoutMs, REPORT_ACK_TIMEOUT_BOUNDS);
  validateInteger("reportRetryBaseMs", merged.reportRetryBaseMs, REPORT_RETRY_BASE_BOUNDS);
  validateInteger("reportRetryMaxMs", merged.reportRetryMaxMs, REPORT_RETRY_MAX_BOUNDS);
  if (merged.reportRetryMaxMs < merged.reportRetryBaseMs) {
    throw new RangeError("reportRetryMaxMs must be greater than or equal to reportRetryBaseMs");
  }
  return merged;
}

export class OutboxDeliveryScheduler {
  private readonly repository: HubRepository;
  private readonly clock: Clock;
  private readonly timers: Timers;
  private readonly config: OutboxSchedulerConfig;
  private readonly connections = new Map<string, DeliveryConnection>();
  private readonly inFlight = new Map<string, InFlightDelivery>();
  private readonly retries = new Map<string, RetryDelivery>();
  private readonly unsubscribeClose: () => void;
  private closed = false;

  constructor(options: OutboxDeliverySchedulerOptions) {
    this.repository = options.repository;
    this.clock = options.clock;
    this.timers = options.timers;
    this.config = resolveConfig(options.config);
    this.unsubscribeClose = options.router.onConnectionClose((connection) => {
      this.handleConnectionClose(connection);
    });
    options.router.registerHandler(
      "session.available",
      "dsh-plugin",
      sessionAvailableFrameSchema,
      (context, frame) => this.handleSessionAvailable(context.connection, frame),
    );
    options.router.registerHandler(
      "report.ack",
      "dsh-plugin",
      reportAckFrameSchema,
      (context, frame) => this.handleAck(context.connection, frame),
    );
    options.router.registerHandler(
      "report.notDelivered",
      "dsh-plugin",
      reportNotDeliveredFrameSchema,
      (context, frame) => this.handleNotDelivered(context.connection, frame),
    );
  }

  onReportCommitted(reportId: string): void {
    if (this.closed) return;
    const report = this.repository.getReport(reportId);
    if (!report || report.delivered_at !== null) return;
    if (this.inFlight.has(reportId) || this.retries.has(reportId)) return;
    const thread = this.repository.getThread(report.thread_id);
    if (!thread) return;
    for (const connection of this.connections.values()) {
      if (connection.connection.isClosed) continue;
      if (!connection.liveSessions.has(thread.dsh_session_id)) continue;
      this.sendAttempt(connection, report, 0);
      return;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const flight of this.inFlight.values()) this.clearTimer(flight.timer);
    this.inFlight.clear();
    for (const retry of this.retries.values()) this.clearTimer(retry.timer);
    this.retries.clear();
    this.connections.clear();
    this.unsubscribeClose();
  }

  private handleSessionAvailable(connection: RouterConnection, frame: SessionAvailableFrame): void {
    if (this.closed) return;
    const state = this.ensureConnection(connection);
    if (!state) return;
    state.liveSessions.clear();
    for (const sessionId of frame.dshSessionIds) state.liveSessions.add(sessionId);

    for (const [reportId, flight] of [...this.inFlight]) {
      if (flight.connId !== connection.id) continue;
      if (state.liveSessions.has(flight.dshSessionId)) continue;
      this.clearTimer(flight.timer);
      this.inFlight.delete(reportId);
    }
    for (const [reportId, retry] of [...this.retries]) {
      if (retry.connId !== connection.id) continue;
      this.clearTimer(retry.timer);
      this.retries.delete(reportId);
    }
    this.deliverPendingOnConnection(state);
  }

  private handleAck(connection: RouterConnection, frame: ReportAckFrame): Failure | void {
    if (this.closed) return fail("HUB_UNAVAILABLE");
    const state = this.connections.get(connection.id);
    if (!state) return fail("PROTOCOL_ERROR");
    const report = this.repository.getReport(frame.reportId);
    if (!report || report.delivery_message_id !== frame.deliveryMessageId) {
      return fail("PROTOCOL_ERROR");
    }
    const attempts = state.attempts.get(frame.reportId);
    if (
      !attempts ||
      attempts.deliveryMessageId !== frame.deliveryMessageId ||
      !attempts.attemptIds.has(frame.attemptId)
    ) {
      return fail("PROTOCOL_ERROR");
    }
    const marked = this.repository.markReportDelivered(
      frame.reportId,
      frame.deliveryMessageId,
      this.clock.now(),
    );
    if (!marked.found) return fail("PROTOCOL_ERROR");
    this.clearReportDelivery(frame.reportId);
    return undefined;
  }

  private handleNotDelivered(connection: RouterConnection, frame: ReportNotDeliveredFrame): void {
    if (this.closed) return;
    const state = this.connections.get(connection.id);
    if (!state) return;
    const flight = this.inFlight.get(frame.reportId);
    if (
      !flight ||
      flight.connId !== connection.id ||
      flight.attemptId !== frame.attemptId ||
      flight.deliveryMessageId !== frame.deliveryMessageId
    ) {
      return;
    }
    this.clearTimer(flight.timer);
    this.inFlight.delete(frame.reportId);
    const retry = this.retries.get(frame.reportId);
    if (retry) {
      this.clearTimer(retry.timer);
      this.retries.delete(frame.reportId);
    }
    state.liveSessions.delete(flight.dshSessionId);
  }

  private handleConnectionClose(connection: RouterConnection): void {
    if (this.closed) return;
    const state = this.connections.get(connection.id);
    if (!state) return;
    this.connections.delete(connection.id);
    for (const [reportId, flight] of [...this.inFlight]) {
      if (flight.connId !== connection.id) continue;
      this.clearTimer(flight.timer);
      this.inFlight.delete(reportId);
    }
    for (const [reportId, retry] of [...this.retries]) {
      if (retry.connId !== connection.id) continue;
      this.clearTimer(retry.timer);
      this.retries.delete(reportId);
    }
  }

  private deliverPendingOnConnection(state: DeliveryConnection): void {
    if (this.closed || state.connection.isClosed) return;
    for (const report of this.repository.listPendingReports()) {
      if (this.closed || state.connection.isClosed) return;
      if (this.inFlight.has(report.report_id)) continue;
      const retry = this.retries.get(report.report_id);
      if (retry) {
        if (retry.connId !== state.connection.id) continue;
        this.clearTimer(retry.timer);
        this.retries.delete(report.report_id);
      }
      const thread = this.repository.getThread(report.thread_id);
      if (!thread) continue;
      if (!state.liveSessions.has(thread.dsh_session_id)) continue;
      this.sendAttempt(state, report, 0);
    }
  }

  private sendAttempt(state: DeliveryConnection, report: ReportRow, retryCount: number): void {
    if (this.closed || state.connection.isClosed) return;
    if (this.inFlight.has(report.report_id)) return;
    const fresh = this.repository.getReport(report.report_id);
    if (!fresh || fresh.delivered_at !== null) return;
    const thread = this.repository.getThread(fresh.thread_id);
    if (!thread) return;
    const dshSessionId = thread.dsh_session_id;
    if (!state.liveSessions.has(dshSessionId)) return;

    const deliveryText = truncateUtf8Scalar(fresh.body, REPORT_DELIVERY_MAX_BYTES);
    let diagnostic: ReportDiagnostic | undefined;
    if (fresh.status !== "completed") {
      if (fresh.diagnostic_code === null || fresh.diagnostic_summary === null) return;
      diagnostic = {
        code: fresh.diagnostic_code as ReportDiagnostic["code"],
        summary: fresh.diagnostic_summary,
      };
    }
    const attemptId = randomUUID();
    const candidate: ProtocolFrame = {
      type: "report.deliver",
      attemptId,
      reportId: fresh.report_id,
      deliveryMessageId: fresh.delivery_message_id,
      dshSessionId,
      threadId: fresh.thread_id,
      intervalId: fresh.interval_id,
      status: fresh.status,
      text: deliveryText.text,
      truncated: fresh.truncated === 1 || deliveryText.truncated,
      ...(diagnostic !== undefined ? { diagnostic } : {}),
    };
    const parsed = reportDeliverFrameSchema.safeParse(candidate);
    if (!parsed.success) return;
    const frame: ReportDeliverFrame = parsed.data;

    let attempts = state.attempts.get(fresh.report_id);
    if (!attempts) {
      attempts = { deliveryMessageId: fresh.delivery_message_id, attemptIds: new Set() };
      state.attempts.set(fresh.report_id, attempts);
    }
    attempts.deliveryMessageId = fresh.delivery_message_id;
    attempts.attemptIds.add(attemptId);

    const timer = this.timers.setTimeout(() => {
      this.handleAckTimeout(fresh.report_id, attemptId);
    }, this.config.reportAckTimeoutMs);
    const flight: InFlightDelivery = {
      connId: state.connection.id,
      attemptId,
      reportId: fresh.report_id,
      deliveryMessageId: fresh.delivery_message_id,
      dshSessionId,
      retryCount,
      timer,
    };
    this.inFlight.set(fresh.report_id, flight);
    const sent = state.connection.sendFrame(frame);
    if (!sent) {
      this.clearTimer(timer);
      const current = this.inFlight.get(fresh.report_id);
      if (current?.attemptId === attemptId) this.inFlight.delete(fresh.report_id);
    }
  }

  private handleAckTimeout(reportId: string, attemptId: string): void {
    if (this.closed) return;
    const flight = this.inFlight.get(reportId);
    if (!flight || flight.attemptId !== attemptId) return;
    this.clearTimer(flight.timer);
    this.inFlight.delete(reportId);
    const state = this.connections.get(flight.connId);
    if (!state || state.connection.isClosed) return;
    const report = this.repository.getReport(reportId);
    if (!report || report.delivered_at !== null) return;
    if (!state.liveSessions.has(flight.dshSessionId)) return;

    const retryCount = flight.retryCount + 1;
    const exponent = Math.min(30, retryCount - 1);
    const delay = Math.min(
      this.config.reportRetryMaxMs,
      this.config.reportRetryBaseMs * 2 ** exponent,
    );
    const timer = this.timers.setTimeout(() => {
      this.handleRetry(reportId, flight.connId, flight.dshSessionId, retryCount);
    }, delay);
    this.retries.set(reportId, {
      connId: flight.connId,
      reportId,
      dshSessionId: flight.dshSessionId,
      retryCount,
      timer,
    });
  }

  private handleRetry(
    reportId: string,
    connId: string,
    dshSessionId: string,
    retryCount: number,
  ): void {
    if (this.closed) return;
    const retry = this.retries.get(reportId);
    if (!retry || retry.connId !== connId || retry.retryCount !== retryCount) return;
    this.clearTimer(retry.timer);
    this.retries.delete(reportId);
    const state = this.connections.get(connId);
    if (!state || state.connection.isClosed) return;
    if (!state.liveSessions.has(dshSessionId)) return;
    const report = this.repository.getReport(reportId);
    if (!report || report.delivered_at !== null) return;
    this.sendAttempt(state, report, retryCount);
  }

  private ensureConnection(connection: RouterConnection): DeliveryConnection | undefined {
    if (connection.isClosed) return undefined;
    let state = this.connections.get(connection.id);
    if (!state) {
      state = {
        connection,
        liveSessions: new Set(),
        attempts: new Map(),
      };
      this.connections.set(connection.id, state);
    }
    return state;
  }

  private clearReportDelivery(reportId: string): void {
    const flight = this.inFlight.get(reportId);
    if (flight) {
      this.clearTimer(flight.timer);
      this.inFlight.delete(reportId);
    }
    const retry = this.retries.get(reportId);
    if (retry) {
      this.clearTimer(retry.timer);
      this.retries.delete(reportId);
    }
  }

  private clearTimer(handle: unknown): void {
    try {
      this.timers.clearTimeout(handle);
    } catch {
      // Timer may already have fired.
    }
  }
}
