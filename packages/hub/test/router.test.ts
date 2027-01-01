import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  encodeFrame,
  fail,
  parseFrameText,
  reportAckFrameSchema,
  sessionAvailableFrameSchema,
  systemClock,
  type ClientKind,
  type ProtocolFrame,
} from "@dsh-pi-employee/contracts";
import { afterEach, describe, expect, it } from "vitest";

import {
  HUB_HOME_ENV,
  HubRepository,
  HubRouter,
  Win32PipeServer,
  createHubRuntimeInfo,
  ensureHubDirectories,
  openHubDatabase,
  removeRuntimeFile,
  resolveHubPaths,
  writeRuntimeFileAtomically,
  type HubStopHooks,
  type RouterConnection,
} from "../src/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // best effort
    }
  }
});

function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error("timed out waiting for condition"));
      }
    }, 10);
  });
}

function decodeFrameLine(line: string): ProtocolFrame {
  const parsed = parseFrameText(line);
  if (!parsed.ok) throw new Error(`invalid frame: ${parsed.code}`);
  return parsed.value;
}

class TestClient {
  private readonly socket: net.Socket;
  private buffer = "";
  private readonly lines: string[] = [];
  private readonly waiters: Array<{
    resolve: (line: string) => void;
    reject: (error: Error) => void;
  }> = [];
  private closed = false;

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("close", () => {
      this.closed = true;
      for (const waiter of this.waiters.splice(0)) waiter.reject(new Error("socket closed"));
    });
    socket.on("error", () => undefined);
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index === -1) break;
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(line);
      else this.lines.push(line);
    }
  }

  static async connect(pipeName: string): Promise<TestClient> {
    const socket = net.connect(pipeName);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("connect timed out"));
      }, 5000);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    const client = new TestClient(socket);
    cleanups.push(() => {
      socket.destroy();
    });
    return client;
  }

  writeRaw(text: string): void {
    this.socket.write(text);
  }

  writeFrame(frame: ProtocolFrame): void {
    this.socket.write(`${encodeFrame(frame)}\n`);
  }

  readLine(): Promise<string> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(new Error("socket closed"));
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out reading line")), 5000);
      this.waiters.push({
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  async readFrame(): Promise<ProtocolFrame> {
    return decodeFrameLine(await this.readLine());
  }

  async hello(
    role: ClientKind,
    options: { token?: string; clientInstanceId?: string } = {},
  ): Promise<ProtocolFrame> {
    this.writeRaw(
      `${JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        token: options.token ?? "router-token",
        clientKind: role,
        clientInstanceId: options.clientInstanceId ?? `${role}-client`,
      })}\n`,
    );
    const result = await this.readFrame();
    expect(result).toMatchObject({
      type: "hello.result",
      ok: true,
      protocolVersion: 1,
      hubInstanceId: "hub-router-test",
    });
    return result;
  }

  close(): void {
    this.socket.destroy();
  }
}

interface TestEnvironment {
  db: ReturnType<typeof openHubDatabase>;
  repo: HubRepository;
  router: HubRouter;
  pipeName: string;
  workdir: string;
  runtimePath: string;
  hooks: {
    calls: { active: number; shutdown: number; closeAttach: number };
  };
  connectClient(): Promise<TestClient>;
}

function uniquePipeName(label: string): string {
  return `\\\\.\\pipe\\dsh-pi-router-${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function createEnvironment(
  options: {
    hasActiveWork?: () => boolean | Promise<boolean>;
    shutdownWorkers?: () => void | Promise<void>;
    closeAttachClients?: () => void | Promise<void>;
  } = {},
): Promise<TestEnvironment> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-router-"));
  const workdir = path.join(dir, "workdir");
  fs.mkdirSync(workdir, { recursive: true });
  const db = openHubDatabase(path.join(dir, "state", "hub.sqlite3"));
  const repo = new HubRepository(db, { clock: systemClock });
  const paths = resolveHubPaths({ [HUB_HOME_ENV]: dir });
  ensureHubDirectories(paths);
  const runtimeInfo = createHubRuntimeInfo(uniquePipeName("runtime"));
  writeRuntimeFileAtomically(paths.runtimeFile, runtimeInfo);
  const hooksCalls = { active: 0, shutdown: 0, closeAttach: 0 };
  const stopHooks: HubStopHooks = {
    hasActiveWork: () => {
      hooksCalls.active += 1;
      return options.hasActiveWork ? options.hasActiveWork() : repo.hasActiveIntervals();
    },
    shutdownWorkers: () => {
      hooksCalls.shutdown += 1;
      return options.shutdownWorkers ? options.shutdownWorkers() : undefined;
    },
    closeAttachClients: () => {
      hooksCalls.closeAttach += 1;
      return options.closeAttachClients ? options.closeAttachClients() : undefined;
    },
  };
  const router = new HubRouter({
    token: "router-token",
    hubInstanceId: "hub-router-test",
    repository: repo,
    stopHooks,
  });
  const pipeName = uniquePipeName("server");
  const server = new Win32PipeServer({ pipeName, acceptPoolSize: 2 });
  await server.start((connection) => {
    router.handleConnection(connection);
  });
  cleanups.push(async () => {
    await server.close();
    db.close();
    removeRuntimeFile(paths.runtimeFile);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    db,
    repo,
    router,
    pipeName,
    workdir,
    runtimePath: paths.runtimeFile,
    hooks: { calls: hooksCalls },
    connectClient: () => TestClient.connect(pipeName),
  };
}

function delegateFrame(
  workdir: string,
  overrides: Partial<{
    requestId: string;
    messageId: string;
    correlationId: string;
    dshSessionId: string;
    content: string;
    description: string;
  }> = {},
): ProtocolFrame {
  return {
    type: "delegate.request",
    requestId: overrides.requestId ?? "req-1",
    messageId: overrides.messageId ?? "msg-1",
    correlationId: overrides.correlationId ?? "corr-1",
    dshSessionId: overrides.dshSessionId ?? "dsh-session-1",
    workdir,
    content: overrides.content ?? "do the task",
    ...(overrides.description !== undefined ? { description: overrides.description } : {}),
  };
}

function acceptDirect(
  repo: HubRepository,
  workdir: string,
  suffix: string,
): { threadId: string; messageId: string; intervalId: string } {
  const result = repo.acceptDelegation({
    messageId: `msg-${suffix}`,
    correlationId: `corr-${suffix}`,
    dshSessionId: `dsh-${suffix}`,
    workdir,
    content: `task ${suffix}`,
  });
  if (!result.ok) throw new Error(`accept failed: ${result.code}`);
  return result.value;
}

function prepareState(
  repo: HubRepository,
  workdir: string,
  state: "queued" | "running" | "waiting_human",
): { threadId: string; messageId: string; intervalId: string } {
  const accepted = acceptDirect(repo, workdir, state);
  if (state === "queued") return accepted;
  expect(repo.markTaskOffered(accepted.intervalId, accepted.messageId, "worker-1").outcome).toBe(
    "applied",
  );
  expect(repo.recordTaskAccepted(accepted.intervalId, accepted.messageId, "worker-1").outcome).toBe(
    "applied",
  );
  if (state === "running") return accepted;
  expect(
    repo.recordHumanAttention({
      workerInstanceId: "worker-1",
      threadId: accepted.threadId,
      intervalId: accepted.intervalId,
      state: "waiting",
      kind: "confirm",
    }).outcome,
  ).toBe("applied");
  return accepted;
}

function snapshotSqlite(db: TestEnvironment["db"]): string {
  const tables = ["threads", "messages", "interval_runs", "reports"] as const;
  const snapshot: Record<string, unknown> = {};
  for (const table of tables) {
    snapshot[table] = db.prepare(`SELECT * FROM ${table}`).all();
  }
  return JSON.stringify(snapshot);
}

describe("HubRouter", () => {
  it("serves health, rejects role-forbidden requests, unknown frames, and maps unknown errors to INTERNAL without stack", async () => {
    const env = await createEnvironment();
    const cli = await env.connectClient();
    await cli.hello("cli");
    cli.writeFrame({ type: "health.request", requestId: "health-1" });
    const health = await cli.readFrame();
    expect(health).toEqual({
      type: "health.result",
      requestId: "health-1",
      ok: true,
      protocolVersion: 1,
      hubInstanceId: "hub-router-test",
      busy: false,
    });

    cli.writeFrame(delegateFrame(env.workdir, { requestId: "req-forbidden" }));
    const forbidden = await cli.readFrame();
    expect(forbidden).toMatchObject({
      type: "error",
      requestId: "req-forbidden",
      code: "ROLE_FORBIDDEN",
      category: "permission_denied",
      retryable: false,
      summary: "The client role is not permitted for this operation.",
    });
    expect(env.repo.findDelegation("msg-1")).toBeUndefined();

    const bridge = await env.connectClient();
    await bridge.hello("pi-bridge");
    bridge.writeFrame({ type: "worker.idle", workerInstanceId: "worker-1" });
    const unknownRoute = await bridge.readFrame();
    expect(unknownRoute).toMatchObject({
      type: "error",
      code: "PROTOCOL_ERROR",
      category: "protocol_error",
      summary: "Protocol message is invalid.",
    });
    bridge.writeFrame({ type: "health.request", requestId: "health-2" });
    expect(await bridge.readFrame()).toMatchObject({
      type: "health.result",
      requestId: "health-2",
      ok: true,
    });

    let capturedConnection: RouterConnection | undefined;
    const closeEvents: RouterConnection[] = [];
    env.router.onConnectionClose((connection) => {
      closeEvents.push(connection);
      capturedConnection = connection;
    });
    env.router.registerHandler(
      "session.available",
      "dsh-plugin",
      sessionAvailableFrameSchema,
      () => {
        throw new Error("SECRET_STACK_DETAIL should never cross the wire");
      },
    );
    env.router.registerHandler("report.ack", "dsh-plugin", reportAckFrameSchema, () => {
      return fail("TARGET_NOT_LIVE");
    });
    const dsh = await env.connectClient();
    await dsh.hello("dsh-plugin");
    dsh.writeFrame({ type: "session.available", dshSessionIds: [] });
    const internal = await dsh.readFrame();
    const serialized = JSON.stringify(internal);
    expect(internal).toMatchObject({
      type: "error",
      code: "INTERNAL",
      category: "internal",
      retryable: false,
      summary: "Internal error.",
    });
    expect(serialized).not.toContain("SECRET_STACK_DETAIL");
    expect(serialized).not.toContain("stack");
    expect(internal).not.toHaveProperty("details");

    dsh.writeFrame({
      type: "report.ack",
      attemptId: "00000000-0000-4000-8000-000000000001",
      reportId: "report-1",
      deliveryMessageId: "delivery-1",
    });
    const explicitFailure = await dsh.readFrame();
    expect(explicitFailure).toMatchObject({
      type: "error",
      code: "TARGET_NOT_LIVE",
      category: "unavailable",
      summary: "The target DSH session is not live.",
    });

    dsh.writeRaw("{not-json}\n");
    const protocolError = await dsh.readFrame();
    expect(protocolError).toMatchObject({ type: "error", code: "PROTOCOL_ERROR" });
    await waitFor(() => closeEvents.length === 1 && capturedConnection?.isClosed === true);
    expect(closeEvents[0]!.role).toBe("dsh-plugin");
  });

  it("accepts delegate requests idempotently, reports conflicts, and validates workdir/content without ghost rows", async () => {
    const env = await createEnvironment();
    const dsh = await env.connectClient();
    await dsh.hello("dsh-plugin");

    dsh.writeFrame(delegateFrame(env.workdir, { requestId: "req-1", messageId: "msg-1" }));
    const accepted = await dsh.readFrame();
    expect(accepted).toMatchObject({
      type: "delegate.result",
      requestId: "req-1",
      messageId: "msg-1",
      ok: true,
      status: "accepted",
    });
    if (accepted.type !== "delegate.result" || !accepted.ok) throw new Error("expected accepted");
    expect(accepted.threadId.length).toBeGreaterThan(0);
    const first = env.repo.findDelegation("msg-1");
    expect(first?.interval.state).toBe("queued");
    expect(first?.message.dispatch_state).toBe("queued");
    expect(first?.thread.thread_id).toBe(accepted.threadId);

    dsh.writeFrame(delegateFrame(env.workdir, { requestId: "req-retry", messageId: "msg-1" }));
    const retried = await dsh.readFrame();
    expect(retried).toMatchObject({
      type: "delegate.result",
      requestId: "req-retry",
      messageId: "msg-1",
      ok: true,
      threadId: accepted.threadId,
      status: "accepted",
    });
    const count = env.db.prepare("SELECT COUNT(*) AS count FROM threads").get() as {
      count: number;
    };
    expect(count.count).toBe(1);

    dsh.writeFrame(
      delegateFrame(env.workdir, {
        requestId: "req-conflict",
        messageId: "msg-1",
        content: "changed",
      }),
    );
    const conflict = await dsh.readFrame();
    expect(conflict).toMatchObject({
      type: "delegate.result",
      requestId: "req-conflict",
      messageId: "msg-1",
      ok: false,
      code: "DELEGATION_CONFLICT",
      category: "conflict",
      retryable: false,
      summary: "The delegation message id was reused with a different payload.",
    });
    expect(env.repo.findDelegation("msg-1")?.message.content).toBe("do the task");

    dsh.writeFrame(
      delegateFrame(path.join(env.workdir, "missing-dir"), {
        requestId: "req-workdir",
        messageId: "msg-workdir",
      }),
    );
    expect(await dsh.readFrame()).toMatchObject({
      type: "delegate.result",
      requestId: "req-workdir",
      messageId: "msg-workdir",
      ok: false,
      code: "INVALID_WORKDIR",
      category: "invalid_input",
    });
    expect(env.repo.findDelegation("msg-workdir")).toBeUndefined();

    dsh.writeFrame(
      delegateFrame(env.workdir, {
        requestId: "req-empty",
        messageId: "msg-empty",
        content: "   ",
      }),
    );
    expect(await dsh.readFrame()).toMatchObject({
      type: "delegate.result",
      requestId: "req-empty",
      messageId: "msg-empty",
      ok: false,
      code: "INVALID_INPUT",
      category: "invalid_input",
    });
    expect(env.repo.findDelegation("msg-empty")).toBeUndefined();
    const totalThreads = env.db.prepare("SELECT COUNT(*) AS count FROM threads").get() as {
      count: number;
    };
    expect(totalThreads.count).toBe(1);
  });

  it.each(["queued", "running", "waiting_human"] as const)(
    "returns HUB_BUSY for hub.stop while a %s interval exists, without changing DB, runtime, or hooks",
    async (state) => {
      const env = await createEnvironment();
      prepareState(env.repo, env.workdir, state);
      const runtimeBefore = fs.readFileSync(env.runtimePath);
      const dbBefore = snapshotSqlite(env.db);
      const cli = await env.connectClient();
      await cli.hello("cli");
      cli.writeFrame({ type: "hub.stop", requestId: "stop-busy" });
      const response = await cli.readFrame();
      expect(response).toMatchObject({
        type: "hub.stop.result",
        requestId: "stop-busy",
        ok: false,
        code: "HUB_BUSY",
        category: "conflict",
        retryable: false,
        summary: "The hub is busy with active DSH work.",
      });
      expect(env.hooks.calls.shutdown).toBe(0);
      expect(env.hooks.calls.closeAttach).toBe(0);
      expect(env.router.isStopping).toBe(false);
      expect(snapshotSqlite(env.db)).toBe(dbBefore);
      expect(fs.readFileSync(env.runtimePath).equals(runtimeBefore)).toBe(true);
      expect(env.repo.listActiveIntervals()).toHaveLength(1);

      const dsh = await env.connectClient();
      await dsh.hello("dsh-plugin");
      dsh.writeFrame(
        delegateFrame(env.workdir, { requestId: "req-after", messageId: "msg-after" }),
      );
      expect(await dsh.readFrame()).toMatchObject({
        type: "delegate.result",
        requestId: "req-after",
        messageId: "msg-after",
        ok: true,
        status: "accepted",
      });
    },
  );

  it("enters stopping, calls shutdown hooks once, replies success, and rejects new delegates without appending reports", async () => {
    const env = await createEnvironment({
      shutdownWorkers: async () => {
        await Promise.resolve();
      },
      closeAttachClients: async () => {
        await Promise.resolve();
      },
    });
    const accepted = acceptDirect(env.repo, env.workdir, "done");
    env.repo.markTaskOffered(accepted.intervalId, accepted.messageId, "worker-1");
    env.repo.recordTaskAccepted(accepted.intervalId, accepted.messageId, "worker-1");
    const outcome = env.repo.recordOutcome({
      intervalId: accepted.intervalId,
      messageId: accepted.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-done",
      status: "completed",
      capturedText: "finished",
      captureTruncated: false,
    });
    if (!outcome.ok) throw new Error("outcome failed");
    const reportsBefore = env.repo.listPendingReports();
    expect(reportsBefore).toHaveLength(1);
    expect(env.repo.hasActiveIntervals()).toBe(false);

    const cli = await env.connectClient();
    await cli.hello("cli");
    const dbBeforeStop = snapshotSqlite(env.db);
    cli.writeFrame({ type: "hub.stop", requestId: "stop-first" });
    expect(await cli.readFrame()).toEqual({
      type: "hub.stop.result",
      requestId: "stop-first",
      ok: true,
    });
    expect(env.router.isStopping).toBe(true);
    expect(env.hooks.calls.shutdown).toBe(1);
    expect(env.hooks.calls.closeAttach).toBe(1);
    expect(env.repo.listPendingReports()).toHaveLength(1);
    expect(env.repo.listPendingReports()[0]).toEqual(reportsBefore[0]);
    expect(snapshotSqlite(env.db)).toBe(dbBeforeStop);

    cli.writeFrame({ type: "hub.stop", requestId: "stop-second" });
    expect(await cli.readFrame()).toEqual({
      type: "hub.stop.result",
      requestId: "stop-second",
      ok: true,
    });
    expect(env.hooks.calls.shutdown).toBe(1);
    expect(env.hooks.calls.closeAttach).toBe(1);

    const dsh = await env.connectClient();
    await dsh.hello("dsh-plugin");
    dsh.writeFrame(
      delegateFrame(env.workdir, { requestId: "req-stopped", messageId: "msg-stopped" }),
    );
    const rejected = await dsh.readFrame();
    expect(rejected).toMatchObject({
      type: "delegate.result",
      requestId: "req-stopped",
      messageId: "msg-stopped",
      ok: false,
      code: "HUB_BUSY",
      category: "conflict",
      summary: "The hub is busy with active DSH work.",
    });
    expect(env.repo.findDelegation("msg-stopped")).toBeUndefined();
    expect(env.repo.listPendingReports()).toHaveLength(1);
    expect(snapshotSqlite(env.db)).toBe(dbBeforeStop);
  });

  it("invokes connection close listeners once for authenticated connections", async () => {
    const env = await createEnvironment();
    const closed: RouterConnection[] = [];
    env.router.onConnectionClose((connection) => {
      closed.push(connection);
    });
    const cli = await env.connectClient();
    await cli.hello("cli", { clientInstanceId: "close-me" });
    cli.close();
    await waitFor(() => closed.length === 1);
    expect(closed[0]!.role).toBe("cli");
    expect(closed[0]!.clientInstanceId).toBe("close-me");
    expect(closed[0]!.isClosed).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closed).toHaveLength(1);
  });
});
