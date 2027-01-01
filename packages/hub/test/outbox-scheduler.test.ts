import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PROTOCOL_VERSION,
  encodeFrame,
  parseFrameText,
  reportDiagnostic,
  type ClientKind,
  type Clock,
  type ProtocolFrame,
  type ReportDeliverFrame,
  type Timers,
} from "@dsh-pi-employee/contracts";
import { afterEach, describe, expect, it } from "vitest";

import {
  HubRepository,
  HubRouter,
  OutboxDeliveryScheduler,
  openHubDatabase,
  type ReportRow,
  type TransportConnection,
} from "../src/index.js";

class FakeSchedulerClock implements Clock {
  nowMs = 1000;

  now(): number {
    return this.nowMs;
  }
}

class FakeSchedulerTimers implements Timers {
  private sequence = 0;
  private readonly tasks = new Map<number, { at: number; callback: () => void }>();

  constructor(private readonly clock: FakeSchedulerClock) {}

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
    for (let guard = 0; guard < 10000; guard += 1) {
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

class FakeServerTransport implements TransportConnection {
  readonly id = randomUUID();
  readonly frames: ProtocolFrame[] = [];
  private readonly dataListeners: Array<(chunk: Uint8Array) => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly drainListeners: Array<() => void> = [];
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

  disconnect(): void {
    this.markClosed();
  }

  onData(listener: (chunk: Uint8Array) => void): void {
    this.dataListeners.push(listener);
  }

  onClose(listener: () => void): void {
    if (this.closed) listener();
    else this.closeListeners.push(listener);
  }

  onDrain(listener: () => void): void {
    this.drainListeners.push(listener);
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

class MemoryHubClient {
  readonly transport = new FakeServerTransport();

  constructor(router: HubRouter, token: string, clientKind: ClientKind = "dsh-plugin") {
    router.handleConnection(this.transport);
    this.transport.feed(
      `${encodeFrame({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        token,
        clientKind,
        clientInstanceId: `client-${randomUUID()}`,
      })}\n`,
    );
    const frames = this.takeFrames();
    if (frames.length !== 1 || frames[0]?.type !== "hello.result") {
      throw new Error("memory client hello failed");
    }
  }

  send(frame: ProtocolFrame): void {
    this.transport.feed(`${encodeFrame(frame)}\n`);
  }

  takeFrames(): ProtocolFrame[] {
    return this.transport.frames.splice(0);
  }

  disconnect(): void {
    this.transport.disconnect();
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

interface SchedulerEnvironment {
  readonly dir: string;
  readonly dbPath: string;
  readonly db: ReturnType<typeof openHubDatabase>;
  readonly repository: HubRepository;
  readonly router: HubRouter;
  readonly scheduler: OutboxDeliveryScheduler;
  readonly clock: FakeSchedulerClock;
  readonly timers: FakeSchedulerTimers;
  readonly token: string;
  client(clientKind?: ClientKind): MemoryHubClient;
  close(removeDirectory?: boolean): void;
}

const environments: SchedulerEnvironment[] = [];

afterEach(() => {
  for (const environment of environments.splice(0).reverse()) {
    environment.close();
  }
});

function createSchedulerEnvironment(options?: {
  dir?: string;
  clock?: FakeSchedulerClock;
  timers?: FakeSchedulerTimers;
}): SchedulerEnvironment {
  const ownsDir = options?.dir === undefined;
  const dir = options?.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-scheduler-"));
  const dbPath = path.join(dir, "hub.sqlite3");
  const clock = options?.clock ?? new FakeSchedulerClock();
  const timers = options?.timers ?? new FakeSchedulerTimers(clock);
  const db = openHubDatabase(dbPath, { nowMs: 1 });
  let idCounter = 0;
  const repository = new HubRepository(db, {
    clock,
    newId: () => `scheduler-id-${++idCounter}`,
  });
  const token = "scheduler-token";
  const router = new HubRouter({
    token,
    hubInstanceId: "hub-scheduler-test",
    repository,
    stopHooks: {
      hasActiveWork: () => false,
      shutdownWorkers: () => undefined,
      closeAttachClients: () => undefined,
    },
  });
  const scheduler = new OutboxDeliveryScheduler({
    repository,
    router,
    clock,
    timers,
  });
  let closed = false;
  const environment: SchedulerEnvironment = {
    dir,
    dbPath,
    db,
    repository,
    router,
    scheduler,
    clock,
    timers,
    token,
    client: (clientKind = "dsh-plugin") => new MemoryHubClient(router, token, clientKind),
    close: (removeDirectory = true) => {
      if (closed) return;
      closed = true;
      scheduler.close();
      try {
        db.close();
      } catch {
        // Already closed.
      }
      if (removeDirectory && ownsDir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
  environments.push(environment);
  return environment;
}

function createReport(
  environment: SchedulerEnvironment,
  suffix: string,
  options: {
    dshSessionId?: string;
    status?: "completed" | "failed";
    text?: string;
  } = {},
): ReportRow {
  const dshSessionId = options.dshSessionId ?? "dsh-session-1";
  const status = options.status ?? "completed";
  const text = options.text ?? "done";
  const accepted = environment.repository.acceptDelegation({
    messageId: `message-${suffix}`,
    correlationId: `corr-${suffix}`,
    dshSessionId,
    workdir: "C:\\work\\project",
    content: `task ${suffix}`,
  });
  if (!accepted.ok) throw new Error("accept failed");
  environment.repository.markTaskOffered(
    accepted.value.intervalId,
    accepted.value.messageId,
    "worker-1",
  );
  environment.repository.recordTaskAccepted(
    accepted.value.intervalId,
    accepted.value.messageId,
    "worker-1",
  );
  const outcome = environment.repository.recordOutcome({
    intervalId: accepted.value.intervalId,
    messageId: accepted.value.messageId,
    workerInstanceId: "worker-1",
    correlationId: `corr-${suffix}`,
    status,
    capturedText: text,
    captureTruncated: false,
    ...(status === "failed" ? { diagnostic: reportDiagnostic("PI_RUNTIME_FAILED") } : {}),
  });
  if (!outcome.ok) throw new Error("outcome failed");
  return outcome.value;
}

function deliverFrames(frames: ProtocolFrame[]): ReportDeliverFrame[] {
  return frames.filter((frame): frame is ReportDeliverFrame => frame.type === "report.deliver");
}

describe("OutboxDeliveryScheduler", () => {
  it("delivers a newly committed report to a live connection, accepts an expired attempt ack, and stops retries idempotently", async () => {
    const env = createSchedulerEnvironment();
    const client = env.client();
    client.send({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
    await flush();
    expect(client.takeFrames()).toEqual([]);

    const report = createReport(env, "new");
    env.scheduler.onReportCommitted(report.report_id);
    const firstFrames = client.takeFrames();
    expect(firstFrames).toHaveLength(1);
    const first = firstFrames[0]!;
    if (first.type !== "report.deliver") throw new Error("expected report.deliver");
    expect(first).toMatchObject({
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
      dshSessionId: "dsh-session-1",
      threadId: report.thread_id,
      intervalId: report.interval_id,
      status: "completed",
      text: "done",
      truncated: false,
    });
    expect(first).not.toHaveProperty("diagnostic");
    expect(isUuid(first.attemptId)).toBe(true);
    expect(report.delivered_at).toBeNull();

    env.timers.advance(9999);
    expect(client.takeFrames()).toEqual([]);
    env.timers.advance(1);
    expect(client.takeFrames()).toEqual([]);
    env.timers.advance(249);
    expect(client.takeFrames()).toEqual([]);
    env.timers.advance(1);
    const retryFrames = client.takeFrames();
    const retry = deliverFrames(retryFrames);
    expect(retry).toHaveLength(1);
    expect(retry[0]!.attemptId).not.toBe(first.attemptId);
    expect(retry[0]!).toMatchObject({
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
      text: "done",
    });

    client.send({
      type: "report.ack",
      attemptId: first.attemptId,
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
    });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    const deliveredAt = env.repository.getReport(report.report_id)!.delivered_at;
    expect(deliveredAt).toBe(env.clock.now());

    client.send({
      type: "report.ack",
      attemptId: first.attemptId,
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
    });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBe(deliveredAt);

    env.timers.advance(200000);
    expect(client.takeFrames()).toEqual([]);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBe(deliveredAt);
  });

  it("retries with 250ms doubled backoff capped at 30000ms and stops after an old attempt is acked", async () => {
    const env = createSchedulerEnvironment();
    const client = env.client();
    client.send({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
    await flush();
    expect(client.takeFrames()).toEqual([]);

    const report = createReport(env, "retry", {
      status: "failed",
      text: "partial output",
    });
    env.scheduler.onReportCommitted(report.report_id);
    const initialFrames = client.takeFrames();
    expect(initialFrames).toHaveLength(1);
    const initial = deliverFrames(initialFrames)[0]!;
    expect(initial).toMatchObject({
      status: "failed",
      text: "partial output",
      diagnostic: {
        code: "PI_RUNTIME_FAILED",
        summary: "PI run failed at runtime.",
      },
    });
    const attempts = [initial.attemptId];

    const delays = [250, 500, 1000, 2000, 4000, 8000, 16000, 30000, 30000];
    for (const delay of delays) {
      env.timers.advance(9999);
      expect(client.takeFrames()).toEqual([]);
      env.timers.advance(1);
      expect(client.takeFrames()).toEqual([]);
      env.timers.advance(delay - 1);
      expect(client.takeFrames()).toEqual([]);
      env.timers.advance(1);
      const frames = client.takeFrames();
      const deliveries = deliverFrames(frames);
      expect(frames).toHaveLength(1);
      expect(deliveries).toHaveLength(1);
      const delivery = deliveries[0]!;
      expect(delivery.reportId).toBe(report.report_id);
      expect(delivery.deliveryMessageId).toBe(report.delivery_message_id);
      expect(delivery.attemptId).not.toBe(attempts[attempts.length - 1]);
      expect(isUuid(delivery.attemptId)).toBe(true);
      attempts.push(delivery.attemptId);
      expect(env.repository.getReport(report.report_id)!.delivered_at).toBeNull();
    }
    expect(new Set(attempts).size).toBe(attempts.length);
    expect(attempts).toHaveLength(1 + delays.length);

    client.send({
      type: "report.ack",
      attemptId: attempts[0]!,
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
    });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBe(env.clock.now());
    env.timers.advance(200000);
    expect(client.takeFrames()).toEqual([]);
  });

  it("rejects unknown, mismatched, and other-connection acks without marking delivered", async () => {
    const env = createSchedulerEnvironment();
    const client = env.client();
    client.send({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    const report = createReport(env, "ack");
    env.scheduler.onReportCommitted(report.report_id);
    const deliveredFrames = client.takeFrames();
    const delivery = deliverFrames(deliveredFrames)[0]!;

    client.send({
      type: "report.ack",
      attemptId: delivery.attemptId,
      reportId: "unknown-report",
      deliveryMessageId: report.delivery_message_id,
    });
    await flush();
    expect(client.takeFrames()).toMatchObject([{ type: "error", code: "PROTOCOL_ERROR" }]);

    client.send({
      type: "report.ack",
      attemptId: delivery.attemptId,
      reportId: report.report_id,
      deliveryMessageId: "wrong-delivery-message",
    });
    await flush();
    expect(client.takeFrames()).toMatchObject([{ type: "error", code: "PROTOCOL_ERROR" }]);

    client.send({
      type: "report.ack",
      attemptId: randomUUID(),
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
    });
    await flush();
    expect(client.takeFrames()).toMatchObject([{ type: "error", code: "PROTOCOL_ERROR" }]);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBeNull();

    const other = env.client();
    other.send({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
    await flush();
    expect(other.takeFrames()).toEqual([]);
    other.send({
      type: "report.ack",
      attemptId: delivery.attemptId,
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
    });
    await flush();
    expect(other.takeFrames()).toMatchObject([{ type: "error", code: "PROTOCOL_ERROR" }]);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBeNull();

    client.send({
      type: "report.ack",
      attemptId: delivery.attemptId,
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
    });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBe(env.clock.now());
  });

  it("handles matching notDelivered, ignores late or mismatched attempts, and waits for the next available snapshot", async () => {
    const env = createSchedulerEnvironment();
    const client = env.client();
    client.send({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    const report = createReport(env, "not-delivered");
    env.scheduler.onReportCommitted(report.report_id);
    const attempt1 = deliverFrames(client.takeFrames())[0]!;

    client.send({
      type: "report.notDelivered",
      attemptId: randomUUID(),
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
      reason: "TARGET_NOT_LIVE",
    });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    client.send({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBeNull();

    client.send({
      type: "report.notDelivered",
      attemptId: attempt1.attemptId,
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
      reason: "TARGET_NOT_LIVE",
    });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBeNull();
    env.timers.advance(100000);
    expect(client.takeFrames()).toEqual([]);

    client.send({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
    await flush();
    const attempt2 = deliverFrames(client.takeFrames())[0]!;
    expect(attempt2.attemptId).not.toBe(attempt1.attemptId);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBeNull();

    client.send({
      type: "report.notDelivered",
      attemptId: attempt1.attemptId,
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
      reason: "TARGET_NOT_LIVE",
    });
    client.send({
      type: "report.notDelivered",
      attemptId: attempt2.attemptId,
      reportId: report.report_id,
      deliveryMessageId: "wrong-delivery",
      reason: "TARGET_NOT_LIVE",
    });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    env.timers.advance(10000);
    env.timers.advance(250);
    const attempt3Frames = client.takeFrames();
    const attempt3 = deliverFrames(attempt3Frames)[0]!;
    expect(attempt3Frames).toHaveLength(1);
    expect(attempt3.attemptId).not.toBe(attempt2.attemptId);
    expect(attempt3.reportId).toBe(report.report_id);

    client.send({
      type: "report.notDelivered",
      attemptId: attempt3.attemptId,
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
      reason: "TARGET_NOT_LIVE",
    });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    env.timers.advance(100000);
    expect(client.takeFrames()).toEqual([]);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBeNull();
  });

  it("atomically replaces the full live snapshot, deduplicates ids, clears empty snapshots, and preserves other in-flight sessions", async () => {
    const env = createSchedulerEnvironment();
    const client = env.client();
    const reportOne = createReport(env, "one", { dshSessionId: "dsh-1", text: "one" });
    const reportTwo = createReport(env, "two", {
      dshSessionId: "dsh-2",
      status: "failed",
      text: "two",
    });

    client.send({
      type: "session.available",
      dshSessionIds: ["dsh-1", "dsh-2", "dsh-1", "unknown-session"],
    });
    await flush();
    const firstFrames = client.takeFrames();
    expect(firstFrames).toHaveLength(2);
    const firstBySession = new Map(
      deliverFrames(firstFrames).map((frame) => [frame.dshSessionId, frame]),
    );
    const firstOne = firstBySession.get("dsh-1")!;
    const firstTwo = firstBySession.get("dsh-2")!;
    expect(firstOne.reportId).toBe(reportOne.report_id);
    expect(firstTwo.reportId).toBe(reportTwo.report_id);
    expect(firstOne.text).toBe("one");
    expect(firstTwo.text).toBe("two");
    expect(firstTwo.diagnostic?.code).toBe("PI_RUNTIME_FAILED");

    client.send({ type: "session.available", dshSessionIds: ["dsh-1", "dsh-2", "dsh-1"] });
    await flush();
    expect(client.takeFrames()).toEqual([]);

    client.send({ type: "session.available", dshSessionIds: ["dsh-1"] });
    await flush();
    expect(client.takeFrames()).toEqual([]);

    env.timers.advance(9999);
    expect(client.takeFrames()).toEqual([]);
    env.timers.advance(1);
    expect(client.takeFrames()).toEqual([]);
    env.timers.advance(249);
    expect(client.takeFrames()).toEqual([]);
    env.timers.advance(1);
    const retryOneFrames = client.takeFrames();
    const retryOne = deliverFrames(retryOneFrames);
    expect(retryOneFrames).toHaveLength(1);
    expect(retryOne[0]!.reportId).toBe(reportOne.report_id);
    expect(retryOne[0]!.dshSessionId).toBe("dsh-1");
    expect(retryOne[0]!.attemptId).not.toBe(firstOne.attemptId);

    client.send({ type: "session.available", dshSessionIds: [] });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    env.timers.advance(100000);
    expect(client.takeFrames()).toEqual([]);

    client.send({ type: "session.available", dshSessionIds: ["dsh-2"] });
    await flush();
    const secondTwoFrames = client.takeFrames();
    const secondTwo = deliverFrames(secondTwoFrames)[0]!;
    expect(secondTwoFrames).toHaveLength(1);
    expect(secondTwo.reportId).toBe(reportTwo.report_id);
    expect(secondTwo.attemptId).not.toBe(firstTwo.attemptId);
    client.send({
      type: "report.ack",
      attemptId: secondTwo.attemptId,
      reportId: reportTwo.report_id,
      deliveryMessageId: reportTwo.delivery_message_id,
    });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    expect(env.repository.getReport(reportTwo.report_id)!.delivered_at).not.toBeNull();
    expect(env.repository.getReport(reportOne.report_id)!.delivered_at).toBeNull();

    client.send({ type: "session.available", dshSessionIds: ["dsh-1"] });
    await flush();
    const finalOneFrames = client.takeFrames();
    const finalOne = deliverFrames(finalOneFrames)[0]!;
    expect(finalOneFrames).toHaveLength(1);
    expect(finalOne.reportId).toBe(reportOne.report_id);
    client.send({
      type: "report.ack",
      attemptId: finalOne.attemptId,
      reportId: reportOne.report_id,
      deliveryMessageId: reportOne.delivery_message_id,
    });
    await flush();
    expect(client.takeFrames()).toEqual([]);
    expect(env.repository.getReport(reportOne.report_id)!.delivered_at).not.toBeNull();
  });

  it("clears in-flight state on disconnect and resends pending reports with new attempts after reconnect or hub restart", async () => {
    const env = createSchedulerEnvironment();
    const firstClient = env.client();
    firstClient.send({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
    await flush();
    expect(firstClient.takeFrames()).toEqual([]);
    const report = createReport(env, "reconnect");
    env.scheduler.onReportCommitted(report.report_id);
    const attempt1 = deliverFrames(firstClient.takeFrames())[0]!;
    firstClient.disconnect();
    env.timers.advance(100000);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBeNull();

    const secondClient = env.client();
    secondClient.send({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
    await flush();
    const attempt2 = deliverFrames(secondClient.takeFrames())[0]!;
    expect(attempt2.reportId).toBe(report.report_id);
    expect(attempt2.attemptId).not.toBe(attempt1.attemptId);

    secondClient.send({
      type: "report.ack",
      attemptId: attempt1.attemptId,
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
    });
    await flush();
    expect(secondClient.takeFrames()).toMatchObject([{ type: "error", code: "PROTOCOL_ERROR" }]);
    expect(env.repository.getReport(report.report_id)!.delivered_at).toBeNull();

    secondClient.send({
      type: "report.ack",
      attemptId: attempt2.attemptId,
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
    });
    await flush();
    expect(secondClient.takeFrames()).toEqual([]);
    expect(env.repository.getReport(report.report_id)!.delivered_at).not.toBeNull();

    const pendingAfterRestart = createReport(env, "restart");
    const clock = env.clock;
    const timers = env.timers;
    env.close(false);
    const reopened = createSchedulerEnvironment({ dir: env.dir, clock, timers });
    const restartedClient = reopened.client();
    restartedClient.send({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
    await flush();
    const restartFrames = restartedClient.takeFrames();
    const restartDelivery = deliverFrames(restartFrames)[0]!;
    expect(restartFrames).toHaveLength(1);
    expect(restartDelivery.reportId).toBe(pendingAfterRestart.report_id);
    expect(isUuid(restartDelivery.attemptId)).toBe(true);
    restartedClient.send({
      type: "report.ack",
      attemptId: restartDelivery.attemptId,
      reportId: pendingAfterRestart.report_id,
      deliveryMessageId: pendingAfterRestart.delivery_message_id,
    });
    await flush();
    expect(restartedClient.takeFrames()).toEqual([]);
    expect(
      reopened.repository.getReport(pendingAfterRestart.report_id)!.delivered_at,
    ).not.toBeNull();
    reopened.close(false);
    fs.rmSync(env.dir, { recursive: true, force: true });
  });
});
