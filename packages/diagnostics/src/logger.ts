import { randomUUID } from "node:crypto";

import pino from "pino";

import { resolveDebugState } from "./debug.js";
import {
  normalizeEventCode,
  SAFE_STRING_VALUE_PATTERN,
  sanitizeSafeFields,
  type SanitizedLogFields,
} from "./fields.js";
import { resolveThresholds, RotatingFileSink, type LogThresholds } from "./sink.js";
import type { DiagnosticLogger, LogComponent, LogLevel, SafeLogFields } from "./types.js";

export const PINO_REDACT_PATHS = [
  "token",
  "*.token",
  "workerToken",
  "*.workerToken",
  "hubToken",
  "*.hubToken",
  "secret",
  "*.secret",
  "password",
  "*.password",
  "credential",
  "*.credential",
  "apiKey",
  "*.apiKey",
  "authorization",
  "*.authorization",
  "content",
  "*.content",
  "prompt",
  "*.prompt",
  "body",
  "*.body",
  "text",
  "*.text",
  "pty",
  "*.pty",
  "env",
  "*.env",
] as const;

export interface DiagnosticLoggerOptions {
  readonly home: string;
  readonly component: LogComponent;
  readonly instanceId?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cliDebug?: boolean;
  readonly clock?: () => Date;
  readonly pid?: number;
  readonly thresholds?: Partial<LogThresholds>;
  readonly stderr?: (line: string) => void;
}

interface PinoLike {
  debug(fields: object): void;
  info(fields: object): void;
  warn(fields: object): void;
  error(fields: object): void;
}

class FileDiagnosticLogger implements DiagnosticLogger {
  readonly component: LogComponent;
  readonly instanceId: string;
  private readonly pino: PinoLike;
  private readonly context: SanitizedLogFields;

  constructor(
    pinoInstance: PinoLike,
    component: LogComponent,
    instanceId: string,
    context: SanitizedLogFields,
  ) {
    this.pino = pinoInstance;
    this.component = component;
    this.instanceId = instanceId;
    this.context = context;
  }

  log(eventCode: string, fields?: SafeLogFields): void {
    this.info(eventCode, fields);
  }

  debug(eventCode: string, fields?: SafeLogFields): void {
    this.emit("debug", eventCode, fields);
  }

  info(eventCode: string, fields?: SafeLogFields): void {
    this.emit("info", eventCode, fields);
  }

  warn(eventCode: string, fields?: SafeLogFields): void {
    this.emit("warn", eventCode, fields);
  }

  error(eventCode: string, fields?: SafeLogFields): void {
    this.emit("error", eventCode, fields);
  }

  child(context: SafeLogFields): DiagnosticLogger {
    return new FileDiagnosticLogger(this.pino, this.component, this.instanceId, {
      ...this.context,
      ...sanitizeSafeFields(context),
    });
  }

  logUnexpectedError(eventCode: string, error: unknown, fields?: SafeLogFields): void {
    const safe = { ...this.context, ...sanitizeSafeFields(fields) };
    const errorName = extractErrorName(error);
    const stack = extractStackFrames(error);
    this.pino.error({
      event: normalizeEventCode(eventCode),
      ...safe,
      errorName,
      ...(stack ? { stack } : {}),
    });
  }

  private emit(level: LogLevel, eventCode: string, fields?: SafeLogFields): void {
    const safe = { ...this.context, ...sanitizeSafeFields(fields) };
    const payload = { event: normalizeEventCode(eventCode), ...safe };
    this.pino[level](payload);
  }
}

function extractErrorName(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && SAFE_STRING_VALUE_PATTERN.test(name) && name.length <= 160) {
      return name;
    }
  }
  return "Error";
}

function extractStackFrames(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const stack = (error as { stack?: unknown }).stack;
  if (typeof stack !== "string") return undefined;
  const frames = stack
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .slice(0, 8)
    .join("\n");
  if (frames.length === 0) return undefined;
  return frames.slice(0, 2048);
}

export function createDiagnosticLogger(options: DiagnosticLoggerOptions): DiagnosticLogger {
  const thresholds = resolveThresholds(options.thresholds);
  const clock = options.clock ?? (() => new Date());
  const instanceId = options.instanceId ?? randomUUID();
  const stderr = options.stderr ?? ((line: string) => process.stderr.write(line));
  const debugState = resolveDebugState(options.component, {
    env: options.env,
    cliDebug: options.cliDebug,
  });
  const sink = new RotatingFileSink({
    home: options.home,
    component: options.component,
    instanceId,
    clock,
    thresholds,
    stderr,
  });
  const destination = {
    write(line: string): void {
      sink.write(line);
    },
  };
  const pinoInstance = pino(
    {
      level: debugState.level,
      base: {
        component: options.component,
        pid: options.pid ?? process.pid,
        instanceId,
      },
      timestamp: () => `,"time":"${clock().toISOString()}"`,
      formatters: {
        level: (label: string) => ({ level: label }),
      },
      redact: {
        paths: [...PINO_REDACT_PATHS],
        censor: "[REDACTED]",
      },
    },
    destination,
  ) as unknown as PinoLike;
  const root = new FileDiagnosticLogger(pinoInstance, options.component, instanceId, {});
  if (debugState.unknownDebugTokens.length > 0) {
    root.warn("diagnostics.unknown_debug_component", {
      count: debugState.unknownDebugTokens.length,
    });
  }
  return root;
}
