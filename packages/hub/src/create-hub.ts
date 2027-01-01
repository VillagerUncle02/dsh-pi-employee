import { randomUUID } from "node:crypto";

import {
  PROTOCOL_VERSION,
  systemClock,
  systemTimers,
  type Clock,
  type Timers,
} from "@dsh-pi-employee/contracts";
import type { DatabaseSync } from "node:sqlite";
import type { DiagnosticLogger } from "@dsh-pi-employee/diagnostics";

import { AttachBroker } from "./attach-broker.js";
import { DEFAULT_HUB_CONFIG, validateHubConfig, type HubConfig } from "./config.js";
import { openHubDatabase } from "./db.js";
import { ensureHubDirectories, HUB_HOME_ENV, resolveHubPaths, type HubPaths } from "./paths.js";
import { deterministicHubPipeName } from "./pipe-server.js";
import { HubRepository } from "./repository.js";
import { HubRouter, type HubStopHooks } from "./router.js";
import { generateLocalToken, type HubRuntimeInfo } from "./runtime-file.js";
import { OutboxDeliveryScheduler } from "./scheduler.js";
import { defaultPiAgentDir, PiTrustResolver } from "./trust.js";
import {
  WorkerManager,
  type WorkerCommandResolver,
  type WorkerPtyFactory,
} from "./worker-manager.js";

export interface HubComponentDependencies {
  readonly hub: Hub;
  readonly home: string;
  readonly paths: HubPaths;
  readonly clock: Clock;
  readonly timers: Timers;
  readonly config: HubConfig;
  readonly repository: HubRepository;
  readonly router: HubRouter;
  readonly scheduler: OutboxDeliveryScheduler;
  readonly workerManager: WorkerManager;
  readonly attachBroker: AttachBroker;
  readonly runtimeInfo: HubRuntimeInfo;
}

export interface Hub {
  readonly home: string;
  readonly paths: HubPaths;
  readonly clock: Clock;
  readonly timers: Timers;
  readonly config: HubConfig;
  readonly db: DatabaseSync;
  readonly repository: HubRepository;
  readonly router: HubRouter;
  readonly scheduler: OutboxDeliveryScheduler;
  readonly workerManager: WorkerManager;
  readonly attachBroker: AttachBroker;
  readonly runtimeInfo: HubRuntimeInfo;
  registerComponent<T>(name: string, factory: (dependencies: HubComponentDependencies) => T): T;
  getComponent<T>(name: string): T | undefined;
  shutdown(): Promise<void>;
  close(): void;
}

export interface CreateHubOptions {
  readonly home: string;
  readonly clock?: Clock;
  readonly timers?: Timers;
  readonly config?: HubConfig;
  readonly pipeName?: string;
  readonly stopHooks?: HubStopHooks;
  readonly onStopped?: () => void | Promise<void>;
  readonly workerBridgeEntry?: string;
  readonly workerCommandResolver?: WorkerCommandResolver;
  readonly createWorkerPty?: WorkerPtyFactory;
  readonly logger?: DiagnosticLogger;
  readonly piAgentDir?: string;
  readonly trustResolver?: Pick<PiTrustResolver, "resolve">;
}

export function createHub(options: CreateHubOptions): Hub {
  const paths = resolveHubPaths({ [HUB_HOME_ENV]: options.home });
  const clock = options.clock ?? systemClock;
  const timers = options.timers ?? systemTimers;
  const config = options.config ?? DEFAULT_HUB_CONFIG;
  validateHubConfig(config);
  ensureHubDirectories(paths);

  let db: DatabaseSync | undefined;
  try {
    const database = openHubDatabase(paths.databasePath, { nowMs: clock.now() });
    db = database;
    const repository = new HubRepository(database, { clock });
    try {
      repository.recoverInterrupted();
    } catch {
      throw new Error("hub startup recovery failed");
    }
    const hubInstanceId = randomUUID();
    const token = generateLocalToken();
    const runtimeInfo: HubRuntimeInfo = {
      protocolVersion: PROTOCOL_VERSION,
      pipeName: options.pipeName ?? deterministicHubPipeName(),
      token,
      hubInstanceId,
      pid: process.pid,
    };
    const providedStopHooks = options.stopHooks;
    const workerHolder: { current?: WorkerManager } = {};
    const attachHolder: { current?: AttachBroker } = {};
    const stopHooks: HubStopHooks = {
      hasActiveWork: () =>
        providedStopHooks ? providedStopHooks.hasActiveWork() : repository.hasActiveIntervals(),
      shutdownWorkers: async () => {
        await attachHolder.current?.closeAll("hub-stopped");
        await workerHolder.current?.shutdown();
        if (providedStopHooks) await providedStopHooks.shutdownWorkers();
      },
      closeAttachClients: async () => {
        await attachHolder.current?.closeAll("hub-stopped");
        if (providedStopHooks) await providedStopHooks.closeAttachClients();
      },
    };
    const trustResolver =
      options.trustResolver ??
      new PiTrustResolver({ agentDir: options.piAgentDir ?? defaultPiAgentDir() });
    const router = new HubRouter({
      token,
      hubInstanceId,
      repository,
      stopHooks,
      ...(options.onStopped !== undefined ? { onStopped: options.onStopped } : {}),
      trustResolver,
      onDelegationAccepted: (accepted) => {
        workerHolder.current?.onDelegationAccepted(accepted);
      },
    });
    const scheduler = new OutboxDeliveryScheduler({
      repository,
      router,
      clock,
      timers,
      config: {
        reportAckTimeoutMs: config.reportAckTimeoutMs,
        reportRetryBaseMs: config.reportRetryBaseMs,
        reportRetryMaxMs: config.reportRetryMaxMs,
      },
    });
    const activeWorkerManager = new WorkerManager({
      repository,
      router,
      scheduler,
      clock,
      timers,
      config,
      home: paths.home,
      runtimeInfo,
      ...(options.workerBridgeEntry !== undefined
        ? { bridgeEntry: options.workerBridgeEntry }
        : {}),
      ...(options.workerCommandResolver !== undefined
        ? { resolveWorkerCommand: options.workerCommandResolver }
        : {}),
      ...(options.createWorkerPty !== undefined ? { createPtyHost: options.createWorkerPty } : {}),
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
    });
    workerHolder.current = activeWorkerManager;
    const attachBroker = new AttachBroker({
      repository,
      router,
      workerManager: activeWorkerManager,
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
    });
    attachHolder.current = attachBroker;

    const components = new Map<string, unknown>();
    let closed = false;
    const hub: Hub = {
      home: paths.home,
      paths,
      clock,
      timers,
      config,
      db: database,
      repository,
      router,
      scheduler,
      workerManager: activeWorkerManager,
      attachBroker,
      runtimeInfo,
      registerComponent: <T>(
        name: string,
        factory: (dependencies: HubComponentDependencies) => T,
      ): T => {
        if (closed) throw new Error("hub is closed");
        if (name.length === 0) throw new Error("component name must not be empty");
        if (components.has(name)) throw new Error(`component already registered: ${name}`);
        const value = factory({
          hub,
          home: paths.home,
          paths,
          clock,
          timers,
          config,
          repository,
          router,
          scheduler,
          workerManager: activeWorkerManager,
          attachBroker,
          runtimeInfo,
        });
        components.set(name, value);
        return value;
      },
      getComponent: <T>(name: string): T | undefined => components.get(name) as T | undefined,
      shutdown: async () => {
        if (closed) return;
        await activeWorkerManager.shutdown();
      },
      close: () => {
        if (closed) return;
        closed = true;
        try {
          attachBroker.dispose();
        } catch {
          // Best-effort cleanup.
        }
        scheduler.close();
        components.clear();
        try {
          database.close();
        } catch {
          // Best-effort cleanup.
        }
      },
    };
    return hub;
  } catch (error) {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Best-effort cleanup.
      }
    }
    throw error;
  }
}
