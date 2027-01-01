import { systemClock, systemTimers } from "@dsh-pi-employee/contracts";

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
  if (!readBridgeConfig(env)) return undefined;
  const ports = createPiHostAdapter(pi, env);
  return createBridge({
    ports,
    clock: systemClock,
    timers: systemTimers,
  });
}

export default function piBridgeExtension(pi: PiExtensionApiLike): void {
  activatePiBridgeExtension(pi);
}
