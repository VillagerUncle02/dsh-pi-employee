export const FAILURE_CATEGORIES = [
  "invalid_input",
  "not_found",
  "conflict",
  "permission_denied",
  "unavailable",
  "timeout",
  "cancelled",
  "protocol_error",
  "internal",
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export const FAILURE_CODES = [
  "INVALID_INPUT",
  "INVALID_WORKDIR",
  "HUMAN_ATTENTION_REQUIRED",
  "DELEGATION_CONFLICT",
  "HUB_UNAVAILABLE",
  "HUB_BUSY",
  "AUTHENTICATION_FAILED",
  "PROTOCOL_VERSION_MISMATCH",
  "PROTOCOL_ERROR",
  "THREAD_NOT_FOUND",
  "ROLE_FORBIDDEN",
  "TARGET_NOT_LIVE",
  "PI_START_FAILED",
  "PI_INPUT_FAILED",
  "PI_RUNTIME_FAILED",
  "BRIDGE_DISCONNECTED",
  "PI_HOST_UNSUPPORTED",
  "HUB_INTERRUPTED",
  "INTERNAL",
] as const;

export type FailureCode = (typeof FAILURE_CODES)[number];

export interface FailureCodeDefinition {
  readonly category: FailureCategory;
  readonly retryable: boolean;
  readonly summary: string;
}

export const FAILURE_REGISTRY = {
  INVALID_INPUT: {
    category: "invalid_input",
    retryable: false,
    summary: "Input is invalid.",
  },
  INVALID_WORKDIR: {
    category: "invalid_input",
    retryable: false,
    summary: "Working directory is invalid or does not exist.",
  },
  HUMAN_ATTENTION_REQUIRED: {
    category: "conflict",
    retryable: false,
    summary: "Project trust requires human attention.",
  },
  DELEGATION_CONFLICT: {
    category: "conflict",
    retryable: false,
    summary: "The delegation message id was reused with a different payload.",
  },
  HUB_UNAVAILABLE: {
    category: "unavailable",
    retryable: true,
    summary: "The local hub is unavailable.",
  },
  HUB_BUSY: {
    category: "conflict",
    retryable: false,
    summary: "The hub is busy with active DSH work.",
  },
  AUTHENTICATION_FAILED: {
    category: "permission_denied",
    retryable: false,
    summary: "Authentication failed.",
  },
  PROTOCOL_VERSION_MISMATCH: {
    category: "protocol_error",
    retryable: false,
    summary: "Protocol version mismatch.",
  },
  PROTOCOL_ERROR: {
    category: "protocol_error",
    retryable: false,
    summary: "Protocol message is invalid.",
  },
  THREAD_NOT_FOUND: {
    category: "not_found",
    retryable: false,
    summary: "Thread was not found.",
  },
  ROLE_FORBIDDEN: {
    category: "permission_denied",
    retryable: false,
    summary: "The client role is not permitted for this operation.",
  },
  TARGET_NOT_LIVE: {
    category: "unavailable",
    retryable: false,
    summary: "The target DSH session is not live.",
  },
  PI_START_FAILED: {
    category: "unavailable",
    retryable: false,
    summary: "PI worker failed to start.",
  },
  PI_INPUT_FAILED: {
    category: "unavailable",
    retryable: false,
    summary: "PI did not confirm the injected task input.",
  },
  PI_RUNTIME_FAILED: {
    category: "unavailable",
    retryable: false,
    summary: "PI run failed at runtime.",
  },
  BRIDGE_DISCONNECTED: {
    category: "unavailable",
    retryable: false,
    summary: "PI bridge connection was lost.",
  },
  PI_HOST_UNSUPPORTED: {
    category: "unavailable",
    retryable: false,
    summary: "The PI host is not supported.",
  },
  HUB_INTERRUPTED: {
    category: "unavailable",
    retryable: false,
    summary: "Hub lost the active task before a terminal outcome.",
  },
  INTERNAL: {
    category: "internal",
    retryable: false,
    summary: "Internal error.",
  },
} as const satisfies Record<FailureCode, FailureCodeDefinition>;

export type FailureDetailValue = string | number | boolean;

export interface Failure {
  readonly ok: false;
  readonly code: FailureCode;
  readonly category: FailureCategory;
  readonly retryable: boolean;
  readonly summary: string;
  readonly details?: Readonly<Record<string, FailureDetailValue>>;
}

export interface Success<T> {
  readonly ok: true;
  readonly value: T;
}

export type Result<T> = Success<T> | Failure;

export function ok<T>(value: T): Success<T> {
  return { ok: true, value };
}

/**
 * Build a failure strictly from the allowlisted registry.
 * Callers never supply free-form text, raw error messages, or stacks.
 */
export function fail(
  code: FailureCode,
  details?: Readonly<Record<string, FailureDetailValue>>,
): Failure {
  const definition = FAILURE_REGISTRY[code];
  const failure: Failure = {
    ok: false,
    code,
    category: definition.category,
    retryable: definition.retryable,
    summary: definition.summary,
  };
  if (details) {
    const bounded = boundDetails(details);
    if (Object.keys(bounded).length > 0) {
      return { ...failure, details: bounded };
    }
  }
  return failure;
}

/**
 * Convert an unexpected exception at a boundary into INTERNAL.
 * Raw messages and stacks are deliberately discarded.
 */
export function internalFailure(): Failure {
  return fail("INTERNAL");
}

/**
 * Boundary helper: unknown thrown values always collapse to INTERNAL.
 * The original message, stack, and payload are never copied into the result.
 */
export function failureFromUnknown(_error: unknown): Failure {
  void _error;
  return fail("INTERNAL");
}

export function isFailure(value: unknown): value is Failure {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.ok !== false) return false;
  const code = candidate.code;
  if (typeof code !== "string" || !(code in FAILURE_REGISTRY)) return false;
  const definition = FAILURE_REGISTRY[code as FailureCode];
  return (
    candidate.category === definition.category &&
    candidate.retryable === definition.retryable &&
    candidate.summary === definition.summary
  );
}

function stripControlCharacters(value: string): string {
  let result = "";
  for (const character of value) {
    const code = character.charCodeAt(0);
    result += code < 0x20 || code === 0x7f ? " " : character;
  }
  return result;
}

function boundDetails(
  details: Readonly<Record<string, FailureDetailValue>>,
): Record<string, FailureDetailValue> {
  const bounded: Record<string, FailureDetailValue> = {};
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(details)) {
    if (count >= 8) break;
    const key = rawKey.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
    if (key.length === 0) continue;
    if (typeof rawValue === "number") {
      if (Number.isFinite(rawValue)) {
        bounded[key] = rawValue;
        count += 1;
      }
      continue;
    }
    if (typeof rawValue === "boolean") {
      bounded[key] = rawValue;
      count += 1;
      continue;
    }
    const value = stripControlCharacters(rawValue).slice(0, 200);
    bounded[key] = value;
    count += 1;
  }
  return bounded;
}
