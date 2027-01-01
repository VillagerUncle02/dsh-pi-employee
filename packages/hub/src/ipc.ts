import { createHash, timingSafeEqual } from "node:crypto";

import {
  CLIENT_FRAME_TYPES,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  encodeFrame,
  fail,
  failureFromUnknown,
  parseFrameText,
  type ClientFrameType,
  type Failure,
  type HelloFrame,
  type ProtocolFrame,
} from "@dsh-pi-employee/contracts";

import type { TransportConnection } from "./transport.js";

export type ClientFrame = Extract<ProtocolFrame, { type: ClientFrameType }>;

const CLIENT_FRAME_TYPE_SET = new Set<string>(CLIENT_FRAME_TYPES);

export interface NdjsonDecoderHandlers {
  onLine(line: Uint8Array): void;
  onError(failure: Failure): void;
}

export class NdjsonDecoder {
  private readonly chunks: Buffer[] = [];
  private buffered = 0;
  private failed = false;
  private stopped = false;

  constructor(private readonly handlers: NdjsonDecoderHandlers) {}

  push(chunk: Uint8Array): void {
    if (this.failed || this.stopped) return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < buffer.length) {
      const newline = buffer.indexOf(0x0a, start);
      const end = newline === -1 ? buffer.length : newline;
      const segment = buffer.subarray(start, end);
      if (segment.length > 0) {
        this.chunks.push(segment);
        this.buffered += segment.length;
      }
      if (this.buffered > MAX_FRAME_BYTES) {
        this.failed = true;
        this.chunks.length = 0;
        this.buffered = 0;
        this.handlers.onError(fail("PROTOCOL_ERROR", { issue: "frame_too_large" }));
        return;
      }
      if (newline === -1) return;
      const line =
        this.chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(this.chunks, this.buffered);
      this.chunks.length = 0;
      this.buffered = 0;
      this.handlers.onLine(line);
      if (this.stopped) return;
      start = newline + 1;
    }
  }

  stop(): void {
    this.stopped = true;
    this.chunks.length = 0;
    this.buffered = 0;
  }
}

export interface IpcChannelOptions {
  readonly token: string;
  readonly hubInstanceId: string;
  readonly onFrame: (channel: IpcChannel, frame: ClientFrame) => void;
  readonly onAuthenticated?: (channel: IpcChannel, hello: HelloFrame) => void;
  readonly onClose?: (channel: IpcChannel) => void;
}

function tokensEqual(provided: string, expected: string): boolean {
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export class IpcChannel {
  readonly id: string;
  readonly transport: TransportConnection;
  private readonly options: IpcChannelOptions;
  private readonly decoder: NdjsonDecoder;
  private helloFrame: HelloFrame | undefined;
  private closing = false;
  private closed = false;

  constructor(transport: TransportConnection, options: IpcChannelOptions) {
    this.id = transport.id;
    this.transport = transport;
    this.options = options;
    this.decoder = new NdjsonDecoder({
      onLine: (line) => this.handleLine(line),
      onError: (failure) => this.rejectAndClose(failure),
    });
    transport.onData((chunk) => this.decoder.push(chunk));
    transport.onClose(() => this.handleTransportClose());
  }

  get authenticated(): boolean {
    return this.helloFrame !== undefined;
  }

  get hello(): HelloFrame | undefined {
    return this.helloFrame;
  }

  get clientKind(): HelloFrame["clientKind"] | undefined {
    return this.helloFrame?.clientKind;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  sendFrame(frame: ProtocolFrame): boolean {
    if (this.closed) return false;
    const encoded = Buffer.from(encodeFrame(frame), "utf8");
    if (encoded.length > MAX_FRAME_BYTES) return false;
    const line = Buffer.allocUnsafe(encoded.length + 1);
    encoded.copy(line, 0);
    line[encoded.length] = 0x0a;
    this.transport.write(line);
    return true;
  }

  sendFailure(failure: Failure, requestId?: string): boolean {
    const frame: ProtocolFrame = {
      type: "error",
      ...(requestId !== undefined ? { requestId } : {}),
      code: failure.code,
      category: failure.category,
      retryable: failure.retryable,
      summary: failure.summary,
    };
    return this.sendFrame(frame);
  }

  close(): void {
    if (this.closing || this.closed) return;
    this.closing = true;
    this.decoder.stop();
    this.transport.close();
  }

  private handleLine(line: Uint8Array): void {
    if (this.closing || this.closed) return;
    const parsed = parseFrameText(line);
    if (!parsed.ok) {
      this.rejectAndClose(parsed);
      return;
    }
    const frame = parsed.value;
    if (this.helloFrame === undefined) {
      if (frame.type !== "hello") {
        this.rejectAndClose(fail("PROTOCOL_ERROR", { issue: "hello_required" }));
        return;
      }
      if (!tokensEqual(frame.token, this.options.token)) {
        this.rejectAndClose(fail("AUTHENTICATION_FAILED"));
        return;
      }
      this.helloFrame = frame;
      if (
        !this.sendFrame({
          type: "hello.result",
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          hubInstanceId: this.options.hubInstanceId,
        })
      ) {
        this.close();
        return;
      }
      try {
        this.options.onAuthenticated?.(this, frame);
      } catch (error) {
        this.sendFailure(failureFromUnknown(error));
      }
      return;
    }
    if (!CLIENT_FRAME_TYPE_SET.has(frame.type) || frame.type === "hello") {
      this.rejectAndClose(fail("PROTOCOL_ERROR", { issue: "unexpected_frame" }));
      return;
    }
    try {
      this.options.onFrame(this, frame as ClientFrame);
    } catch (error) {
      this.sendFailure(failureFromUnknown(error));
    }
  }

  private rejectAndClose(failure: Failure): void {
    if (this.closing || this.closed) return;
    const sent = this.sendFailure(failure);
    this.closing = true;
    this.decoder.stop();
    if (!sent || this.transport.bufferedBytes === 0) {
      this.transport.close();
      return;
    }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      this.transport.close();
    };
    const timer = setTimeout(finish, 200);
    timer.unref();
    this.transport.onDrain(finish);
  }

  private handleTransportClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    this.decoder.stop();
    this.options.onClose?.(this);
  }
}
