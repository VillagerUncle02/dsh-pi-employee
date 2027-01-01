import net from "node:net";
import { StringDecoder } from "node:string_decoder";

import {
  PROTOCOL_VERSION,
  encodeFrame,
  parseFrameText,
  type ProtocolFrame,
  type Timers,
} from "@dsh-pi-employee/contracts";

import type { BridgeEnvConfig } from "./env.js";
import type {
  BridgeAgentSettledEvent,
  BridgeBeforeAgentStartEvent,
  BridgeConnection,
  BridgeInputEvent,
  BridgeMessageEndEvent,
  BridgePorts,
  BridgeRuntime,
  BridgeSessionShutdownEvent,
  BridgeSessionStartEvent,
  BridgeTurnEndEvent,
  BridgeUiPromptEvent,
} from "./ports.js";

export const BRIDGE_CONNECT_TIMEOUT_MS = 5000;

export class NetBridgeConnection implements BridgeConnection {
  private readonly socket: net.Socket;
  private readonly timers: Timers;
  private readonly decoder = new StringDecoder("utf8");
  private readonly frameListeners = new Set<(frame: ProtocolFrame) => void>();
  private readonly closeListeners = new Set<(error?: unknown) => void>();
  private readonly queuedFrames: ProtocolFrame[] = [];
  private buffer = "";
  private closed = false;
  private ready = false;
  private helloTimer: unknown;
  private helloResolve: ((connection: BridgeConnection) => void) | undefined;
  private helloReject: ((error: Error) => void) | undefined;

  private constructor(socket: net.Socket, config: BridgeEnvConfig, timers: Timers) {
    this.socket = socket;
    this.timers = timers;
    socket.on("data", (chunk: Buffer) => {
      this.handleData(chunk);
    });
    socket.on("error", (error: Error) => {
      this.shutdown(error);
    });
    socket.on("close", () => {
      this.shutdown(undefined);
    });
    socket.once("connect", () => {
      if (this.closed) return;
      try {
        this.socket.write(
          `${encodeFrame({
            type: "hello",
            protocolVersion: PROTOCOL_VERSION,
            token: config.hubToken,
            clientKind: "pi-bridge",
            clientInstanceId: config.workerInstanceId,
          })}\n`,
        );
      } catch {
        this.shutdown(new Error("bridge connection failed"));
      }
    });
  }

  static connect(config: BridgeEnvConfig, runtime: BridgeRuntime): Promise<BridgeConnection> {
    const socket = net.connect(config.hubPipe);
    const connection = new NetBridgeConnection(socket, config, runtime.timers);
    return connection.startHandshake();
  }

  send(frame: ProtocolFrame): void {
    if (this.closed) return;
    try {
      this.socket.write(`${encodeFrame(frame)}\n`);
    } catch (error) {
      this.shutdown(error);
    }
  }

  onFrame(listener: (frame: ProtocolFrame) => void): () => void {
    if (this.closed) return () => undefined;
    this.frameListeners.add(listener);
    for (const frame of this.queuedFrames.splice(0)) {
      try {
        listener(frame);
      } catch {
        // A listener failure must not break the bridge connection.
      }
    }
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  onClose(listener: (error?: unknown) => void): () => void {
    if (this.closed) {
      listener(undefined);
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(): void {
    this.shutdown(undefined);
  }

  private startHandshake(): Promise<BridgeConnection> {
    return new Promise<BridgeConnection>((resolve, reject) => {
      this.helloResolve = resolve;
      this.helloReject = reject;
      this.helloTimer = this.timers.setTimeout(() => {
        this.shutdown(new Error("bridge connection timed out"));
      }, BRIDGE_CONNECT_TIMEOUT_MS);
    });
  }

  private shutdown(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    if (this.helloTimer !== undefined) {
      try {
        this.timers.clearTimeout(this.helloTimer);
      } catch {
        // Timer may already be cleared.
      }
      this.helloTimer = undefined;
    }
    const reject = this.helloReject;
    this.helloResolve = undefined;
    this.helloReject = undefined;
    if (reject) {
      reject(error instanceof Error ? error : new Error("bridge connection closed"));
    }
    try {
      this.socket.destroy();
    } catch {
      // Socket teardown is best effort.
    }
    for (const listener of [...this.closeListeners]) {
      try {
        listener(error);
      } catch {
        // Close listeners must not break teardown.
      }
    }
    this.closeListeners.clear();
    this.frameListeners.clear();
    this.queuedFrames.length = 0;
  }

  private handleData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer += this.decoder.write(chunk);
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index === -1) break;
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim().length === 0) continue;
      this.handleLine(line);
      if (this.closed) return;
    }
  }

  private handleLine(line: string): void {
    const parsed = parseFrameText(line);
    if (!parsed.ok) {
      this.shutdown(new Error("bridge protocol error"));
      return;
    }
    const frame = parsed.value;
    if (!this.ready) {
      if (frame.type === "hello.result" && frame.protocolVersion === PROTOCOL_VERSION) {
        this.ready = true;
        if (this.helloTimer !== undefined) {
          this.timers.clearTimeout(this.helloTimer);
          this.helloTimer = undefined;
        }
        const resolve = this.helloResolve;
        this.helloResolve = undefined;
        this.helloReject = undefined;
        resolve?.(this);
        return;
      }
      this.shutdown(new Error("bridge handshake failed"));
      return;
    }
    if (this.frameListeners.size === 0) {
      this.queuedFrames.push(frame);
      return;
    }
    for (const listener of [...this.frameListeners]) {
      try {
        listener(frame);
      } catch {
        // A listener failure must not break the bridge connection.
      }
    }
  }
}

export function connectBridge(
  config: BridgeEnvConfig,
  runtime: BridgeRuntime,
): Promise<BridgeConnection> {
  return NetBridgeConnection.connect(config, runtime);
}

export interface PiExtensionContextLike {
  readonly cwd?: string;
  readonly sessionManager?: {
    getSessionId?: () => string;
    getCwd?: () => string;
  };
  isIdle?: () => boolean;
  hasPendingMessages?: () => boolean;
}

export interface PiExtensionApiLike {
  on(event: string, handler: (event: unknown, ctx: unknown) => void | Promise<void>): unknown;
  sendUserMessage?(content: string, options?: Record<string, unknown>): void;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizeUnsubscribe(value: unknown): () => void {
  return typeof value === "function" ? (value as () => void) : () => undefined;
}

function callStringMethod(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  if (!record) return undefined;
  const method = record[key];
  if (typeof method !== "function") return undefined;
  try {
    const result: unknown = (method as (...args: unknown[]) => unknown).call(record);
    return typeof result === "string" ? result : undefined;
  } catch {
    return undefined;
  }
}

function callBooleanMethod(
  record: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  if (!record) return undefined;
  const method = record[key];
  if (typeof method !== "function") return undefined;
  try {
    const result: unknown = (method as (...args: unknown[]) => unknown).call(record);
    return typeof result === "boolean" ? result : undefined;
  } catch {
    return undefined;
  }
}

function extractSessionStart(event: unknown, ctx: unknown): BridgeSessionStartEvent | undefined {
  const context = asRecord(ctx);
  if (!context) return undefined;
  const sessionManager = asRecord(context.sessionManager);
  const sessionId = callStringMethod(sessionManager, "getSessionId");
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  const modelCwd = callStringMethod(sessionManager, "getCwd");
  const cwd = modelCwd ?? (typeof context.cwd === "string" ? context.cwd : undefined);
  if (typeof cwd !== "string" || cwd.length === 0) return undefined;
  const record = asRecord(event);
  const reason = record && typeof record.reason === "string" ? record.reason : undefined;
  return {
    sessionId,
    cwd,
    ...(reason !== undefined ? { reason } : {}),
  };
}

function extractShutdownReason(event: unknown): BridgeSessionShutdownEvent {
  const record = asRecord(event);
  const reason = record && typeof record.reason === "string" ? record.reason : undefined;
  return reason !== undefined ? { reason } : {};
}

function extractInput(event: unknown): BridgeInputEvent | undefined {
  const record = asRecord(event);
  if (!record) return undefined;
  const source = record.source;
  if (source !== "interactive" && source !== "rpc" && source !== "extension") return undefined;
  if (typeof record.text !== "string") return undefined;
  const streamingBehavior =
    record.streamingBehavior === "steer" || record.streamingBehavior === "followUp"
      ? record.streamingBehavior
      : undefined;
  return {
    text: record.text,
    source,
    ...(streamingBehavior !== undefined ? { streamingBehavior } : {}),
  };
}

function extractBeforeAgentStart(event: unknown): BridgeBeforeAgentStartEvent | undefined {
  const record = asRecord(event);
  if (!record) return undefined;
  const messageType = record.messageType;
  if (messageType !== "user" && messageType !== "custom") return undefined;
  const prompt = typeof record.prompt === "string" ? record.prompt : undefined;
  return {
    messageType,
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

function extractAssistantText(record: Record<string, unknown>): string | undefined {
  const content = record.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    const blockRecord = asRecord(block);
    if (!blockRecord) continue;
    if (blockRecord.type === "text" && typeof blockRecord.text === "string") {
      parts.push(blockRecord.text);
    }
  }
  return parts.join("");
}

interface NormalizedMessage {
  readonly role: string;
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly text?: string;
}

function extractMessage(value: unknown): NormalizedMessage | undefined {
  const record = asRecord(value);
  if (!record || typeof record.role !== "string") return undefined;
  const stopReason = typeof record.stopReason === "string" ? record.stopReason : undefined;
  const errorMessage = typeof record.errorMessage === "string" ? record.errorMessage : undefined;
  const text = record.role === "assistant" ? extractAssistantText(record) : undefined;
  return {
    role: record.role,
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    ...(text !== undefined ? { text } : {}),
  };
}

function extractMessageEnd(event: unknown): BridgeMessageEndEvent | undefined {
  const record = asRecord(event);
  if (!record) return undefined;
  const message = extractMessage(record.message);
  if (!message) return undefined;
  return { message };
}

function extractTurnEnd(event: unknown): BridgeTurnEndEvent | undefined {
  const record = asRecord(event);
  if (!record) return undefined;
  if (typeof record.turnIndex !== "number") return undefined;
  const message = extractMessage(record.message);
  if (!message) return undefined;
  return { turnIndex: record.turnIndex, message };
}

function extractAgentSettled(event: unknown): BridgeAgentSettledEvent | undefined {
  const record = asRecord(event);
  if (!record) return undefined;
  if (typeof record.aborted !== "boolean") return undefined;
  return { aborted: record.aborted };
}

function extractUiPrompt(event: unknown): BridgeUiPromptEvent | undefined {
  const record = asRecord(event);
  if (!record) return undefined;
  const kind = record.kind;
  if (
    kind !== "select" &&
    kind !== "confirm" &&
    kind !== "input" &&
    kind !== "editor" &&
    kind !== "custom"
  ) {
    return undefined;
  }
  return { kind };
}

export function createPiHostAdapter(
  pi: PiExtensionApiLike,
  env: Readonly<Record<string, string | undefined>> = process.env,
): BridgePorts {
  const rawEnv = { ...env };
  let latestContext: unknown;

  const register = (
    eventName: string,
    handler: (event: unknown, ctx: unknown) => void,
  ): (() => void) => {
    const unsubscribe = pi.on(eventName, (event, ctx) => {
      if (ctx !== undefined) latestContext = ctx;
      handler(event, ctx);
    });
    return normalizeUnsubscribe(unsubscribe);
  };

  return {
    env: rawEnv,
    onSessionStart(handler) {
      const unsubscribe = pi.on("session_start", async (event, ctx) => {
        if (ctx !== undefined) latestContext = ctx;
        const start = extractSessionStart(event, ctx);
        if (!start) return;
        try {
          await handler(start);
        } catch {
          // Session startup must not fail PI when the hub is unavailable.
        }
      });
      return normalizeUnsubscribe(unsubscribe);
    },
    onSessionShutdown(handler) {
      const unsubscribe = pi.on("session_shutdown", async (event) => {
        try {
          await handler(extractShutdownReason(event));
        } catch {
          // Shutdown cleanup is best effort.
        }
      });
      return normalizeUnsubscribe(unsubscribe);
    },
    onInput(handler) {
      return register("input", (event) => {
        const input = extractInput(event);
        if (input) handler(input);
      });
    },
    onBeforeAgentStart(handler) {
      return register("before_agent_start", (event) => {
        const start = extractBeforeAgentStart(event);
        if (start) handler(start);
      });
    },
    onMessageEnd(handler) {
      return register("message_end", (event) => {
        const message = extractMessageEnd(event);
        if (message) handler(message);
      });
    },
    onTurnEnd(handler) {
      return register("turn_end", (event) => {
        const turn = extractTurnEnd(event);
        if (turn) handler(turn);
      });
    },
    onAgentSettled(handler) {
      return register("agent_settled", (event) => {
        const settled = extractAgentSettled(event);
        if (settled) handler(settled);
      });
    },
    onUiPromptStart(handler) {
      return register("ui_prompt_start", (event) => {
        const prompt = extractUiPrompt(event);
        if (prompt) handler(prompt);
      });
    },
    onUiPromptEnd(handler) {
      return register("ui_prompt_end", (event) => {
        const prompt = extractUiPrompt(event);
        if (prompt) handler(prompt);
      });
    },
    isIdle() {
      const context = asRecord(latestContext);
      if (!context) return true;
      const idle = callBooleanMethod(context, "isIdle");
      if (idle === false) return false;
      const pending = callBooleanMethod(context, "hasPendingMessages");
      if (pending === true) return false;
      return true;
    },
    sendUserMessage(content) {
      if (typeof pi.sendUserMessage !== "function") {
        throw new Error("PI sendUserMessage is unavailable");
      }
      pi.sendUserMessage(content, { expandPromptTemplates: false });
    },
    connect(config, runtime) {
      return connectBridge(config, runtime);
    },
  };
}
