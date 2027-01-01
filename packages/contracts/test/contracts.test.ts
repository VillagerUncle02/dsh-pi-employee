import { describe, expect, it } from "vitest";

import {
  DEFAULT_HUB_READY_TIMEOUT_MS,
  DEFAULT_REPORT_ACK_TIMEOUT_MS,
  DEFAULT_REPORT_RETRY_BASE_MS,
  DEFAULT_REPORT_RETRY_MAX_MS,
  DEFAULT_TASK_ACK_FALLBACK_MS,
  DEFAULT_WORKER_REGISTER_TIMEOUT_MS,
  FAILURE_CATEGORIES,
  FAILURE_CODES,
  FAILURE_REGISTRY,
  PI_TASK_CONFIRM_TIMEOUT_MS,
  REPORT_ACK_TIMEOUT_BOUNDS,
  REPORT_ACK_TIMEOUT_ENV,
  REPORT_RETRY_BASE_BOUNDS,
  REPORT_RETRY_BASE_ENV,
  REPORT_RETRY_MAX_BOUNDS,
  REPORT_RETRY_MAX_ENV,
  WORKER_REGISTER_TIMEOUT_BOUNDS,
  WORKER_REGISTER_TIMEOUT_ENV,
  fail,
  failureFromUnknown,
  internalFailure,
  isDiagnosticAllowedForStatus,
  isFailure,
  ok,
  reportDiagnostic,
  REPORT_DIAGNOSTICS,
  TERMINAL_STATUSES,
  INTERVAL_STATES,
} from "../src/index.js";

describe("failure contract registry", () => {
  it("enumerates every stable code with the exact category and retryable mapping", () => {
    const expected: Record<string, [string, boolean]> = {
      INVALID_INPUT: ["invalid_input", false],
      INVALID_WORKDIR: ["invalid_input", false],
      HUMAN_ATTENTION_REQUIRED: ["conflict", false],
      DELEGATION_CONFLICT: ["conflict", false],
      HUB_UNAVAILABLE: ["unavailable", true],
      HUB_BUSY: ["conflict", false],
      AUTHENTICATION_FAILED: ["permission_denied", false],
      PROTOCOL_VERSION_MISMATCH: ["protocol_error", false],
      PROTOCOL_ERROR: ["protocol_error", false],
      THREAD_NOT_FOUND: ["not_found", false],
      ROLE_FORBIDDEN: ["permission_denied", false],
      TARGET_NOT_LIVE: ["unavailable", false],
      PI_START_FAILED: ["unavailable", false],
      PI_INPUT_FAILED: ["unavailable", false],
      PI_RUNTIME_FAILED: ["unavailable", false],
      BRIDGE_DISCONNECTED: ["unavailable", false],
      PI_HOST_UNSUPPORTED: ["unavailable", false],
      HUB_INTERRUPTED: ["unavailable", false],
      INTERNAL: ["internal", false],
    };
    expect([...FAILURE_CODES].sort()).toEqual(Object.keys(expected).sort());
    expect(new Set(FAILURE_CODES).size).toBe(FAILURE_CODES.length);
    for (const code of FAILURE_CODES) {
      const [category, retryable] = expected[code]!;
      const definition = FAILURE_REGISTRY[code];
      expect(definition.category).toBe(category);
      expect(definition.retryable).toBe(retryable);
      expect(definition.summary.length).toBeGreaterThan(0);
      expect(definition.summary.length).toBeLessThanOrEqual(300);
      const built = fail(code);
      expect(built).toMatchObject({ ok: false, code, category, retryable });
      expect(isFailure(built)).toBe(true);
    }
    const retryableCodes = FAILURE_CODES.filter((code) => FAILURE_REGISTRY[code].retryable);
    expect(retryableCodes).toEqual(["HUB_UNAVAILABLE"]);
  });

  it("keeps exactly nine categories and distinguishes task terminal states", () => {
    expect(FAILURE_CATEGORIES).toEqual([
      "invalid_input",
      "not_found",
      "conflict",
      "permission_denied",
      "unavailable",
      "timeout",
      "cancelled",
      "protocol_error",
      "internal",
    ]);
    for (const status of TERMINAL_STATUSES) {
      expect(FAILURE_CATEGORIES as readonly string[]).not.toContain(status);
      expect(FAILURE_CODES as readonly string[]).not.toContain(status);
    }
    expect(INTERVAL_STATES).toEqual([
      "queued",
      "running",
      "waiting_human",
      "completed",
      "incomplete",
      "failed",
      "aborted",
      "interrupted",
    ]);
    expect(FAILURE_REGISTRY.DELEGATION_CONFLICT.category).toBe("conflict");
    expect(FAILURE_REGISTRY.DELEGATION_CONFLICT.retryable).toBe(false);
    expect(FAILURE_REGISTRY.HUMAN_ATTENTION_REQUIRED.category).toBe("conflict");
    expect(FAILURE_REGISTRY.HUMAN_ATTENTION_REQUIRED.summary).not.toBe("waiting_human");
    expect("worker.humanAttention").not.toBe("HUMAN_ATTENTION_REQUIRED");
  });

  it("contains unknown exceptions as INTERNAL without stack or raw message", () => {
    const secret = new Error("SECRET_TOKEN_SHOULD_NOT_LEAK");
    const fromUnknown = failureFromUnknown(secret);
    expect(fromUnknown).toEqual({
      ok: false,
      code: "INTERNAL",
      category: "internal",
      retryable: false,
      summary: FAILURE_REGISTRY.INTERNAL.summary,
    });
    expect(JSON.stringify(fromUnknown)).not.toContain("SECRET_TOKEN_SHOULD_NOT_LEAK");
    expect(JSON.stringify(fromUnknown)).not.toContain("stack");
    expect(internalFailure()).toEqual(fromUnknown);
    expect(ok(42)).toEqual({ ok: true, value: 42 });
  });
});

describe("public time constants and bounds", () => {
  it("exports exact defaults, env names, and ranges", () => {
    expect(PI_TASK_CONFIRM_TIMEOUT_MS).toBe(5000);
    expect(DEFAULT_TASK_ACK_FALLBACK_MS).toBe(10000);
    expect(DEFAULT_REPORT_ACK_TIMEOUT_MS).toBe(10000);
    expect(DEFAULT_REPORT_RETRY_BASE_MS).toBe(250);
    expect(DEFAULT_REPORT_RETRY_MAX_MS).toBe(30000);
    expect(DEFAULT_WORKER_REGISTER_TIMEOUT_MS).toBe(15000);
    expect(DEFAULT_HUB_READY_TIMEOUT_MS).toBe(10000);

    expect(REPORT_ACK_TIMEOUT_ENV).toBe("DSH_PI_REPORT_ACK_TIMEOUT_MS");
    expect(REPORT_RETRY_BASE_ENV).toBe("DSH_PI_REPORT_RETRY_BASE_MS");
    expect(REPORT_RETRY_MAX_ENV).toBe("DSH_PI_REPORT_RETRY_MAX_MS");
    expect(WORKER_REGISTER_TIMEOUT_ENV).toBe("DSH_PI_WORKER_REGISTER_TIMEOUT_MS");

    expect(REPORT_ACK_TIMEOUT_BOUNDS).toEqual({ min: 1, max: 300000, default: 10000 });
    expect(REPORT_RETRY_BASE_BOUNDS).toEqual({ min: 1, max: 60000, default: 250 });
    expect(REPORT_RETRY_MAX_BOUNDS).toEqual({ min: 1, max: 3600000, default: 30000 });
    expect(WORKER_REGISTER_TIMEOUT_BOUNDS).toEqual({ min: 1000, max: 120000, default: 15000 });
  });
});

describe("terminal report diagnostics registry", () => {
  it("keeps report diagnostics distinct from failure results with fixed allowlisted templates", () => {
    expect(REPORT_DIAGNOSTICS.PI_NO_FINAL_TEXT.summary).toBe(
      "PI settled normally without non-empty final text.",
    );
    expect(REPORT_DIAGNOSTICS.PI_INCOMPLETE_STOP.summary).toBe(
      "PI settled without a normal stop completion.",
    );
    expect(REPORT_DIAGNOSTICS.PI_ABORTED.summary).toBe("PI run ended aborted.");
    expect(REPORT_DIAGNOSTICS.HUB_INTERRUPTED.summary).toBe(
      "Hub lost the active task before a terminal outcome.",
    );
    expect(REPORT_DIAGNOSTICS.PI_NO_FINAL_TEXT.summary).not.toBe(
      REPORT_DIAGNOSTICS.PI_INCOMPLETE_STOP.summary,
    );
    for (const diagnosticCode of [
      "PI_START_FAILED",
      "PI_INPUT_FAILED",
      "PI_RUNTIME_FAILED",
      "BRIDGE_DISCONNECTED",
    ] as const) {
      expect(REPORT_DIAGNOSTICS[diagnosticCode].summary).toBe(
        FAILURE_REGISTRY[diagnosticCode].summary,
      );
      expect(REPORT_DIAGNOSTICS[diagnosticCode].statuses).toEqual(["failed"]);
    }
    expect(reportDiagnostic("PI_ABORTED")).toEqual({
      code: "PI_ABORTED",
      summary: "PI run ended aborted.",
    });
    expect(isDiagnosticAllowedForStatus("incomplete", reportDiagnostic("PI_NO_FINAL_TEXT"))).toBe(
      true,
    );
    expect(isDiagnosticAllowedForStatus("incomplete", reportDiagnostic("PI_INCOMPLETE_STOP"))).toBe(
      true,
    );
    expect(isDiagnosticAllowedForStatus("completed", reportDiagnostic("PI_NO_FINAL_TEXT"))).toBe(
      false,
    );
    expect(isDiagnosticAllowedForStatus("failed", reportDiagnostic("PI_RUNTIME_FAILED"))).toBe(
      true,
    );
    expect(isDiagnosticAllowedForStatus("failed", reportDiagnostic("PI_ABORTED"))).toBe(false);
    expect(isDiagnosticAllowedForStatus("aborted", reportDiagnostic("PI_ABORTED"))).toBe(true);
    expect(isDiagnosticAllowedForStatus("interrupted", reportDiagnostic("HUB_INTERRUPTED"))).toBe(
      true,
    );
  });
});
