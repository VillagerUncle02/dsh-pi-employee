import { z } from "zod";

import {
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  PTY_CHUNK_MAX_BYTES,
  REPORT_CAPTURE_MAX_BYTES,
  REPORT_DELIVERY_MAX_BYTES,
} from "./constants.js";
import {
  FAILURE_CATEGORIES,
  FAILURE_CODES,
  FAILURE_REGISTRY,
  fail,
  ok,
  type FailureCategory,
  type Result,
} from "./errors.js";
import {
  NON_TERMINAL_INTERVAL_STATES,
  REPORT_DIAGNOSTIC_CODES,
  REPORT_DIAGNOSTICS,
  TERMINAL_STATUSES,
  type TerminalStatus,
} from "./terminal-diagnostics.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).length;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const idSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !hasControlCharacters(value), "id must not contain control characters");

export const messageIdSchema = idSchema;
export const correlationIdSchema = idSchema;
export const threadIdSchema = idSchema;
export const intervalIdSchema = idSchema;
export const reportIdSchema = idSchema;
export const deliveryMessageIdSchema = idSchema;
export const workerInstanceIdSchema = idSchema;
export const dshSessionIdSchema = idSchema;
export const piSessionIdSchema = idSchema;
export const requestIdSchema = idSchema;

export const protocolVersionSchema = z.literal(PROTOCOL_VERSION);
export const clientKindSchema = z.enum(["dsh-plugin", "pi-bridge", "attach", "cli"]);
export type ClientKind = z.infer<typeof clientKindSchema>;

export const attachmentRoleSchema = z.enum(["controller", "observer"]);
export type AttachmentRole = z.infer<typeof attachmentRoleSchema>;

export const humanAttentionKindSchema = z.enum(["confirm", "select", "input", "editor", "custom"]);
export type HumanAttentionKind = z.infer<typeof humanAttentionKindSchema>;

export const terminalStatusSchema = z.enum(TERMINAL_STATUSES);
export const nonTerminalIntervalStateSchema = z.enum(NON_TERMINAL_INTERVAL_STATES);

const boundedSummarySchema = z.string().min(1).max(300);
const utf8BoundedString = (maxBytes: number) =>
  z.string().refine((value) => utf8ByteLength(value) <= maxBytes, {
    message: `UTF-8 length must be at most ${maxBytes} bytes`,
  });

const absolutePathSchema = z
  .string()
  .min(1)
  .max(32767)
  .refine((value) => !value.includes("\u0000"), "path must not contain NUL")
  .refine(
    (value) => /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/.test(value),
    "path must be absolute",
  );

const textContentSchema = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\u0000"), "content must not contain NUL");

const base64Schema = z
  .string()
  .regex(
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
    "value must be valid base64",
  );

const boundedBase64Schema = (maxDecodedBytes: number) =>
  base64Schema.refine(
    (value) => Buffer.from(value, "base64").length <= maxDecodedBytes,
    `decoded bytes must be at most ${maxDecodedBytes}`,
  );

export const reportDiagnosticSchema = z
  .strictObject({
    code: z.enum(REPORT_DIAGNOSTIC_CODES),
    summary: boundedSummarySchema,
  })
  .superRefine((diagnostic, context) => {
    const expected = REPORT_DIAGNOSTICS[diagnostic.code].summary;
    if (diagnostic.summary !== expected) {
      context.addIssue({
        code: "custom",
        message: "diagnostic summary must match the allowlisted template",
        path: ["summary"],
      });
    }
  });
export type ReportDiagnosticSchema = z.infer<typeof reportDiagnosticSchema>;

function validateTerminalDiagnostic(
  status: TerminalStatus,
  diagnostic: ReportDiagnosticSchema | undefined,
  context: z.RefinementCtx,
): void {
  if (status === "completed") {
    if (diagnostic !== undefined) {
      context.addIssue({
        code: "custom",
        message: "completed reports must not carry a diagnostic",
        path: ["diagnostic"],
      });
    }
    return;
  }
  if (diagnostic === undefined) {
    context.addIssue({
      code: "custom",
      message: "non-completed reports require a diagnostic",
      path: ["diagnostic"],
    });
    return;
  }
  if (
    !(REPORT_DIAGNOSTICS[diagnostic.code].statuses as readonly TerminalStatus[]).includes(status)
  ) {
    context.addIssue({
      code: "custom",
      message: "diagnostic code is not allowed for this terminal status",
      path: ["diagnostic", "code"],
    });
  }
}

const failureCodeSchema = z.enum(FAILURE_CODES);
const failureCategorySchema = z.enum(FAILURE_CATEGORIES);

export const failureEnvelopeSchema = z
  .strictObject({
    code: failureCodeSchema,
    category: failureCategorySchema,
    retryable: z.boolean(),
    summary: boundedSummarySchema,
  })
  .superRefine((failure, context) => {
    const definition = FAILURE_REGISTRY[failure.code];
    if (
      failure.category !== definition.category ||
      failure.retryable !== definition.retryable ||
      failure.summary !== definition.summary
    ) {
      context.addIssue({
        code: "custom",
        message: "failure envelope must match the failure registry",
      });
    }
  });
export type FailureEnvelope = z.infer<typeof failureEnvelopeSchema>;

export const helloFrameSchema = z.strictObject({
  type: z.literal("hello"),
  protocolVersion: protocolVersionSchema,
  token: z.string().min(1).max(512),
  clientKind: clientKindSchema,
  clientInstanceId: z.string().min(1).max(200),
});

export const helloResultFrameSchema = z.strictObject({
  type: z.literal("hello.result"),
  ok: z.literal(true),
  protocolVersion: protocolVersionSchema,
  hubInstanceId: z.string().min(1).max(200),
});

export const errorFrameSchema = z
  .strictObject({
    type: z.literal("error"),
    requestId: requestIdSchema.optional(),
    ...failureEnvelopeSchema.shape,
  })
  .superRefine((frame, context) => {
    const definition = FAILURE_REGISTRY[frame.code];
    if (
      frame.category !== definition.category ||
      frame.retryable !== definition.retryable ||
      frame.summary !== definition.summary
    ) {
      context.addIssue({
        code: "custom",
        message: "error frame must match the failure registry",
      });
    }
  });

export const delegateRequestFrameSchema = z.strictObject({
  type: z.literal("delegate.request"),
  requestId: requestIdSchema,
  messageId: messageIdSchema,
  correlationId: correlationIdSchema,
  dshSessionId: dshSessionIdSchema,
  workdir: absolutePathSchema,
  content: textContentSchema,
  description: z.string().max(2000).optional(),
});

export const delegateResultFrameSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    type: z.literal("delegate.result"),
    requestId: requestIdSchema,
    messageId: messageIdSchema,
    ok: z.literal(true),
    threadId: threadIdSchema,
    status: z.literal("accepted"),
  }),
  z
    .strictObject({
      type: z.literal("delegate.result"),
      requestId: requestIdSchema,
      messageId: messageIdSchema.optional(),
      ok: z.literal(false),
      ...failureEnvelopeSchema.shape,
    })
    .superRefine((frame, context) => {
      const definition = FAILURE_REGISTRY[frame.code];
      if (
        frame.category !== definition.category ||
        frame.retryable !== definition.retryable ||
        frame.summary !== definition.summary
      ) {
        context.addIssue({
          code: "custom",
          message: "delegate failure result must match the failure registry",
        });
      }
    }),
]);

export const reportDeliverFrameSchema = z
  .strictObject({
    type: z.literal("report.deliver"),
    attemptId: z.uuid(),
    reportId: reportIdSchema,
    deliveryMessageId: deliveryMessageIdSchema,
    dshSessionId: dshSessionIdSchema,
    threadId: threadIdSchema,
    intervalId: intervalIdSchema,
    status: terminalStatusSchema,
    text: utf8BoundedString(REPORT_DELIVERY_MAX_BYTES),
    truncated: z.boolean(),
    diagnostic: reportDiagnosticSchema.optional(),
  })
  .superRefine((frame, context) => {
    validateTerminalDiagnostic(frame.status, frame.diagnostic, context);
  });

export const reportAckFrameSchema = z.strictObject({
  type: z.literal("report.ack"),
  attemptId: z.uuid(),
  reportId: reportIdSchema,
  deliveryMessageId: deliveryMessageIdSchema,
});

export const reportNotDeliveredFrameSchema = z.strictObject({
  type: z.literal("report.notDelivered"),
  attemptId: z.uuid(),
  reportId: reportIdSchema,
  deliveryMessageId: deliveryMessageIdSchema,
  reason: z.literal("TARGET_NOT_LIVE"),
});

export const sessionAvailableFrameSchema = z.strictObject({
  type: z.literal("session.available"),
  dshSessionIds: z.array(dshSessionIdSchema).max(1000),
});

export const workerRegisterFrameSchema = z.strictObject({
  type: z.literal("worker.register"),
  threadId: threadIdSchema,
  workerInstanceId: workerInstanceIdSchema,
  workerToken: z.string().min(1).max(512),
  piSessionId: piSessionIdSchema,
  cwd: absolutePathSchema,
});

export const workerTaskFrameSchema = z.strictObject({
  type: z.literal("worker.task"),
  intervalId: intervalIdSchema,
  messageId: messageIdSchema,
  correlationId: correlationIdSchema,
  content: textContentSchema,
});

export const workerTaskAcceptedFrameSchema = z.strictObject({
  type: z.literal("worker.taskAccepted"),
  intervalId: intervalIdSchema,
  messageId: messageIdSchema,
  workerInstanceId: workerInstanceIdSchema,
});

export const workerTaskDeferredFrameSchema = z.strictObject({
  type: z.literal("worker.taskDeferred"),
  intervalId: intervalIdSchema,
  messageId: messageIdSchema,
  workerInstanceId: workerInstanceIdSchema,
  reason: z.literal("worker-busy"),
});

export const workerIdleFrameSchema = z.strictObject({
  type: z.literal("worker.idle"),
  workerInstanceId: workerInstanceIdSchema,
});

export const workerHumanAttentionFrameSchema = z.strictObject({
  type: z.literal("worker.humanAttention"),
  workerInstanceId: workerInstanceIdSchema,
  threadId: threadIdSchema,
  intervalId: intervalIdSchema.optional(),
  state: z.enum(["waiting", "resolved"]),
  kind: humanAttentionKindSchema,
});

export const workerOutcomeFrameSchema = z
  .strictObject({
    type: z.literal("worker.outcome"),
    intervalId: intervalIdSchema,
    messageId: messageIdSchema,
    workerInstanceId: workerInstanceIdSchema,
    correlationId: correlationIdSchema,
    status: terminalStatusSchema,
    capturedText: utf8BoundedString(REPORT_CAPTURE_MAX_BYTES).optional(),
    captureTruncated: z.boolean(),
    diagnostic: reportDiagnosticSchema.optional(),
  })
  .superRefine((frame, context) => {
    validateTerminalDiagnostic(frame.status, frame.diagnostic, context);
  });

export const attachOpenFrameSchema = z.strictObject({
  type: z.literal("attach.open"),
  requestId: requestIdSchema,
  threadId: threadIdSchema,
  takeover: z.boolean().optional(),
});

export const attachOpenedFrameSchema = z.strictObject({
  type: z.literal("attach.opened"),
  requestId: requestIdSchema,
  threadId: threadIdSchema,
  clientId: idSchema,
  role: attachmentRoleSchema,
  rows: z.number().int().min(1).max(2000),
  cols: z.number().int().min(1).max(2000),
});

export const terminalSnapshotFrameSchema = z.strictObject({
  type: z.literal("terminal.snapshot"),
  threadId: threadIdSchema,
  seq: z.number().int().nonnegative(),
  rows: z.number().int().min(1).max(2000),
  cols: z.number().int().min(1).max(2000),
  snapshot: z.string(),
});

export const terminalOutputFrameSchema = z.strictObject({
  type: z.literal("terminal.output"),
  threadId: threadIdSchema,
  seq: z.number().int().nonnegative(),
  data: boundedBase64Schema(PTY_CHUNK_MAX_BYTES),
});

export const terminalInputFrameSchema = z.strictObject({
  type: z.literal("terminal.input"),
  threadId: threadIdSchema,
  data: boundedBase64Schema(PTY_CHUNK_MAX_BYTES),
});

export const terminalResizeFrameSchema = z.strictObject({
  type: z.literal("terminal.resize"),
  threadId: threadIdSchema,
  rows: z.number().int().min(1).max(2000),
  cols: z.number().int().min(1).max(2000),
});

export const terminalResizedFrameSchema = z.strictObject({
  type: z.literal("terminal.resized"),
  threadId: threadIdSchema,
  rows: z.number().int().min(1).max(2000),
  cols: z.number().int().min(1).max(2000),
  seq: z.number().int().nonnegative(),
});

export const controllerTakeoverFrameSchema = z.strictObject({
  type: z.literal("controller.takeover"),
  requestId: requestIdSchema,
  threadId: threadIdSchema,
});

export const attachRoleChangedFrameSchema = z.strictObject({
  type: z.literal("attach.roleChanged"),
  threadId: threadIdSchema,
  clientId: idSchema,
  role: attachmentRoleSchema,
  reason: z.enum(["first-controller", "takeover", "demoted", "released"]),
});

export const attachClosedFrameSchema = z.strictObject({
  type: z.literal("attach.closed"),
  threadId: threadIdSchema,
  clientId: idSchema,
  reason: z.enum(["client-detached", "backpressure", "worker-exited", "hub-stopped", "error"]),
});

export const healthRequestFrameSchema = z.strictObject({
  type: z.literal("health.request"),
  requestId: requestIdSchema,
});

export const healthResultFrameSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    type: z.literal("health.result"),
    requestId: requestIdSchema,
    ok: z.literal(true),
    protocolVersion: protocolVersionSchema,
    hubInstanceId: z.string().min(1).max(200),
    busy: z.boolean(),
  }),
  z
    .strictObject({
      type: z.literal("health.result"),
      requestId: requestIdSchema,
      ok: z.literal(false),
      ...failureEnvelopeSchema.shape,
    })
    .superRefine((frame, context) => {
      const definition = FAILURE_REGISTRY[frame.code];
      if (
        frame.category !== definition.category ||
        frame.retryable !== definition.retryable ||
        frame.summary !== definition.summary
      ) {
        context.addIssue({
          code: "custom",
          message: "health failure result must match the failure registry",
        });
      }
    }),
]);

export const hubStopRequestFrameSchema = z.strictObject({
  type: z.literal("hub.stop"),
  requestId: requestIdSchema,
});

export const hubStopResultFrameSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    type: z.literal("hub.stop.result"),
    requestId: requestIdSchema,
    ok: z.literal(true),
  }),
  z
    .strictObject({
      type: z.literal("hub.stop.result"),
      requestId: requestIdSchema,
      ok: z.literal(false),
      ...failureEnvelopeSchema.shape,
    })
    .superRefine((frame, context) => {
      const definition = FAILURE_REGISTRY[frame.code];
      if (
        frame.category !== definition.category ||
        frame.retryable !== definition.retryable ||
        frame.summary !== definition.summary
      ) {
        context.addIssue({
          code: "custom",
          message: "hub stop failure result must match the failure registry",
        });
      }
    }),
]);

export const PROTOCOL_FRAME_LIST = [
  helloFrameSchema,
  helloResultFrameSchema,
  errorFrameSchema,
  delegateRequestFrameSchema,
  delegateResultFrameSchema,
  reportDeliverFrameSchema,
  reportAckFrameSchema,
  reportNotDeliveredFrameSchema,
  sessionAvailableFrameSchema,
  workerRegisterFrameSchema,
  workerTaskFrameSchema,
  workerTaskAcceptedFrameSchema,
  workerTaskDeferredFrameSchema,
  workerIdleFrameSchema,
  workerHumanAttentionFrameSchema,
  workerOutcomeFrameSchema,
  attachOpenFrameSchema,
  attachOpenedFrameSchema,
  terminalSnapshotFrameSchema,
  terminalOutputFrameSchema,
  terminalInputFrameSchema,
  terminalResizeFrameSchema,
  terminalResizedFrameSchema,
  controllerTakeoverFrameSchema,
  attachRoleChangedFrameSchema,
  attachClosedFrameSchema,
  healthRequestFrameSchema,
  healthResultFrameSchema,
  hubStopRequestFrameSchema,
  hubStopResultFrameSchema,
] as const;

export const protocolFrameSchema = z.discriminatedUnion("type", PROTOCOL_FRAME_LIST);

export type ProtocolFrame = z.infer<typeof protocolFrameSchema>;
export type HelloFrame = z.infer<typeof helloFrameSchema>;
export type DelegateRequestFrame = z.infer<typeof delegateRequestFrameSchema>;
export type DelegateResultFrame = z.infer<typeof delegateResultFrameSchema>;
export type ReportDeliverFrame = z.infer<typeof reportDeliverFrameSchema>;
export type ReportAckFrame = z.infer<typeof reportAckFrameSchema>;
export type ReportNotDeliveredFrame = z.infer<typeof reportNotDeliveredFrameSchema>;
export type SessionAvailableFrame = z.infer<typeof sessionAvailableFrameSchema>;
export type WorkerRegisterFrame = z.infer<typeof workerRegisterFrameSchema>;
export type WorkerTaskFrame = z.infer<typeof workerTaskFrameSchema>;
export type WorkerTaskAcceptedFrame = z.infer<typeof workerTaskAcceptedFrameSchema>;
export type WorkerTaskDeferredFrame = z.infer<typeof workerTaskDeferredFrameSchema>;
export type WorkerIdleFrame = z.infer<typeof workerIdleFrameSchema>;
export type WorkerHumanAttentionFrame = z.infer<typeof workerHumanAttentionFrameSchema>;
export type WorkerOutcomeFrame = z.infer<typeof workerOutcomeFrameSchema>;
export type AttachOpenFrame = z.infer<typeof attachOpenFrameSchema>;
export type AttachOpenedFrame = z.infer<typeof attachOpenedFrameSchema>;
export type TerminalSnapshotFrame = z.infer<typeof terminalSnapshotFrameSchema>;
export type TerminalOutputFrame = z.infer<typeof terminalOutputFrameSchema>;
export type TerminalInputFrame = z.infer<typeof terminalInputFrameSchema>;
export type TerminalResizeFrame = z.infer<typeof terminalResizeFrameSchema>;
export type TerminalResizedFrame = z.infer<typeof terminalResizedFrameSchema>;
export type AttachRoleChangedFrame = z.infer<typeof attachRoleChangedFrameSchema>;
export type AttachClosedFrame = z.infer<typeof attachClosedFrameSchema>;
export type HealthRequestFrame = z.infer<typeof healthRequestFrameSchema>;
export type HealthResultFrame = z.infer<typeof healthResultFrameSchema>;
export type HubStopRequestFrame = z.infer<typeof hubStopRequestFrameSchema>;
export type HubStopResultFrame = z.infer<typeof hubStopResultFrameSchema>;

export const CLIENT_FRAME_TYPES = [
  "hello",
  "delegate.request",
  "report.ack",
  "report.notDelivered",
  "session.available",
  "worker.register",
  "worker.taskAccepted",
  "worker.taskDeferred",
  "worker.idle",
  "worker.humanAttention",
  "worker.outcome",
  "attach.open",
  "terminal.input",
  "terminal.resize",
  "controller.takeover",
  "health.request",
  "hub.stop",
] as const;

export const SERVER_FRAME_TYPES = [
  "hello.result",
  "error",
  "delegate.result",
  "report.deliver",
  "worker.task",
  "attach.opened",
  "terminal.snapshot",
  "terminal.output",
  "terminal.resized",
  "attach.roleChanged",
  "attach.closed",
  "health.result",
  "hub.stop.result",
] as const;

export type ClientFrameType = (typeof CLIENT_FRAME_TYPES)[number];
export type ServerFrameType = (typeof SERVER_FRAME_TYPES)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseProtocolFrame(input: unknown): Result<ProtocolFrame> {
  const parsed = protocolFrameSchema.safeParse(input);
  if (!parsed.success) {
    return fail("PROTOCOL_ERROR", { issue: "invalid_frame" });
  }
  return ok(parsed.data);
}

export function parseFrameText(input: string | Uint8Array): Result<ProtocolFrame> {
  let rawText: string;
  if (typeof input === "string") {
    if (utf8ByteLength(input) > MAX_FRAME_BYTES) {
      return fail("PROTOCOL_ERROR", { issue: "frame_too_large" });
    }
    rawText = input;
  } else {
    if (input.byteLength > MAX_FRAME_BYTES) {
      return fail("PROTOCOL_ERROR", { issue: "frame_too_large" });
    }
    rawText = textDecoder.decode(input);
  }
  if (rawText.trim().length === 0) {
    return fail("PROTOCOL_ERROR", { issue: "empty_frame" });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return fail("PROTOCOL_ERROR", { issue: "invalid_json" });
  }
  if (isRecord(parsed) && parsed.type === "hello" && parsed.protocolVersion !== PROTOCOL_VERSION) {
    return fail("PROTOCOL_VERSION_MISMATCH", { issue: "hello_version" });
  }
  if (
    isRecord(parsed) &&
    typeof parsed.protocolVersion === "number" &&
    parsed.protocolVersion !== PROTOCOL_VERSION
  ) {
    return fail("PROTOCOL_VERSION_MISMATCH", { issue: "protocol_version" });
  }
  const result = protocolFrameSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues.slice(0, 4).map((issue) => issue.path.join(".") || "frame");
    return fail("PROTOCOL_ERROR", { issue: issues.join(",").slice(0, 200) });
  }
  return ok(result.data);
}

export function encodeFrame(frame: ProtocolFrame): string {
  return JSON.stringify(frame);
}

export type { FailureCategory };
