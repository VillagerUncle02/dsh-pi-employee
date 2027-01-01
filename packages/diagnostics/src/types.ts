export const LOG_COMPONENTS = ["hub", "cli", "dsh-plugin", "pi-bridge", "attach"] as const;

export type LogComponent = (typeof LOG_COMPONENTS)[number];

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface SafeLogFields {
  correlationId?: string;
  threadId?: string;
  messageId?: string;
  intervalId?: string;
  reportId?: string;
  workerInstanceId?: string;
  dshSessionId?: string;
  hubInstanceId?: string;
  attemptId?: string;
  requestId?: string;
  clientId?: string;
  clientKind?: string;
  code?: string;
  category?: string;
  retryable?: boolean;
  state?: string;
  role?: string;
  kind?: string;
  stage?: string;
  reason?: string;
  status?: string;
  outcome?: string;
  source?: string;
  channel?: string;
  mode?: string;
  method?: string;
  durationMs?: number;
  count?: number;
  bytes?: number;
  rows?: number;
  cols?: number;
  seq?: number;
  attempt?: number;
  delayMs?: number;
  limitBytes?: number;
  maxBytes?: number;
  truncated?: boolean;
  ok?: boolean;
  busy?: boolean;
}

export interface DiagnosticLogger {
  readonly component: LogComponent;
  readonly instanceId: string;
  log(eventCode: string, fields?: SafeLogFields): void;
  debug(eventCode: string, fields?: SafeLogFields): void;
  info(eventCode: string, fields?: SafeLogFields): void;
  warn(eventCode: string, fields?: SafeLogFields): void;
  error(eventCode: string, fields?: SafeLogFields): void;
  child(context: SafeLogFields): DiagnosticLogger;
  /**
   * Restricted local logging for an unexpected internal exception.
   * Only bounded stack frame lines are kept; the raw message is discarded.
   */
  logUnexpectedError(eventCode: string, error: unknown, fields?: SafeLogFields): void;
}
