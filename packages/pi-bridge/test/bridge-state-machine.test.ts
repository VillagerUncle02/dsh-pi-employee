import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import {
  REPORT_CAPTURE_MAX_BYTES,
  PI_TASK_CONFIRM_TIMEOUT_MS,
  utf8ByteLength,
  type Clock,
  type ProtocolFrame,
  type Timers,
} from "@dsh-pi-employee/contracts";
import { describe, expect, it } from "vitest";

import {
  createBridge,
  createPiHostAdapter,
  type BridgeAgentSettledEvent,
  type BridgeBeforeAgentStartEvent,
  type BridgeConnection,
  type BridgeInputEvent,
  type BridgeMessageEndEvent,
  type BridgePorts,
  type BridgeRuntime,
  type BridgeSessionShutdownEvent,
  type BridgeSessionStartEvent,
  type BridgeTurnEndEvent,
  type BridgeUiPromptEvent,
  type PiExtensionApiLike,
} from "../src/index.js";

class FakeClock implements Clock {
  nowMs = 1000;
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
  get pendingCount(): number {
    return this.tasks.size;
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
  emitFrame(frame: ProtocolFrame): void {
    for (const listener of [...this.frameListeners]) listener(frame);
  }
  emitClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) listener(undefined);
  }
  get frameListenerCount(): number {
    return this.frameListeners.size;
  }
  get closeListenerCount(): number {
    return this.closeListeners.size;
  }
}

type Handler<T> = (event: T) => void;
type AsyncHandler<T> = (event: T) => void | Promise<void>;

class FakePorts implements BridgePorts {
  readonly env: Record<string, string>;
  readonly registrations: Record<string, number> = {};
  readonly startHandlers: Array<AsyncHandler<BridgeSessionStartEvent>> = [];
  readonly shutdownHandlers: Array<AsyncHandler<BridgeSessionShutdownEvent>> = [];
  readonly inputHandlers: Array<Handler<BridgeInputEvent>> = [];
  readonly beforeAgentStartHandlers: Array<Handler<BridgeBeforeAgentStartEvent>> = [];
  readonly messageEndHandlers: Array<Handler<BridgeMessageEndEvent>> = [];
  readonly turnEndHandlers: Array<Handler<BridgeTurnEndEvent>> = [];
  readonly agentSettledHandlers: Array<Handler<BridgeAgentSettledEvent>> = [];
  readonly uiPromptStartHandlers: Array<Handler<BridgeUiPromptEvent>> = [];
  readonly uiPromptEndHandlers: Array<Handler<BridgeUiPromptEvent>> = [];
  readonly connectCalls: Array<{ config: unknown; runtime: BridgeRuntime }> = [];
  readonly connections: FakeConnection[] = [];
  readonly sentUserMessages: string[] = [];
  idleValue = true;
  sendUserMessageError: Error | undefined;

  constructor() {
    const tempHome = path.join(os.tmpdir(), "dsh-pi-bridge-state-home");
    const pipe =
      process.platform === "win32"
        ? "\\\\.\\pipe\\dsh-pi-bridge-state-test"
        : "/tmp/dsh-pi-bridge-state-test.sock";
    this.env = {
      DSH_PI_EMPLOYEE_HOME: tempHome,
      DSH_PI_HUB_PIPE: pipe,
      DSH_PI_HUB_TOKEN: "hub-token-state-test",
      DSH_PI_HUB_PROTOCOL_VERSION: "1",
      DSH_PI_THREAD_ID: randomUUID(),
      DSH_PI_WORKER_INSTANCE_ID: randomUUID(),
      DSH_PI_WORKER_TOKEN: "worker-token-state-test",
    };
  }

  private register<T>(name: string, list: Array<Handler<T>>, handler: Handler<T>): () => void {
    this.registrations[name] = (this.registrations[name] ?? 0) + 1;
    list.push(handler);
    return () => {
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    };
  }

  onSessionStart(handler: AsyncHandler<BridgeSessionStartEvent>): () => void {
    this.registrations.session_start = (this.registrations.session_start ?? 0) + 1;
    this.startHandlers.push(handler);
    return () => {
      const index = this.startHandlers.indexOf(handler);
      if (index >= 0) this.startHandlers.splice(index, 1);
    };
  }
  onSessionShutdown(handler: AsyncHandler<BridgeSessionShutdownEvent>): () => void {
    this.registrations.session_shutdown = (this.registrations.session_shutdown ?? 0) + 1;
    this.shutdownHandlers.push(handler);
    return () => {
      const index = this.shutdownHandlers.indexOf(handler);
      if (index >= 0) this.shutdownHandlers.splice(index, 1);
    };
  }
  onInput(handler: Handler<BridgeInputEvent>): () => void {
    return this.register("input", this.inputHandlers, handler);
  }
  onBeforeAgentStart(handler: Handler<BridgeBeforeAgentStartEvent>): () => void {
    return this.register("before_agent_start", this.beforeAgentStartHandlers, handler);
  }
  onMessageEnd(handler: Handler<BridgeMessageEndEvent>): () => void {
    return this.register("message_end", this.messageEndHandlers, handler);
  }
  onTurnEnd(handler: Handler<BridgeTurnEndEvent>): () => void {
    return this.register("turn_end", this.turnEndHandlers, handler);
  }
  onAgentSettled(handler: Handler<BridgeAgentSettledEvent>): () => void {
    return this.register("agent_settled", this.agentSettledHandlers, handler);
  }
  onUiPromptStart(handler: Handler<BridgeUiPromptEvent>): () => void {
    return this.register("ui_prompt_start", this.uiPromptStartHandlers, handler);
  }
  onUiPromptEnd(handler: Handler<BridgeUiPromptEvent>): () => void {
    return this.register("ui_prompt_end", this.uiPromptEndHandlers, handler);
  }
  connect(config: unknown, runtime: BridgeRuntime): Promise<BridgeConnection> {
    this.connectCalls.push({ config, runtime });
    const connection = new FakeConnection();
    this.connections.push(connection);
    return Promise.resolve(connection);
  }
  isIdle(): boolean {
    return this.idleValue;
  }
  sendUserMessage(content: string): void {
    if (this.sendUserMessageError) throw this.sendUserMessageError;
    this.sentUserMessages.push(content);
  }
}

interface BridgeHarness {
  readonly ports: FakePorts;
  readonly clock: FakeClock;
  readonly timers: FakeTimers;
  readonly bridge: ReturnType<typeof createBridge>;
  readonly connection: FakeConnection;
}

async function createHarness(): Promise<BridgeHarness> {
  const ports = new FakePorts();
  const clock = new FakeClock();
  const timers = new FakeTimers(clock);
  const bridge = createBridge({ ports, clock, timers });
  await ports.startHandlers[0]!({
    sessionId: "pi-session-state",
    cwd: path.join(os.tmpdir(), "dsh-pi-bridge-state-work"),
    reason: "startup",
  });
  const connection = ports.connections[0]!;
  return { ports, clock, timers, bridge, connection };
}

interface TaskSpec {
  readonly intervalId: string;
  readonly messageId: string;
  readonly correlationId: string;
  readonly content: string;
}

function makeTask(content = "task content"): TaskSpec {
  return {
    intervalId: randomUUID(),
    messageId: randomUUID(),
    correlationId: randomUUID(),
    content,
  };
}

function sendTask(connection: FakeConnection, task: TaskSpec): void {
  connection.emitFrame({
    type: "worker.task",
    intervalId: task.intervalId,
    messageId: task.messageId,
    correlationId: task.correlationId,
    content: task.content,
  });
}

function startInjection(harness: BridgeHarness, task = makeTask()): TaskSpec {
  sendTask(harness.connection, task);
  return task;
}

function confirmInjection(
  harness: BridgeHarness,
  task: TaskSpec,
  options: { readonly inputText?: string; readonly prompt?: string } = {},
): void {
  for (const handler of [...harness.ports.inputHandlers]) {
    handler({ source: "extension", text: options.inputText ?? task.content });
  }
  for (const handler of [...harness.ports.beforeAgentStartHandlers]) {
    handler({ messageType: "user", prompt: options.prompt ?? task.content });
  }
}

function emitAssistantMessage(
  harness: BridgeHarness,
  stopReason: string | undefined,
  text: string,
  errorMessage?: string,
): void {
  for (const handler of [...harness.ports.messageEndHandlers]) {
    handler({
      message: {
        role: "assistant",
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        text,
      },
    });
  }
}

function emitSettled(harness: BridgeHarness, aborted = false): void {
  for (const handler of [...harness.ports.agentSettledHandlers]) {
    handler({ aborted });
  }
}

function framesOfType<T extends ProtocolFrame["type"]>(
  connection: FakeConnection,
  type: T,
): Array<Extract<ProtocolFrame, { type: T }>> {
  return connection.frames.filter(
    (frame): frame is Extract<ProtocolFrame, { type: T }> => frame.type === type,
  );
}

function clearFrames(connection: FakeConnection): void {
  connection.frames.length = 0;
}

describe("bridge injection and acceptance", () => {
  it("registers host handlers once after session_start, injects once, and sends accepted synchronously in before_agent_start before outcome", async () => {
    const harness = await createHarness();
    expect(harness.ports.registrations).toMatchObject({
      input: 1,
      before_agent_start: 1,
      message_end: 1,
      turn_end: 1,
      agent_settled: 1,
      ui_prompt_start: 1,
      ui_prompt_end: 1,
    });
    expect(harness.connection.frames).toHaveLength(1);
    expect(harness.connection.frames[0]).toMatchObject({ type: "worker.register" });
    clearFrames(harness.connection);

    const first = startInjection(harness, makeTask("first task"));
    expect(harness.ports.sentUserMessages).toEqual(["first task"]);
    expect(harness.connection.frames).toEqual([]);
    // Duplicate dispatch on the same live connection is ignored.
    sendTask(harness.connection, first);
    expect(harness.ports.sentUserMessages).toEqual(["first task"]);

    // Own extension input is observed but does not accept yet.
    for (const handler of [...harness.ports.inputHandlers]) {
      handler({ source: "extension", text: "transformed first task" });
    }
    expect(harness.connection.frames).toEqual([]);

    for (const handler of [...harness.ports.beforeAgentStartHandlers]) {
      handler({ messageType: "user", prompt: "transformed first task" });
      // The accepted frame is already queued synchronously before the handler returns.
      expect(harness.connection.frames).toHaveLength(1);
      expect(harness.connection.frames[0]).toMatchObject({
        type: "worker.taskAccepted",
        intervalId: first.intervalId,
        messageId: first.messageId,
        workerInstanceId: harness.ports.env.DSH_PI_WORKER_INSTANCE_ID,
      });
    }
    harness.timers.advance(PI_TASK_CONFIRM_TIMEOUT_MS);
    expect(framesOfType(harness.connection, "worker.outcome")).toHaveLength(0);

    emitAssistantMessage(harness, "toolUse", "intermediate");
    for (const handler of [...harness.ports.turnEndHandlers]) {
      handler({
        turnIndex: 0,
        message: { role: "assistant", stopReason: "stop", text: "final first answer" },
      });
    }
    emitSettled(harness, false);
    const frames = harness.connection.frames;
    expect(frames.map((frame) => frame.type)).toEqual(["worker.taskAccepted", "worker.outcome"]);
    expect(frames[1]).toMatchObject({
      type: "worker.outcome",
      intervalId: first.intervalId,
      messageId: first.messageId,
      correlationId: first.correlationId,
      workerInstanceId: harness.ports.env.DSH_PI_WORKER_INSTANCE_ID,
      status: "completed",
      capturedText: "final first answer",
      captureTruncated: false,
    });
    expect("diagnostic" in frames[1]!).toBe(false);

    // Repeated settled and late task/message events produce no extra frames.
    emitSettled(harness, false);
    emitAssistantMessage(harness, "stop", "late");
    sendTask(harness.connection, first);
    expect(harness.ports.sentUserMessages).toEqual(["first task"]);
    expect(harness.connection.frames).toHaveLength(2);

    // A second independent idle injection on the same bridge instance.
    const second = startInjection(harness, makeTask("second task"));
    expect(harness.ports.sentUserMessages).toEqual(["first task", "second task"]);
    confirmInjection(harness, second);
    emitAssistantMessage(harness, "stop", "final second answer");
    emitSettled(harness, false);
    expect(harness.ports.registrations).toMatchObject({
      input: 1,
      before_agent_start: 1,
      message_end: 1,
      turn_end: 1,
      agent_settled: 1,
      ui_prompt_start: 1,
      ui_prompt_end: 1,
    });
    const accepted = framesOfType(harness.connection, "worker.taskAccepted");
    const outcomes = framesOfType(harness.connection, "worker.outcome");
    expect(accepted).toHaveLength(2);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[1]).toMatchObject({
      intervalId: second.intervalId,
      messageId: second.messageId,
      status: "completed",
      capturedText: "final second answer",
    });
    harness.bridge.dispose();
  });

  it("fails exactly at 5000ms even when PI reports busy, ignores late confirmation, and emits no extra idle for the late own run", async () => {
    const harness = await createHarness();
    clearFrames(harness.connection);
    const task = startInjection(harness);
    harness.timers.advance(PI_TASK_CONFIRM_TIMEOUT_MS - 1);
    expect(harness.connection.frames).toEqual([]);
    harness.ports.idleValue = false;
    harness.timers.advance(1);
    expect(harness.connection.frames).toHaveLength(1);
    const failed = harness.connection.frames[0]!;
    expect(failed).toMatchObject({
      type: "worker.outcome",
      intervalId: task.intervalId,
      messageId: task.messageId,
      workerInstanceId: harness.ports.env.DSH_PI_WORKER_INSTANCE_ID,
      correlationId: task.correlationId,
      status: "failed",
      captureTruncated: false,
      diagnostic: {
        code: "PI_INPUT_FAILED",
        summary: "PI did not confirm the injected task input.",
      },
    });
    harness.timers.advance(20000);
    expect(harness.connection.frames).toHaveLength(1);

    // Late own input/run after the hard window must not accept or emit a second outcome.
    harness.ports.idleValue = true;
    for (const handler of [...harness.ports.inputHandlers]) {
      handler({ source: "extension", text: task.content });
    }
    for (const handler of [...harness.ports.beforeAgentStartHandlers]) {
      handler({ messageType: "user", prompt: task.content });
    }
    emitAssistantMessage(harness, "stop", "late answer must not cross");
    emitSettled(harness, false);
    expect(harness.connection.frames).toHaveLength(1);
    expect(harness.ports.sentUserMessages).toEqual([task.content]);
    harness.bridge.dispose();
  });

  it("fails immediately on interactive or rpc input during pending and never attributes the human run to DSH", async () => {
    for (const source of ["interactive", "rpc"] as const) {
      const harness = await createHarness();
      clearFrames(harness.connection);
      const task = startInjection(harness);
      for (const handler of [...harness.ports.inputHandlers]) {
        handler({ source: "extension", text: task.content });
      }
      for (const handler of [...harness.ports.inputHandlers]) {
        handler({ source, text: "human prompt" });
      }
      expect(harness.connection.frames).toHaveLength(1);
      expect(harness.connection.frames[0]).toMatchObject({
        type: "worker.outcome",
        intervalId: task.intervalId,
        status: "failed",
        diagnostic: { code: "PI_INPUT_FAILED" },
      });
      harness.timers.advance(20000);
      expect(harness.connection.frames).toHaveLength(1);

      for (const handler of [...harness.ports.beforeAgentStartHandlers]) {
        handler({ messageType: "user", prompt: "human prompt" });
      }
      emitAssistantMessage(harness, "stop", "private human answer");
      emitSettled(harness, false);
      const frames = harness.connection.frames;
      expect(frames.map((frame) => frame.type)).toEqual(["worker.outcome", "worker.idle"]);
      expect(JSON.stringify(frames)).not.toContain("private human answer");
      expect(framesOfType(harness.connection, "worker.taskAccepted")).toHaveLength(0);
      expect(framesOfType(harness.connection, "worker.outcome")).toHaveLength(1);
      harness.bridge.dispose();
    }
  });

  it("never accepts before_agent_start without own extension input and fails at the window", async () => {
    const harness = await createHarness();
    clearFrames(harness.connection);
    const task = startInjection(harness);
    for (const handler of [...harness.ports.beforeAgentStartHandlers]) {
      handler({ messageType: "user", prompt: task.content });
    }
    expect(framesOfType(harness.connection, "worker.taskAccepted")).toHaveLength(0);
    harness.timers.advance(PI_TASK_CONFIRM_TIMEOUT_MS - 1);
    expect(harness.connection.frames).toEqual([]);
    harness.timers.advance(1);
    expect(framesOfType(harness.connection, "worker.taskAccepted")).toHaveLength(0);
    expect(framesOfType(harness.connection, "worker.outcome")).toHaveLength(1);
    expect(harness.connection.frames[0]).toMatchObject({
      status: "failed",
      diagnostic: { code: "PI_INPUT_FAILED" },
    });
    harness.bridge.dispose();
  });

  it("fails when another extension handles input after ownInputSeen (no before_agent_start arrives)", async () => {
    const harness = await createHarness();
    clearFrames(harness.connection);
    const task = startInjection(harness);
    for (const handler of [...harness.ports.inputHandlers]) {
      handler({ source: "extension", text: task.content });
    }
    harness.timers.advance(4999);
    expect(harness.connection.frames).toEqual([]);
    harness.timers.advance(1);
    expect(framesOfType(harness.connection, "worker.taskAccepted")).toHaveLength(0);
    expect(framesOfType(harness.connection, "worker.outcome")).toHaveLength(1);
    expect(harness.connection.frames[0]).toMatchObject({
      status: "failed",
      diagnostic: { code: "PI_INPUT_FAILED" },
    });
    harness.bridge.dispose();
  });

  it("accepts a delayed preflight within the window and maps a synchronous sendUserMessage throw to the same failure", async () => {
    const harness = await createHarness();
    clearFrames(harness.connection);
    const delayed = startInjection(harness);
    for (const handler of [...harness.ports.inputHandlers]) {
      handler({ source: "extension", text: delayed.content });
    }
    harness.timers.advance(4000);
    expect(harness.connection.frames).toEqual([]);
    for (const handler of [...harness.ports.beforeAgentStartHandlers]) {
      handler({ messageType: "user", prompt: delayed.content });
    }
    expect(framesOfType(harness.connection, "worker.taskAccepted")).toHaveLength(1);
    harness.timers.advance(10000);
    expect(framesOfType(harness.connection, "worker.outcome")).toHaveLength(0);
    emitAssistantMessage(harness, "stop", "delayed answer");
    emitSettled(harness, false);
    expect(framesOfType(harness.connection, "worker.outcome")).toHaveLength(1);

    harness.ports.sendUserMessageError = new Error("stale extension context");
    const failing = startInjection(harness, makeTask("throwing task"));
    const outcomes = framesOfType(harness.connection, "worker.outcome");
    expect(outcomes).toHaveLength(2);
    expect(outcomes[1]).toMatchObject({
      intervalId: failing.intervalId,
      messageId: failing.messageId,
      status: "failed",
      diagnostic: { code: "PI_INPUT_FAILED" },
    });
    harness.ports.sendUserMessageError = undefined;
    harness.bridge.dispose();
  });

  it("defers while busy without calling input, ignores duplicates while busy, re-offers after human idle, and reports human-only idle without text", async () => {
    const harness = await createHarness();
    clearFrames(harness.connection);
    // Human-only interval begins.
    for (const handler of [...harness.ports.beforeAgentStartHandlers]) {
      handler({ messageType: "user", prompt: "human task" });
    }
    const task = startInjection(harness, makeTask("queued dsh task"));
    expect(harness.ports.sentUserMessages).toEqual([]);
    expect(harness.connection.frames).toHaveLength(1);
    expect(harness.connection.frames[0]).toMatchObject({
      type: "worker.taskDeferred",
      intervalId: task.intervalId,
      messageId: task.messageId,
      workerInstanceId: harness.ports.env.DSH_PI_WORKER_INSTANCE_ID,
      reason: "worker-busy",
    });
    // Duplicate while still busy is deduplicated.
    sendTask(harness.connection, task);
    expect(harness.connection.frames).toHaveLength(1);
    expect(harness.ports.sentUserMessages).toEqual([]);

    emitAssistantMessage(harness, "stop", "human-only final text");
    emitSettled(harness, false);
    expect(harness.connection.frames).toHaveLength(2);
    expect(harness.connection.frames[1]).toEqual({
      type: "worker.idle",
      workerInstanceId: harness.ports.env.DSH_PI_WORKER_INSTANCE_ID,
    });
    expect(JSON.stringify(harness.connection.frames)).not.toContain("human-only final text");
    expect(framesOfType(harness.connection, "worker.outcome")).toHaveLength(0);
    // Additional human-only settled events do not produce another idle.
    emitSettled(harness, false);
    expect(harness.connection.frames).toHaveLength(2);

    // Hub re-offers the same message after worker.idle; it is now injected and accepted.
    harness.ports.idleValue = true;
    sendTask(harness.connection, task);
    expect(harness.ports.sentUserMessages).toEqual(["queued dsh task"]);
    confirmInjection(harness, task);
    emitAssistantMessage(harness, "stop", "dsh done");
    emitSettled(harness, false);
    const accepted = framesOfType(harness.connection, "worker.taskAccepted");
    const outcomes = framesOfType(harness.connection, "worker.outcome");
    expect(accepted).toHaveLength(1);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      intervalId: task.intervalId,
      status: "completed",
      capturedText: "dsh done",
    });
    harness.bridge.dispose();
  });
});

describe("bridge outcome classification", () => {
  async function runCase(options: {
    readonly stopReason?: string;
    readonly text?: string;
    readonly aborted?: boolean;
    readonly viaTurnEnd?: boolean;
    readonly noAssistant?: boolean;
    readonly errorMessage?: string;
  }): Promise<ProtocolFrame> {
    const harness = await createHarness();
    clearFrames(harness.connection);
    const task = startInjection(harness);
    confirmInjection(harness, task);
    if (!options.noAssistant) {
      if (options.viaTurnEnd) {
        for (const handler of [...harness.ports.turnEndHandlers]) {
          handler({
            turnIndex: 0,
            message: {
              role: "assistant",
              ...(options.stopReason !== undefined ? { stopReason: options.stopReason } : {}),
              ...(options.text !== undefined ? { text: options.text } : {}),
              ...(options.errorMessage !== undefined ? { errorMessage: options.errorMessage } : {}),
            },
          });
        }
      } else {
        emitAssistantMessage(harness, options.stopReason, options.text ?? "", options.errorMessage);
      }
    }
    emitSettled(harness, options.aborted ?? false);
    const outcomes = framesOfType(harness.connection, "worker.outcome");
    expect(outcomes).toHaveLength(1);
    emitSettled(harness, options.aborted ?? false);
    expect(framesOfType(harness.connection, "worker.outcome")).toHaveLength(1);
    harness.bridge.dispose();
    return outcomes[0]!;
  }

  it("classifies completed, empty-normal -> incomplete/PI_NO_FINAL_TEXT, and aborted", async () => {
    const completed = await runCase({ stopReason: "stop", text: "answer" });
    expect(completed).toMatchObject({
      status: "completed",
      capturedText: "answer",
      captureTruncated: false,
    });
    expect("diagnostic" in completed).toBe(false);

    for (const text of ["", "   \n\t"]) {
      const noText = await runCase({ stopReason: "stop", text });
      expect(noText).toMatchObject({
        status: "incomplete",
        captureTruncated: false,
        diagnostic: {
          code: "PI_NO_FINAL_TEXT",
          summary: "PI settled normally without non-empty final text.",
        },
      });
      expect("capturedText" in noText).toBe(false);
    }
    const noAssistant = await runCase({ noAssistant: true });
    expect(noAssistant).toMatchObject({
      status: "incomplete",
      diagnostic: { code: "PI_NO_FINAL_TEXT" },
    });
    const aborted = await runCase({
      stopReason: "stop",
      text: "partial output",
      aborted: true,
    });
    expect(aborted).toMatchObject({
      status: "aborted",
      capturedText: "partial output",
      captureTruncated: false,
      diagnostic: {
        code: "PI_ABORTED",
        summary: "PI run ended aborted.",
      },
    });
    const abortedReason = await runCase({
      stopReason: "aborted",
      text: "partial output",
    });
    expect(abortedReason).toMatchObject({
      status: "aborted",
      diagnostic: { code: "PI_ABORTED" },
    });
  });

  it("classifies runtime errors as failed without leaking error text or assistant text", async () => {
    const failed = await runCase({
      stopReason: "error",
      text: "assistant partial text should not leak",
      errorMessage: "SECRET_ERROR_MESSAGE_6A91",
    });
    expect(failed).toMatchObject({
      status: "failed",
      captureTruncated: false,
      diagnostic: {
        code: "PI_RUNTIME_FAILED",
        summary: "PI run failed at runtime.",
      },
    });
    expect("capturedText" in failed).toBe(false);
    expect(JSON.stringify(failed)).not.toContain("SECRET_ERROR_MESSAGE_6A91");
    expect(JSON.stringify(failed)).not.toContain("assistant partial");
    const failedEvenAborted = await runCase({
      stopReason: "error",
      text: "partial",
      aborted: true,
    });
    expect(failedEvenAborted).toMatchObject({
      status: "failed",
      diagnostic: { code: "PI_RUNTIME_FAILED" },
    });
  });

  it("classifies non-normal stop reasons as incomplete/PI_INCOMPLETE_STOP and preserves bounded partial text", async () => {
    for (const stopReason of ["length", "toolUse", "pending", "deferred"]) {
      const outcome = await runCase({
        stopReason,
        text: `partial ${stopReason}`,
      });
      expect(outcome).toMatchObject({
        status: "incomplete",
        capturedText: `partial ${stopReason}`,
        captureTruncated: false,
        diagnostic: {
          code: "PI_INCOMPLETE_STOP",
          summary: "PI settled without a normal stop completion.",
        },
      });
    }
    const noText = await runCase({ stopReason: "length", text: "" });
    expect(noText).toMatchObject({
      status: "incomplete",
      diagnostic: { code: "PI_INCOMPLETE_STOP" },
    });
    expect("capturedText" in noText).toBe(false);
  });

  it("retains the last non-empty assistant text when a later assistant message is empty", async () => {
    const settleWithTrailingEmpty = async (
      trailingStop: string,
    ): Promise<Extract<ProtocolFrame, { type: "worker.outcome" }>> => {
      const harness = await createHarness();
      clearFrames(harness.connection);
      const task = startInjection(harness);
      confirmInjection(harness, task);
      emitAssistantMessage(harness, "toolUse", "earlier visible assistant text");
      emitAssistantMessage(harness, trailingStop, "");
      emitSettled(harness, false);
      const outcomes = framesOfType(harness.connection, "worker.outcome");
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.intervalId).toBe(task.intervalId);
      harness.bridge.dispose();
      return outcomes[0]!;
    };

    expect(await settleWithTrailingEmpty("stop")).toMatchObject({
      status: "completed",
      capturedText: "earlier visible assistant text",
      captureTruncated: false,
    });
    expect("diagnostic" in (await settleWithTrailingEmpty("stop"))).toBe(false);
    const trailingLength = await settleWithTrailingEmpty("length");
    expect(trailingLength).toMatchObject({
      status: "incomplete",
      capturedText: "earlier visible assistant text",
      captureTruncated: false,
      diagnostic: { code: "PI_INCOMPLETE_STOP" },
    });
  });

  it("updates the last assistant from turn_end and keeps human input during an active DSH interval in that interval", async () => {
    const harness = await createHarness();
    clearFrames(harness.connection);
    const task = startInjection(harness);
    confirmInjection(harness, task);
    // Human input during the active DSH interval belongs to the same interval.
    for (const handler of [...harness.ports.inputHandlers]) {
      handler({ source: "interactive", text: "human follow-up" });
    }
    for (const handler of [...harness.ports.beforeAgentStartHandlers]) {
      handler({ messageType: "user", prompt: "human follow-up" });
    }
    emitAssistantMessage(harness, "toolUse", "earlier tool text");
    for (const handler of [...harness.ports.turnEndHandlers]) {
      handler({
        turnIndex: 1,
        message: { role: "assistant", stopReason: "stop", text: "combined final text" },
      });
    }
    emitSettled(harness, false);
    const outcomes = framesOfType(harness.connection, "worker.outcome");
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      intervalId: task.intervalId,
      status: "completed",
      capturedText: "combined final text",
    });
    expect(framesOfType(harness.connection, "worker.idle")).toHaveLength(0);
    harness.bridge.dispose();
  });

  it("bounds captured text to 64 KiB at a Unicode scalar boundary and reports captureTruncated", async () => {
    const harness = await createHarness();
    clearFrames(harness.connection);
    const task = startInjection(harness);
    confirmInjection(harness, task);
    const huge = `${"a".repeat(100)}😀${"b".repeat(REPORT_CAPTURE_MAX_BYTES + 100)}`;
    emitAssistantMessage(harness, "stop", huge);
    emitSettled(harness, false);
    const outcome = framesOfType(harness.connection, "worker.outcome")[0]!;
    expect(outcome).toMatchObject({
      status: "completed",
      captureTruncated: true,
    });
    if (outcome.type !== "worker.outcome") throw new Error("expected outcome");
    expect(typeof outcome.capturedText).toBe("string");
    const captured = outcome.capturedText ?? "";
    expect(utf8ByteLength(captured)).toBeLessThanOrEqual(REPORT_CAPTURE_MAX_BYTES);
    expect(utf8ByteLength(captured)).toBeGreaterThan(REPORT_CAPTURE_MAX_BYTES - 4);
    expect(captured).toBe(huge.slice(0, captured.length));
    expect(captured.endsWith("\uFFFD")).toBe(false);
    harness.bridge.dispose();
  });
});

describe("bridge human attention and lifecycle cleanup", () => {
  it("reports observable UI prompts only with allowed fields and keeps the interval alive until outcome", async () => {
    const harness = await createHarness();
    clearFrames(harness.connection);
    const task = startInjection(harness);
    confirmInjection(harness, task);
    clearFrames(harness.connection);
    for (const handler of [...harness.ports.uiPromptStartHandlers]) {
      handler({ kind: "confirm" });
    }
    expect(harness.connection.frames).toHaveLength(1);
    expect(harness.connection.frames[0]).toEqual({
      type: "worker.humanAttention",
      workerInstanceId: harness.ports.env.DSH_PI_WORKER_INSTANCE_ID,
      threadId: harness.ports.env.DSH_PI_THREAD_ID,
      intervalId: task.intervalId,
      state: "waiting",
      kind: "confirm",
    });
    expect(JSON.stringify(harness.connection.frames[0])).not.toMatch(/title|prompt|answer/i);
    expect(framesOfType(harness.connection, "worker.outcome")).toHaveLength(0);
    for (const handler of [...harness.ports.uiPromptEndHandlers]) {
      handler({ kind: "confirm" });
    }
    expect(harness.connection.frames[1]).toEqual({
      type: "worker.humanAttention",
      workerInstanceId: harness.ports.env.DSH_PI_WORKER_INSTANCE_ID,
      threadId: harness.ports.env.DSH_PI_THREAD_ID,
      intervalId: task.intervalId,
      state: "resolved",
      kind: "confirm",
    });
    emitAssistantMessage(harness, "stop", "after prompt");
    emitSettled(harness, false);
    expect(framesOfType(harness.connection, "worker.outcome")).toHaveLength(1);

    // Without an active injected DSH interval, the notice carries no intervalId.
    clearFrames(harness.connection);
    for (const handler of [...harness.ports.uiPromptStartHandlers]) {
      handler({ kind: "input" });
    }
    expect(harness.connection.frames[0]).toEqual({
      type: "worker.humanAttention",
      workerInstanceId: harness.ports.env.DSH_PI_WORKER_INSTANCE_ID,
      threadId: harness.ports.env.DSH_PI_THREAD_ID,
      state: "waiting",
      kind: "input",
    });
    expect("intervalId" in harness.connection.frames[0]!).toBe(false);
    harness.bridge.dispose();
  });

  it("clears pending timers and observers on session_shutdown and connection close, and allows a later session_start to register once", async () => {
    const harness = await createHarness();
    clearFrames(harness.connection);
    startInjection(harness);
    expect(harness.timers.pendingCount).toBe(1);
    await Promise.resolve(harness.ports.shutdownHandlers[0]!({ reason: "reload" }));
    expect(harness.connection.closed).toBe(true);
    expect(harness.timers.pendingCount).toBe(0);
    expect(harness.ports.inputHandlers).toHaveLength(0);
    expect(harness.ports.beforeAgentStartHandlers).toHaveLength(0);
    harness.timers.advance(20000);
    expect(harness.connection.frames).toEqual([]);

    await harness.ports.startHandlers[0]!({
      sessionId: "pi-session-second",
      cwd: path.join(os.tmpdir(), "dsh-pi-bridge-state-work"),
      reason: "reload",
    });
    expect(harness.ports.inputHandlers).toHaveLength(1);
    expect(harness.ports.beforeAgentStartHandlers).toHaveLength(1);
    expect(harness.ports.registrations).toMatchObject({
      input: 2,
      before_agent_start: 2,
    });
    const secondConnection = harness.ports.connections[1]!;
    expect(secondConnection.frames[0]).toMatchObject({
      type: "worker.register",
      piSessionId: "pi-session-second",
    });

    // Active interval cleared on connection close without emitting an outcome.
    clearFrames(secondConnection);
    const task = startInjection(
      { ...harness, connection: secondConnection, timers: harness.timers },
      makeTask(),
    );
    confirmInjection({ ...harness, connection: secondConnection }, task);
    expect(secondConnection.frames.map((frame) => frame.type)).toEqual(["worker.taskAccepted"]);
    secondConnection.emitClose();
    expect(harness.ports.inputHandlers).toHaveLength(0);
    expect(secondConnection.frameListenerCount).toBe(0);
    expect(secondConnection.closeListenerCount).toBe(0);
    emitSettled(harness, false);
    harness.timers.advance(20000);
    expect(secondConnection.frames.map((frame) => frame.type)).toEqual(["worker.taskAccepted"]);
    harness.bridge.dispose();
  });

  it("PI host adapter forwards read-only events, strips prompt titles, uses safe sendUserMessage options, and derives idle from official ctx", async () => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void | Promise<void>>();
    const registrations: string[] = [];
    const sent: Array<{ content: unknown; options: unknown }> = [];
    const pi: PiExtensionApiLike = {
      on(event, handler) {
        registrations.push(event);
        handlers.set(event, handler);
        return () => {
          handlers.delete(event);
        };
      },
      sendUserMessage(content, options) {
        sent.push({ content, options });
      },
    };
    const ports = createPiHostAdapter(pi, new FakePorts().env);
    const inputs: BridgeInputEvent[] = [];
    const starts: BridgeBeforeAgentStartEvent[] = [];
    const ends: BridgeMessageEndEvent[] = [];
    const settlements: BridgeAgentSettledEvent[] = [];
    const uiStarts: BridgeUiPromptEvent[] = [];
    const uiEnds: BridgeUiPromptEvent[] = [];
    ports.onSessionStart(() => undefined);
    ports.onSessionShutdown(() => undefined);
    ports.onInput!((event) => {
      inputs.push(event);
    });
    ports.onBeforeAgentStart!((event) => {
      starts.push(event);
    });
    ports.onMessageEnd!((event) => {
      ends.push(event);
    });
    ports.onAgentSettled!((event) => {
      settlements.push(event);
    });
    ports.onUiPromptStart!((event) => {
      uiStarts.push(event);
    });
    ports.onUiPromptEnd!((event) => {
      uiEnds.push(event);
    });
    expect(registrations).toEqual([
      "session_start",
      "session_shutdown",
      "input",
      "before_agent_start",
      "message_end",
      "agent_settled",
      "ui_prompt_start",
      "ui_prompt_end",
    ]);

    let idle = false;
    let pending = false;
    const context = {
      isIdle: () => idle,
      hasPendingMessages: () => pending,
    };
    await handlers.get("session_start")!(
      { type: "session_start", reason: "startup" },
      {
        ...context,
        sessionManager: { getSessionId: () => "pi-host-session", getCwd: () => "C:\\work" },
      },
    );
    expect(ports.isIdle?.()).toBe(false);
    idle = true;
    expect(ports.isIdle?.()).toBe(true);
    pending = true;
    expect(ports.isIdle?.()).toBe(false);
    pending = false;
    expect(ports.isIdle?.()).toBe(true);

    expect(
      await handlers.get("input")!(
        { type: "input", text: "hello", source: "extension", streamingBehavior: "followUp" },
        context,
      ),
    ).toBeUndefined();
    expect(inputs).toEqual([{ text: "hello", source: "extension", streamingBehavior: "followUp" }]);
    await handlers.get("before_agent_start")!(
      { type: "before_agent_start", messageType: "user", prompt: "hello" },
      context,
    );
    expect(starts).toEqual([{ messageType: "user", prompt: "hello" }]);
    await handlers.get("message_end")!(
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "hidden" },
            { type: "text", text: "visible " },
            { type: "text", text: "answer" },
          ],
        },
      },
      context,
    );
    expect(ends).toEqual([
      { message: { role: "assistant", stopReason: "stop", text: "visible answer" } },
    ]);
    await handlers.get("agent_settled")!({ type: "agent_settled", aborted: true }, context);
    expect(settlements).toEqual([{ aborted: true }]);
    await handlers.get("ui_prompt_start")!(
      { type: "ui_prompt_start", kind: "confirm", title: "TOP_SECRET_TITLE" },
      context,
    );
    await handlers.get("ui_prompt_end")!(
      { type: "ui_prompt_end", kind: "confirm", title: "TOP_SECRET_TITLE" },
      context,
    );
    expect(uiStarts).toEqual([{ kind: "confirm" }]);
    expect(uiEnds).toEqual([{ kind: "confirm" }]);
    expect(JSON.stringify(uiStarts)).not.toContain("TOP_SECRET_TITLE");

    ports.sendUserMessage?.("plain content");
    expect(sent).toEqual([{ content: "plain content", options: { expandPromptTemplates: false } }]);
  });
});
