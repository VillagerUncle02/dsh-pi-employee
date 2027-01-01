import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PROTOCOL_VERSION,
  encodeFrame,
  parseFrameText,
  type Clock,
  type ProtocolFrame,
  type ReportDeliverFrame,
  type Timers,
} from "@dsh-pi-employee/contracts";
import { afterEach, describe, expect, it } from "vitest";

import {
  createHub,
  type Hub,
  type HubComponentDependencies,
  type TransportConnection,
} from "../src/index.js";

class TestClock implements Clock {
  nowMs = 5000;

  now(): number {
    return this.nowMs;
  }
}

class TestTimers implements Timers {
  private sequence = 0;
  private readonly tasks = new Map<number, { at: number; callback: () => void }>();

  constructor(private readonly clock: TestClock) {}

  setTimeout(callback: () => void, milliseconds: number): unknown {
    const id = ++this.sequence;
    this.tasks.set(id, { at: this.clock.nowMs + milliseconds, callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === "number") this.tasks.delete(handle);
  }

  advance(milliseconds: number): void {
    const target = this.clock.nowMs + milliseconds;
    for (let guard = 0; guard < 1000; guard += 1) {
      let nextId: number | undefined;
      let nextAt = Number.POSITIVE_INFINITY;
      for (const [id, task] of this.tasks) {
        if (task.at <= target && task.at < nextAt) {
          nextAt = task.at;
          nextId = id;
        }
      }
      if (nextId === undefined) break;
      const task = this.tasks.get(nextId);
      this.tasks.delete(nextId);
      if (!task) break;
      this.clock.nowMs = Math.max(this.clock.nowMs, task.at);
      task.callback();
    }
    this.clock.nowMs = Math.max(this.clock.nowMs, target);
  }
}

class MemoryTransport implements TransportConnection {
  readonly id = randomUUID();
  readonly frames: ProtocolFrame[] = [];
  private readonly dataListeners: Array<(chunk: Uint8Array) => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  private buffer = "";
  private closed = false;

  get bufferedBytes(): number {
    return 0;
  }

  write(data: Uint8Array): boolean {
    if (this.closed) return false;
    this.buffer += Buffer.from(data).toString("utf8");
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index === -1) break;
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      const parsed = parseFrameText(line);
      if (parsed.ok) this.frames.push(parsed.value);
    }
    return true;
  }

  close(): void {
    this.markClosed();
  }

  onData(listener: (chunk: Uint8Array) => void): void {
    this.dataListeners.push(listener);
  }

  onClose(listener: () => void): void {
    if (this.closed) listener();
    else this.closeListeners.push(listener);
  }

  onDrain(): void {
    // No backpressure in memory.
  }

  feed(text: string): void {
    if (this.closed) return;
    const chunk = Buffer.from(text, "utf8");
    for (const listener of [...this.dataListeners]) listener(chunk);
  }

  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners.splice(0)) listener();
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const homes: string[] = [];
const hubs: Hub[] = [];

afterEach(() => {
  for (const hub of hubs.splice(0).reverse()) hub.close();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function createHubFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-create-hub-"));
  homes.push(home);
  const clock = new TestClock();
  const timers = new TestTimers(clock);
  const config = {
    reportAckTimeoutMs: 100,
    reportRetryBaseMs: 50,
    reportRetryMaxMs: 200,
    workerRegisterTimeoutMs: 1000,
  };
  const hub = createHub({ home, clock, timers, config });
  hubs.push(hub);
  return { home, clock, timers, config, hub };
}

describe("createHub", () => {
  it("wires the same injected clock, timers, config, router, and scheduler through scheduler and the component registration slot", async () => {
    const { home, clock, timers, config, hub } = createHubFixture();
    expect(hub.clock).toBe(clock);
    expect(hub.timers).toBe(timers);
    expect(hub.config).toEqual(config);
    expect(hub.home).toBe(path.resolve(home));
    expect(fs.existsSync(hub.paths.databasePath)).toBe(true);
    expect(fs.existsSync(hub.paths.runtimeFile)).toBe(false);
    expect(hub.runtimeInfo.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(hub.runtimeInfo.pipeName).toMatch(/^\\\\\.\\pipe\\dsh-pi-employee-/);
    expect(hub.runtimeInfo.pid).toBe(process.pid);

    let captured: HubComponentDependencies | undefined;
    const sentinel = { name: "worker-manager-probe" };
    const registered = hub.registerComponent("workerManager", (dependencies) => {
      captured = dependencies;
      return sentinel;
    });
    expect(registered).toBe(sentinel);
    expect(hub.getComponent("workerManager")).toBe(sentinel);
    expect(hub.getComponent("missing")).toBeUndefined();
    expect(captured).toBeDefined();
    expect(captured!.hub).toBe(hub);
    expect(captured!.clock).toBe(clock);
    expect(captured!.timers).toBe(timers);
    expect(captured!.config).toEqual(config);
    expect(captured!.repository).toBe(hub.repository);
    expect(captured!.router).toBe(hub.router);
    expect(captured!.scheduler).toBe(hub.scheduler);
    expect(() => hub.registerComponent("workerManager", () => null)).toThrow(/already registered/);

    const transport = new MemoryTransport();
    hub.router.handleConnection(transport);
    transport.feed(
      `${encodeFrame({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        token: hub.runtimeInfo.token,
        clientKind: "dsh-plugin",
        clientInstanceId: "create-hub-client",
      })}\n`,
    );
    expect(transport.frames.splice(0)).toMatchObject([{ type: "hello.result", ok: true }]);
    transport.feed(
      `${encodeFrame({
        type: "session.available",
        dshSessionIds: ["dsh-session-1"],
      })}\n`,
    );
    await flush();
    expect(transport.frames).toEqual([]);

    const accepted = hub.repository.acceptDelegation({
      messageId: "message-hub",
      correlationId: "corr-hub",
      dshSessionId: "dsh-session-1",
      workdir: home,
      content: "task",
    });
    if (!accepted.ok) throw new Error("accept failed");
    hub.repository.markTaskOffered(accepted.value.intervalId, accepted.value.messageId, "worker-1");
    hub.repository.recordTaskAccepted(
      accepted.value.intervalId,
      accepted.value.messageId,
      "worker-1",
    );
    const outcome = hub.repository.recordOutcome({
      intervalId: accepted.value.intervalId,
      messageId: accepted.value.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-hub",
      status: "completed",
      capturedText: "done",
      captureTruncated: false,
    });
    if (!outcome.ok) throw new Error("outcome failed");
    hub.scheduler.onReportCommitted(outcome.value.report_id);
    const firstFrames = transport.frames.splice(0);
    expect(firstFrames).toHaveLength(1);
    const first = firstFrames[0] as ReportDeliverFrame;
    expect(first.type).toBe("report.deliver");
    expect(first.reportId).toBe(outcome.value.report_id);

    timers.advance(99);
    expect(transport.frames).toEqual([]);
    timers.advance(1);
    expect(transport.frames).toEqual([]);
    timers.advance(49);
    expect(transport.frames).toEqual([]);
    timers.advance(1);
    const retryFrames = transport.frames.splice(0);
    expect(retryFrames).toHaveLength(1);
    const retry = retryFrames[0] as ReportDeliverFrame;
    expect(retry.type).toBe("report.deliver");
    expect(retry.attemptId).not.toBe(first.attemptId);

    transport.feed(
      `${encodeFrame({
        type: "report.ack",
        attemptId: first.attemptId,
        reportId: outcome.value.report_id,
        deliveryMessageId: outcome.value.delivery_message_id,
      })}\n`,
    );
    await flush();
    expect(hub.repository.getReport(outcome.value.report_id)!.delivered_at).toBe(clock.now());

    hub.close();
    expect(() => hub.registerComponent("afterClose", () => null)).toThrow(/closed/);
    timers.advance(100000);
    expect(transport.frames).toEqual([]);
    hub.close();
  });
});
