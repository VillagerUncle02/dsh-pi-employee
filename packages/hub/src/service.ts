import { randomUUID } from "node:crypto";

import { PROTOCOL_VERSION, systemClock, type Clock } from "@dsh-pi-employee/contracts";

import { HubRouter } from "./router.js";
import { ensureHubDirectories, HUB_HOME_ENV, resolveHubPaths, type HubPaths } from "./paths.js";
import { openHubDatabase } from "./db.js";
import { HubRepository } from "./repository.js";
import { deterministicHubPipeName, Win32PipeServer } from "./pipe-server.js";
import { generateLocalToken } from "./runtime-file.js";
import {
  readRuntimeFile,
  removeRuntimeFile,
  writeRuntimeFileAtomically,
  type HubRuntimeInfo,
} from "./runtime-file.js";

export interface HubServiceOptions {
  readonly home: string;
  readonly clock?: Clock;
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
  ensureHubDirectories(paths);
  const db = openHubDatabase(paths.databasePath, { nowMs: clock.now() });
  const repository = new HubRepository(db, { clock });
  const hubInstanceId = randomUUID();
  const token = generateLocalToken();
  const pipeName = deterministicHubPipeName();
  const runtimeInfo: HubRuntimeInfo = {
    protocolVersion: PROTOCOL_VERSION,
    pipeName,
    token,
    hubInstanceId,
    pid: process.pid,
  };
  const server = new Win32PipeServer({ pipeName });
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
          if (current?.hubInstanceId === hubInstanceId) {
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
        db.close();
      } catch {
        // Best-effort database cleanup.
      }
      resolveStopped?.();
      resolveStopped = undefined;
    })();
    return closePromise;
  };

  const router = new HubRouter({
    token,
    hubInstanceId,
    repository,
    stopHooks: {
      hasActiveWork: () => repository.hasActiveIntervals(),
      shutdownWorkers: async () => Promise.resolve(),
      closeAttachClients: async () => Promise.resolve(),
    },
    onStopped: () => {
      // Let the hub.stop.result frame reach the client before teardown.
      stopTimer = setTimeout(() => {
        stopTimer = undefined;
        void close();
      }, 75);
      stopTimer.unref();
    },
  });

  try {
    await server.start((connection) => {
      router.handleConnection(connection);
    });
  } catch (error) {
    try {
      db.close();
    } catch {
      // Best-effort cleanup.
    }
    throw error;
  }

  try {
    writeRuntimeFileAtomically(paths.runtimeFile, runtimeInfo);
    runtimeWritten = true;
  } catch (error) {
    await server.close().catch(() => undefined);
    try {
      db.close();
    } catch {
      // Best-effort cleanup.
    }
    throw error;
  }

  return {
    paths,
    runtimeInfo,
    repository,
    router,
    server,
    stopped,
    close,
  };
}
