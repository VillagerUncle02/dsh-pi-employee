import { LOG_DEBUG_ENV } from "@dsh-pi-employee/contracts";

import { LOG_COMPONENTS, type LogComponent, type LogLevel } from "./types.js";

export interface ParsedDebugEnv {
  readonly enabled: ReadonlySet<LogComponent>;
  readonly unknown: readonly string[];
}

export function parseDebugEnv(raw: string | undefined): ParsedDebugEnv {
  const enabled = new Set<LogComponent>();
  const unknown: string[] = [];
  if (raw === undefined || raw.trim().length === 0) {
    return { enabled, unknown };
  }
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (token.length === 0) continue;
    if (token === "all") {
      for (const component of LOG_COMPONENTS) enabled.add(component);
      continue;
    }
    if ((LOG_COMPONENTS as readonly string[]).includes(token)) {
      enabled.add(token as LogComponent);
      continue;
    }
    if (!unknown.includes(token)) unknown.push(token);
  }
  return { enabled, unknown };
}

export interface DebugResolution {
  readonly level: LogLevel;
  readonly unknownDebugTokens: readonly string[];
}

export function resolveDebugState(
  component: LogComponent,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly cliDebug?: boolean;
  } = {},
): DebugResolution {
  const sourceEnv = options.env ?? process.env;
  const parsed = parseDebugEnv(sourceEnv[LOG_DEBUG_ENV]);
  const debug = options.cliDebug === true || parsed.enabled.has(component);
  return {
    level: debug ? "debug" : "info",
    unknownDebugTokens: parsed.unknown,
  };
}
