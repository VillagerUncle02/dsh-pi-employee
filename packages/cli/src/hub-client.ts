import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_HUB_READY_TIMEOUT_MS,
  fail,
  systemClock,
  systemTimers,
  type Clock,
  type Failure,
  type ProtocolFrame,
  type Timers,
} from "@dsh-pi-employee/contracts";
import {
  HubIpcClient,
  HubIpcClientError,
  HUB_HOME_ENV,
  parseHubConfig,
  readRuntimeFile,
  resolveHubPaths,
  type HubRuntimeInfo,
} from "@dsh-pi-employee/hub";

export interface StableFailure {
  readonly code: Failure["code"];
  readonly category: Failure["category"];
  readonly retryable: boolean;
  readonly summary: string;
}

export type HealthyHubFrame = Extract<ProtocolFrame, { type: "health.result"; ok: true }>;
export type StopSuccessFrame = Extract<ProtocolFrame, { type: "hub.stop.result"; ok: true }>;

export type HubStatusResult =
  | {
      readonly ok: true;
      readonly runtime: HubRuntimeInfo;
      readonly health: HealthyHubFrame;
    }
  | { readonly ok: false; readonly failure: StableFailure };

export type HubStopResult =
  { readonly ok: true } | { readonly ok: false; readonly failure: StableFailure };

function failureFields(failure: {
  code: Failure["code"];
  category: Failure["category"];
  retryable: boolean;
  summary: string;
}): StableFailure {
  return {
    code: failure.code,
    category: failure.category,
    retryable: failure.retryable,
    summary: failure.summary,
  };
}

function failureFromUnknown(error: unknown): StableFailure {
  if (error instanceof HubIpcClientError) {
    return failureFields(error);
  }
  return failureFields(fail("INTERNAL"));
}

export async function queryHubHealth(options: {
  readonly runtimeFile: string;
  readonly timeoutMs?: number;
  readonly timers?: Timers;
}): Promise<HubStatusResult> {
  const runtime = readRuntimeFile(options.runtimeFile);
  if (!runtime) return { ok: false, failure: failureFields(fail("HUB_UNAVAILABLE")) };
  const timeoutMs = options.timeoutMs ?? 5000;
  let client: HubIpcClient;
  try {
    client = await HubIpcClient.connect({
      pipeName: runtime.pipeName,
      token: runtime.token,
      clientKind: "cli",
      timeoutMs,
      ...(options.timers ? { timers: options.timers } : {}),
    });
  } catch (error) {
    return { ok: false, failure: failureFromUnknown(error) };
  }
  try {
    const response = await client.request(
      { type: "health.request", requestId: randomUUID() },
      timeoutMs,
    );
    if (response.type === "health.result" && response.ok) {
      return { ok: true, runtime, health: response };
    }
    if (response.type === "health.result" && !response.ok) {
      return { ok: false, failure: failureFields(response) };
    }
    return { ok: false, failure: failureFields(fail("HUB_UNAVAILABLE")) };
  } catch (error) {
    return { ok: false, failure: failureFromUnknown(error) };
  } finally {
    client.close();
  }
}

export async function waitForHubReady(options: {
  readonly timeoutMs: number;
  readonly clock: Clock;
  readonly timers: Timers;
  readonly check: () => boolean | Promise<boolean>;
  readonly pollIntervalMs?: number;
}): Promise<boolean> {
  const deadline = options.clock.now() + options.timeoutMs;
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? 50);
  for (;;) {
    if (await options.check()) return true;
    const remaining = deadline - options.clock.now();
    if (remaining <= 0) return false;
    await new Promise<void>((resolve) => {
      options.timers.setTimeout(resolve, Math.min(pollIntervalMs, remaining));
    });
  }
}

async function waitForCondition(options: {
  readonly timeoutMs: number;
  readonly clock: Clock;
  readonly timers: Timers;
  readonly check: () => boolean;
  readonly pollIntervalMs?: number;
}): Promise<boolean> {
  return waitForHubReady({
    timeoutMs: options.timeoutMs,
    clock: options.clock,
    timers: options.timers,
    check: options.check,
    ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
  });
}

export interface HubDaemonHandle {
  readonly pid?: number;
  kill(): boolean;
  unref(): void;
}

export type HubSpawner = (
  command: string,
  args: readonly string[],
  options: {
    readonly detached: boolean;
    readonly windowsHide: boolean;
    readonly stdio: "ignore";
    readonly env: Record<string, string | undefined>;
  },
) => HubDaemonHandle;

const defaultSpawner: HubSpawner = (command, args, options) => {
  const child = spawn(command, [...args], {
    detached: options.detached,
    windowsHide: options.windowsHide,
    stdio: options.stdio,
    env: options.env,
  });
  child.unref();
  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    kill: () => child.kill(),
    unref: () => child.unref(),
  };
};

export class HubStartTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`hub did not become ready within ${timeoutMs} ms`);
    this.name = "HubStartTimeoutError";
  }
}

export interface StartHubOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly clock?: Clock;
  readonly timers?: Timers;
  readonly cliEntry?: string;
  readonly spawner?: HubSpawner;
  readonly checkReady?: () => Promise<boolean>;
  readonly readyTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export interface StartHubResult {
  readonly alreadyRunning: boolean;
  readonly pid?: number;
}

export async function startHub(options: StartHubOptions = {}): Promise<StartHubResult> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(options.env ?? {}),
  };
  const paths = resolveHubPaths(env);
  parseHubConfig(env);
  const clock = options.clock ?? systemClock;
  const timers = options.timers ?? systemTimers;
  const timeoutMs = options.readyTimeoutMs ?? DEFAULT_HUB_READY_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const check =
    options.checkReady ??
    (async (): Promise<boolean> => {
      const status = await queryHubHealth({
        runtimeFile: paths.runtimeFile,
        timeoutMs: Math.min(1000, timeoutMs),
        timers,
      });
      return status.ok;
    });

  if (await check()) {
    return { alreadyRunning: true };
  }

  const spawner = options.spawner ?? defaultSpawner;
  const cliEntry = options.cliEntry ?? fileURLToPath(new URL("./index.js", import.meta.url));
  const child = spawner(process.execPath, [cliEntry, "hub", "__serve"], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env,
  });
  child.unref();

  let ready: boolean;
  try {
    ready = await waitForHubReady({
      timeoutMs,
      clock,
      timers,
      check,
      pollIntervalMs,
    });
  } catch (error) {
    try {
      child.kill();
    } catch {
      // Best-effort cleanup.
    }
    throw error;
  }
  if (!ready) {
    try {
      child.kill();
    } catch {
      // Best-effort cleanup.
    }
    throw new HubStartTimeoutError(timeoutMs);
  }
  return { alreadyRunning: false, ...(child.pid !== undefined ? { pid: child.pid } : {}) };
}

export interface StopHubOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly clock?: Clock;
  readonly timers?: Timers;
  readonly timeoutMs?: number;
  readonly waitForExitMs?: number;
}

export async function stopHub(options: StopHubOptions = {}): Promise<HubStopResult> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(options.env ?? {}),
  };
  const paths = resolveHubPaths(env);
  const runtime = readRuntimeFile(paths.runtimeFile);
  if (!runtime) return { ok: false, failure: failureFields(fail("HUB_UNAVAILABLE")) };
  const clock = options.clock ?? systemClock;
  const timers = options.timers ?? systemTimers;
  const timeoutMs = options.timeoutMs ?? 5000;
  const waitForExitMs = options.waitForExitMs ?? 5000;

  let client: HubIpcClient;
  try {
    client = await HubIpcClient.connect({
      pipeName: runtime.pipeName,
      token: runtime.token,
      clientKind: "cli",
      timeoutMs,
      timers,
    });
  } catch (error) {
    return { ok: false, failure: failureFromUnknown(error) };
  }
  try {
    const response = await client.request({ type: "hub.stop", requestId: randomUUID() }, timeoutMs);
    if (response.type !== "hub.stop.result") {
      return { ok: false, failure: failureFields(fail("HUB_UNAVAILABLE")) };
    }
    if (!response.ok) {
      return { ok: false, failure: failureFields(response) };
    }
    client.close();
    const removed = await waitForCondition({
      timeoutMs: waitForExitMs,
      clock,
      timers,
      pollIntervalMs: 25,
      check: () => {
        const current = readRuntimeFile(paths.runtimeFile);
        return current === undefined || current.hubInstanceId !== runtime.hubInstanceId;
      },
    });
    if (!removed) {
      return { ok: false, failure: failureFields(fail("HUB_UNAVAILABLE")) };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, failure: failureFromUnknown(error) };
  } finally {
    client.close();
  }
}

export function formatHubStatus(status: Extract<HubStatusResult, { ok: true }>): string {
  return [
    "Hub is running.",
    `hubInstanceId: ${status.health.hubInstanceId}`,
    `pid: ${status.runtime.pid}`,
    `pipe: ${status.runtime.pipeName}`,
    `busy: ${status.health.busy ? "true" : "false"}`,
  ].join("\n");
}

export { HUB_HOME_ENV };
