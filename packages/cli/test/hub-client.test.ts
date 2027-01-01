import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_HUB_READY_TIMEOUT_MS, type Clock, type Timers } from "@dsh-pi-employee/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { HubStartTimeoutError, startHub, waitForHubReady } from "../src/hub-client.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

class FakeClock implements Clock {
  nowMs = 0;

  now(): number {
    return this.nowMs;
  }
}

class FakeTimers implements Timers {
  private sequence = 0;
  private readonly tasks = new Map<number, { at: number; callback: () => void }>();

  constructor(private readonly clock: FakeClock) {}

  setTimeout(callback: () => void, milliseconds: number): unknown {
    const id = ++this.sequence;
    this.tasks.set(id, { at: this.clock.nowMs + milliseconds, callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === "number") this.tasks.delete(handle);
  }

  hasTasks(): boolean {
    return this.tasks.size > 0;
  }

  fireNext(): boolean {
    let nextId: number | undefined;
    let nextAt = Number.POSITIVE_INFINITY;
    for (const [id, task] of this.tasks) {
      if (task.at < nextAt) {
        nextAt = task.at;
        nextId = id;
      }
    }
    if (nextId === undefined) return false;
    const task = this.tasks.get(nextId);
    this.tasks.delete(nextId);
    if (!task) return false;
    this.clock.nowMs = Math.max(this.clock.nowMs, task.at);
    task.callback();
    return true;
  }
}

async function drive<T>(
  promise: Promise<T>,
  timers: FakeTimers,
): Promise<{ settled: boolean; value?: T; error?: unknown }> {
  let settled = false;
  let value: T | undefined;
  let error: unknown;
  void promise.then(
    (result) => {
      settled = true;
      value = result;
    },
    (reason: unknown) => {
      settled = true;
      error = reason;
    },
  );
  for (let step = 0; step < 5000 && !settled; step += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (settled) break;
    timers.fireNext();
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  return {
    settled,
    ...(value !== undefined ? { value } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

describe("hub background launcher", () => {
  it("returns already running without spawning when the health probe succeeds", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-cli-launch-"));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    let spawnCalls = 0;
    const result = await startHub({
      env: { DSH_PI_EMPLOYEE_HOME: home },
      checkReady: () => Promise.resolve(true),
      spawner: () => {
        spawnCalls += 1;
        return { pid: 1, kill: () => true, unref: () => undefined };
      },
    });
    expect(result.alreadyRunning).toBe(true);
    expect(spawnCalls).toBe(0);
  });

  it("bounds readiness at DEFAULT_HUB_READY_TIMEOUT_MS with injected clock and kills only this round's child", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-cli-timeout-"));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const clock = new FakeClock();
    const timers = new FakeTimers(clock);
    let spawnCalls = 0;
    let killCalls = 0;
    let unrefCalls = 0;
    const outcome = await drive(
      startHub({
        env: { DSH_PI_EMPLOYEE_HOME: home },
        clock,
        timers,
        checkReady: () => Promise.resolve(false),
        spawner: () => {
          spawnCalls += 1;
          return {
            pid: 4242,
            kill: () => {
              killCalls += 1;
              return true;
            },
            unref: () => {
              unrefCalls += 1;
            },
          };
        },
      }),
      timers,
    );
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(HubStartTimeoutError);
    expect((outcome.error as Error).message).toContain(String(DEFAULT_HUB_READY_TIMEOUT_MS));
    expect(clock.nowMs).toBe(DEFAULT_HUB_READY_TIMEOUT_MS);
    expect(spawnCalls).toBe(1);
    expect(killCalls).toBe(1);
    expect(unrefCalls).toBeGreaterThanOrEqual(1);
  });

  it("returns true when readiness check succeeds before the deadline", async () => {
    const clock = new FakeClock();
    const timers = new FakeTimers(clock);
    let checks = 0;
    const outcome = await drive(
      waitForHubReady({
        timeoutMs: 1000,
        clock,
        timers,
        pollIntervalMs: 100,
        check: () => {
          checks += 1;
          return Promise.resolve(checks >= 3);
        },
      }),
      timers,
    );
    expect(outcome).toMatchObject({ settled: true, value: true });
    expect(checks).toBe(3);
    expect(clock.nowMs).toBe(200);
  });
});
