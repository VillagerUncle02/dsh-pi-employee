import { systemClock, systemTimers, type Clock, type Timers } from "@dsh-pi-employee/contracts";
import type { DiagnosticLogger } from "@dsh-pi-employee/diagnostics";

import { DEFAULT_HUB_CONFIG, type HubConfig } from "./config.js";
import { createHub, type Hub } from "./create-hub.js";
import type { WorkerCommandResolver, WorkerPtyFactory } from "./worker-manager.js";
import { HUB_HOME_ENV, resolveHubPaths, type HubPaths } from "./paths.js";
import { deterministicHubPipeName, Win32PipeServer } from "./pipe-server.js";
import type { HubRepository } from "./repository.js";
import type { HubRouter } from "./router.js";
import {
  readRuntimeFile,
  removeRuntimeFile,
  writeRuntimeFileAtomically,
  type HubRuntimeInfo,
} from "./runtime-file.js";
import type { TransportConnection } from "./transport.js";

export interface HubServiceOptions {
  readonly home: string;
  readonly clock?: Clock;
  readonly timers?: Timers;
  readonly config?: HubConfig;
  readonly pipeName?: string;
  readonly workerBridgeEntry?: string;
  readonly workerCommandResolver?: WorkerCommandResolver;
  readonly createWorkerPty?: WorkerPtyFactory;
  readonly logger?: DiagnosticLogger;
  readonly piAgentDir?: string;
  readonly trustResolver?: Parameters<typeof createHub>[0]["trustResolver"];
}

export interface HubService {
  readonly paths: HubPaths;
  readonly runtimeInfo: HubRuntimeInfo;
  readonly repository: HubRepository;
  readonly router: HubRouter;
  readonly server: Win32PipeServer;
  readonly stopped: Promise<void>;
  close(): Promise<void>;
}

export async function startHubService(options: HubServiceOptions): Promise<HubService> {
  const paths = resolveHubPaths({ [HUB_HOME_ENV]: options.home });
  const clock = options.clock ?? systemClock;
  const timers = options.timers ?? systemTimers;
  const config = options.config ?? DEFAULT_HUB_CONFIG;
  const pipeName = options.pipeName ?? deterministicHubPipeName();
  const server = new Win32PipeServer({ pipeName });
  const pendingConnections: TransportConnection[] = [];
  const handlerRef: { current?: (connection: TransportConnection) => void } = {};

  // Bind the exclusive user pipe before touching SQLite or runtime state. A
  // concurrent second hub entry fails here and must not run recovery against
  // the first hub's live database.
  await server.start((connection) => {
    if (handlerRef.current) handlerRef.current(connection);
    else pendingConnections.push(connection);
  });

  let hub: Hub | undefined;
  let runtimeWritten = false;
  let closePromise: Promise<void> | undefined;
  let resolveStopped: (() => void) | undefined;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  let stopTimer: NodeJS.Timeout | undefined;

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      if (stopTimer) {
        clearTimeout(stopTimer);
        stopTimer = undefined;
      }
      if (runtimeWritten) {
        try {
          const current = readRuntimeFile(paths.runtimeFile);
          if (current?.hubInstanceId === hub?.runtimeInfo.hubInstanceId) {
            removeRuntimeFile(paths.runtimeFile);
          }
        } catch {
          // Best-effort runtime cleanup.
        }
      }
      try {
        await server.close();
      } catch {
        // Best-effort transport cleanup.
      }
      try {
        await hub?.shutdown();
      } catch {
        // Best-effort worker cleanup.
      }
      try {
        hub?.close();
      } catch {
        // Best-effort database cleanup.
      }
      resolveStopped?.();
      resolveStopped = undefined;
    })();
    return closePromise;
  };

  const scheduleShutdown = (): void => {
    // Let the hub.stop.result frame reach the client before teardown.
    stopTimer = setTimeout(() => {
      stopTimer = undefined;
      void close();
    }, 75);
    stopTimer.unref();
  };

  try {
    hub = createHub({
      home: paths.home,
      clock,
      timers,
      config,
      ...(options.pipeName !== undefined ? { pipeName: options.pipeName } : {}),
      onStopped: scheduleShutdown,
      ...(options.workerBridgeEntry !== undefined
        ? { workerBridgeEntry: options.workerBridgeEntry }
        : {}),
      ...(options.workerCommandResolver !== undefined
        ? { workerCommandResolver: options.workerCommandResolver }
        : {}),
      ...(options.createWorkerPty !== undefined
        ? { createWorkerPty: options.createWorkerPty }
        : {}),
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
      ...(options.piAgentDir !== undefined ? { piAgentDir: options.piAgentDir } : {}),
      ...(options.trustResolver !== undefined ? { trustResolver: options.trustResolver } : {}),
    });
  } catch (error) {
    await server.close().catch(() => undefined);
    throw error;
  }
  const activeHub = hub;
  const runtimeInfo = activeHub.runtimeInfo;

  try {
    writeRuntimeFileAtomically(paths.runtimeFile, runtimeInfo);
    runtimeWritten = true;
  } catch (error) {
    await close();
    throw error;
  }

  handlerRef.current = (connection) => {
    activeHub.router.handleConnection(connection);
  };
  for (const connection of pendingConnections.splice(0)) {
    activeHub.router.handleConnection(connection);
  }

  return {
    paths: activeHub.paths,
    runtimeInfo,
    repository: activeHub.repository,
    router: activeHub.router,
    server,
    stopped,
    close,
  };
}
