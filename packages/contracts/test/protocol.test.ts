import { describe, expect, it } from "vitest";

import {
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  REPORT_CAPTURE_MAX_BYTES,
  REPORT_DELIVERY_MAX_BYTES,
  encodeFrame,
  parseFrameText,
  protocolFrameSchema,
  reportDiagnostic,
} from "../src/index.js";

const uuid = () => crypto.randomUUID();

function validFrames() {
  const ids = {
    threadId: "thread-1",
    messageId: "message-1",
    intervalId: "interval-1",
    correlationId: "corr-1",
    reportId: "report-1",
    deliveryMessageId: "delivery-1",
    attemptId: uuid(),
    workerInstanceId: "worker-1",
    dshSessionId: "dsh-session-1",
    requestId: "request-1",
  };
  return {
    ids,
    frames: [
      {
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        token: "local-token",
        clientKind: "dsh-plugin",
        clientInstanceId: "client-1",
      },
      {
        type: "hello.result",
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        hubInstanceId: "hub-1",
      },
      {
        type: "error",
        requestId: ids.requestId,
        ...reportFailureFields("DELEGATION_CONFLICT"),
      },
      {
        type: "delegate.request",
        requestId: ids.requestId,
        messageId: ids.messageId,
        correlationId: ids.correlationId,
        dshSessionId: ids.dshSessionId,
        workdir: "C:\\work\\project",
        content: "do the task",
        description: "optional",
      },
      {
        type: "delegate.result",
        requestId: ids.requestId,
        messageId: ids.messageId,
        ok: true,
        threadId: ids.threadId,
        status: "accepted",
      },
      {
        type: "delegate.result",
        requestId: ids.requestId,
        messageId: ids.messageId,
        ok: false,
        ...reportFailureFields("DELEGATION_CONFLICT"),
      },
      {
        type: "report.deliver",
        attemptId: ids.attemptId,
        reportId: ids.reportId,
        deliveryMessageId: ids.deliveryMessageId,
        dshSessionId: ids.dshSessionId,
        threadId: ids.threadId,
        intervalId: ids.intervalId,
        status: "completed",
        text: "done",
        truncated: false,
      },
      {
        type: "report.deliver",
        attemptId: uuid(),
        reportId: ids.reportId,
        deliveryMessageId: ids.deliveryMessageId,
        dshSessionId: ids.dshSessionId,
        threadId: ids.threadId,
        intervalId: ids.intervalId,
        status: "incomplete",
        text: "",
        truncated: false,
        diagnostic: reportDiagnostic("PI_NO_FINAL_TEXT"),
      },
      {
        type: "report.ack",
        attemptId: ids.attemptId,
        reportId: ids.reportId,
        deliveryMessageId: ids.deliveryMessageId,
      },
      {
        type: "report.notDelivered",
        attemptId: ids.attemptId,
        reportId: ids.reportId,
        deliveryMessageId: ids.deliveryMessageId,
        reason: "TARGET_NOT_LIVE",
      },
      {
        type: "session.available",
        dshSessionIds: [ids.dshSessionId, ids.dshSessionId],
      },
      {
        type: "worker.register",
        threadId: ids.threadId,
        workerInstanceId: ids.workerInstanceId,
        workerToken: "worker-secret",
        piSessionId: "pi-session-1",
        cwd: "C:\\work\\project",
      },
      {
        type: "worker.task",
        intervalId: ids.intervalId,
        messageId: ids.messageId,
        correlationId: ids.correlationId,
        content: "do the task",
      },
      {
        type: "worker.taskAccepted",
        intervalId: ids.intervalId,
        messageId: ids.messageId,
        workerInstanceId: ids.workerInstanceId,
      },
      {
        type: "worker.taskDeferred",
        intervalId: ids.intervalId,
        messageId: ids.messageId,
        workerInstanceId: ids.workerInstanceId,
        reason: "worker-busy",
      },
      { type: "worker.idle", workerInstanceId: ids.workerInstanceId },
      {
        type: "worker.humanAttention",
        workerInstanceId: ids.workerInstanceId,
        threadId: ids.threadId,
        intervalId: ids.intervalId,
        state: "waiting",
        kind: "confirm",
      },
      {
        type: "worker.outcome",
        intervalId: ids.intervalId,
        messageId: ids.messageId,
        workerInstanceId: ids.workerInstanceId,
        correlationId: ids.correlationId,
        status: "completed",
        capturedText: "done",
        captureTruncated: false,
      },
      {
        type: "worker.outcome",
        intervalId: ids.intervalId,
        messageId: ids.messageId,
        workerInstanceId: ids.workerInstanceId,
        correlationId: ids.correlationId,
        status: "incomplete",
        capturedText: "partial",
        captureTruncated: false,
        diagnostic: reportDiagnostic("PI_INCOMPLETE_STOP"),
      },
      {
        type: "attach.open",
        requestId: ids.requestId,
        threadId: ids.threadId,
        takeover: true,
      },
      {
        type: "attach.opened",
        requestId: ids.requestId,
        threadId: ids.threadId,
        clientId: "attach-client-1",
        role: "controller",
        rows: 36,
        cols: 120,
      },
      {
        type: "terminal.snapshot",
        threadId: ids.threadId,
        seq: 9,
        rows: 36,
        cols: 120,
        snapshot: "screen snapshot",
      },
      {
        type: "terminal.output",
        threadId: ids.threadId,
        seq: 10,
        data: Buffer.from("hello").toString("base64"),
      },
      {
        type: "terminal.input",
        threadId: ids.threadId,
        data: Buffer.from("keys").toString("base64"),
      },
      { type: "terminal.resize", threadId: ids.threadId, rows: 40, cols: 100 },
      { type: "terminal.resized", threadId: ids.threadId, rows: 40, cols: 100, seq: 11 },
      { type: "controller.takeover", requestId: ids.requestId, threadId: ids.threadId },
      {
        type: "attach.roleChanged",
        threadId: ids.threadId,
        clientId: "attach-client-1",
        role: "controller",
        reason: "takeover",
      },
      {
        type: "attach.closed",
        threadId: ids.threadId,
        clientId: "attach-client-1",
        reason: "client-detached",
      },
      { type: "health.request", requestId: ids.requestId },
      {
        type: "health.result",
        requestId: ids.requestId,
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        hubInstanceId: "hub-1",
        busy: false,
      },
      { type: "hub.stop", requestId: ids.requestId },
      { type: "hub.stop.result", requestId: ids.requestId, ok: true },
      {
        type: "hub.stop.result",
        requestId: ids.requestId,
        ok: false,
        ...reportFailureFields("HUB_BUSY"),
      },
    ],
  };
}

function reportFailureFields(code: "DELEGATION_CONFLICT" | "HUB_BUSY") {
  // Kept local so the failure envelope must match the registry; update if registry changes.
  const table = {
    DELEGATION_CONFLICT: {
      category: "conflict",
      retryable: false,
      summary: "The delegation message id was reused with a different payload.",
    },
    HUB_BUSY: {
      category: "conflict",
      retryable: false,
      summary: "The hub is busy with active DSH work.",
    },
  } as const;
  return { code, ...table[code] };
}

describe("protocol v1 frame schemas", () => {
  it("round-trips every valid frame through text encoding", () => {
    const { frames } = validFrames();
    for (const frame of frames) {
      const text = encodeFrame(frame as never);
      expect(text).not.toContain("\n");
      const parsed = parseFrameText(text);
      expect(parsed.ok, JSON.stringify(frame)).toBe(true);
      if (parsed.ok) {
        expect(parsed.value).toEqual(frame);
      }
    }
  });

  it("rejects missing fields, unknown types, and invalid paths", () => {
    const { frames } = validFrames();
    const delegate = frames.find((frame) => frame.type === "delegate.request")!;
    const withoutContent = { ...(delegate as Record<string, unknown>) };
    delete withoutContent.content;
    expect(parseFrameText(JSON.stringify(withoutContent)).ok).toBe(false);
    const relative = { ...(delegate as Record<string, unknown>), workdir: "relative/path" };
    const relativeResult = parseFrameText(JSON.stringify(relative));
    expect(relativeResult.ok).toBe(false);
    if (!relativeResult.ok) expect(relativeResult.code).toBe("PROTOCOL_ERROR");
    expect(parseFrameText(JSON.stringify({ type: "unknown.frame" })).ok).toBe(false);
    const extra = { ...(delegate as Record<string, unknown>), extra: true };
    expect(parseFrameText(JSON.stringify(extra)).ok).toBe(false);
    const emptyContent = { ...(delegate as Record<string, unknown>), content: "" };
    expect(parseFrameText(JSON.stringify(emptyContent)).ok).toBe(false);
  });

  it("rejects protocol version mismatches with the stable code", () => {
    const hello = { ...(validFrames().frames[0] as Record<string, unknown>), protocolVersion: 2 };
    const result = parseFrameText(JSON.stringify(hello));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("PROTOCOL_VERSION_MISMATCH");
      expect(result.category).toBe("protocol_error");
      expect(result.retryable).toBe(false);
    }
    const future = parseFrameText(JSON.stringify({ type: "hello", protocolVersion: 2 }));
    expect(future.ok).toBe(false);
    if (!future.ok) expect(future.code).toBe("PROTOCOL_VERSION_MISMATCH");
  });

  it("enforces bounded capture/delivery UTF-8 and worst-case JSON escaping", () => {
    const { ids } = validFrames();
    const base = {
      type: "worker.outcome",
      intervalId: ids.intervalId,
      messageId: ids.messageId,
      workerInstanceId: ids.workerInstanceId,
      correlationId: ids.correlationId,
      status: "completed",
      captureTruncated: false,
    };
    const capturable = "\u0001".repeat(REPORT_CAPTURE_MAX_BYTES);
    const accepted = parseFrameText(JSON.stringify({ ...base, capturedText: capturable }));
    expect(accepted.ok).toBe(true);
    const tooLargeCapture = parseFrameText(
      JSON.stringify({ ...base, capturedText: `${capturable}x` }),
    );
    expect(tooLargeCapture.ok).toBe(false);

    const reportBase = {
      type: "report.deliver",
      attemptId: uuid(),
      reportId: ids.reportId,
      deliveryMessageId: ids.deliveryMessageId,
      dshSessionId: ids.dshSessionId,
      threadId: ids.threadId,
      intervalId: ids.intervalId,
      status: "completed",
      truncated: false,
    };
    const delivery = parseFrameText(
      JSON.stringify({ ...reportBase, text: "x".repeat(REPORT_DELIVERY_MAX_BYTES) }),
    );
    expect(delivery.ok).toBe(true);
    const tooLargeDelivery = parseFrameText(
      JSON.stringify({ ...reportBase, text: "x".repeat(REPORT_DELIVERY_MAX_BYTES + 1) }),
    );
    expect(tooLargeDelivery.ok).toBe(false);
    const multibyteTooLarge = parseFrameText(
      JSON.stringify({
        ...reportBase,
        text: "汉".repeat(Math.floor(REPORT_DELIVERY_MAX_BYTES / 3) + 1),
      }),
    );
    expect(multibyteTooLarge.ok).toBe(false);
    const oversizedFrame = parseFrameText("x".repeat(MAX_FRAME_BYTES + 1));
    expect(oversizedFrame.ok).toBe(false);
    if (!oversizedFrame.ok) {
      expect(oversizedFrame.code).toBe("PROTOCOL_ERROR");
      expect(oversizedFrame.details?.issue).toBe("frame_too_large");
    }
  });

  it("requires matching terminal diagnostics and rejects non-whitelisted templates", () => {
    const { ids } = validFrames();
    const outcome = {
      type: "worker.outcome",
      intervalId: ids.intervalId,
      messageId: ids.messageId,
      workerInstanceId: ids.workerInstanceId,
      correlationId: ids.correlationId,
      captureTruncated: false,
    };
    expect(protocolFrameSchema.safeParse({ ...outcome, status: "completed" }).success).toBe(true);
    expect(
      protocolFrameSchema.safeParse({
        ...outcome,
        status: "completed",
        diagnostic: reportDiagnostic("PI_ABORTED"),
      }).success,
    ).toBe(false);
    expect(protocolFrameSchema.safeParse({ ...outcome, status: "incomplete" }).success).toBe(false);
    expect(
      protocolFrameSchema.safeParse({
        ...outcome,
        status: "incomplete",
        diagnostic: { code: "PI_NO_FINAL_TEXT", summary: "custom summary" },
      }).success,
    ).toBe(false);
    expect(
      protocolFrameSchema.safeParse({
        ...outcome,
        status: "incomplete",
        diagnostic: { code: "NOT_A_CODE", summary: "anything" },
      }).success,
    ).toBe(false);
    expect(
      protocolFrameSchema.safeParse({
        ...outcome,
        status: "failed",
        diagnostic: reportDiagnostic("PI_RUNTIME_FAILED"),
      }).success,
    ).toBe(true);
    expect(
      protocolFrameSchema.safeParse({
        ...outcome,
        status: "incomplete",
        diagnostic: reportDiagnostic("PI_ABORTED"),
      }).success,
    ).toBe(false);
    expect(
      protocolFrameSchema.safeParse({
        ...outcome,
        status: "aborted",
        diagnostic: reportDiagnostic("PI_ABORTED"),
      }).success,
    ).toBe(true);
    expect(
      protocolFrameSchema.safeParse({
        ...outcome,
        status: "interrupted",
        diagnostic: reportDiagnostic("HUB_INTERRUPTED"),
      }).success,
    ).toBe(true);

    const report = {
      type: "report.deliver",
      attemptId: uuid(),
      reportId: ids.reportId,
      deliveryMessageId: ids.deliveryMessageId,
      dshSessionId: ids.dshSessionId,
      threadId: ids.threadId,
      intervalId: ids.intervalId,
      text: "x",
      truncated: false,
    };
    expect(protocolFrameSchema.safeParse({ ...report, status: "incomplete" }).success).toBe(false);
    expect(
      protocolFrameSchema.safeParse({
        ...report,
        status: "failed",
        diagnostic: reportDiagnostic("PI_RUNTIME_FAILED"),
      }).success,
    ).toBe(true);
    expect(
      protocolFrameSchema.safeParse({
        ...report,
        status: "completed",
        diagnostic: reportDiagnostic("PI_RUNTIME_FAILED"),
      }).success,
    ).toBe(false);
  });

  it("enforces ack/notDelivered IDs, attempt UUIDs and target-not-live only", () => {
    const { ids } = validFrames();
    const ack = {
      type: "report.ack",
      attemptId: ids.attemptId,
      reportId: ids.reportId,
      deliveryMessageId: ids.deliveryMessageId,
    };
    expect(protocolFrameSchema.safeParse(ack).success).toBe(true);
    expect(protocolFrameSchema.safeParse({ ...ack, attemptId: "not-a-uuid" }).success).toBe(false);
    expect(protocolFrameSchema.safeParse({ ...ack, deliveryMessageId: undefined }).success).toBe(
      false,
    );
    const notDelivered = { ...ack, type: "report.notDelivered", reason: "TARGET_NOT_LIVE" };
    expect(protocolFrameSchema.safeParse(notDelivered).success).toBe(true);
    expect(protocolFrameSchema.safeParse({ ...notDelivered, reason: "OTHER" }).success).toBe(false);
    expect(protocolFrameSchema.safeParse({ ...notDelivered, attemptId: "nope" }).success).toBe(
      false,
    );
  });

  it("keeps humanAttention non-terminal and rejects title/answer payloads", () => {
    const { ids } = validFrames();
    const attention = {
      type: "worker.humanAttention",
      workerInstanceId: ids.workerInstanceId,
      threadId: ids.threadId,
      state: "waiting",
      kind: "confirm",
    };
    expect(protocolFrameSchema.safeParse(attention).success).toBe(true);
    expect(protocolFrameSchema.safeParse({ ...attention, title: "secret" }).success).toBe(false);
    expect(protocolFrameSchema.safeParse({ ...attention, answer: "yes" }).success).toBe(false);
    expect(protocolFrameSchema.safeParse({ ...attention, state: "waiting_human" }).success).toBe(
      false,
    );
    expect(protocolFrameSchema.safeParse({ ...attention, state: "resolved" }).success).toBe(true);
  });

  it("keeps session.available as a full set input (empty and duplicates allowed)", () => {
    expect(
      protocolFrameSchema.safeParse({ type: "session.available", dshSessionIds: [] }).success,
    ).toBe(true);
    const duplicate = protocolFrameSchema.parse({
      type: "session.available",
      dshSessionIds: ["a", "a", "unknown"],
    });
    expect(duplicate).toEqual({
      type: "session.available",
      dshSessionIds: ["a", "a", "unknown"],
    });
    expect(
      protocolFrameSchema.safeParse({
        type: "terminal.resized",
        threadId: "t",
        rows: 36,
        cols: 120,
        seq: 7,
      }).success,
    ).toBe(true);
  });

  it("distinguishes delegate.request messageId from the per-transmission requestId", () => {
    const { frames } = validFrames();
    const delegate = frames.find((frame) => frame.type === "delegate.request")!;
    expect(delegate.messageId).not.toBe(delegate.requestId);
    const result = frames.find((frame) => frame.type === "delegate.result" && frame.ok === true)!;
    expect(result.messageId).toBe(delegate.messageId);
  });
});
