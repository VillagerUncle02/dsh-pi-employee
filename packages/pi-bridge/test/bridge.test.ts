import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import {
  workerRegisterFrameSchema,
  type Clock,
  type ProtocolFrame,
  type Timers,
} from "@dsh-pi-employee/contracts";
import { describe, expect, it } from "vitest";

import {
  BRIDGE_ENV_KEYS,
  activatePiBridgeExtension,
  createBridge,
  createPiHostAdapter,
  readBridgeConfig,
  type BridgeConnection,
  type BridgePorts,
  type BridgeRuntime,
  type BridgeSessionShutdownEvent,
  type BridgeSessionStartEvent,
  type PiExtensionApiLike,
} from "../src/index.js";

class TestClock implements Clock {
  nowMs = 0;
  now(): number {
    return this.nowMs;
  }
}

class TestTimers implements Timers {
  readonly registered: Array<{ id: number; delay: number }> = [];
  private sequence = 0;
  setTimeout(_callback: () => void, milliseconds: number): unknown {
    const id = ++this.sequence;
    this.registered.push({ id, delay: milliseconds });
    return id;
  }
  clearTimeout(): void {
    // No scheduled work runs in these tests.
  }
}

class FakeConnection implements BridgeConnection {
  readonly frames: ProtocolFrame[] = [];
  closed = false;
  closeCount = 0;
  private readonly frameListeners = new Set<(frame: ProtocolFrame) => void>();
  private readonly closeListeners = new Set<(error?: unknown) => void>();
  send(frame: ProtocolFrame): void {
    this.frames.push(frame);
  }
  onFrame(listener: (frame: ProtocolFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }
  onClose(listener: (error?: unknown) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }
  close(): void {
    this.closeCount += 1;
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) listener(undefined);
  }
  emit(frame: ProtocolFrame): void {
    for (const listener of [...this.frameListeners]) listener(frame);
  }
}

interface FakePorts extends BridgePorts {
  readonly startHandlers: Array<(event: BridgeSessionStartEvent) => void | Promise<void>>;
  readonly shutdownHandlers: Array<(event: BridgeSessionShutdownEvent) => void | Promise<void>>;
  readonly connectCalls: Array<{ config: unknown; runtime: BridgeRuntime }>;
  readonly connections: FakeConnection[];
}

function createFakePorts(rawEnv: Record<string, string | undefined>): FakePorts {
  const startHandlers: Array<(event: BridgeSessionStartEvent) => void | Promise<void>> = [];
  const shutdownHandlers: Array<(event: BridgeSessionShutdownEvent) => void | Promise<void>> = [];
  const connectCalls: Array<{ config: unknown; runtime: BridgeRuntime }> = [];
  const connections: FakeConnection[] = [];
  return {
    env: rawEnv,
    startHandlers,
    shutdownHandlers,
    connectCalls,
    connections,
    onSessionStart(handler) {
      startHandlers.push(handler);
      return () => {
        const index = startHandlers.indexOf(handler);
        if (index >= 0) startHandlers.splice(index, 1);
      };
    },
    onSessionShutdown(handler) {
      shutdownHandlers.push(handler);
      return () => {
        const index = shutdownHandlers.indexOf(handler);
        if (index >= 0) shutdownHandlers.splice(index, 1);
      };
    },
    connect(config, runtime) {
      connectCalls.push({ config, runtime });
      const connection = new FakeConnection();
      connections.push(connection);
      return Promise.resolve(connection);
    },
  };
}

function validEnv(): Record<string, string> {
  const tempHome = path.join(os.tmpdir(), "dsh-pi-bridge-home");
  const pipe =
    process.platform === "win32"
      ? "\\\\.\\pipe\\dsh-pi-bridge-test"
      : "/tmp/dsh-pi-bridge-test.sock";
  return {
    DSH_PI_EMPLOYEE_HOME: tempHome,
    DSH_PI_HUB_PIPE: pipe,
    DSH_PI_HUB_TOKEN: "hub-token-secret-value",
    DSH_PI_HUB_PROTOCOL_VERSION: "1",
    DSH_PI_THREAD_ID: randomUUID(),
    DSH_PI_WORKER_INSTANCE_ID: randomUUID(),
    DSH_PI_WORKER_TOKEN: "worker-token-secret-value",
  };
}

describe("bridge environment validation", () => {
  it("accepts and returns all seven values verbatim", () => {
    const env = validEnv();
    const config = readBridgeConfig(env);
    expect(config).toEqual({
      home: env.DSH_PI_EMPLOYEE_HOME,
      hubPipe: env.DSH_PI_HUB_PIPE,
      hubToken: env.DSH_PI_HUB_TOKEN,
      protocolVersion: "1",
      threadId: env.DSH_PI_THREAD_ID,
      workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID,
      workerToken: env.DSH_PI_WORKER_TOKEN,
    });
  });

  it("is inert when any single env item is missing or invalid", () => {
    const baseline = validEnv();
    expect(BRIDGE_ENV_KEYS).toHaveLength(7);
    for (const key of BRIDGE_ENV_KEYS) {
      const env = { ...baseline };
      delete env[key];
      expect(readBridgeConfig(env)).toBeUndefined();
    }
    expect(readBridgeConfig({ ...baseline, DSH_PI_HUB_PROTOCOL_VERSION: "2" })).toBeUndefined();
    expect(readBridgeConfig({ ...baseline, DSH_PI_HUB_PROTOCOL_VERSION: "1 " })).toBeUndefined();
    expect(readBridgeConfig({ ...baseline, DSH_PI_HUB_TOKEN: "" })).toBeUndefined();
    expect(readBridgeConfig({ ...baseline, DSH_PI_WORKER_TOKEN: "   " })).toBeUndefined();
    expect(readBridgeConfig({ ...baseline, DSH_PI_THREAD_ID: "" })).toBeUndefined();
    expect(readBridgeConfig({ ...baseline, DSH_PI_WORKER_INSTANCE_ID: "" })).toBeUndefined();
    expect(
      readBridgeConfig({ ...baseline, DSH_PI_EMPLOYEE_HOME: "relative/home" }),
    ).toBeUndefined();
    expect(readBridgeConfig({ ...baseline, DSH_PI_HUB_PIPE: "relative/pipe" })).toBeUndefined();
  });
});

describe("createBridge", () => {
  it("does not touch ports when the environment is absent or invalid", () => {
    const cases: Array<Record<string, string | undefined>> = [
      {},
      { ...validEnv(), DSH_PI_HUB_PROTOCOL_VERSION: "2" },
      { ...validEnv(), DSH_PI_WORKER_TOKEN: "" },
      { ...validEnv(), DSH_PI_HUB_PIPE: "relative/pipe" },
    ];
    for (const rawEnv of cases) {
      const ports = createFakePorts(rawEnv);
      const clock = new TestClock();
      const timers = new TestTimers();
      const bridge = createBridge({ ports, clock, timers });
      expect(bridge.enabled).toBe(false);
      expect(bridge.config).toBeUndefined();
      expect(ports.startHandlers).toHaveLength(0);
      expect(ports.shutdownHandlers).toHaveLength(0);
      expect(ports.connectCalls).toHaveLength(0);
      expect(ports.connections).toHaveLength(0);
      expect(timers.registered).toHaveLength(0);
      bridge.dispose();
      expect(ports.connectCalls).toHaveLength(0);
    }
  });

  it("connects on session_start with the original seven values, shared clock/timers, and registers the PI session", async () => {
    const env = validEnv();
    const ports = createFakePorts(env);
    const clock = new TestClock();
    const timers = new TestTimers();
    const bridge = createBridge({ ports, clock, timers });
    expect(bridge.enabled).toBe(true);
    expect(ports.startHandlers).toHaveLength(1);
    expect(ports.shutdownHandlers).toHaveLength(1);
    expect(ports.connectCalls).toHaveLength(0);

    const cwd = path.join(os.tmpdir(), "dsh-pi-bridge-workdir");
    await ports.startHandlers[0]!({ sessionId: "pi-session-abc", cwd, reason: "startup" });

    expect(ports.connectCalls).toHaveLength(1);
    expect(ports.connectCalls[0]!.config).toEqual({
      home: env.DSH_PI_EMPLOYEE_HOME,
      hubPipe: env.DSH_PI_HUB_PIPE,
      hubToken: env.DSH_PI_HUB_TOKEN,
      protocolVersion: "1",
      threadId: env.DSH_PI_THREAD_ID,
      workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID,
      workerToken: env.DSH_PI_WORKER_TOKEN,
    });
    expect(ports.connectCalls[0]!.runtime.clock).toBe(clock);
    expect(ports.connectCalls[0]!.runtime.timers).toBe(timers);

    const connection = ports.connections[0]!;
    expect(connection.frames).toHaveLength(1);
    const frame = workerRegisterFrameSchema.parse(connection.frames[0]);
    expect(frame).toEqual({
      type: "worker.register",
      threadId: env.DSH_PI_THREAD_ID,
      workerInstanceId: env.DSH_PI_WORKER_INSTANCE_ID,
      workerToken: env.DSH_PI_WORKER_TOKEN,
      piSessionId: "pi-session-abc",
      cwd,
    });

    await ports.shutdownHandlers[0]!({ reason: "quit" });
    expect(connection.closeCount).toBeGreaterThanOrEqual(1);
    expect(connection.closed).toBe(true);

    bridge.dispose();
    bridge.dispose();
    expect(ports.startHandlers).toHaveLength(0);
    expect(ports.shutdownHandlers).toHaveLength(0);
  });

  it("closes a connection that arrives after session shutdown or dispose", async () => {
    const env = validEnv();
    let resolveConnect: ((connection: BridgeConnection) => void) | undefined;
    const handlers: Array<(event: BridgeSessionStartEvent) => void | Promise<void>> = [];
    const connection = new FakeConnection();
    const ports: BridgePorts = {
      env,
      onSessionStart(handler) {
        handlers.push(handler);
        return () => {
          const index = handlers.indexOf(handler);
          if (index >= 0) handlers.splice(index, 1);
        };
      },
      onSessionShutdown() {
        return () => undefined;
      },
      connect() {
        return new Promise<BridgeConnection>((resolve) => {
          resolveConnect = resolve;
        });
      },
    };
    const bridge = createBridge({ ports, clock: new TestClock(), timers: new TestTimers() });
    const pending = handlers[0]!({
      sessionId: "pi-session-late",
      cwd: path.join(os.tmpdir(), "late"),
    });
    bridge.dispose();
    resolveConnect?.(connection);
    await pending;
    expect(connection.closed).toBe(true);
    expect(connection.frames).toHaveLength(0);
  });
});

describe("PI host adapter", () => {
  it("uses SessionManager for session_start and maps the shutdown reason", async () => {
    const calls: Array<{
      event: string;
      handler: (event: unknown, ctx: unknown) => void | Promise<void>;
    }> = [];
    const pi: PiExtensionApiLike = {
      on(event, handler) {
        calls.push({ event, handler });
        return () => undefined;
      },
    };
    const ports = createPiHostAdapter(pi, validEnv());
    const starts: BridgeSessionStartEvent[] = [];
    const shutdowns: BridgeSessionShutdownEvent[] = [];
    ports.onSessionStart((event) => {
      starts.push(event);
    });
    ports.onSessionShutdown((event) => {
      shutdowns.push(event);
    });
    expect(calls.map((call) => call.event)).toEqual(["session_start", "session_shutdown"]);
    await calls[0]!.handler(
      { type: "session_start", reason: "startup" },
      {
        cwd: "C:\\fallback",
        sessionManager: {
          getSessionId: () => "pi-session-host",
          getCwd: () => "C:\\project",
        },
      },
    );
    expect(starts).toEqual([
      { sessionId: "pi-session-host", cwd: "C:\\project", reason: "startup" },
    ]);
    await calls[1]!.handler({ type: "session_shutdown", reason: "reload" }, {});
    expect(shutdowns).toEqual([{ reason: "reload" }]);
  });

  it("leaves the extension completely inert without valid seven env vars", () => {
    const events: string[] = [];
    const pi: PiExtensionApiLike = {
      on(event) {
        events.push(event);
        return () => undefined;
      },
    };
    expect(activatePiBridgeExtension(pi, {})).toBeUndefined();
    expect(
      activatePiBridgeExtension(pi, { ...validEnv(), DSH_PI_HUB_PROTOCOL_VERSION: "2" }),
    ).toBeUndefined();
    expect(events).toEqual([]);
    const bridge = activatePiBridgeExtension(pi, validEnv());
    expect(bridge?.enabled).toBe(true);
    expect(events).toEqual(["session_start", "session_shutdown"]);
    bridge?.dispose();
  });
});
