import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  type Clock,
  type ProtocolFrame,
  type ReportDeliverFrame,
  type Timers,
} from "@dsh-pi-employee/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { HubIpcClient } from "../src/client.js";
import { DEFAULT_HUB_CONFIG } from "../src/config.js";
import { startHubService, type HubService } from "../src/service.js";
import type { WorkerCommandResolver } from "../src/worker-manager.js";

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

const FIXTURE_SOURCE = String.raw`
const net = require("node:net");
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const mode = process.argv[2] || "normal";
const envFile = process.env.FIXTURE_ENV_FILE;
const seven = {
  DSH_PI_EMPLOYEE_HOME: process.env.DSH_PI_EMPLOYEE_HOME || "",
  DSH_PI_HUB_PIPE: process.env.DSH_PI_HUB_PIPE || "",
  DSH_PI_HUB_TOKEN: process.env.DSH_PI_HUB_TOKEN || "",
  DSH_PI_HUB_PROTOCOL_VERSION: process.env.DSH_PI_HUB_PROTOCOL_VERSION || "",
  DSH_PI_THREAD_ID: process.env.DSH_PI_THREAD_ID || "",
  DSH_PI_WORKER_INSTANCE_ID: process.env.DSH_PI_WORKER_INSTANCE_ID || "",
  DSH_PI_WORKER_TOKEN: process.env.DSH_PI_WORKER_TOKEN || ""
};
const record = { pid: process.pid, env: seven, cwd: process.cwd() };
if (mode === "no-register-tree") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore"
  });
  record.grandchildPid = child.pid;
}
fs.writeFileSync(envFile, JSON.stringify(record));
if (mode === "no-register" || mode === "no-register-tree") {
  setInterval(() => {}, 1000);
  return;
}

const socket = net.connect(seven.DSH_PI_HUB_PIPE);
const send = (frame) => socket.write(JSON.stringify(frame) + "\n");
let buffer = "";
let registered = false;
let deferredOnce = false;

function handle(frame) {
  if (frame.type === "hello.result") {
    if (!frame.ok) {
      process.exit(1);
    }
    if (!registered) {
      registered = true;
      send({
        type: "worker.register",
        threadId: seven.DSH_PI_THREAD_ID,
        workerInstanceId: seven.DSH_PI_WORKER_INSTANCE_ID,
        workerToken: seven.DSH_PI_WORKER_TOKEN,
        piSessionId: "fixture-pi-session",
        cwd: process.cwd()
      });
    }
    return;
  }
  if (frame.type !== "worker.task") return;
  if (mode === "silent") return;
  if (mode === "defer" && !deferredOnce) {
    deferredOnce = true;
    send({
      type: "worker.taskDeferred",
      intervalId: frame.intervalId,
      messageId: frame.messageId,
      workerInstanceId: seven.DSH_PI_WORKER_INSTANCE_ID,
      reason: "worker-busy"
    });
    setTimeout(() => {
      send({ type: "worker.idle", workerInstanceId: seven.DSH_PI_WORKER_INSTANCE_ID });
    }, 25);
    return;
  }
  send({
    type: "worker.taskAccepted",
    intervalId: frame.intervalId,
    messageId: frame.messageId,
    workerInstanceId: seven.DSH_PI_WORKER_INSTANCE_ID
  });
  send({
    type: "worker.outcome",
    intervalId: frame.intervalId,
    messageId: frame.messageId,
    workerInstanceId: seven.DSH_PI_WORKER_INSTANCE_ID,
    correlationId: frame.correlationId,
    status: "completed",
    capturedText: "fixture " + mode + " answer",
    captureTruncated: false
  });
}

socket.on("connect", () => {
  send({
    type: "hello",
    protocolVersion: 1,
    token: seven.DSH_PI_HUB_TOKEN,
    clientKind: "pi-bridge",
    clientInstanceId: "fixture-" + process.pid
  });
});
socket.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const index = buffer.indexOf("\n");
    if (index === -1) break;
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    handle(frame);
  }
});
socket.on("error", () => {
  process.exit(1);
});
setInterval(() => {}, 1000);
`;

interface FixtureRecord {
  pid: number;
  grandchildPid?: number;
  cwd: string;
  env: Record<string, string>;
}

interface RuntimeFixture {
  root: string;
  home: string;
  workdir: string;
  envFile: string;
  clock: TestClock;
  timers: TestTimers;
  service?: HubService;
  client?: HubIpcClient;
  received: ProtocolFrame[];
  cleanup(): Promise<void>;
}

const fixtures: RuntimeFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) {
    await fixture.cleanup();
  }
});

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

function readEnvRecord(envFile: string): FixtureRecord | undefined {
  if (!fs.existsSync(envFile)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(envFile, "utf8")) as FixtureRecord;
    return parsed.env ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function createRuntimeFixture(
  mode: string,
  options: { defaultResolver?: boolean } = {},
): Promise<RuntimeFixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-worker-runtime-"));
  const home = path.join(root, "home");
  const workdir = path.join(root, "workdir");
  fs.mkdirSync(workdir, { recursive: true });
  const fixturePath = path.join(root, "fixture-worker.cjs");
  fs.writeFileSync(fixturePath, FIXTURE_SOURCE, "utf8");
  const envFile = path.join(root, "env.json");
  const clock = new TestClock();
  const timers = new TestTimers(clock);
  const received: ProtocolFrame[] = [];
  const resolver: WorkerCommandResolver = (request) => ({
    file: process.execPath,
    args: [fixturePath, mode],
    cwd: request.cwd,
    env: { ...process.env, FIXTURE_ENV_FILE: envFile },
  });
  let originalPath: string | undefined;
  if (options.defaultResolver) {
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const wrapper = [
      "@echo off",
      `set "FIXTURE_ENV_FILE=${envFile}"`,
      `"${process.execPath}" "${fixturePath}" ${mode} %*`,
      "",
    ].join("\r\n");
    fs.writeFileSync(path.join(binDir, "pi.cmd"), wrapper, "utf8");
    originalPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
  }
  const fixture: RuntimeFixture = {
    root,
    home,
    workdir,
    envFile,
    clock,
    timers,
    received,
    cleanup: async () => {
      try {
        fixture.client?.close();
      } catch {
        // Best-effort cleanup.
      }
      if (fixture.service) {
        try {
          await fixture.service.close();
        } catch {
          // Best-effort cleanup.
        }
      }
      const record = readEnvRecord(envFile);
      for (const pid of [record?.pid, record?.grandchildPid]) {
        if (typeof pid === "number" && processAlive(pid)) {
          try {
            process.kill(pid);
          } catch {
            // Best-effort cleanup of leaked test children.
          }
        }
      }
      if (originalPath !== undefined) process.env.PATH = originalPath;
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
  fixtures.push(fixture);
  fixture.service = await startHubService({
    home,
    clock,
    timers,
    config: DEFAULT_HUB_CONFIG,
    pipeName: `\\\\.\\pipe\\dsh-pi-worker-test-${randomUUID()}`,
    ...(options.defaultResolver ? {} : { workerCommandResolver: resolver }),
  });
  return fixture;
}

async function connectAndDelegate(
  fixture: RuntimeFixture,
  messageId: string,
): Promise<{ client: HubIpcClient; threadId: string; intervalId: string }> {
  const service = fixture.service!;
  const client = await HubIpcClient.connect({
    pipeName: service.runtimeInfo.pipeName,
    token: service.runtimeInfo.token,
    clientKind: "dsh-plugin",
    timeoutMs: 5000,
  });
  fixture.client = client;
  client.onFrame((frame) => {
    fixture.received.push(frame);
  });
  client.sendFrame({ type: "session.available", dshSessionIds: ["dsh-session-1"] });
  const result = await client.request(
    {
      type: "delegate.request",
      requestId: `request-${messageId}`,
      messageId,
      correlationId: `corr-${messageId}`,
      dshSessionId: "dsh-session-1",
      workdir: fixture.workdir,
      content: `task ${messageId}`,
    },
    5000,
  );
  expect(result).toMatchObject({
    type: "delegate.result",
    ok: true,
    status: "accepted",
  });
  if (result.type !== "delegate.result" || !result.ok) throw new Error("delegate failed");
  const interval = service.repository.findDelegation(messageId)!.interval;
  return { client, threadId: result.threadId, intervalId: interval.interval_id };
}

function waitForDelivery(fixture: RuntimeFixture): Promise<ReportDeliverFrame> {
  return waitForFrame(
    fixture,
    (frame): frame is ReportDeliverFrame => frame.type === "report.deliver",
  );
}

async function waitForFrame<T extends ProtocolFrame>(
  fixture: RuntimeFixture,
  predicate: (frame: ProtocolFrame) => frame is T,
  timeoutMs = 10000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = fixture.received.find(predicate);
    if (found) return found;
    if (Date.now() > deadline) throw new Error("timed out waiting for frame");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

describe("WorkerManager real hub runtime", () => {
  it("runs a fixture worker over real named pipe and ConPTY, receives all seven env vars, delivers one report, and reaps the idle worker on shutdown", async () => {
    const fixture = await createRuntimeFixture("normal");
    const { client, threadId, intervalId } = await connectAndDelegate(fixture, "real-normal");
    await waitFor(() => fs.existsSync(fixture.envFile));
    const record = readEnvRecord(fixture.envFile)!;
    expect(record).toBeDefined();
    expect(record.pid).toBeGreaterThan(0);
    expect(processAlive(record.pid)).toBe(true);
    expect(record.cwd.toLowerCase()).toBe(fixture.workdir.toLowerCase());
    expect(record.env).toMatchObject({
      DSH_PI_EMPLOYEE_HOME: path.resolve(fixture.home),
      DSH_PI_HUB_PIPE: fixture.service!.runtimeInfo.pipeName,
      DSH_PI_HUB_TOKEN: fixture.service!.runtimeInfo.token,
      DSH_PI_HUB_PROTOCOL_VERSION: "1",
      DSH_PI_THREAD_ID: threadId,
    });
    expect(record.env.DSH_PI_WORKER_INSTANCE_ID).toEqual(expect.any(String));
    expect(record.env.DSH_PI_WORKER_TOKEN?.length ?? 0).toBeGreaterThan(20);
    await waitFor(
      () =>
        fixture.service!.repository.getInterval(intervalId)!.worker_instance_id ===
        record.env.DSH_PI_WORKER_INSTANCE_ID,
    );
    expect(fixture.service!.repository.getInterval(intervalId)!.worker_instance_id).toBe(
      record.env.DSH_PI_WORKER_INSTANCE_ID,
    );

    const delivery = await waitForDelivery(fixture);
    expect(delivery).toMatchObject({
      status: "completed",
      text: "fixture normal answer",
      truncated: false,
      dshSessionId: "dsh-session-1",
      threadId,
    });
    const report = fixture.service!.repository.getReportByInterval(intervalId)!;
    expect(report).toMatchObject({
      report_id: delivery.reportId,
      status: "completed",
      body: "fixture normal answer",
      delivered_at: null,
    });
    client.sendFrame({
      type: "report.ack",
      attemptId: delivery.attemptId,
      reportId: delivery.reportId,
      deliveryMessageId: delivery.deliveryMessageId,
    });
    await waitFor(
      () => fixture.service!.repository.getReportByInterval(intervalId)!.delivered_at !== null,
    );
    const dbDump = JSON.stringify({
      threads: fixture.service!.repository.getThread(threadId),
      messages: fixture.service!.repository.getMessage("real-normal"),
      intervals: fixture.service!.repository.getInterval(intervalId),
      reports: fixture.service!.repository.getReportByInterval(intervalId),
    });
    expect(dbDump).not.toContain(record.env.DSH_PI_HUB_TOKEN ?? "__missing__");
    expect(dbDump).not.toContain(record.env.DSH_PI_WORKER_TOKEN ?? "__missing__");
    const reportsBeforeShutdown = fixture.service!.repository.listPendingReports().length;
    expect(reportsBeforeShutdown).toBe(0);

    client.close();
    fixture.client = undefined;
    const service = fixture.service!;
    fixture.service = undefined;
    await service.close();
    await waitFor(() => !processAlive(record.pid), 15000);
    expect(fixture.service).toBeUndefined();
    expect(fs.existsSync(fixture.envFile)).toBe(true);
    const recordAfter = readEnvRecord(fixture.envFile)!;
    expect(recordAfter.pid).toBe(record.pid);
  }, 20000);

  it("resolves pi from PATH and runs a .cmd wrapper through ConPTY", async () => {
    const fixture = await createRuntimeFixture("normal", { defaultResolver: true });
    const { client, threadId } = await connectAndDelegate(fixture, "real-path-resolver");
    const delivery = await waitForDelivery(fixture);
    expect(delivery).toMatchObject({
      status: "completed",
      text: "fixture normal answer",
      threadId,
    });
    const record = readEnvRecord(fixture.envFile)!;
    expect(record.env.DSH_PI_EMPLOYEE_HOME).toBe(path.resolve(fixture.home));
    client.close();
    fixture.client = undefined;
    const service = fixture.service!;
    fixture.service = undefined;
    await service.close();
    await waitFor(() => !processAlive(record.pid), 15000);
  }, 20000);

  it("handles deferred worker-busy then worker.idle re-offer with a real fixture child", async () => {
    const fixture = await createRuntimeFixture("defer");
    const { client, threadId, intervalId } = await connectAndDelegate(fixture, "real-defer");
    const delivery = await waitForDelivery(fixture);
    expect(delivery).toMatchObject({
      status: "completed",
      text: "fixture defer answer",
      threadId,
    });
    const report = fixture.service!.repository.getReportByInterval(intervalId)!;
    expect(report.status).toBe("completed");
    expect(fixture.service!.repository.listPendingReports()).toHaveLength(1);
    const record = readEnvRecord(fixture.envFile)!;
    client.close();
    fixture.client = undefined;
    const service = fixture.service!;
    fixture.service = undefined;
    await service.close();
    await waitFor(() => !processAlive(record.pid), 15000);
  }, 20000);

  it("fails a real non-registering child at 15000ms with PI_START_FAILED and reaps its process tree", async () => {
    const fixture = await createRuntimeFixture("no-register-tree");
    const { client, threadId, intervalId } = await connectAndDelegate(
      fixture,
      "real-register-timeout",
    );
    await waitFor(() => readEnvRecord(fixture.envFile)?.grandchildPid !== undefined);
    const record = readEnvRecord(fixture.envFile)!;
    expect(processAlive(record.pid)).toBe(true);
    expect(processAlive(record.grandchildPid!)).toBe(true);
    fixture.timers.advance(14999);
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(fixture.service!.repository.getInterval(intervalId)!.state).toBe("queued");
    expect(fixture.service!.repository.getReportByInterval(intervalId)).toBeUndefined();
    expect(processAlive(record.pid)).toBe(true);
    expect(processAlive(record.grandchildPid!)).toBe(true);

    fixture.timers.advance(1);
    await waitFor(() => !processAlive(record.pid), 15000);
    await waitFor(() => !processAlive(record.grandchildPid!), 15000);
    expect(fixture.service!.repository.getInterval(intervalId)!.state).toBe("failed");
    const report = fixture.service!.repository.getReportByInterval(intervalId)!;
    expect(report).toMatchObject({
      status: "failed",
      diagnostic_code: "PI_START_FAILED",
      body: "",
    });
    expect(fixture.service!.repository.getThread(threadId)!.status).toBe("retired");
    const envBytes = fs.readFileSync(fixture.envFile, "utf8");
    fixture.timers.advance(20000);
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(fs.readFileSync(fixture.envFile, "utf8")).toBe(envBytes);
    expect(fixture.service!.repository.listPendingReports()).toHaveLength(1);
    client.close();
    fixture.client = undefined;
    const service = fixture.service!;
    fixture.service = undefined;
    await service.close();
  }, 20000);

  it("settles a silent real fixture child at 10000ms offered fallback as PI_INPUT_FAILED and reaps it", async () => {
    const fixture = await createRuntimeFixture("silent");
    const { client, threadId, intervalId } = await connectAndDelegate(
      fixture,
      "message-real-offered-fallback",
    );
    await waitFor(() => fs.existsSync(fixture.envFile));
    const record = readEnvRecord(fixture.envFile)!;
    await waitFor(
      () =>
        fixture.service!.repository.getMessage("message-real-offered-fallback")?.dispatch_state ===
        "offered",
    );
    fixture.timers.advance(9999);
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(fixture.service!.repository.getInterval(intervalId)!.state).toBe("queued");
    expect(fixture.service!.repository.getReportByInterval(intervalId)).toBeUndefined();
    expect(processAlive(record.pid)).toBe(true);

    fixture.timers.advance(1);
    await waitFor(() => !processAlive(record.pid), 15000);
    expect(fixture.service!.repository.getInterval(intervalId)!.state).toBe("failed");
    const report = fixture.service!.repository.getReportByInterval(intervalId)!;
    expect(report).toMatchObject({
      status: "failed",
      diagnostic_code: "PI_INPUT_FAILED",
    });
    expect(fixture.service!.repository.getThread(threadId)!.status).toBe("retired");
    const envBytes = fs.readFileSync(fixture.envFile, "utf8");
    fixture.timers.advance(20000);
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(fs.readFileSync(fixture.envFile, "utf8")).toBe(envBytes);
    expect(fixture.service!.repository.listPendingReports()).toHaveLength(1);
    client.close();
    fixture.client = undefined;
    const service = fixture.service!;
    fixture.service = undefined;
    await service.close();
  }, 20000);
});
