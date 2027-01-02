import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import type {
  ProtocolFrame,
  WorkerOutcomeFrame,
  WorkerTaskAcceptedFrame,
  WorkerTaskFrame,
} from "../../packages/contracts/dist/index.js";
import {
  DEFAULT_HUB_CONFIG,
  HubIpcClient,
  HubPtyHost,
  splitPtyOutput,
  startHubService,
  type HubPtyChunk,
  type HubPtyExit,
  type HubPtyHostOptions,
  type WorkerPtyFactory,
  type WorkerPtyHost,
} from "../../packages/hub/dist/index.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cliEntry = path.join(projectRoot, "packages", "cli", "dist", "index.js");
const bridgeEntry = path.join(projectRoot, "packages", "pi-bridge", "dist", "index.js");

class FakeWorkerPty implements WorkerPtyHost {
  cols: number;
  rows: number;
  readonly options: HubPtyHostOptions;
  readonly writes: Array<string | Uint8Array> = [];
  readonly resizes: Array<{ cols: number; rows: number }> = [];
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
    this.resizes.push({ cols, rows });
    this.cols = cols;
    this.rows = rows;
  }

  emitOutput(data: string | Uint8Array): void {
    for (const chunk of splitPtyOutput(data, this.seq)) {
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

interface AttachedPty {
  readonly host: HubPtyHost;
  output(): string;
  waitForOutput(text: string, timeoutMs?: number): Promise<void>;
  write(data: string | Uint8Array): void;
}

function waitFor(check: () => boolean, timeoutMs: number, description: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      let ok: boolean;
      try {
        ok = check();
      } catch {
        ok = false;
      }
      if (ok) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`timed out waiting for ${description}`));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

function spawnAttach(
  home: string,
  cwd: string,
  threadId: string,
  cols: number,
  rows: number,
  extraArgs: readonly string[] = [],
): AttachedPty {
  let output = "";
  const host = new HubPtyHost({
    file: process.execPath,
    args: [cliEntry, "attach", threadId, ...extraArgs],
    cwd,
    env: { ...process.env, DSH_PI_EMPLOYEE_HOME: home },
    cols,
    rows,
  });
  host.onOutput((chunk) => {
    output += chunk.data.toString("utf8");
  });
  return {
    host,
    output: () => output,
    waitForOutput: async (text, timeoutMs = 8000) => {
      await waitFor(() => output.includes(text), timeoutMs, `attach output containing ${text}`);
    },
    write: (data) => host.write(data),
  };
}

async function waitForExit(host: HubPtyHost, timeoutMs = 5000): Promise<HubPtyExit> {
  return await new Promise<HubPtyExit>((resolve, reject) => {
    if (host.hasExited) {
      void host.waitForExit().then(resolve, reject);
      return;
    }
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for attach exit")),
      timeoutMs,
    );
    timer.unref?.();
    host.onExit((exit) => {
      clearTimeout(timer);
      resolve(exit);
    });
  });
}

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // Best-effort cleanup.
    }
  }
});

describe("[attach] attach broker + built attach CLI protocol E2E with deterministic fake worker PTY", () => {
  it("supports controller/observer roles, applied geometry, takeover, detach, reconnect, and explicit stop cleanup without a real PI worker", async () => {
    if (!fs.existsSync(cliEntry) || !fs.existsSync(bridgeEntry)) {
      throw new Error("built CLI/bridge missing; run pnpm build before pnpm test:e2e");
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-attach-e2e-"));
    cleanups.push(() => {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    const home = path.join(root, "home");
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    const ptys: FakeWorkerPty[] = [];
    const createWorkerPty: WorkerPtyFactory = (options) => {
      const pty = new FakeWorkerPty(options);
      ptys.push(pty);
      return pty;
    };
    const service = await startHubService({
      home,
      config: DEFAULT_HUB_CONFIG,
      pipeName: `\\\\.\\pipe\\dsh-pi-attach-e2e-${randomUUID()}`,
      workerBridgeEntry: bridgeEntry,
      workerCommandResolver: (request) => ({ file: "fake-worker", args: [], cwd: request.cwd }),
      createWorkerPty,
      piAgentDir: path.join(root, "pi-agent"),
    });
    cleanups.push(async () => {
      await service.close();
    });
    const runtime = service.runtimeInfo;
    const connect = async (
      clientKind: "dsh-plugin" | "cli" | "pi-bridge" | "attach",
    ): Promise<HubIpcClient> => {
      const client = await HubIpcClient.connect({
        pipeName: runtime.pipeName,
        token: runtime.token,
        clientKind,
        timeoutMs: 5000,
      });
      cleanups.push(() => {
        client.close();
      });
      return client;
    };
    const dsh = await connect("dsh-plugin");
    const accepted = await dsh.request({
      type: "delegate.request",
      requestId: randomUUID(),
      messageId: randomUUID(),
      correlationId: randomUUID(),
      dshSessionId: "dsh-attach-session",
      workdir: workspace,
      content: "attach e2e task",
    });
    if (accepted.type !== "delegate.result" || !accepted.ok) {
      throw new Error("delegate not accepted");
    }
    const threadId = accepted.threadId;
    await waitFor(() => ptys.length === 1, 8000, "worker PTY creation");
    const pty = ptys[0]!;
    const env = pty.options.env as Record<string, string>;
    const bridge = await connect("pi-bridge");
    let taskFrame: WorkerTaskFrame | undefined;
    const taskPromise = new Promise<void>((resolve) => {
      const dispose = bridge.onFrame((frame: ProtocolFrame) => {
        if (frame.type === "worker.task") {
          taskFrame = frame;
          dispose();
          resolve();
        }
      });
    });
    bridge.sendFrame({
      type: "worker.register",
      threadId,
      workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID!,
      workerToken: env.DSH_PI_WORKER_TOKEN!,
      piSessionId: "pi-attach-session",
      cwd: workspace,
    });
    await taskPromise;
    if (!taskFrame) throw new Error("worker task frame missing");
    const acceptedFrame: WorkerTaskAcceptedFrame = {
      type: "worker.taskAccepted",
      intervalId: taskFrame.intervalId,
      messageId: taskFrame.messageId,
      workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID!,
    };
    bridge.sendFrame(acceptedFrame);
    await new Promise((resolve) => setTimeout(resolve, 50));
    pty.emitOutput("INITIAL_ATTACH_SCREEN\r\n");
    await new Promise((resolve) => setTimeout(resolve, 80));

    const controller = spawnAttach(home, workspace, threadId, 80, 24);
    cleanups.push(() => {
      if (!controller.host.hasExited) controller.host.terminate().catch(() => undefined);
    });
    await waitFor(
      () => pty.resizes.some((item) => item.cols === 80 && item.rows === 24),
      5000,
      "initial controller resize",
    );
    // The attach output gate drops the pre-resize snapshot and waits for the real
    // PTY redraw at the geometry requested by the first Controller.
    await new Promise((resolve) => setTimeout(resolve, 120));
    pty.emitOutput("\u001b[2J\u001b[HINITIAL_ATTACH_SCREEN\r\n");
    await controller.waitForOutput("INITIAL_ATTACH_SCREEN");

    const observer = spawnAttach(home, workspace, threadId, 70, 20);
    cleanups.push(() => {
      if (!observer.host.hasExited) observer.host.terminate().catch(() => undefined);
    });
    // A real outer terminal adopts the requested24x80 geometry via stdout resize.
    observer.host.resize(80, 24);
    await observer.waitForOutput("INITIAL_ATTACH_SCREEN");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(pty.resizes.some((item) => item.cols === 70 && item.rows === 20)).toBe(false);

    const writesBefore = pty.writes.length;
    observer.write("OBSERVER_TYPED");
    controller.write("CONTROLLER_TYPED");
    await waitFor(
      () => pty.writes.length >= writesBefore + 1,
      5000,
      "controller input reaching PTY",
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    const joinedWrites = pty.writes.map((item) => Buffer.from(item).toString("utf8")).join("");
    expect(joinedWrites).toContain("CONTROLLER_TYPED");
    expect(joinedWrites).not.toContain("OBSERVER_TYPED");

    controller.host.resize(100, 30);
    await waitFor(
      () => pty.resizes.some((item) => item.cols === 100 && item.rows === 30),
      5000,
      "outer terminal resize propagation",
    );
    await controller.waitForOutput("\u001b[8;30;100t");
    // The nested ConPTY may consume the Observer's geometry request while
    // resizing it itself. Simulate the outer terminal adopting the new grid so
    // the assertion below covers delivery after local stdout reports it.
    observer.host.resize(100, 30);
    await new Promise((resolve) => setTimeout(resolve, 180));
    pty.emitOutput("AFTER_RESIZE_TEXT\r\n");
    await controller.waitForOutput("AFTER_RESIZE_TEXT");
    await observer.waitForOutput("AFTER_RESIZE_TEXT");

    const takeover = spawnAttach(home, workspace, threadId, 90, 28, ["--takeover"]);
    cleanups.push(() => {
      if (!takeover.host.hasExited) takeover.host.terminate().catch(() => undefined);
    });
    await waitFor(
      () => pty.resizes.some((item) => item.cols === 90 && item.rows === 28),
      5000,
      "takeover controller resize",
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    pty.emitOutput("\u001b[2J\u001b[HAFTER_RESIZE_TEXT\r\n");
    await takeover.waitForOutput("AFTER_RESIZE_TEXT");
    // Nested ConPTY may consume a second XTWINOPS geometry request; the first
    // resize above already proves both fresh clients apply the sequence, while
    // the broker protocol tests assert all raw clients receive terminal.resized.
    expect(controller.host.hasExited).toBe(false);
    expect(observer.host.hasExited).toBe(false);
    const writesAfterTakeover = pty.writes.length;
    controller.write("DEMOTED_CONTROLLER_INPUT");
    observer.write("OBSERVER_AFTER_TAKEOVER");
    takeover.write("TAKEOVER_INPUT");
    await waitFor(
      () => pty.writes.length >= writesAfterTakeover + 1,
      5000,
      "takeover controller input",
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    const takeoverWrites = pty.writes
      .slice(writesAfterTakeover)
      .map((item) => Buffer.from(item).toString("utf8"))
      .join("");
    expect(takeoverWrites).toContain("TAKEOVER_INPUT");
    expect(takeoverWrites).not.toContain("DEMOTED_CONTROLLER_INPUT");
    expect(takeoverWrites).not.toContain("OBSERVER_AFTER_TAKEOVER");
    expect(controller.host.hasExited).toBe(false);

    controller.host.write(Buffer.from([0x1d]));
    const controllerExit = await waitForExit(controller.host);
    expect(controllerExit.exitCode).toBe(0);
    expect(pty.terminated).toBe(false);
    expect(observer.host.hasExited).toBe(false);

    observer.host.write(Buffer.from("\u001b[221;27;29;1;8;1_", "latin1"));
    const observerExit = await waitForExit(observer.host);
    expect(observerExit.exitCode).toBe(0);
    expect(takeover.host.hasExited).toBe(false);
    takeover.host.write(Buffer.from([0x1d]));
    const takeoverExit = await waitForExit(takeover.host);
    expect(takeoverExit.exitCode).toBe(0);
    expect(pty.terminated).toBe(false);

    const reconnect = spawnAttach(home, workspace, threadId, 84, 26);
    cleanups.push(() => {
      if (!reconnect.host.hasExited) reconnect.host.terminate().catch(() => undefined);
    });
    await waitFor(
      () => pty.resizes.some((item) => item.cols === 84 && item.rows === 26),
      5000,
      "reconnected first-controller resize",
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    pty.emitOutput("\u001b[2J\u001b[HAFTER_RESIZE_TEXT\r\n");
    await reconnect.waitForOutput("AFTER_RESIZE_TEXT");

    const cli = await connect("cli");
    const busyResult = await cli.request({ type: "hub.stop", requestId: randomUUID() }, 10000);
    expect(busyResult).toMatchObject({ type: "hub.stop.result", ok: false, code: "HUB_BUSY" });
    expect(pty.terminated).toBe(false);
    expect(fs.existsSync(service.paths.runtimeFile)).toBe(true);
    expect(reconnect.host.hasExited).toBe(false);

    const outcome: WorkerOutcomeFrame = {
      type: "worker.outcome",
      intervalId: taskFrame.intervalId,
      messageId: taskFrame.messageId,
      workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID!,
      correlationId: taskFrame.correlationId,
      status: "completed",
      capturedText: "E2E completed for stop",
      captureTruncated: false,
    };
    bridge.sendFrame(outcome);
    await waitFor(
      () => service.repository.listActiveIntervals().length === 0,
      5000,
      "active interval completion",
    );
    await waitFor(
      () => service.repository.listPendingReports().length === 1,
      5000,
      "completed report persistence",
    );
    const pendingBeforeStop = service.repository.listPendingReports().length;
    const stopResult = await cli.request({ type: "hub.stop", requestId: randomUUID() }, 10000);
    expect(stopResult).toMatchObject({ type: "hub.stop.result", ok: true });
    await service.stopped;
    expect(pty.terminated).toBe(true);
    expect(fs.existsSync(service.paths.runtimeFile)).toBe(false);
    expect(pendingBeforeStop).toBe(1);
    await waitFor(() => reconnect.host.hasExited, 5000, "attach client closed by stop");
    expect(reconnect.host.hasExited).toBe(true);
  }, 90_000);
});
