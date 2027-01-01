import { randomUUID } from "node:crypto";
import net from "node:net";

import {
  PROTOCOL_VERSION,
  encodeFrame,
  fail,
  parseFrameText,
  systemTimers,
  type ClientKind,
  type Failure,
  type ProtocolFrame,
  type Timers,
} from "@dsh-pi-employee/contracts";

import { NdjsonDecoder } from "./ipc.js";

type FailureEnvelope = Pick<Failure, "code" | "category" | "retryable" | "summary">;

export class HubIpcClientError extends Error {
  readonly code: Failure["code"];
  readonly category: Failure["category"];
  readonly retryable: boolean;
  readonly summary: string;

  constructor(failure: FailureEnvelope) {
    super(failure.summary);
    this.name = "HubIpcClientError";
    this.code = failure.code;
    this.category = failure.category;
    this.retryable = failure.retryable;
    this.summary = failure.summary;
  }
}

export interface HubIpcClientOptions {
  readonly pipeName: string;
  readonly token: string;
  readonly clientKind: ClientKind;
  readonly clientInstanceId?: string;
  readonly timeoutMs?: number;
  readonly timers?: Timers;
}

type HelloResultFrame = Extract<ProtocolFrame, { type: "hello.result" }>;

interface PendingRequest {
  readonly resolve: (frame: ProtocolFrame) => void;
  readonly reject: (error: Error) => void;
  readonly timer: unknown;
}

function isErrorFrame(frame: ProtocolFrame): frame is Extract<ProtocolFrame, { type: "error" }> {
  return frame.type === "error";
}

export class HubIpcClient {
  private readonly socket: net.Socket;
  private readonly timers: Timers;
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly frameListeners: Array<(frame: ProtocolFrame) => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly decoder: NdjsonDecoder;
  private helloResultFrame: HelloResultFrame | undefined;
  private helloResolve: ((frame: HelloResultFrame) => void) | undefined;
  private helloReject: ((failure: FailureEnvelope) => void) | undefined;
  private helloTimer: unknown;
  private closed = false;

  private constructor(socket: net.Socket, options: HubIpcClientOptions) {
    this.socket = socket;
    this.timers = options.timers ?? systemTimers;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.decoder = new NdjsonDecoder({
      onLine: (line) => this.handleLine(line),
      onError: () => this.failConnection(fail("PROTOCOL_ERROR")),
    });
    socket.on("data", (chunk: Buffer) => this.decoder.push(chunk));
    socket.on("close", () => this.failConnection(fail("HUB_UNAVAILABLE")));
    socket.on("error", () => this.failConnection(fail("HUB_UNAVAILABLE")));
  }

  static connect(options: HubIpcClientOptions): Promise<HubIpcClient> {
    return new Promise((resolve, reject) => {
      const timers = options.timers ?? systemTimers;
      const timeoutMs = options.timeoutMs ?? 5000;
      const socket = net.connect(options.pipeName);
      let settled = false;
      const finish = (error: Error | undefined, client?: HubIpcClient) => {
        if (settled) return;
        settled = true;
        timers.clearTimeout(timer);
        if (error) {
          socket.destroy();
          reject(error);
        } else if (client) {
          resolve(client);
        }
      };
      const timer = timers.setTimeout(() => {
        finish(new HubIpcClientError(fail("HUB_UNAVAILABLE")));
      }, timeoutMs);
      socket.once("connect", () => {
        const client = new HubIpcClient(socket, options);
        const hello: ProtocolFrame = {
          type: "hello",
          protocolVersion: PROTOCOL_VERSION,
          token: options.token,
          clientKind: options.clientKind,
          clientInstanceId: options.clientInstanceId ?? randomUUID(),
        };
        const helloPromise = client.expectHello();
        client.writeFrame(hello);
        helloPromise.then(
          () => finish(undefined, client),
          (error: Error) => {
            client.close();
            finish(error);
          },
        );
      });
      socket.once("error", () => {
        finish(new HubIpcClientError(fail("HUB_UNAVAILABLE")));
      });
    });
  }

  get helloResult(): HelloResultFrame | undefined {
    return this.helloResultFrame;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onFrame(listener: (frame: ProtocolFrame) => void): () => void {
    this.frameListeners.push(listener);
    return () => {
      const index = this.frameListeners.indexOf(listener);
      if (index !== -1) this.frameListeners.splice(index, 1);
    };
  }

  onClose(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => undefined;
    }
    this.closeListeners.push(listener);
    return () => {
      const index = this.closeListeners.indexOf(listener);
      if (index !== -1) this.closeListeners.splice(index, 1);
    };
  }

  sendFrame(frame: ProtocolFrame): void {
    if (this.closed) throw new HubIpcClientError(fail("HUB_UNAVAILABLE"));
    this.writeFrame(frame);
  }

  request(
    frame: ProtocolFrame & { requestId: string },
    timeoutMs = this.timeoutMs,
  ): Promise<ProtocolFrame> {
    if (this.closed) return Promise.reject(new HubIpcClientError(fail("HUB_UNAVAILABLE")));
    return new Promise<ProtocolFrame>((resolve, reject) => {
      const timer = this.timers.setTimeout(() => {
        this.pending.delete(frame.requestId);
        reject(new HubIpcClientError(fail("HUB_UNAVAILABLE")));
      }, timeoutMs);
      this.pending.set(frame.requestId, { resolve, reject, timer });
      try {
        this.writeFrame(frame);
      } catch (error) {
        this.pending.delete(frame.requestId);
        this.timers.clearTimeout(timer);
        reject(error instanceof Error ? error : new HubIpcClientError(fail("HUB_UNAVAILABLE")));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.decoder.stop();
    this.socket.destroy();
    this.rejectAll(fail("HUB_UNAVAILABLE"));
    for (const listener of this.closeListeners.splice(0)) {
      try {
        listener();
      } catch {
        // Close listeners must not break teardown.
      }
    }
  }

  private expectHello(): Promise<HelloResultFrame> {
    return new Promise<HelloResultFrame>((resolve, reject) => {
      this.clearHello();
      this.helloResolve = (frame) => {
        this.clearHello();
        resolve(frame);
      };
      this.helloReject = (failure) => {
        this.clearHello();
        reject(new HubIpcClientError(failure));
      };
      this.helloTimer = this.timers.setTimeout(() => {
        const rejecter = this.helloReject;
        this.clearHello();
        rejecter?.(fail("HUB_UNAVAILABLE"));
      }, this.timeoutMs);
    });
  }

  private clearHello(): void {
    if (this.helloTimer !== undefined) {
      this.timers.clearTimeout(this.helloTimer);
      this.helloTimer = undefined;
    }
  }

  private writeFrame(frame: ProtocolFrame): void {
    this.socket.write(`${encodeFrame(frame)}\n`);
  }

  private handleLine(line: Uint8Array): void {
    const parsed = parseFrameText(line);
    if (!parsed.ok) {
      this.failConnection(parsed);
      return;
    }
    const frame = parsed.value;
    if (this.helloResultFrame === undefined) {
      if (frame.type === "hello.result") {
        this.helloResultFrame = frame;
        this.helloResolve?.(frame);
        return;
      }
      if (isErrorFrame(frame)) {
        this.helloReject?.(frame);
        this.failConnection(frame);
        return;
      }
      this.failConnection(fail("PROTOCOL_ERROR"));
      return;
    }
    if (isErrorFrame(frame)) {
      if (frame.requestId !== undefined) {
        const pending = this.pending.get(frame.requestId);
        if (pending) {
          this.pending.delete(frame.requestId);
          this.timers.clearTimeout(pending.timer);
          pending.reject(new HubIpcClientError(frame));
          return;
        }
      } else {
        this.failConnection(frame);
        return;
      }
    }
    if ("requestId" in frame && typeof frame.requestId === "string") {
      const pending = this.pending.get(frame.requestId);
      if (pending) {
        this.pending.delete(frame.requestId);
        this.timers.clearTimeout(pending.timer);
        pending.resolve(frame);
        return;
      }
    }
    for (const listener of [...this.frameListeners]) {
      try {
        listener(frame);
      } catch {
        // Frame listeners must not break the reader.
      }
    }
  }

  private failConnection(failure: FailureEnvelope): void {
    this.decoder.stop();
    if (!this.closed) {
      this.closed = true;
      this.socket.destroy();
      for (const listener of this.closeListeners.splice(0)) {
        try {
          listener();
        } catch {
          // Close listeners must not break teardown.
        }
      }
    }
    if (this.helloReject) {
      const rejecter = this.helloReject;
      this.helloResolve = undefined;
      this.helloReject = undefined;
      this.clearHello();
      rejecter(failure);
    }
    this.rejectAll(failure);
  }

  private rejectAll(failure: FailureEnvelope): void {
    for (const pending of this.pending.values()) {
      this.timers.clearTimeout(pending.timer);
      pending.reject(new HubIpcClientError(failure));
    }
    this.pending.clear();
  }
}
