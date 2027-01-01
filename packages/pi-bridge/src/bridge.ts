import type { Clock, Timers } from "@dsh-pi-employee/contracts";

import { readBridgeConfig, type BridgeEnvConfig } from "./env.js";
import type { BridgeConnection, BridgePorts } from "./ports.js";

export interface CreateBridgeOptions {
  readonly ports: BridgePorts;
  readonly clock: Clock;
  readonly timers: Timers;
}

export interface Bridge {
  readonly enabled: boolean;
  readonly config?: BridgeEnvConfig;
  dispose(): void;
}

const INERT_BRIDGE: Bridge = {
  enabled: false,
  dispose() {
    // No side effects when the bridge environment is not valid.
  },
};

export function createBridge(options: CreateBridgeOptions): Bridge {
  const config = readBridgeConfig(options.ports.env);
  if (!config) return { ...INERT_BRIDGE };

  let disposed = false;
  let sessionGeneration = 0;
  let connection: BridgeConnection | undefined;
  let unsubscribeFrame: (() => void) | undefined;
  let unsubscribeClose: (() => void) | undefined;

  const detachConnection = (closeConnection: boolean): void => {
    unsubscribeFrame?.();
    unsubscribeFrame = undefined;
    unsubscribeClose?.();
    unsubscribeClose = undefined;
    const current = connection;
    connection = undefined;
    if (closeConnection && current) {
      try {
        current.close();
      } catch {
        // Connection teardown is best effort.
      }
    }
  };

  const unsubscribeStart = options.ports.onSessionStart(async (event) => {
    if (disposed) return;
    const generation = ++sessionGeneration;
    detachConnection(true);
    let nextConnection: BridgeConnection;
    try {
      nextConnection = await options.ports.connect(config, {
        clock: options.clock,
        timers: options.timers,
      });
    } catch {
      return;
    }
    if (disposed || generation !== sessionGeneration) {
      try {
        nextConnection.close();
      } catch {
        // Connection teardown is best effort.
      }
      return;
    }
    connection = nextConnection;
    unsubscribeFrame = nextConnection.onFrame(() => {
      // Frame handling is added by subsequent bridge tasks.
    });
    unsubscribeClose = nextConnection.onClose(() => {
      if (connection === nextConnection) {
        unsubscribeFrame?.();
        unsubscribeFrame = undefined;
        unsubscribeClose?.();
        unsubscribeClose = undefined;
        connection = undefined;
      }
    });
    try {
      nextConnection.send({
        type: "worker.register",
        threadId: config.threadId,
        workerInstanceId: config.workerInstanceId,
        workerToken: config.workerToken,
        piSessionId: event.sessionId,
        cwd: event.cwd,
      });
    } catch {
      detachConnection(true);
    }
  });

  const unsubscribeShutdown = options.ports.onSessionShutdown(() => {
    sessionGeneration += 1;
    detachConnection(true);
  });

  return {
    enabled: true,
    config,
    dispose() {
      if (disposed) return;
      disposed = true;
      sessionGeneration += 1;
      unsubscribeStart();
      unsubscribeShutdown();
      detachConnection(true);
    },
  };
}
