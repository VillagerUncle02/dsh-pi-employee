import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ATTACH_QUEUE_LIMIT_BYTES,
  PROTOCOL_VERSION,
  encodeFrame,
  parseFrameText,
  type AttachClosedFrame,
  type AttachOpenedFrame,
  type AttachRoleChangedFrame,
  type Clock,
  type ProtocolFrame,
  type TerminalOutputFrame,
  type TerminalResizedFrame,
  type TerminalSnapshotFrame,
  type Timers,
  type WorkerOutcomeFrame,
  type WorkerTaskAcceptedFrame,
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
}

class MemoryTransport implements TransportConnection {
  readonly id = randomUUID();
  readonly frames: ProtocolFrame[] = [];
  readonly writeCalls: number[] = [];
  closed = false;
  paused = false;
  buffer = "";
  private readonly dataListeners: Array<(chunk: Uint8Array) => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly drainListeners: Array<() => void> = [];
  private buffered = 0;
  get bufferedBytes(): number {
    return this.buffered;
  }
  write(data: Uint8Array): boolean {
    if (this.closed) return false;
    if (this.paused) {
      this.buffered += data.length;
      return false;
    }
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
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners.splice(0)) listener();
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
  resume(): void {
    this.paused = false;
    this.buffered = 0;
    for (const listener of [...this.drainListeners]) listener();
  }
}

class MemoryClient {
  readonly transport = new MemoryTransport();
  constructor(
    hub: Hub,
    clientKind: "dsh-plugin" | "cli" | "attach" | "pi-bridge" = "attach",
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
    this.transport.close();
  }
}

class FakeWorkerPty implements WorkerPtyHost {
  cols: number;
  rows: number;
  readonly options: HubPtyHostOptions;
  readonly writes: Array<string | Uint8Array> = [];
  terminated = false;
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
  readonly hub: Hub;
  readonly pty: FakeWorkerPty;
  readonly threadId: string;
  readonly logger: RecordingLogger;
  readonly bridge: MemoryClient;
  readonly taskFrame: WorkerTaskFrame;
  readonly env: Record<string, string>;
  close(): void;
}

const fixtures: Fixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0).reverse()) {
    try {
      fixture.close();
    } catch {
      // Best-effort.
    }
  }
});

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function createFixture(): Promise<Fixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-attach-"));
  const home = path.join(root, "home");
  const workdir = path.join(root, "workdir");
  fs.mkdirSync(workdir, { recursive: true });
  const clock = new TestClock();
  const timers = new TestTimers(clock);
  const logger = new RecordingLogger();
  const ptys: FakeWorkerPty[] = [];
  const hub = createHub({
    home,
    clock,
    timers,
    logger,
    config: {
      reportAckTimeoutMs: 500,
      reportRetryBaseMs: 100,
      reportRetryMaxMs: 200,
      workerRegisterTimeoutMs: 15000,
    },
    workerCommandResolver: (request) => ({ file: "fake", cwd: request.cwd }),
    createWorkerPty: (options) => {
      const pty = new FakeWorkerPty(options);
      ptys.push(pty);
      return pty;
    },
  });
  const dsh = new MemoryClient(hub, "dsh-plugin", "dsh-test");
  dsh.send({
    type: "delegate.request",
    requestId: randomUUID(),
    messageId: `m-${randomUUID()}`,
    correlationId: `c-${randomUUID()}`,
    dshSessionId: "s-1",
    workdir,
    content: "attach fixture",
  });
  await waitFor(() => hub.repository.listActiveIntervals().length === 1);
  const frames = dsh.takeFrames();
  const accepted = frames.find((frame) => frame.type === "delegate.result");
  if (!accepted || accepted.type !== "delegate.result" || !accepted.ok)
    throw new Error("no accepted");
  await waitFor(() => ptys.length === 1);
  const pty = ptys[0]!;
  const env = pty.options.env as Record<string, string>;
  const bridge = new MemoryClient(hub, "pi-bridge", "bridge-test");
  bridge.send({
    type: "worker.register",
    threadId: accepted.threadId,
    workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID!,
    workerToken: env.DSH_PI_WORKER_TOKEN!,
    piSessionId: "pi-1",
    cwd: workdir,
  });
  let taskFrame: WorkerTaskFrame | undefined;
  const deadline = Date.now() + 3000;
  while (taskFrame === undefined && Date.now() < deadline) {
    const frame = bridge.takeFrames().find((item) => item.type === "worker.task");
    if (frame && frame.type === "worker.task") taskFrame = frame;
    else await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!taskFrame) throw new Error("no worker.task");
  const fixture: Fixture = {
    root,
    hub,
    pty,
    threadId: accepted.threadId,
    logger,
    bridge,
    taskFrame,
    env,
    close: () => {
      hub.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  fixtures.push(fixture);
  return fixture;
}

async function openAttach(
  fixture: Fixture,
  options: { readonly takeover?: boolean; readonly client?: MemoryClient } = {},
): Promise<{
  readonly client: MemoryClient;
  readonly opened: AttachOpenedFrame;
  readonly snapshot: TerminalSnapshotFrame;
  readonly frames: ProtocolFrame[];
}> {
  const client = options.client ?? new MemoryClient(fixture.hub, "attach");
  const requestId = randomUUID();
  client.send({
    type: "attach.open",
    requestId,
    threadId: fixture.threadId,
    ...(options.takeover !== undefined ? { takeover: options.takeover } : {}),
  });
  const deadline = Date.now() + 3000;
  let frames: ProtocolFrame[] = [];
  while (Date.now() < deadline) {
    frames = [...frames, ...client.takeFrames()];
    if (
      frames.some((frame) => frame.type === "attach.opened") &&
      frames.some((frame) => frame.type === "terminal.snapshot")
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const opened = frames.find((frame): frame is AttachOpenedFrame => frame.type === "attach.opened");
  const snapshot = frames.find(
    (frame): frame is TerminalSnapshotFrame => frame.type === "terminal.snapshot",
  );
  if (!opened || !snapshot) throw new Error("attach incomplete");
  return { client, opened, snapshot, frames };
}

describe("AttachBroker", () => {
  it("provides a current-screen snapshot, live output, controller input and observer rejection", async () => {
    const fixture = await createFixture();
    fixture.pty.emitOutput("BEFORE_SNAPSHOT_TEXT");
    await waitFor(() => fixture.hub.repository.listPendingReports().length === 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const a = await openAttach(fixture);
    expect(a.opened.role).toBe("controller");
    expect(a.snapshot.snapshot).toContain("BEFORE_SNAPSHOT_TEXT");
    const b = await openAttach(fixture);
    expect(b.opened.role).toBe("observer");

    fixture.pty.emitOutput("AFTER_OPEN_OUTPUT");
    await waitFor(() =>
      b.client.transport.frames.some(
        (frame) =>
          frame.type === "terminal.output" &&
          Buffer.from(frame.data, "base64").toString().includes("AFTER_OPEN_OUTPUT"),
      ),
    );
    expect(a.client.transport.frames.some((frame) => frame.type === "terminal.output")).toBe(true);

    const framesBefore = fixture.pty.writes.length;
    a.client.send({
      type: "terminal.input",
      threadId: fixture.threadId,
      data: Buffer.from("hello").toString("base64"),
    });
    await waitFor(() => fixture.pty.writes.length === framesBefore + 1);
    expect(Buffer.from(fixture.pty.writes.at(-1) as Uint8Array).toString()).toBe("hello");

    b.client.send({
      type: "terminal.input",
      threadId: fixture.threadId,
      data: Buffer.from("observer-secret").toString("base64"),
    });
    b.client.send({
      type: "terminal.resize",
      threadId: fixture.threadId,
      rows: 50,
      cols: 120,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fixture.pty.writes.length).toBe(framesBefore + 1);
    expect(fixture.pty.cols).toBe(120);
    expect(fixture.pty.rows).toBe(36);
    const errors = b.client.takeFrames().filter((frame) => frame.type === "error");
    expect(errors.length).toBe(2);
    expect(errors.every((frame) => frame.type === "error" && frame.code === "ROLE_FORBIDDEN")).toBe(
      true,
    );
  });

  it("demotes the previous controller on takeover and routes input to the new controller", async () => {
    const fixture = await createFixture();
    const a = await openAttach(fixture);
    const b = await openAttach(fixture, { takeover: true });
    expect(b.opened.role).toBe("controller");
    await waitFor(() =>
      a.client.transport.frames.some(
        (frame) => frame.type === "attach.roleChanged" && frame.role === "observer",
      ),
    );
    const changed = b.frames.find(
      (frame): frame is AttachRoleChangedFrame => frame.type === "attach.roleChanged",
    );
    expect(changed?.role).toBe("controller");
    const before = fixture.pty.writes.length;
    a.client.send({
      type: "terminal.input",
      threadId: fixture.threadId,
      data: Buffer.from("old").toString("base64"),
    });
    b.client.send({
      type: "terminal.input",
      threadId: fixture.threadId,
      data: Buffer.from("new").toString("base64"),
    });
    await waitFor(() => fixture.pty.writes.length === before + 1);
    expect(Buffer.from(fixture.pty.writes.at(-1) as Uint8Array).toString()).toBe("new");
    expect(
      a.client
        .takeFrames()
        .some((frame) => frame.type === "error" && frame.code === "ROLE_FORBIDDEN"),
    ).toBe(true);
  });

  it("resizes the PTY/mirror and broadcasts ordered terminal.resized to all clients", async () => {
    const fixture = await createFixture();
    const a = await openAttach(fixture);
    const b = await openAttach(fixture);
    fixture.pty.emitOutput("RESIZE_START");
    await new Promise((resolve) => setTimeout(resolve, 40));
    a.client.send({ type: "terminal.resize", threadId: fixture.threadId, rows: 42, cols: 132 });
    await waitFor(() => fixture.pty.cols === 132 && fixture.pty.rows === 42);
    await waitFor(
      () =>
        a.client.transport.frames.some((frame) => frame.type === "terminal.resized") &&
        b.client.transport.frames.some((frame) => frame.type === "terminal.resized"),
    );
    const aResized = a.client
      .takeFrames()
      .find((frame): frame is TerminalResizedFrame => frame.type === "terminal.resized");
    const bResized = b.client
      .takeFrames()
      .find((frame): frame is TerminalResizedFrame => frame.type === "terminal.resized");
    expect(aResized).toMatchObject({ rows: 42, cols: 132, threadId: fixture.threadId });
    expect(bResized).toMatchObject({ rows: 42, cols: 132, threadId: fixture.threadId });
    expect(aResized?.seq).toBe(bResized?.seq);
    const late = await openAttach(fixture);
    expect(late.opened.rows).toBe(42);
    expect(late.opened.cols).toBe(132);
    expect(late.snapshot.rows).toBe(42);
    expect(late.snapshot.cols).toBe(132);
  });

  it("detach keeps the worker and released control available to the next attach", async () => {
    const fixture = await createFixture();
    const a = await openAttach(fixture);
    a.client.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fixture.pty.terminated).toBe(false);
    const b = await openAttach(fixture);
    expect(b.opened.role).toBe("controller");
  });

  it("rejects an oversized snapshot attach without affecting existing clients or the worker", async () => {
    const fixture = await createFixture();
    const a = await openAttach(fixture);
    a.client.send({ type: "terminal.resize", threadId: fixture.threadId, rows: 1200, cols: 1200 });
    await waitFor(() => fixture.pty.cols === 1200 && fixture.pty.rows === 1200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    fixture.pty.emitOutput(("x".repeat(1200) + "\r\n").repeat(1200));
    await waitFor(
      () =>
        a.client.transport.frames.filter((frame) => frame.type === "terminal.output").length >= 6,
      15000,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    const rejected = new MemoryClient(fixture.hub, "attach");
    const requestId = randomUUID();
    rejected.send({ type: "attach.open", requestId, threadId: fixture.threadId });
    await waitFor(() =>
      rejected.transport.frames.some(
        (frame) => frame.type === "error" && frame.requestId === requestId,
      ),
    );
    const error = rejected.transport.frames.find(
      (frame) => frame.type === "error" && frame.requestId === requestId,
    );
    expect(error).toMatchObject({ type: "error", code: "PROTOCOL_ERROR" });
    expect(rejected.transport.frames.some((frame) => frame.type === "terminal.snapshot")).toBe(
      false,
    );
    expect(fixture.logger.entries.some((entry) => entry.event === "attach.snapshot_rejected")).toBe(
      true,
    );
    expect(a.client.transport.closed).toBe(false);
    expect(fixture.pty.terminated).toBe(false);
    a.client.send({ type: "terminal.resize", threadId: fixture.threadId, rows: 24, cols: 80 });
    await waitFor(() => fixture.pty.cols === 80 && fixture.pty.rows === 24);
    const b = await openAttach(fixture);
    expect(b.opened.role).toBe("observer");
  }, 30_000);

  it("isolates a slow client at the queue limit while a fast client receives ordered output", async () => {
    const fixture = await createFixture();
    const fast = await openAttach(fixture);
    const slow = await openAttach(fixture);
    slow.client.transport.paused = true;
    for (let index = 0; index < 24; index += 1) {
      fixture.pty.emitOutput(`CHUNK_${index}:` + "x".repeat(100_000));
    }
    await waitFor(() =>
      fixture.logger.entries.some((entry) => entry.event === "attach.backpressure"),
    );
    await waitFor(() => slow.client.transport.closed);
    await waitFor(() =>
      fast.client.transport.frames.some(
        (frame) =>
          frame.type === "terminal.output" &&
          Buffer.from(frame.data, "base64").toString().includes("CHUNK_23:"),
      ),
    );
    expect(fixture.logger.entries.some((entry) => entry.event === "attach.backpressure")).toBe(
      true,
    );
    const outputFrames = fast.client
      .takeFrames()
      .filter((frame): frame is TerminalOutputFrame => frame.type === "terminal.output");
    expect(outputFrames.length).toBeGreaterThanOrEqual(24);
    const combined = outputFrames
      .map((frame) => Buffer.from(frame.data, "base64").toString())
      .join("");
    expect(combined).toContain("CHUNK_0:");
    expect(combined).toContain("CHUNK_23:");
    expect(fixture.pty.terminated).toBe(false);
    expect(ATTACH_QUEUE_LIMIT_BYTES).toBe(2 * 1024 * 1024);
  });

  it("refuses stop while active and then reclaims idle worker/attach clients", async () => {
    const fixture = await createFixture();
    const attach = await openAttach(fixture);
    const cli = new MemoryClient(fixture.hub, "cli");
    const stopRequest = (): void => {
      cli.send({ type: "hub.stop", requestId: randomUUID() });
    };
    stopRequest();
    await waitFor(() => cli.transport.frames.some((frame) => frame.type === "hub.stop.result"));
    const busy = cli.takeFrames().find((frame) => frame.type === "hub.stop.result");
    expect(busy).toMatchObject({ type: "hub.stop.result", ok: false, code: "HUB_BUSY" });
    expect(fixture.pty.terminated).toBe(false);
    expect(attach.client.transport.closed).toBe(false);

    const accepted: WorkerTaskAcceptedFrame = {
      type: "worker.taskAccepted",
      intervalId: fixture.taskFrame.intervalId,
      messageId: fixture.taskFrame.messageId,
      workerInstanceId: fixture.env.DSH_PI_WORKER_INSTANCE_ID!,
    };
    fixture.bridge.send(accepted);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const outcome: WorkerOutcomeFrame = {
      type: "worker.outcome",
      workerInstanceId: fixture.env.DSH_PI_WORKER_INSTANCE_ID!,
      intervalId: fixture.taskFrame.intervalId,
      messageId: fixture.taskFrame.messageId,
      correlationId: fixture.taskFrame.correlationId,
      status: "completed",
      capturedText: "done",
      captureTruncated: false,
    };
    fixture.bridge.send(outcome);
    await waitFor(() => fixture.hub.repository.listActiveIntervals().length === 0);
    const reportsBefore = fixture.hub.repository.listPendingReports().length;
    stopRequest();
    await waitFor(() =>
      cli.transport.frames.some((frame) => frame.type === "hub.stop.result" && frame.ok === true),
    );
    await waitFor(() => fixture.pty.terminated);
    await waitFor(() => attach.client.transport.closed);
    expect(fixture.hub.repository.listPendingReports().length).toBe(reportsBefore);
  });

  it("closes attach clients when the worker exits", async () => {
    const fixture = await createFixture();
    const a = await openAttach(fixture);
    fixture.pty.emitExit({ exitCode: 0 });
    await waitFor(() =>
      a.client.transport.frames.some(
        (frame): frame is AttachClosedFrame =>
          frame.type === "attach.closed" && frame.reason === "worker-exited",
      ),
    );
    await waitFor(() => a.client.transport.closed);
  });
});
