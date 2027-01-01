import path from "node:path";

import { PROTOCOL_VERSION } from "@dsh-pi-employee/contracts";

export const BRIDGE_ENV_KEYS = [
  "DSH_PI_EMPLOYEE_HOME",
  "DSH_PI_HUB_PIPE",
  "DSH_PI_HUB_TOKEN",
  "DSH_PI_HUB_PROTOCOL_VERSION",
  "DSH_PI_THREAD_ID",
  "DSH_PI_WORKER_INSTANCE_ID",
  "DSH_PI_WORKER_TOKEN",
] as const;

export type BridgeEnvKey = (typeof BRIDGE_ENV_KEYS)[number];

export interface BridgeEnvConfig {
  readonly home: string;
  readonly hubPipe: string;
  readonly hubToken: string;
  readonly protocolVersion: "1";
  readonly threadId: string;
  readonly workerInstanceId: string;
  readonly workerToken: string;
}

function isNonEmpty(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isAbsolutePath(value: string): boolean {
  return path.isAbsolute(value) || (process.platform === "win32" && path.win32.isAbsolute(value));
}

export function readBridgeConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): BridgeEnvConfig | undefined {
  const home = env.DSH_PI_EMPLOYEE_HOME;
  const hubPipe = env.DSH_PI_HUB_PIPE;
  const hubToken = env.DSH_PI_HUB_TOKEN;
  const protocolVersion = env.DSH_PI_HUB_PROTOCOL_VERSION;
  const threadId = env.DSH_PI_THREAD_ID;
  const workerInstanceId = env.DSH_PI_WORKER_INSTANCE_ID;
  const workerToken = env.DSH_PI_WORKER_TOKEN;
  if (
    !isNonEmpty(home) ||
    !isNonEmpty(hubPipe) ||
    !isNonEmpty(hubToken) ||
    protocolVersion !== String(PROTOCOL_VERSION) ||
    !isNonEmpty(threadId) ||
    !isNonEmpty(workerInstanceId) ||
    !isNonEmpty(workerToken)
  ) {
    return undefined;
  }
  if (!isAbsolutePath(home) || !isAbsolutePath(hubPipe)) return undefined;
  return {
    home,
    hubPipe,
    hubToken,
    protocolVersion: "1",
    threadId,
    workerInstanceId,
    workerToken,
  };
}
