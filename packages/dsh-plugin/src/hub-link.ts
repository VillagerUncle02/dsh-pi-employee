import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  FAILURE_REGISTRY,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  encodeFrame,
  parseFrameText,
  type DelegateRequestFrame,
  type DelegateResultFrame,
  type Failure,
  type ProtocolFrame,
  type ReportAckFrame,
  type ReportNotDeliveredFrame,
  type SessionAvailableFrame,
} from "@dsh-pi-employee/contracts";
import type { DiagnosticLogger } from "@dsh-pi-employee/diagnostics";

export const HUB_HOME_ENV = "DSH_PI_EMPLOYEE_HOME";
export const HUB_LINK_REQUEST_TIMEOUT_MS = 5000;
export const HUB_START_TIMEOUT_MS = 10000;
const HUB_RECONNECT_BASE_MS = 250;
const HUB_RECONNECT_MAX_MS = 2000;
const HUB_CONNECT_TIMEOUT_MS = 2000;

export interface HubRuntimeInfoLike {
  readonly protocolVersion: 1;
  readonly pipeName: string;
  readonly token: string;
  readonly hubInstanceId: string;
  readonly pid: number;
}

export interface HubLinkFailure {
  readonly ok: false;
  readonly code: Failure["code"];
  readonly category: Failure["category"];
  readonly retryable: boolean;
  readonly summary: string;
  readonly afterSend: boolean;
}

export type DelegateOutcome =
  | {
      readonly ok: true;
      readonly threadId: string;
      readonly messageId: string;
      readonly status: "accepted";
    }
  | HubLinkFailure;

export interface DelegateRequestInput {
  readonly messageId: string;
  readonly correlationId: string;
  readonly dshSessionId: string;
  readonly workdir: string;
  readonly content: string;
  readonly description?: string;
}

export type HubLinkNotificationFrame =
  ReportAckFrame | ReportNotDeliveredFrame | SessionAvailableFrame;

export interface HubLinkOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly logger?: DiagnosticLogger;
  readonly clientInstanceId?: string;
  readonly requestTimeoutMs?: number;
  readonly startTimeoutMs?: number;
}

export class HubLinkError extends Error {
  readonly failure: HubLinkFailure;

  constructor(failure: HubLinkFailure) {
    super(failure.summary);
    this.name = "HubLinkError";
    this.failure = failure;
  }
}

function failureFields(
  code: Failure["code"],
  options: { readonly afterSend: boolean; readonly retryable?: boolean },
): HubLinkFailure {
  const definition = FAILURE_REGISTRY[code];
  return {
    ok: false,
    code,
    category: definition.category,
    retryable: options.retryable ?? definition.retryable,
    summary: definition.summary,
    afterSend: options.afterSend,
  };
}

export function resolvePluginHubHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = env[HUB_HOME_ENV];
  if (override !== undefined && override.length > 0) {
    if (!path.isAbsolute(override)) {
      throw new HubLinkError(
        failureFields("HUB_UNAVAILABLE", { afterSend: false, retryable: false }),
      );
    }
    return path.resolve(override);
  }
  const localAppData =
    env.LOCALAPPDATA && env.LOCALAPPDATA.length > 0
      ? env.LOCALAPPDATA
      : path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "dsh-pi-employee");
}

function readRuntime(home: string): HubRuntimeInfoLike | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(home, "run", "hub.json"), "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.protocolVersion !== PROTOCOL_VERSION) return undefined;
  if (typeof record.pipeName !== "string" || record.pipeName.length === 0) return undefined;
  if (typeof record.token !== "string" || record.token.length === 0) return undefined;
  if (typeof record.hubInstanceId !== "string" || record.hubInstanceId.length === 0) {
    return undefined;
  }
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) {
    return undefined;
  }
  return {
    protocolVersion: 1,
    pipeName: record.pipeName,
    token: record.token,
    hubInstanceId: record.hubInstanceId,
    pid: record.pid,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function resolveHubCliEntry(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, "../../cli/dist/index.js"),
    path.resolve(moduleDir, "../../../cli/dist/index.js"),
    path.resolve(moduleDir, "../../../packages/cli/dist/index.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const require = createRequire(import.meta.url);
    const resolved = require.resolve("@dsh-pi-employee/cli");
    if (fs.existsSync(resolved)) return resolved;
  } catch {
    // Fall through to a fixed failure.
  }
  throw new Error("hub CLI entry not found");
}

interface PendingDelegate {
  readonly resolve: (outcome: DelegateOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ConnectionState {
  readonly socket: net.Socket;
  readonly runtime: HubRuntimeInfoLike;
  buffer: Buffer;
  authenticated: boolean;
  handshakeResolve?: () => void;
  handshakeReject?: (failure: HubLinkFailure) => void;
  handshakeTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

export class HubLink {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly logger: DiagnosticLogger | undefined;
  private readonly clientInstanceId: string;
  private readonly requestTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly pending = new Map<string, PendingDelegate>();
  private readonly frameListeners = new Set<(frame: ProtocolFrame) => void>();
  private readonly connectListeners = new Set<() => void | Promise<void>>();
  private readonly closeListeners = new Set<() => void>();
  private state: ConnectionState | undefined;
  private connecting: Promise<void> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectDelayMs = HUB_RECONNECT_BASE_MS;
  private disposed = false;

  constructor(options: HubLinkOptions = {}) {
    this.env = options.env ?? process.env;
    this.logger = options.logger;
    this.clientInstanceId = options.clientInstanceId ?? randomUUID();
    this.requestTimeoutMs = options.requestTimeoutMs ?? HUB_LINK_REQUEST_TIMEOUT_MS;
    this.startTimeoutMs = options.startTimeoutMs ?? HUB_START_TIMEOUT_MS;
  }

  get connected(): boolean {
    return this.state?.authenticated === true && this.state.closed === false;
  }

  onFrame(listener: (frame: ProtocolFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onConnect(listener: () => void | Promise<void>): () => void {
    this.connectListeners.add(listener);
    return () => this.connectListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async connectOrStart(): Promise<void> {
    await this.ensureConnected();
  }

  async ensureConnected(): Promise<void> {
    if (this.disposed) {
      throw new HubLinkError(failureFields("HUB_UNAVAILABLE", { afterSend: false }));
    }
    if (this.connected) return;
    if (this.connecting !== undefined) {
      await this.connecting;
      if (this.connected) return;
    }
    const attempt = (async (): Promise<void> => {
      const existing = await this.tryConnectExisting();
      if (existing) return;
      await this.startHubAndConnect();
    })();
    this.connecting = attempt;
    try {
      await attempt;
    } finally {
      if (this.connecting === attempt) this.connecting = undefined;
    }
  }

  async requestDelegation(input: DelegateRequestInput): Promise<DelegateOutcome> {
    try {
      await this.ensureConnected();
    } catch (error) {
      if (error instanceof HubLinkError) return error.failure;
      return failureFields("HUB_UNAVAILABLE", { afterSend: false });
    }
    const state = this.state;
    if (this.disposed || state === undefined || !this.connected) {
      return failureFields("HUB_UNAVAILABLE", { afterSend: false });
    }
    const requestId = randomUUID();
    const frame: DelegateRequestFrame = {
      type: "delegate.request",
      requestId,
      messageId: input.messageId,
      correlationId: input.correlationId,
      dshSessionId: input.dshSessionId,
      workdir: input.workdir,
      content: input.content,
      ...(input.description !== undefined ? { description: input.description } : {}),
    };
    if (Buffer.byteLength(encodeFrame(frame), "utf8") > MAX_FRAME_BYTES) {
      return failureFields("INVALID_INPUT", { afterSend: false });
    }
    return await new Promise<DelegateOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.logger?.warn("hub.request_timeout", {
          clientKind: "dsh-plugin",
          messageId: input.messageId,
          correlationId: input.correlationId,
          requestId,
          reason: "timeout",
        });
        resolve(failureFields("HUB_UNAVAILABLE", { afterSend: true, retryable: false }));
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { resolve, timer });
      const sent = this.writeFrame(state, frame);
      if (!sent) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        resolve(failureFields("HUB_UNAVAILABLE", { afterSend: false }));
      }
    });
  }

  sendNotification(frame: HubLinkNotificationFrame): boolean {
    const state = this.state;
    if (this.disposed || state === undefined || !this.connected) return false;
    return this.writeFrame(state, frame);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const state = this.state;
    if (state !== undefined) {
      this.handleDisconnect(state, "disposed");
    }
    this.pending.clear();
    this.frameListeners.clear();
    this.connectListeners.clear();
    this.closeListeners.clear();
  }

  private async tryConnectExisting(): Promise<boolean> {
    if (this.disposed || this.connected) return this.connected;
    let home: string;
    try {
      home = resolvePluginHubHome(this.env);
    } catch {
      return false;
    }
    const runtime = readRuntime(home);
    if (runtime === undefined) return false;
    try {
      await this.createConnection(runtime);
      return true;
    } catch {
      return false;
    }
  }

  private async startHubAndConnect(): Promise<void> {
    let home: string;
    try {
      home = resolvePluginHubHome(this.env);
    } catch (error) {
      this.logger?.warn("hub.start_failed", {
        clientKind: "dsh-plugin",
        reason: "invalid_home",
      });
      throw error instanceof HubLinkError
        ? error
        : new HubLinkError(failureFields("HUB_UNAVAILABLE", { afterSend: false }));
    }
    let cliEntry: string;
    try {
      cliEntry = resolveHubCliEntry();
    } catch {
      this.logger?.warn("hub.start_failed", {
        clientKind: "dsh-plugin",
        reason: "cli_missing",
      });
      throw new HubLinkError(
        failureFields("HUB_UNAVAILABLE", { afterSend: false, retryable: false }),
      );
    }
    const env: Record<string, string | undefined> = { ...process.env, ...this.env };
    if (process.versions.electron !== undefined) env.ELECTRON_RUN_AS_NODE = "1";
    let childExited: { readonly code: number | null; readonly failed: boolean } | undefined;
    try {
      const child = spawn(process.execPath, [cliEntry, "hub", "__serve"], {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env,
      });
      child.on("error", () => {
        childExited = { code: null, failed: true };
      });
      child.once("exit", (code) => {
        childExited = { code, failed: false };
      });
      child.unref();
    } catch {
      this.logger?.warn("hub.start_failed", {
        clientKind: "dsh-plugin",
        reason: "spawn_failed",
      });
      throw new HubLinkError(
        failureFields("HUB_UNAVAILABLE", { afterSend: false, retryable: false }),
      );
    }
    const deadline = Date.now() + this.startTimeoutMs;
    for (;;) {
      if (this.disposed) {
        throw new HubLinkError(failureFields("HUB_UNAVAILABLE", { afterSend: false }));
      }
      const runtime = readRuntime(home);
      if (runtime !== undefined) {
        try {
          await this.createConnection(runtime);
          return;
        } catch {
          // Hub may still be replacing a stale runtime file.
        }
      }
      if (childExited !== undefined) {
        this.logger?.warn("hub.start_failed", {
          clientKind: "dsh-plugin",
          reason: childExited.failed ? "spawn_failed" : "exit_before_ready",
        });
        throw new HubLinkError(
          failureFields("HUB_UNAVAILABLE", { afterSend: false, retryable: false }),
        );
      }
      if (Date.now() >= deadline) {
        this.logger?.warn("hub.start_failed", {
          clientKind: "dsh-plugin",
          reason: "start_timeout",
        });
        throw new HubLinkError(failureFields("HUB_UNAVAILABLE", { afterSend: false }));
      }
      await sleep(50);
    }
  }

  private createConnection(runtime: HubRuntimeInfoLike): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        new HubLinkError(failureFields("HUB_UNAVAILABLE", { afterSend: false })),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const socket = net.createConnection({ path: runtime.pipeName });
      const state: ConnectionState = {
        socket,
        runtime,
        buffer: Buffer.alloc(0),
        authenticated: false,
        closed: false,
      };
      let settled = false;
      const failHandshake = (failure: HubLinkFailure): void => {
        if (settled) return;
        settled = true;
        if (state.handshakeTimer !== undefined) clearTimeout(state.handshakeTimer);
        state.handshakeTimer = undefined;
        state.handshakeReject = undefined;
        state.handshakeResolve = undefined;
        state.closed = true;
        socket.destroy();
        reject(new HubLinkError(failure));
      };
      state.handshakeReject = failHandshake;
      state.handshakeResolve = (): void => {
        if (settled) return;
        settled = true;
        if (state.handshakeTimer !== undefined) clearTimeout(state.handshakeTimer);
        state.handshakeTimer = undefined;
        state.handshakeReject = undefined;
        state.handshakeResolve = undefined;
        resolve();
      };
      state.handshakeTimer = setTimeout(() => {
        failHandshake(failureFields("HUB_UNAVAILABLE", { afterSend: false }));
      }, HUB_CONNECT_TIMEOUT_MS);
      state.handshakeTimer.unref?.();
      socket.on("data", (chunk: Buffer) => this.handleData(state, chunk));
      socket.on("error", () => {
        if (!state.authenticated) {
          failHandshake(failureFields("HUB_UNAVAILABLE", { afterSend: false }));
        } else {
          this.handleDisconnect(state, "socket_error");
        }
      });
      socket.on("close", () => {
        if (!state.authenticated) {
          failHandshake(failureFields("HUB_UNAVAILABLE", { afterSend: false }));
        } else {
          this.handleDisconnect(state, "socket_closed");
        }
      });
      socket.once("connect", () => {
        if (state.closed) return;
        const hello = {
          type: "hello" as const,
          protocolVersion: PROTOCOL_VERSION,
          token: runtime.token,
          clientKind: "dsh-plugin" as const,
          clientInstanceId: this.clientInstanceId,
        };
        if (!this.writeFrame(state, hello)) {
          failHandshake(failureFields("HUB_UNAVAILABLE", { afterSend: false }));
        }
      });
    });
  }

  private attachAuthenticated(state: ConnectionState): void {
    state.authenticated = true;
    this.state = state;
    this.reconnectDelayMs = HUB_RECONNECT_BASE_MS;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.logger?.info("hub.connected", {
      clientKind: "dsh-plugin",
      hubInstanceId: state.runtime.hubInstanceId,
    });
    state.handshakeResolve?.();
    for (const listener of [...this.connectListeners]) {
      try {
        const result = listener();
        if (result !== undefined) void Promise.resolve(result).catch(() => undefined);
      } catch {
        // Connection listeners must not break the hub link.
      }
    }
  }

  private handleData(state: ConnectionState, chunk: Buffer): void {
    if (state.closed) return;
    state.buffer = state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk]);
    for (;;) {
      const newline = state.buffer.indexOf(0x0a);
      if (newline === -1) {
        if (state.buffer.length > MAX_FRAME_BYTES) {
          this.protocolFailure(state);
        }
        return;
      }
      const line = state.buffer.subarray(0, newline);
      state.buffer = state.buffer.subarray(newline + 1);
      if (line.length > MAX_FRAME_BYTES) {
        this.protocolFailure(state);
        return;
      }
      const parsed = parseFrameText(line);
      if (!parsed.ok) {
        this.protocolFailure(state);
        return;
      }
      const frame = parsed.value;
      if (!state.authenticated) {
        if (frame.type === "hello.result") {
          this.attachAuthenticated(state);
        } else if (frame.type === "error") {
          state.handshakeReject?.(
            failureFields(frame.code, { afterSend: false, retryable: frame.retryable }),
          );
        } else {
          state.handshakeReject?.(failureFields("PROTOCOL_ERROR", { afterSend: false }));
        }
        if (!state.authenticated) return;
      }
      if (state.authenticated) this.routeFrame(frame);
      if (state.closed) return;
    }
  }

  private routeFrame(frame: ProtocolFrame): void {
    if (frame.type === "delegate.result") {
      this.resolveDelegate(frame);
      return;
    }
    if (frame.type === "error") {
      if (frame.requestId !== undefined) {
        const pending = this.pending.get(frame.requestId);
        if (pending !== undefined) {
          this.pending.delete(frame.requestId);
          clearTimeout(pending.timer);
          pending.resolve(
            failureFields(frame.code, { afterSend: true, retryable: frame.retryable }),
          );
        }
      } else {
        this.logger?.warn("protocol.error_frame", {
          clientKind: "dsh-plugin",
          code: frame.code,
          category: frame.category,
          retryable: frame.retryable,
        });
      }
      return;
    }
    for (const listener of [...this.frameListeners]) {
      try {
        listener(frame);
      } catch {
        // Frame listeners must not break the link.
      }
    }
  }

  private resolveDelegate(frame: DelegateResultFrame): void {
    const pending = this.pending.get(frame.requestId);
    if (pending === undefined) return;
    this.pending.delete(frame.requestId);
    clearTimeout(pending.timer);
    if (frame.ok) {
      pending.resolve({
        ok: true,
        threadId: frame.threadId,
        messageId: frame.messageId,
        status: "accepted",
      });
    } else {
      pending.resolve(failureFields(frame.code, { afterSend: true, retryable: frame.retryable }));
    }
  }

  private protocolFailure(state: ConnectionState): void {
    this.logger?.warn("protocol.invalid_frame", {
      clientKind: "dsh-plugin",
      reason: "invalid_frame",
    });
    if (!state.authenticated) {
      state.handshakeReject?.(failureFields("PROTOCOL_ERROR", { afterSend: false }));
      return;
    }
    this.handleDisconnect(state, "protocol_error");
  }

  private writeFrame(state: ConnectionState, frame: ProtocolFrame): boolean {
    if (state.closed || state.socket.destroyed) return false;
    try {
      state.socket.write(`${encodeFrame(frame)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private handleDisconnect(state: ConnectionState, reason: string): void {
    if (state.closed) return;
    state.closed = true;
    try {
      state.socket.destroy();
    } catch {
      // Best-effort cleanup.
    }
    if (this.state !== state) return;
    this.state = undefined;
    for (const [requestId, pending] of [...this.pending]) {
      this.pending.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve(failureFields("HUB_UNAVAILABLE", { afterSend: true, retryable: false }));
    }
    this.logger?.warn("hub.disconnected", {
      clientKind: "dsh-plugin",
      hubInstanceId: state.runtime.hubInstanceId,
      reason,
    });
    for (const listener of [...this.closeListeners]) {
      try {
        listener();
      } catch {
        // Close listeners must not break teardown.
      }
    }
    if (!this.disposed) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.connected || this.reconnectTimer !== undefined) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, HUB_RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void (async () => {
        if (this.disposed || this.connected) return;
        const connected = await this.tryConnectExisting();
        if (!connected) this.scheduleReconnect();
      })();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
