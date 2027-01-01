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
import type { TransportConnection } from "./transport.js";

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
  const pipeName = deterministicHubPipeName();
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

  let db: ReturnType<typeof openHubDatabase> | undefined;
  let repository: HubRepository | undefined;
  try {
    ensureHubDirectories(paths);
    db = openHubDatabase(paths.databasePath, { nowMs: clock.now() });
    repository = new HubRepository(db, { clock });
    // Startup recovery completes before any queued/pre-existing client frame is processed.
    try {
      repository.recoverInterrupted();
    } catch {
      throw new Error("hub startup recovery failed");
    }
  } catch (error) {
    await server.close().catch(() => undefined);
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Best-effort cleanup.
      }
    }
    throw error;
  }
  if (!db || !repository) {
    await server.close().catch(() => undefined);
    throw new Error("hub startup failed");
  }
  const database = db;
  const hubRepository = repository;

  const hubInstanceId = randomUUID();
  const token = generateLocalToken();
  const runtimeInfo: HubRuntimeInfo = {
    protocolVersion: PROTOCOL_VERSION,
    pipeName,
    token,
    hubInstanceId,
    pid: process.pid,
  };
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
        database.close();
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
    repository: hubRepository,
    stopHooks: {
      hasActiveWork: () => hubRepository.hasActiveIntervals(),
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
    writeRuntimeFileAtomically(paths.runtimeFile, runtimeInfo);
    runtimeWritten = true;
  } catch (error) {
    await close();
    throw error;
  }

  handlerRef.current = (connection) => {
    router.handleConnection(connection);
  };
  for (const connection of pendingConnections.splice(0)) {
    router.handleConnection(connection);
  }

  return {
    paths,
    runtimeInfo,
    repository: hubRepository,
    router,
    server,
    stopped,
    close,
  };
}
