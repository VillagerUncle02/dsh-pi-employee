export const TERMINAL_STATUSES = [
  "completed",
  "incomplete",
  "failed",
  "aborted",
  "interrupted",
] as const;

export type TerminalStatus = (typeof TERMINAL_STATUSES)[number];

export const NON_TERMINAL_INTERVAL_STATES = ["queued", "running", "waiting_human"] as const;

export type NonTerminalIntervalState = (typeof NON_TERMINAL_INTERVAL_STATES)[number];

export const INTERVAL_STATES = [...NON_TERMINAL_INTERVAL_STATES, ...TERMINAL_STATUSES] as const;

export type IntervalState = (typeof INTERVAL_STATES)[number];

export const REPORT_DIAGNOSTIC_CODES = [
  "PI_NO_FINAL_TEXT",
  "PI_INCOMPLETE_STOP",
  "PI_ABORTED",
  "HUB_INTERRUPTED",
  "PI_START_FAILED",
  "PI_INPUT_FAILED",
  "PI_RUNTIME_FAILED",
  "BRIDGE_DISCONNECTED",
] as const;

export type ReportDiagnosticCode = (typeof REPORT_DIAGNOSTIC_CODES)[number];

export interface ReportDiagnosticDefinition {
  readonly summary: string;
  readonly statuses: readonly TerminalStatus[];
}

export const REPORT_DIAGNOSTICS = {
  PI_NO_FINAL_TEXT: {
    summary: "PI settled normally without non-empty final text.",
    statuses: ["incomplete"],
  },
  PI_INCOMPLETE_STOP: {
    summary: "PI settled without a normal stop completion.",
    statuses: ["incomplete"],
  },
  PI_ABORTED: {
    summary: "PI run ended aborted.",
    statuses: ["aborted"],
  },
  HUB_INTERRUPTED: {
    summary: "Hub lost the active task before a terminal outcome.",
    statuses: ["interrupted"],
  },
  PI_START_FAILED: {
    summary: "PI worker failed to start.",
    statuses: ["failed"],
  },
  PI_INPUT_FAILED: {
    summary: "PI did not confirm the injected task input.",
    statuses: ["failed"],
  },
  PI_RUNTIME_FAILED: {
    summary: "PI run failed at runtime.",
    statuses: ["failed"],
  },
  BRIDGE_DISCONNECTED: {
    summary: "PI bridge connection was lost.",
    statuses: ["failed"],
  },
} as const satisfies Record<ReportDiagnosticCode, ReportDiagnosticDefinition>;

export interface ReportDiagnostic {
  readonly code: ReportDiagnosticCode;
  readonly summary: string;
}

export function reportDiagnostic(code: ReportDiagnosticCode): ReportDiagnostic {
  return { code, summary: REPORT_DIAGNOSTICS[code].summary };
}

export function isDiagnosticAllowedForStatus(
  status: TerminalStatus,
  diagnostic: ReportDiagnostic,
): boolean {
  const definition = REPORT_DIAGNOSTICS[diagnostic.code];
  return (
    (definition.statuses as readonly TerminalStatus[]).includes(status) &&
    definition.summary === diagnostic.summary
  );
}
