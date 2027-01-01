import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  REPORT_CAPTURE_MAX_BYTES,
  REPORT_DELIVERY_MAX_BYTES,
  REPORT_DIAGNOSTICS,
  reportDiagnostic,
  utf8ByteLength,
} from "@dsh-pi-employee/contracts";

import { HubRepository, openHubDatabase } from "../src/index.js";
import type { Clock } from "@dsh-pi-employee/contracts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-repo-"));
  tempDirs.push(dir);
  const db = openHubDatabase(path.join(dir, "hub.sqlite3"), { nowMs: 1 });
  let now = 1000;
  const clock: Clock = { now: () => now };
  let counter = 0;
  const repo = new HubRepository(db, {
    clock,
    newId: () => `id-${++counter}`,
  });
  const advance = (ms: number) => {
    now += ms;
  };
  return { db, repo, clock, advance, close: () => db.close() };
}

function accept(repo: HubRepository, overrides: Record<string, unknown> = {}) {
  const result = repo.acceptDelegation({
    messageId: "message-1",
    correlationId: "corr-1",
    dshSessionId: "dsh-session-1",
    workdir: "C:\\work\\project",
    content: "do the task",
    ...overrides,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("accept failed");
  return result.value;
}

function toRunning(repo: HubRepository, accepted: ReturnType<typeof accept>, worker = "worker-1") {
  expect(repo.markTaskOffered(accepted.intervalId, accepted.messageId, worker).outcome).toBe(
    "applied",
  );
  expect(repo.recordTaskAccepted(accepted.intervalId, accepted.messageId, worker).outcome).toBe(
    "applied",
  );
}

describe("delegation acceptance and idempotency", () => {
  it("commits thread, message, and queued interval atomically and deduplicates by messageId", () => {
    const ctx = setup();
    const accepted = accept(ctx.repo);
    expect(accepted).toMatchObject({
      status: "accepted",
      created: true,
      messageId: "message-1",
    });
    expect(accepted.threadId).not.toBe(accepted.intervalId);
    const thread = ctx.repo.getThread(accepted.threadId)!;
    expect(thread).toMatchObject({
      dsh_session_id: "dsh-session-1",
      cwd: "C:\\work\\project",
      ownership: "hub-managed",
      status: "active",
      pi_session_id: null,
    });
    const message = ctx.repo.getMessage("message-1")!;
    expect(message).toMatchObject({
      thread_id: accepted.threadId,
      correlation_id: "corr-1",
      kind: "text",
      content: "do the task",
      dispatch_state: "queued",
    });
    const interval = ctx.repo.getInterval(accepted.intervalId)!;
    expect(interval).toMatchObject({
      thread_id: accepted.threadId,
      message_id: "message-1",
      correlation_id: "corr-1",
      state: "queued",
      terminal_at: null,
    });

    const duplicate = ctx.repo.acceptDelegation({
      messageId: "message-1",
      correlationId: "corr-1",
      dshSessionId: "dsh-session-1",
      workdir: "C:\\work\\project",
      content: "do the task",
    });
    expect(duplicate).toEqual({
      ok: true,
      value: {
        threadId: accepted.threadId,
        messageId: "message-1",
        intervalId: accepted.intervalId,
        status: "accepted",
        created: false,
      },
    });
    expect(
      (ctx.db.prepare("SELECT COUNT(*) AS count FROM threads").get() as { count: number }).count,
    ).toBe(1);
    expect(
      (ctx.db.prepare("SELECT COUNT(*) AS count FROM interval_runs").get() as { count: number })
        .count,
    ).toBe(1);

    const changedPayload = ctx.repo.acceptDelegation({
      messageId: "message-1",
      correlationId: "corr-1",
      dshSessionId: "dsh-session-1",
      workdir: "C:\\work\\project",
      content: "different task",
    });
    expect(changedPayload).toMatchObject({ ok: false, code: "DELEGATION_CONFLICT" });
    if (!changedPayload.ok) {
      expect(changedPayload.category).toBe("conflict");
      expect(changedPayload.retryable).toBe(false);
    }
    for (const changed of [
      { dshSessionId: "other-session" },
      { workdir: "C:\\other", content: "do the task" },
      { description: "new" },
    ]) {
      const result = ctx.repo.acceptDelegation({
        messageId: "message-1",
        correlationId: "corr-1",
        dshSessionId: "dsh-session-1",
        workdir: "C:\\work\\project",
        content: "do the task",
        ...changed,
      });
      expect(result).toMatchObject({ ok: false, code: "DELEGATION_CONFLICT" });
    }
    expect(ctx.repo.getMessage("message-1")!.content).toBe("do the task");
    ctx.close();
  });

  it("rejects invalid input without creating rows", () => {
    const ctx = setup();
    expect(
      ctx.repo.acceptDelegation({
        messageId: "m-bad",
        correlationId: "c",
        dshSessionId: "s",
        workdir: "relative",
        content: "x",
      }),
    ).toMatchObject({ ok: false, code: "INVALID_WORKDIR" });
    expect(
      ctx.repo.acceptDelegation({
        messageId: "m-bad",
        correlationId: "c",
        dshSessionId: "s",
        workdir: "C:\\work",
        content: "   ",
      }),
    ).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(
      (ctx.db.prepare("SELECT COUNT(*) AS count FROM threads").get() as { count: number }).count,
    ).toBe(0);
    ctx.close();
  });
});

describe("dispatch state machine", () => {
  it("transitions queued -> offered -> injected/running and treats repeated accepted idempotently", () => {
    const ctx = setup();
    const accepted = accept(ctx.repo);
    // Accepted before offered is ignored.
    expect(
      ctx.repo.recordTaskAccepted(accepted.intervalId, accepted.messageId, "worker-1"),
    ).toEqual({ outcome: "ignored", reason: "invalid_state" });
    expect(ctx.repo.markTaskOffered(accepted.intervalId, accepted.messageId, "worker-1")).toEqual({
      outcome: "applied",
    });
    expect(ctx.repo.getMessage(accepted.messageId)!.dispatch_state).toBe("offered");
    expect(ctx.repo.getInterval(accepted.intervalId)!.state).toBe("queued");
    expect(
      ctx.repo.markTaskOffered(accepted.intervalId, accepted.messageId, "worker-1").outcome,
    ).toBe("idempotent");

    expect(
      ctx.repo.recordTaskAccepted(accepted.intervalId, accepted.messageId, "worker-1"),
    ).toEqual({ outcome: "applied" });
    expect(ctx.repo.getMessage(accepted.messageId)!.dispatch_state).toBe("injected");
    const running = ctx.repo.getInterval(accepted.intervalId)!;
    expect(running.state).toBe("running");
    expect(running.started_at).not.toBeNull();
    expect(running.worker_instance_id).toBe("worker-1");

    // Repeated accepted is idempotent and does not change started_at.
    const before = ctx.repo.getInterval(accepted.intervalId)!.started_at;
    ctx.advance(50);
    expect(
      ctx.repo.recordTaskAccepted(accepted.intervalId, accepted.messageId, "worker-1"),
    ).toEqual({ outcome: "idempotent" });
    expect(ctx.repo.getInterval(accepted.intervalId)!.started_at).toBe(before);

    // Offered/injected messages cannot be offered or deferred again.
    expect(
      ctx.repo.markTaskOffered(accepted.intervalId, accepted.messageId, "worker-1").outcome,
    ).toBe("ignored");
    expect(
      ctx.repo.recordTaskDeferred(accepted.intervalId, accepted.messageId, "worker-1").outcome,
    ).toBe("ignored");
    ctx.close();
  });

  it("allows explicit deferred only from offered and mismatched worker is ignored", () => {
    const ctx = setup();
    const accepted = accept(ctx.repo);
    ctx.repo.markTaskOffered(accepted.intervalId, accepted.messageId, "worker-1");
    expect(
      ctx.repo.recordTaskDeferred(accepted.intervalId, accepted.messageId, "worker-2"),
    ).toEqual({ outcome: "ignored", reason: "worker_mismatch" });
    expect(ctx.repo.getMessage(accepted.messageId)!.dispatch_state).toBe("offered");
    expect(
      ctx.repo.recordTaskDeferred(accepted.intervalId, accepted.messageId, "worker-1"),
    ).toEqual({ outcome: "applied" });
    expect(ctx.repo.getMessage(accepted.messageId)!.dispatch_state).toBe("queued");
    expect(ctx.repo.getInterval(accepted.intervalId)!.state).toBe("queued");
    expect(
      ctx.repo.recordTaskDeferred(accepted.intervalId, accepted.messageId, "worker-1"),
    ).toEqual({ outcome: "idempotent" });

    // Can be offered again after defer and then accepted.
    expect(
      ctx.repo.markTaskOffered(accepted.intervalId, accepted.messageId, "worker-1").outcome,
    ).toBe("applied");
    expect(
      ctx.repo.recordTaskAccepted(accepted.intervalId, accepted.messageId, "worker-1").outcome,
    ).toBe("applied");
    ctx.close();
  });
});

describe("human attention transitions", () => {
  it("toggles running <-> waiting_human only for injected running intervals", () => {
    const ctx = setup();
    const accepted = accept(ctx.repo);
    // Queued/offered never changes and never writes terminal time or report.
    expect(
      ctx.repo.recordHumanAttention({
        workerInstanceId: "worker-1",
        threadId: accepted.threadId,
        intervalId: accepted.intervalId,
        state: "waiting",
        kind: "confirm",
      }),
    ).toEqual({ outcome: "ignored", reason: "invalid_state" });
    ctx.repo.markTaskOffered(accepted.intervalId, accepted.messageId, "worker-1");
    expect(
      ctx.repo.recordHumanAttention({
        workerInstanceId: "worker-1",
        threadId: accepted.threadId,
        intervalId: accepted.intervalId,
        state: "waiting",
        kind: "confirm",
      }),
    ).toEqual({ outcome: "ignored", reason: "invalid_state" });
    expect(ctx.repo.getInterval(accepted.intervalId)!.state).toBe("queued");
    expect(ctx.repo.getReportByInterval(accepted.intervalId)).toBeUndefined();

    ctx.repo.recordTaskAccepted(accepted.intervalId, accepted.messageId, "worker-1");
    expect(
      ctx.repo.recordHumanAttention({
        workerInstanceId: "worker-1",
        threadId: accepted.threadId,
        intervalId: accepted.intervalId,
        state: "waiting",
        kind: "confirm",
      }),
    ).toEqual({ outcome: "applied" });
    const waiting = ctx.repo.getInterval(accepted.intervalId)!;
    expect(waiting.state).toBe("waiting_human");
    expect(waiting.attention_kind).toBe("confirm");
    expect(waiting.terminal_at).toBeNull();
    expect(ctx.repo.getReportByInterval(accepted.intervalId)).toBeUndefined();
    expect(
      ctx.repo.recordHumanAttention({
        workerInstanceId: "worker-1",
        threadId: accepted.threadId,
        intervalId: accepted.intervalId,
        state: "waiting",
        kind: "confirm",
      }),
    ).toEqual({ outcome: "idempotent" });
    expect(
      ctx.repo.recordHumanAttention({
        workerInstanceId: "worker-2",
        threadId: accepted.threadId,
        intervalId: accepted.intervalId,
        state: "resolved",
        kind: "confirm",
      }),
    ).toEqual({ outcome: "ignored", reason: "worker_mismatch" });
    expect(
      ctx.repo.recordHumanAttention({
        workerInstanceId: "worker-1",
        threadId: "wrong-thread",
        intervalId: accepted.intervalId,
        state: "resolved",
        kind: "confirm",
      }),
    ).toEqual({ outcome: "ignored", reason: "thread_mismatch" });
    expect(
      ctx.repo.recordHumanAttention({
        workerInstanceId: "worker-1",
        threadId: accepted.threadId,
        state: "waiting",
        kind: "confirm",
      }),
    ).toEqual({ outcome: "ignored", reason: "no_interval" });
    expect(
      ctx.repo.recordHumanAttention({
        workerInstanceId: "worker-1",
        threadId: accepted.threadId,
        intervalId: accepted.intervalId,
        state: "resolved",
        kind: "confirm",
      }),
    ).toEqual({ outcome: "applied" });
    expect(ctx.repo.getInterval(accepted.intervalId)!.state).toBe("running");
    expect(ctx.repo.getInterval(accepted.intervalId)!.attention_kind).toBeNull();
    expect(ctx.repo.getInterval(accepted.intervalId)!.terminal_at).toBeNull();

    // Terminal interval ignores attention.
    ctx.repo.recordOutcome({
      intervalId: accepted.intervalId,
      messageId: accepted.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-1",
      status: "completed",
      capturedText: "done",
      captureTruncated: false,
    });
    expect(
      ctx.repo.recordHumanAttention({
        workerInstanceId: "worker-1",
        threadId: accepted.threadId,
        intervalId: accepted.intervalId,
        state: "waiting",
        kind: "confirm",
      }),
    ).toEqual({ outcome: "ignored", reason: "terminal" });
    expect(ctx.repo.getInterval(accepted.intervalId)!.state).toBe("completed");
    ctx.close();
  });
});

describe("outcome persistence", () => {
  it("accepts only offered failed/PI_INPUT_FAILED from offered and rejects other outcomes", () => {
    const ctx = setup();
    const accepted = accept(ctx.repo);
    ctx.repo.markTaskOffered(accepted.intervalId, accepted.messageId, "worker-1");
    const wrong = ctx.repo.recordOutcome({
      intervalId: accepted.intervalId,
      messageId: accepted.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-1",
      status: "completed",
      capturedText: "done",
      captureTruncated: false,
    });
    expect(wrong.ok).toBe(false);
    expect(ctx.repo.getInterval(accepted.intervalId)!.state).toBe("queued");
    expect(ctx.repo.getReportByInterval(accepted.intervalId)).toBeUndefined();

    const failed = ctx.repo.recordOutcome({
      intervalId: accepted.intervalId,
      messageId: accepted.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-1",
      status: "failed",
      captureTruncated: false,
      diagnostic: reportDiagnostic("PI_INPUT_FAILED"),
    });
    expect(failed.ok).toBe(true);
    if (!failed.ok) throw new Error("outcome failed");
    expect(failed.value).toMatchObject({
      status: "failed",
      body: "",
      truncated: 0,
      diagnostic_code: "PI_INPUT_FAILED",
      diagnostic_summary: "PI did not confirm the injected task input.",
    });
    expect(ctx.repo.getInterval(accepted.intervalId)!.state).toBe("failed");
    expect(ctx.repo.getMessage(accepted.messageId)!.dispatch_state).toBe("closed");
    // Duplicate/late outcome is rejected and does not create a second report.
    const late = ctx.repo.recordOutcome({
      intervalId: accepted.intervalId,
      messageId: accepted.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-1",
      status: "failed",
      captureTruncated: false,
      diagnostic: reportDiagnostic("PI_INPUT_FAILED"),
    });
    expect(late.ok).toBe(false);
    expect(
      (ctx.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as { count: number }).count,
    ).toBe(1);
    ctx.close();
  });

  it("stores each terminal outcome with fixed diagnostics and ignores late frames", () => {
    const cases: Array<{
      status: "completed" | "incomplete" | "failed" | "aborted" | "interrupted";
      code?:
        | "PI_NO_FINAL_TEXT"
        | "PI_INCOMPLETE_STOP"
        | "PI_ABORTED"
        | "PI_RUNTIME_FAILED"
        | "HUB_INTERRUPTED";
      text?: string;
    }> = [
      { status: "completed", text: "final answer" },
      { status: "incomplete", code: "PI_NO_FINAL_TEXT" },
      { status: "incomplete", code: "PI_INCOMPLETE_STOP", text: "partial" },
      { status: "failed", code: "PI_RUNTIME_FAILED" },
      { status: "aborted", code: "PI_ABORTED", text: "partial abort" },
      { status: "interrupted", code: "HUB_INTERRUPTED" },
    ];
    for (const { status, code, text } of cases) {
      const ctx = setup();
      const accepted = accept(ctx.repo);
      toRunning(ctx.repo, accepted);
      const outcome = ctx.repo.recordOutcome({
        intervalId: accepted.intervalId,
        messageId: accepted.messageId,
        workerInstanceId: "worker-1",
        correlationId: "corr-1",
        status,
        capturedText: text ?? "",
        captureTruncated: false,
        ...(code ? { diagnostic: reportDiagnostic(code) } : {}),
      });
      expect(outcome.ok, JSON.stringify({ status, code })).toBe(true);
      if (!outcome.ok) continue;
      const report = outcome.value;
      expect(report.status).toBe(status);
      expect(report.body).toBe(text ?? "");
      expect(report.diagnostic_code).toBe(code ?? null);
      if (code) {
        expect(report.diagnostic_summary).toBe(REPORT_DIAGNOSTICS[code].summary);
      }
      expect(ctx.repo.getInterval(accepted.intervalId)!.state).toBe(status);
      expect(ctx.repo.getMessage(accepted.messageId)!.dispatch_state).toBe("closed");

      // Late accepted, deferred, and outcomes are ignored without changing terminal state.
      expect(
        ctx.repo.recordTaskAccepted(accepted.intervalId, accepted.messageId, "worker-1"),
      ).toEqual({ outcome: "ignored", reason: "terminal" });
      expect(
        ctx.repo.recordTaskDeferred(accepted.intervalId, accepted.messageId, "worker-1"),
      ).toEqual({ outcome: "ignored", reason: "terminal" });
      const duplicateOutcome = ctx.repo.recordOutcome({
        intervalId: accepted.intervalId,
        messageId: accepted.messageId,
        workerInstanceId: "worker-1",
        correlationId: "corr-1",
        status: "completed",
        capturedText: "second",
        captureTruncated: false,
      });
      expect(duplicateOutcome.ok).toBe(false);
      const interval = ctx.repo.getInterval(accepted.intervalId)!;
      expect(interval.state).toBe(status);
      const reports = ctx.repo.listPendingReports();
      expect(reports).toHaveLength(1);
      expect(reports[0]!.report_id).toBe(report.report_id);
      expect(reports[0]!.delivered_at).toBeNull();
      ctx.close();
    }
  });

  it("rejects missing/mismatched diagnostics and mismatched worker/correlation", () => {
    const ctx = setup();
    const accepted = accept(ctx.repo);
    toRunning(ctx.repo, accepted);
    expect(
      ctx.repo.recordOutcome({
        intervalId: accepted.intervalId,
        messageId: accepted.messageId,
        workerInstanceId: "worker-1",
        correlationId: "corr-1",
        status: "incomplete",
        captureTruncated: false,
      }),
    ).toMatchObject({ ok: false, code: "PROTOCOL_ERROR" });
    expect(
      ctx.repo.recordOutcome({
        intervalId: accepted.intervalId,
        messageId: accepted.messageId,
        workerInstanceId: "worker-1",
        correlationId: "corr-1",
        status: "aborted",
        captureTruncated: false,
        diagnostic: reportDiagnostic("PI_RUNTIME_FAILED"),
      }),
    ).toMatchObject({ ok: false, code: "PROTOCOL_ERROR" });
    expect(
      ctx.repo.recordOutcome({
        intervalId: accepted.intervalId,
        messageId: accepted.messageId,
        workerInstanceId: "worker-2",
        correlationId: "corr-1",
        status: "completed",
        captureTruncated: false,
      }),
    ).toMatchObject({ ok: false, code: "PROTOCOL_ERROR" });
    expect(
      ctx.repo.recordOutcome({
        intervalId: accepted.intervalId,
        messageId: accepted.messageId,
        workerInstanceId: "worker-1",
        correlationId: "wrong-correlation",
        status: "completed",
        captureTruncated: false,
      }),
    ).toMatchObject({ ok: false, code: "PROTOCOL_ERROR" });
    expect(ctx.repo.getReportByInterval(accepted.intervalId)).toBeUndefined();
    ctx.close();
  });

  it("bounds capture at 64 KiB with Unicode scalar truncation and marks delivery-limit truncation", () => {
    const ctx = setup();
    const accepted = accept(ctx.repo);
    toRunning(ctx.repo, accepted);
    const oversized = "a".repeat(REPORT_CAPTURE_MAX_BYTES - 1) + "汉";
    const outcome = ctx.repo.recordOutcome({
      intervalId: accepted.intervalId,
      messageId: accepted.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-1",
      status: "completed",
      capturedText: oversized,
      captureTruncated: false,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // "汉" is 3 bytes; the last complete code point that fits is the 65535 a's.
    expect(utf8ByteLength(outcome.value.body)).toBeLessThanOrEqual(REPORT_CAPTURE_MAX_BYTES);
    expect(outcome.value.body.endsWith("a")).toBe(true);
    expect(utf8ByteLength(outcome.value.body)).toBe(REPORT_CAPTURE_MAX_BYTES - 1);
    expect(outcome.value.truncated).toBe(1);
    ctx.close();

    const ctx2 = setup();
    const accepted2 = accept(ctx2.repo);
    toRunning(ctx2.repo, accepted2);
    const multibyte = "汉".repeat(Math.ceil((REPORT_DELIVERY_MAX_BYTES + 10) / 3));
    const outcome2 = ctx2.repo.recordOutcome({
      intervalId: accepted2.intervalId,
      messageId: accepted2.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-1",
      status: "completed",
      capturedText: multibyte,
      captureTruncated: false,
    });
    expect(outcome2.ok).toBe(true);
    if (!outcome2.ok) return;
    expect(utf8ByteLength(outcome2.value.body)).toBeLessThanOrEqual(REPORT_CAPTURE_MAX_BYTES);
    expect(outcome2.value.truncated).toBe(1);

    const ctx3 = setup();
    const accepted3 = accept(ctx3.repo);
    toRunning(ctx3.repo, accepted3);
    const outcome3 = ctx3.repo.recordOutcome({
      intervalId: accepted3.intervalId,
      messageId: accepted3.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-1",
      status: "completed",
      capturedText: "short",
      captureTruncated: true,
    });
    expect(outcome3.ok).toBe(true);
    if (!outcome3.ok) return;
    expect(outcome3.value.truncated).toBe(1);
    ctx2.close();
    ctx3.close();
  });

  it("marks reports delivered atomically and preserves delivery message id", () => {
    const ctx = setup();
    const accepted = accept(ctx.repo);
    toRunning(ctx.repo, accepted);
    const outcome = ctx.repo.recordOutcome({
      intervalId: accepted.intervalId,
      messageId: accepted.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-1",
      status: "completed",
      capturedText: "done",
      captureTruncated: false,
    });
    if (!outcome.ok) throw new Error("outcome");
    const report = outcome.value;
    expect(ctx.repo.listPendingReports().map((item) => item.report_id)).toEqual([report.report_id]);
    expect(ctx.repo.markReportDelivered(report.report_id, "wrong-delivery", 2000)).toEqual({
      updated: false,
      alreadyDelivered: false,
      found: false,
    });
    expect(
      ctx.repo.markReportDelivered(report.report_id, report.delivery_message_id, 2000),
    ).toEqual({
      updated: true,
      alreadyDelivered: false,
      found: true,
    });
    expect(ctx.repo.listPendingReports()).toEqual([]);
    expect(
      ctx.repo.markReportDelivered(report.report_id, report.delivery_message_id, 3000),
    ).toEqual({
      updated: false,
      alreadyDelivered: true,
      found: true,
    });
    expect(ctx.repo.getReport(report.report_id)!.delivered_at).toBe(2000);
    ctx.close();
  });
});
