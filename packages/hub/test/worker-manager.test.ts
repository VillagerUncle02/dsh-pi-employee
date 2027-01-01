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
  type WorkerTaskAcceptedFrame,
  type WorkerTaskDeferredFrame,
  type WorkerTaskFrame,
} from "@dsh-pi-employee/contracts";
import type { DiagnosticLogger, SafeLogFields } from "@dsh-pi-employee/diagnostics";
import { afterEach, describe, expect, it } from "vitest";

import {
  createHub,
  splitPtyOutput,
  type Hub,
  type HubPtyChunk,
  type HubPtyExit,
  type HubPtyHostOptions,
  type TransportConnection,
  type WorkerPtyHost,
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
  disconnect(): void {
    this.markClosed();
  }
  private markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners.splice(0)) listener();
  }
}

class MemoryClient {
  readonly transport = new MemoryTransport();
  constructor(
    hub: Hub,
    clientKind: "dsh-plugin" | "cli" | "pi-bridge" = "dsh-plugin",
    clientInstanceId: string = randomUUID(),
  ) {
    hub.router.handleConnection(this.transport);
    this.transport.feed(
      `${encodeFrame({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        token: hub.runtimeInfo.token,
        clientKind,
        clientInstanceId,
      })}\n`,
    );
    expect(this.takeFrames()).toMatchObject([{ type: "hello.result", ok: true }]);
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

class FakeWorkerPty implements WorkerPtyHost {
  cols: number;
  rows: number;
  readonly options: HubPtyHostOptions;
  readonly writes: Array<string | Uint8Array> = [];
  terminated = false;
  terminateCount = 0;
  private seq = 0;
  private exitInfo: HubPtyExit | undefined;
  private readonly outputListeners: Array<(chunk: HubPtyChunk) => void> = [];
  private readonly exitListeners: Array<(exit: HubPtyExit) => void> = [];
  constructor(options: HubPtyHostOptions) {
    this.options = options;
    this.cols = options.cols ?? 120;
    this.rows = options.rows ?? 36;
    if (options.onOutput) this.outputListeners.push(options.onOutput);
    if (options.onExit) this.exitListeners.push(options.onExit);
  }
  onOutput(listener: (chunk: HubPtyChunk) => void): () => void {
    this.outputListeners.push(listener);
    return () => undefined;
  }
  onExit(listener: (exit: HubPtyExit) => void): () => void {
    if (this.exitInfo) listener(this.exitInfo);
    else this.exitListeners.push(listener);
    return () => undefined;
  }
  write(data: string | Uint8Array): void {
    this.writes.push(data);
  }
  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }
  emitOutput(data: string | Uint8Array): void {
    const chunks = splitPtyOutput(data, this.seq);
    for (const chunk of chunks) {
      this.seq = chunk.seq;
      for (const listener of [...this.outputListeners]) listener(chunk);
    }
  }
  emitExit(exit: HubPtyExit = { exitCode: 0 }): void {
    if (this.exitInfo) return;
    this.exitInfo = exit;
    for (const listener of this.exitListeners.splice(0)) listener(exit);
  }
  terminate(): Promise<HubPtyExit> {
    this.terminated = true;
    this.terminateCount += 1;
    const exit = this.exitInfo ?? { exitCode: 0 };
    this.exitInfo = exit;
    return Promise.resolve(exit);
  }
}

class RecordingLogger implements DiagnosticLogger {
  readonly component = "hub" as const;
  readonly instanceId = "test-hub";
  readonly entries: Array<{ level: string; event: string; fields?: SafeLogFields }> = [];
  log(eventCode: string, fields?: SafeLogFields): void {
    this.info(eventCode, fields);
  }
  debug(eventCode: string, fields?: SafeLogFields): void {
    this.entries.push({ level: "debug", event: eventCode, ...(fields ? { fields } : {}) });
  }
  info(eventCode: string, fields?: SafeLogFields): void {
    this.entries.push({ level: "info", event: eventCode, ...(fields ? { fields } : {}) });
  }
  warn(eventCode: string, fields?: SafeLogFields): void {
    this.entries.push({ level: "warn", event: eventCode, ...(fields ? { fields } : {}) });
  }
  error(eventCode: string, fields?: SafeLogFields): void {
    this.entries.push({ level: "error", event: eventCode, ...(fields ? { fields } : {}) });
  }
  child(): DiagnosticLogger {
    return this;
  }
  logUnexpectedError(eventCode: string, _error: unknown, fields?: SafeLogFields): void {
    this.entries.push({ level: "error", event: eventCode, ...(fields ? { fields } : {}) });
  }
}

interface Fixture {
  readonly root: string;
  readonly home: string;
  readonly workdir: string;
  readonly clock: TestClock;
  readonly timers: TestTimers;
  readonly hub: Hub;
  readonly ptys: FakeWorkerPty[];
  readonly logger: RecordingLogger;
  readonly dsh: MemoryClient;
  close(): void;
}

const fixtures: Fixture[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0).reverse()) {
    try {
      fixture.close();
    } catch {
      // Best-effort cleanup.
    }
  }
});

async function flush(): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function createFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-worker-manager-"));
  const home = path.join(root, "home");
  const workdir = path.join(root, "workdir");
  fs.mkdirSync(workdir, { recursive: true });
  const clock = new TestClock();
  const timers = new TestTimers(clock);
  const logger = new RecordingLogger();
  const ptys: FakeWorkerPty[] = [];
  const config = {
    reportAckTimeoutMs: 500,
    reportRetryBaseMs: 100,
    reportRetryMaxMs: 200,
    workerRegisterTimeoutMs: 15000,
  };
  const hub = createHub({
    home,
    clock,
    timers,
    config,
    logger,
    workerCommandResolver: (request) => ({
      file: "fixture-worker",
      args: ["--fixture"],
      cwd: request.cwd,
      env: { FIXTURE_MARKER: "controlled" },
    }),
    createWorkerPty: (options) => {
      const pty = new FakeWorkerPty(options);
      ptys.push(pty);
      return pty;
    },
  });
  const dsh = new MemoryClient(hub, "dsh-plugin", "dsh-client");
  dsh.send({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
  const fixture: Fixture = {
    root,
    home,
    workdir,
    clock,
    timers,
    hub,
    ptys,
    logger,
    dsh,
    close: () => {
      try {
        hub.close();
      } finally {
        dsh.disconnect();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  };
  fixtures.push(fixture);
  return fixture;
}

async function delegate(
  fixture: Fixture,
  suffix: string,
): Promise<{
  readonly threadId: string;
  readonly workerInstanceId: string;
  readonly pty: FakeWorkerPty;
  readonly intervalId: string;
  readonly messageId: string;
  readonly correlationId: string;
}> {
  const messageId = `message-${suffix}`;
  const correlationId = `corr-${suffix}`;
  const initialPtyCount = fixture.ptys.length;
  fixture.dsh.send({
    type: "delegate.request",
    requestId: `request-${suffix}`,
    messageId,
    correlationId,
    dshSessionId: "dsh-session-1",
    workdir: fixture.workdir,
    content: `task ${suffix}`,
  });
  await flush();
  const frames = fixture.dsh.takeFrames();
  const result = frames.find((frame) => frame.type === "delegate.result");
  expect(result).toMatchObject({ type: "delegate.result", ok: true, status: "accepted" });
  if (!result || result.type !== "delegate.result" || !result.ok) {
    throw new Error("delegate failed");
  }
  await waitFor(() => fixture.ptys.length > initialPtyCount);
  const pty = fixture.ptys[fixture.ptys.length - 1]!;
  const env = pty.options.env as Record<string, string>;
  const interval = fixture.hub.repository.findDelegation(messageId)!.interval;
  return {
    threadId: result.threadId,
    workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID!,
    pty,
    intervalId: interval.interval_id,
    messageId,
    correlationId,
  };
}

async function registerWorker(
  fixture: Fixture,
  task: Awaited<ReturnType<typeof delegate>>,
  clientInstanceId = "worker-client",
): Promise<{
  readonly client: MemoryClient;
  readonly taskFrame: WorkerTaskFrame;
  readonly env: Record<string, string>;
}> {
  const env = task.pty.options.env as Record<string, string>;
  const client = new MemoryClient(fixture.hub, "pi-bridge", clientInstanceId);
  client.send({
    type: "worker.register",
    threadId: task.threadId,
    workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID!,
    workerToken: env.DSH_PI_WORKER_TOKEN!,
    piSessionId: `pi-${clientInstanceId}`,
    cwd: fixture.workdir,
  });
  await flush();
  const frames = client.takeFrames();
  expect(frames).toHaveLength(1);
  const taskFrame = frames[0] as WorkerTaskFrame;
  expect(taskFrame.type).toBe("worker.task");
  expect(taskFrame.intervalId).toBe(task.intervalId);
  expect(taskFrame.messageId).toBe(task.messageId);
  expect(taskFrame.correlationId).toBe(task.correlationId);
  return { client, taskFrame, env };
}

function sendAccepted(
  client: MemoryClient,
  env: Record<string, string>,
  taskFrame: WorkerTaskFrame,
): void {
  const frame: WorkerTaskAcceptedFrame = {
    type: "worker.taskAccepted",
    intervalId: taskFrame.intervalId,
    messageId: taskFrame.messageId,
    workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID!,
  };
  client.send(frame);
}

function sendDeferred(
  client: MemoryClient,
  env: Record<string, string>,
  taskFrame: WorkerTaskFrame,
): void {
  const frame: WorkerTaskDeferredFrame = {
    type: "worker.taskDeferred",
    intervalId: taskFrame.intervalId,
    messageId: taskFrame.messageId,
    workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID!,
    reason: "worker-busy",
  };
  client.send(frame);
}

function sendCompletedOutcome(
  client: MemoryClient,
  env: Record<string, string>,
  taskFrame: WorkerTaskFrame,
  text = "final answer",
): void {
  client.send({
    type: "worker.outcome",
    intervalId: taskFrame.intervalId,
    messageId: taskFrame.messageId,
    workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID!,
    correlationId: taskFrame.correlationId,
    status: "completed",
    capturedText: text,
    captureTruncated: false,
  });
}

describe("WorkerManager", () => {
  it("spawns with all seven env vars, dispatches a task, writes one report, and shares clock/timers with the scheduler", async () => {
    const fixture = createFixture();
    const task = await delegate(fixture, "normal");
    const env = task.pty.options.env as Record<string, string>;
    expect(task.pty.options.file).toBe("fixture-worker");
    expect(task.pty.options.args).toEqual(["--fixture"]);
    expect(env).toMatchObject({
      DSH_PI_EMPLOYEE_HOME: path.resolve(fixture.home),
      DSH_PI_HUB_PIPE: fixture.hub.runtimeInfo.pipeName,
      DSH_PI_HUB_TOKEN: fixture.hub.runtimeInfo.token,
      DSH_PI_HUB_PROTOCOL_VERSION: "1",
      DSH_PI_THREAD_ID: task.threadId,
      DSH_PI_WORKER_INSTANCE_ID: task.workerInstanceId,
    });
    expect(env.DSH_PI_WORKER_TOKEN).toEqual(expect.any(String));
    expect(env.DSH_PI_WORKER_TOKEN!.length).toBeGreaterThan(20);
    expect(env.TERM).toBe("xterm-256color");
    expect(env.COLORTERM).toBe("truecolor");
    expect(env.FIXTURE_MARKER).toBe("controlled");

    const { client, taskFrame } = await registerWorker(fixture, task);
    expect(fixture.hub.repository.getMessage(task.messageId)!.dispatch_state).toBe("offered");
    expect(fixture.hub.repository.getInterval(task.intervalId)).toMatchObject({
      state: "queued",
      worker_instance_id: task.workerInstanceId,
    });

    sendAccepted(client, env, taskFrame);
    await flush();
    expect(client.takeFrames()).toEqual([]);
    expect(fixture.hub.repository.getMessage(task.messageId)!.dispatch_state).toBe("injected");
    expect(fixture.hub.repository.getInterval(task.intervalId)).toMatchObject({
      state: "running",
      started_at: fixture.clock.now(),
    });
    expect(fixture.hub.repository.getReportByInterval(task.intervalId)).toBeUndefined();

    sendCompletedOutcome(client, env, taskFrame, "completed by fixture");
    await flush();
    const report = fixture.hub.repository.getReportByInterval(task.intervalId)!;
    expect(report).toMatchObject({
      status: "completed",
      body: "completed by fixture",
      diagnostic_code: null,
      delivered_at: null,
    });
    expect(fixture.hub.repository.getInterval(task.intervalId)!.state).toBe("completed");
    expect(fixture.hub.repository.getMessage(task.messageId)!.dispatch_state).toBe("closed");

    const dshFrames = fixture.dsh.takeFrames();
    const delivery = dshFrames.find(
      (frame): frame is ReportDeliverFrame => frame.type === "report.deliver",
    );
    expect(delivery).toMatchObject({
      reportId: report.report_id,
      deliveryMessageId: report.delivery_message_id,
      status: "completed",
      text: "completed by fixture",
    });

    // Duplicate outcome and late accepted must not produce a second report or revive the interval.
    sendCompletedOutcome(client, env, taskFrame, "second");
    sendAccepted(client, env, taskFrame);
    await flush();
    expect(client.takeFrames()).toEqual([]);
    expect(fixture.hub.repository.getInterval(task.intervalId)!.state).toBe("completed");
    expect(
      (
        fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as {
          count: number;
        }
      ).count,
    ).toBe(1);

    // Scheduler shares the same fake timers.
    fixture.timers.advance(499);
    await flush();
    expect(
      fixture.dsh.takeFrames().filter((frame) => frame.type === "report.deliver"),
    ).toHaveLength(0);
    fixture.timers.advance(1);
    fixture.timers.advance(100);
    await flush();
    const retryFrames = fixture.dsh.takeFrames();
    const retry = retryFrames.find(
      (frame): frame is ReportDeliverFrame => frame.type === "report.deliver",
    );
    expect(retry?.attemptId).not.toBe(delivery?.attemptId);

    // Neither token is persisted in SQLite or written to diagnostics.
    const dbDump = JSON.stringify({
      threads: fixture.hub.db.prepare("SELECT * FROM threads").all(),
      messages: fixture.hub.db.prepare("SELECT * FROM messages").all(),
      intervals: fixture.hub.db.prepare("SELECT * FROM interval_runs").all(),
      reports: fixture.hub.db.prepare("SELECT * FROM reports").all(),
    });
    expect(dbDump).not.toContain(env.DSH_PI_HUB_TOKEN!);
    expect(dbDump).not.toContain(env.DSH_PI_WORKER_TOKEN!);
    const logDump = JSON.stringify(fixture.logger.entries);
    expect(logDump).not.toContain(env.DSH_PI_HUB_TOKEN!);
    expect(logDump).not.toContain(env.DSH_PI_WORKER_TOKEN!);
  });

  it("fails exactly at the 15000ms register timeout with PI_START_FAILED, retires, terminates, and does not restart", async () => {
    const fixture = createFixture();
    const task = await delegate(fixture, "register-timeout");
    fixture.timers.advance(14999);
    expect(fixture.hub.repository.getInterval(task.intervalId)!.state).toBe("queued");
    expect(fixture.hub.repository.getReportByInterval(task.intervalId)).toBeUndefined();
    expect(task.pty.terminated).toBe(false);
    expect(fixture.ptys).toHaveLength(1);

    fixture.timers.advance(1);
    await flush();
    expect(task.pty.terminated).toBe(true);
    expect(fixture.hub.repository.getInterval(task.intervalId)!.state).toBe("failed");
    expect(fixture.hub.repository.getMessage(task.messageId)!.dispatch_state).toBe("closed");
    expect(fixture.hub.repository.getThread(task.threadId)!.status).toBe("retired");
    const report = fixture.hub.repository.getReportByInterval(task.intervalId)!;
    expect(report).toMatchObject({
      status: "failed",
      diagnostic_code: "PI_START_FAILED",
      diagnostic_summary: "PI worker failed to start.",
      body: "",
      delivered_at: null,
    });
    const delivery = fixture.dsh
      .takeFrames()
      .find((frame): frame is ReportDeliverFrame => frame.type === "report.deliver");
    expect(delivery?.reportId).toBe(report.report_id);

    fixture.timers.advance(30000);
    await flush();
    expect(fixture.ptys).toHaveLength(1);
    expect(
      (
        fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as {
          count: number;
        }
      ).count,
    ).toBe(1);
  });

  it("settles a silent offered task at exactly 10000ms as PI_INPUT_FAILED, retires, and ignores late accepted", async () => {
    const fixture = createFixture();
    const task = await delegate(fixture, "silent");
    const { client, taskFrame, env } = await registerWorker(fixture, task);
    fixture.timers.advance(9999);
    expect(fixture.hub.repository.getMessage(task.messageId)!.dispatch_state).toBe("offered");
    expect(fixture.hub.repository.getReportByInterval(task.intervalId)).toBeUndefined();
    expect(task.pty.terminated).toBe(false);

    fixture.timers.advance(1);
    await flush();
    expect(task.pty.terminated).toBe(true);
    expect(fixture.hub.repository.getInterval(task.intervalId)!.state).toBe("failed");
    expect(fixture.hub.repository.getMessage(task.messageId)!.dispatch_state).toBe("closed");
    const report = fixture.hub.repository.getReportByInterval(task.intervalId)!;
    expect(report).toMatchObject({
      status: "failed",
      diagnostic_code: "PI_INPUT_FAILED",
      diagnostic_summary: "PI did not confirm the injected task input.",
    });
    sendAccepted(client, env, taskFrame);
    await flush();
    expect(fixture.hub.repository.getInterval(task.intervalId)!.state).toBe("failed");
    expect(
      (
        fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as {
          count: number;
        }
      ).count,
    ).toBe(1);
    fixture.timers.advance(30000);
    expect(fixture.ptys).toHaveLength(1);
  });

  it("stops the fallback timer on pre-timeout accepted, deferred/idle, or failed outcome", async () => {
    const fixture = createFixture();
    const acceptedTask = await delegate(fixture, "accepted-in-time");
    const acceptedWorker = await registerWorker(fixture, acceptedTask, "worker-accepted");
    fixture.timers.advance(5000);
    sendAccepted(acceptedWorker.client, acceptedWorker.env, acceptedWorker.taskFrame);
    await flush();
    fixture.timers.advance(10000);
    await flush();
    expect(fixture.hub.repository.getInterval(acceptedTask.intervalId)!.state).toBe("running");
    expect(fixture.hub.repository.getReportByInterval(acceptedTask.intervalId)).toBeUndefined();
    sendCompletedOutcome(
      acceptedWorker.client,
      acceptedWorker.env,
      acceptedWorker.taskFrame,
      "accepted done",
    );
    await flush();
    expect(fixture.hub.repository.getReportByInterval(acceptedTask.intervalId)).toMatchObject({
      status: "completed",
      body: "accepted done",
    });

    const deferredTask = await delegate(fixture, "deferred");
    const deferredWorker = await registerWorker(fixture, deferredTask, "worker-deferred");
    fixture.timers.advance(5000);
    sendDeferred(deferredWorker.client, deferredWorker.env, deferredWorker.taskFrame);
    await flush();
    expect(fixture.hub.repository.getMessage(deferredTask.messageId)!.dispatch_state).toBe(
      "queued",
    );
    expect(fixture.hub.repository.getInterval(deferredTask.intervalId)!.state).toBe("queued");
    fixture.timers.advance(10000);
    await flush();
    expect(fixture.hub.repository.getInterval(deferredTask.intervalId)!.state).toBe("queued");
    expect(fixture.hub.repository.getReportByInterval(deferredTask.intervalId)).toBeUndefined();
    deferredWorker.client.send({
      type: "worker.idle",
      workerInstanceId: deferredWorker.env.DSH_PI_WORKER_INSTANCE_ID!,
    });
    await flush();
    const secondOffer = deferredWorker.client.takeFrames();
    expect(secondOffer).toHaveLength(1);
    const secondTask = secondOffer[0] as WorkerTaskFrame;
    expect(secondTask).toMatchObject({
      type: "worker.task",
      intervalId: deferredTask.intervalId,
      messageId: deferredTask.messageId,
      correlationId: deferredTask.correlationId,
      content: `task deferred`,
    });
    expect(fixture.hub.repository.getMessage(deferredTask.messageId)!.dispatch_state).toBe(
      "offered",
    );
    sendAccepted(deferredWorker.client, deferredWorker.env, secondTask);
    await flush();
    sendCompletedOutcome(deferredWorker.client, deferredWorker.env, secondTask, "deferred done");
    await flush();
    expect(fixture.hub.repository.getReportByInterval(deferredTask.intervalId)).toMatchObject({
      status: "completed",
      body: "deferred done",
    });

    const failedTask = await delegate(fixture, "offered-failed");
    const failedWorker = await registerWorker(fixture, failedTask, "worker-failed");
    fixture.timers.advance(5000);
    failedWorker.client.send({
      type: "worker.outcome",
      intervalId: failedTask.intervalId,
      messageId: failedTask.messageId,
      workerInstanceId: failedWorker.env.DSH_PI_WORKER_INSTANCE_ID!,
      correlationId: failedTask.correlationId,
      status: "failed",
      captureTruncated: false,
      diagnostic: {
        code: "PI_INPUT_FAILED",
        summary: "PI did not confirm the injected task input.",
      },
    });
    await flush();
    fixture.timers.advance(20000);
    await flush();
    expect(fixture.hub.repository.getReportByInterval(failedTask.intervalId)).toMatchObject({
      status: "failed",
      diagnostic_code: "PI_INPUT_FAILED",
    });
    expect(
      (
        fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as {
          count: number;
        }
      ).count,
    ).toBe(3);
  });

  it("retires on duplicate register, rejects re-registration and late frames, and writes only one report", async () => {
    const fixture = createFixture();
    const task = await delegate(fixture, "duplicate");
    const { client, taskFrame, env } = await registerWorker(fixture, task);
    client.send({
      type: "worker.register",
      threadId: task.threadId,
      workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID!,
      workerToken: env.DSH_PI_WORKER_TOKEN!,
      piSessionId: "duplicate-session",
      cwd: fixture.workdir,
    });
    await flush();
    expect(task.pty.terminated).toBe(true);
    expect(fixture.hub.repository.getThread(task.threadId)!.status).toBe("retired");
    expect(fixture.hub.repository.getInterval(task.intervalId)!.state).toBe("failed");
    const report = fixture.hub.repository.getReportByInterval(task.intervalId)!;
    expect(report).toMatchObject({
      status: "failed",
      diagnostic_code: "BRIDGE_DISCONNECTED",
    });
    const counts = (
      fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as { count: number }
    ).count;
    expect(counts).toBe(1);

    sendAccepted(client, env, taskFrame);
    sendCompletedOutcome(client, env, taskFrame, "late");
    await flush();
    const replacement = new MemoryClient(fixture.hub, "pi-bridge", "replacement");
    replacement.send({
      type: "worker.register",
      threadId: task.threadId,
      workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID!,
      workerToken: env.DSH_PI_WORKER_TOKEN!,
      piSessionId: "replacement-session",
      cwd: fixture.workdir,
    });
    await flush();
    expect(replacement.takeFrames()).toEqual([]);
    expect(
      (
        fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as {
          count: number;
        }
      ).count,
    ).toBe(1);
    expect(fixture.hub.repository.getInterval(task.intervalId)!.state).toBe("failed");
    expect(fixture.ptys).toHaveLength(1);
  });

  it("handles humanAttention only for injected running intervals and never writes reports", async () => {
    const fixture = createFixture();
    const runningTask = await delegate(fixture, "attention");
    const runningWorker = await registerWorker(fixture, runningTask, "worker-attention");
    sendAccepted(runningWorker.client, runningWorker.env, runningWorker.taskFrame);
    await flush();
    const waitingFrame = {
      type: "worker.humanAttention" as const,
      workerInstanceId: runningWorker.env.DSH_PI_WORKER_INSTANCE_ID!,
      threadId: runningTask.threadId,
      intervalId: runningTask.intervalId,
      state: "waiting" as const,
      kind: "confirm" as const,
    };
    runningWorker.client.send(waitingFrame);
    await flush();
    expect(fixture.hub.repository.getInterval(runningTask.intervalId)).toMatchObject({
      state: "waiting_human",
      attention_kind: "confirm",
    });
    expect(fixture.hub.repository.getReportByInterval(runningTask.intervalId)).toBeUndefined();
    runningWorker.client.send(waitingFrame);
    await flush();
    expect(fixture.hub.repository.getInterval(runningTask.intervalId)!.state).toBe("waiting_human");
    runningWorker.client.send({
      ...waitingFrame,
      state: "resolved",
    });
    await flush();
    expect(fixture.hub.repository.getInterval(runningTask.intervalId)).toMatchObject({
      state: "running",
      attention_kind: null,
    });
    expect(fixture.hub.repository.getReportByInterval(runningTask.intervalId)).toBeUndefined();
    sendCompletedOutcome(
      runningWorker.client,
      runningWorker.env,
      runningWorker.taskFrame,
      "after attention",
    );
    await flush();
    expect(fixture.hub.repository.getReportByInterval(runningTask.intervalId)).toMatchObject({
      status: "completed",
      body: "after attention",
    });
    const terminalCount = (
      fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as { count: number }
    ).count;
    runningWorker.client.send(waitingFrame);
    runningWorker.client.send({ ...waitingFrame, state: "resolved" });
    await flush();
    expect(fixture.hub.repository.getInterval(runningTask.intervalId)!.state).toBe("completed");
    expect(
      (
        fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as {
          count: number;
        }
      ).count,
    ).toBe(terminalCount);

    const queuedTask = await delegate(fixture, "attention-queued");
    const queuedWorker = await registerWorker(fixture, queuedTask, "worker-queued");
    queuedWorker.client.send({
      type: "worker.humanAttention",
      workerInstanceId: queuedWorker.env.DSH_PI_WORKER_INSTANCE_ID!,
      threadId: queuedTask.threadId,
      intervalId: queuedTask.intervalId,
      state: "waiting",
      kind: "select",
    });
    await flush();
    expect(fixture.hub.repository.getInterval(queuedTask.intervalId)!.state).toBe("queued");
    expect(fixture.hub.repository.getMessage(queuedTask.messageId)!.dispatch_state).toBe("offered");
    expect(fixture.hub.repository.getReportByInterval(queuedTask.intervalId)).toBeUndefined();
  });

  it("settles bridge disconnect and process exit as BRIDGE_DISCONNECTED, retires, and does not revive", async () => {
    const fixture = createFixture();
    const disconnectTask = await delegate(fixture, "disconnect");
    const disconnectWorker = await registerWorker(fixture, disconnectTask, "worker-disconnect");
    disconnectWorker.client.disconnect();
    await flush();
    expect(disconnectTask.pty.terminated).toBe(true);
    expect(fixture.hub.repository.getInterval(disconnectTask.intervalId)!.state).toBe("failed");
    expect(fixture.hub.repository.getMessage(disconnectTask.messageId)!.dispatch_state).toBe(
      "closed",
    );
    const disconnectReport = fixture.hub.repository.getReportByInterval(disconnectTask.intervalId)!;
    expect(disconnectReport).toMatchObject({
      status: "failed",
      diagnostic_code: "BRIDGE_DISCONNECTED",
    });
    expect(fixture.hub.repository.getThread(disconnectTask.threadId)!.status).toBe("retired");
    expect(fixture.ptys).toHaveLength(1);

    const exitTask = await delegate(fixture, "pty-exit");
    const exitWorker = await registerWorker(fixture, exitTask, "worker-exit");
    sendAccepted(exitWorker.client, exitWorker.env, exitWorker.taskFrame);
    await flush();
    exitTask.pty.emitExit({ exitCode: 3 });
    await flush();
    expect(fixture.hub.repository.getInterval(exitTask.intervalId)!.state).toBe("failed");
    expect(fixture.hub.repository.getReportByInterval(exitTask.intervalId)!.diagnostic_code).toBe(
      "BRIDGE_DISCONNECTED",
    );
    expect(fixture.hub.repository.getThread(exitTask.threadId)!.status).toBe("retired");
    expect(fixture.ptys).toHaveLength(2);

    const idleExitTask = await delegate(fixture, "idle-exit");
    const idleWorker = await registerWorker(fixture, idleExitTask, "worker-idle-exit");
    sendAccepted(idleWorker.client, idleWorker.env, idleWorker.taskFrame);
    await flush();
    sendCompletedOutcome(idleWorker.client, idleWorker.env, idleWorker.taskFrame, "done");
    await flush();
    const reportsBefore = (
      fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as { count: number }
    ).count;
    idleExitTask.pty.emitExit({ exitCode: 0 });
    await flush();
    expect(fixture.hub.repository.getThread(idleExitTask.threadId)!.status).toBe("retired");
    expect(
      (
        fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as {
          count: number;
        }
      ).count,
    ).toBe(reportsBefore);
  });

  it("shutdown terminates idle workers without adding reports and leaves active workers untouched", async () => {
    const fixture = createFixture();
    const idleTask = await delegate(fixture, "shutdown-idle");
    const idleWorker = await registerWorker(fixture, idleTask, "worker-shutdown-idle");
    sendAccepted(idleWorker.client, idleWorker.env, idleWorker.taskFrame);
    await flush();
    sendCompletedOutcome(idleWorker.client, idleWorker.env, idleWorker.taskFrame, "idle done");
    await flush();
    const reportsBefore = (
      fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as { count: number }
    ).count;

    const activeTask = await delegate(fixture, "shutdown-active");
    const activeWorker = await registerWorker(fixture, activeTask, "worker-shutdown-active");
    sendAccepted(activeWorker.client, activeWorker.env, activeWorker.taskFrame);
    await flush();

    await fixture.hub.shutdown();
    expect(idleTask.pty.terminated).toBe(true);
    expect(activeTask.pty.terminated).toBe(false);
    expect(fixture.hub.repository.getThread(idleTask.threadId)!.status).toBe("retired");
    expect(fixture.hub.repository.getThread(activeTask.threadId)!.status).not.toBe("retired");
    expect(
      (
        fixture.hub.db.prepare("SELECT COUNT(*) AS count FROM reports").get() as {
          count: number;
        }
      ).count,
    ).toBe(reportsBefore);
    expect(fixture.hub.repository.getInterval(activeTask.intervalId)!.state).toBe("running");

    activeWorker.client.disconnect();
    await flush();
    expect(activeTask.pty.terminated).toBe(true);
  });
});
