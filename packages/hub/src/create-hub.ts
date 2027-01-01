import { randomUUID } from "node:crypto";

import {
  PROTOCOL_VERSION,
  systemClock,
  systemTimers,
  type Clock,
  type Timers,
} from "@dsh-pi-employee/contracts";
import type { DatabaseSync } from "node:sqlite";

import { DEFAULT_HUB_CONFIG, validateHubConfig, type HubConfig } from "./config.js";
import { openHubDatabase } from "./db.js";
import { ensureHubDirectories, HUB_HOME_ENV, resolveHubPaths, type HubPaths } from "./paths.js";
import { deterministicHubPipeName } from "./pipe-server.js";
import { HubRepository } from "./repository.js";
import { HubRouter, type HubStopHooks } from "./router.js";
import { generateLocalToken, type HubRuntimeInfo } from "./runtime-file.js";
import { OutboxDeliveryScheduler } from "./scheduler.js";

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
  readonly runtimeInfo: HubRuntimeInfo;
  registerComponent<T>(name: string, factory: (dependencies: HubComponentDependencies) => T): T;
  getComponent<T>(name: string): T | undefined;
  close(): void;
}

export interface CreateHubOptions {
  readonly home: string;
  readonly clock?: Clock;
  readonly timers?: Timers;
  readonly config?: HubConfig;
  readonly stopHooks?: HubStopHooks;
  readonly onStopped?: () => void | Promise<void>;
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
      pipeName: deterministicHubPipeName(),
      token,
      hubInstanceId,
      pid: process.pid,
    };
    const stopHooks: HubStopHooks = options.stopHooks ?? {
      hasActiveWork: () => repository.hasActiveIntervals(),
      shutdownWorkers: () => undefined,
      closeAttachClients: () => undefined,
    };
    const router = new HubRouter({
      token,
      hubInstanceId,
      repository,
      stopHooks,
      ...(options.onStopped !== undefined ? { onStopped: options.onStopped } : {}),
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
          runtimeInfo,
        });
        components.set(name, value);
        return value;
      },
      getComponent: <T>(name: string): T | undefined => components.get(name) as T | undefined,
      close: () => {
        if (closed) return;
        closed = true;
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
