import type { SafeLogFields } from "./types.js";

export const SAFE_STRING_FIELDS = [
  "correlationId",
  "threadId",
  "messageId",
  "intervalId",
  "reportId",
  "workerInstanceId",
  "dshSessionId",
  "hubInstanceId",
  "attemptId",
  "requestId",
  "clientId",
  "clientKind",
  "code",
  "category",
  "state",
  "role",
  "kind",
  "stage",
  "reason",
  "status",
  "outcome",
  "source",
  "channel",
  "mode",
  "method",
] as const;

export const SAFE_NUMBER_FIELDS = [
  "durationMs",
  "count",
  "bytes",
  "rows",
  "cols",
  "seq",
  "attempt",
  "delayMs",
  "limitBytes",
  "maxBytes",
] as const;

export const SAFE_BOOLEAN_FIELDS = ["retryable", "truncated", "ok", "busy"] as const;

export const SAFE_FIELD_KEYS = [
  ...SAFE_STRING_FIELDS,
  ...SAFE_NUMBER_FIELDS,
  ...SAFE_BOOLEAN_FIELDS,
] as const;

const SAFE_STRING_FIELDS_SET = new Set<string>(SAFE_STRING_FIELDS);
const SAFE_NUMBER_FIELDS_SET = new Set<string>(SAFE_NUMBER_FIELDS);
const SAFE_BOOLEAN_FIELDS_SET = new Set<string>(SAFE_BOOLEAN_FIELDS);

// Safe identifiers, codes, and paths are short opaque tokens. Free text with
// whitespace (prompts, report bodies, PTY output) fails this check and is dropped.
export const SAFE_STRING_VALUE_PATTERN = /^[A-Za-z0-9_.:@/\\-]{1,160}$/;

export const EVENT_CODE_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export const DIAGNOSTIC_EVENT_PREFIXES = [
  "delegation",
  "worker",
  "report",
  "session",
  "attach",
  "hub",
  "protocol",
  "diagnostics",
  "pi",
] as const;

export type SanitizedLogFields = Record<string, string | number | boolean>;

export function normalizeEventCode(eventCode: string): string {
  return EVENT_CODE_PATTERN.test(eventCode) ? eventCode : "diagnostics.invalid_event";
}

export function sanitizeSafeFields(input: SafeLogFields | undefined): SanitizedLogFields {
  if (!input || typeof input !== "object") return {};
  const out: SanitizedLogFields = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    if (SAFE_STRING_FIELDS_SET.has(key)) {
      if (
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= 160 &&
        SAFE_STRING_VALUE_PATTERN.test(value)
      ) {
        out[key] = value;
      }
      continue;
    }
    if (SAFE_NUMBER_FIELDS_SET.has(key)) {
      if (typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 1e15) {
        out[key] = value;
      }
      continue;
    }
    if (SAFE_BOOLEAN_FIELDS_SET.has(key)) {
      if (typeof value === "boolean") out[key] = value;
      continue;
    }
    // Every other key (content, prompt, token, env, pty, body, stack, ...) is dropped.
  }
  return out;
}
