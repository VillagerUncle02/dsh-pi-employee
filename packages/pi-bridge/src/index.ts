import { systemClock, systemTimers } from "@dsh-pi-employee/contracts";

import { createDiagnosticLogger, type DiagnosticLogger } from "@dsh-pi-employee/diagnostics";

import { createBridge, type Bridge } from "./bridge.js";
import { readBridgeConfig } from "./env.js";
import { createPiHostAdapter, type PiExtensionApiLike } from "./host.js";

export * from "./env.js";
export * from "./ports.js";
export * from "./bridge.js";
export * from "./host.js";

export const PI_BRIDGE_PACKAGE = "@dsh-pi-employee/pi-bridge";

export function activatePiBridgeExtension(
  pi: PiExtensionApiLike,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Bridge | undefined {
  const config = readBridgeConfig(env);
  if (!config) return undefined;
  const ports = createPiHostAdapter(pi, env);
  let logger: DiagnosticLogger | undefined;
  try {
    logger = createDiagnosticLogger({
      home: config.home,
      component: "pi-bridge",
      instanceId: config.workerInstanceId,
      env,
    });
  } catch {
    logger = undefined;
  }
  return createBridge({
    ports,
    clock: systemClock,
    timers: systemTimers,
    ...(logger !== undefined ? { logger } : {}),
  });
}

export default function piBridgeExtension(pi: PiExtensionApiLike): void {
  activatePiBridgeExtension(pi);
}
