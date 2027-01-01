import net from "node:net";

import {
  MAX_FRAME_BYTES,
  encodeFrame,
  parseFrameText,
  type Failure,
  type ProtocolFrame,
} from "@dsh-pi-employee/contracts";
import { afterEach, describe, expect, it } from "vitest";

import {
  IpcChannel,
  NdjsonDecoder,
  Win32PipeServer,
  type ClientFrame,
  type TransportConnection,
} from "../src/index.js";

const teardown: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const task of teardown.splice(0).reverse()) {
    try {
      await task();
    } catch {
      // best effort
    }
  }
});

function tempPipeName(label: string): string {
  return `\\\\.\\pipe\\dsh-pi-ipc-${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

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

function connectPipe(pipeName: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipeName);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("connect timed out"));
    }, 5000);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function createLineReader(socket: net.Socket): () => Promise<string> {
  let buffer = "";
  const lines: string[] = [];
  const waiters: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }> = [];
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index === -1) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(line);
      else lines.push(line);
    }
  });
  socket.on("close", () => {
    for (const waiter of waiters.splice(0)) waiter.reject(new Error("socket closed"));
  });
  socket.on("error", () => undefined);
  return () =>
    new Promise<string>((resolve, reject) => {
      const queued = lines.shift();
      if (queued !== undefined) {
        resolve(queued);
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error("timed out reading line"));
      }, 5000);
      waiters.push({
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

function decodeFrameLine(line: string): ProtocolFrame {
  const result = parseFrameText(line);
  if (!result.ok) throw new Error(`response is not a protocol frame: ${result.code}`);
  return result.value;
}

async function createChannelServer(
  options: { token?: string; onFrame?: (frame: ClientFrame) => void } = {},
): Promise<{
  pipeName: string;
  server: Win32PipeServer;
  channels: IpcChannel[];
  frames: ClientFrame[];
  authenticated: number[];
  closed: number[];
}> {
  const pipeName = tempPipeName("channel");
  const server = new Win32PipeServer({ pipeName, acceptPoolSize: 2 });
  const channels: IpcChannel[] = [];
  const frames: ClientFrame[] = [];
  const authenticated: number[] = [];
  const closed: number[] = [];
  teardown.push(() => server.close());
  await server.start((connection: TransportConnection) => {
    const channel: IpcChannel = new IpcChannel(connection, {
      token: options.token ?? "good-token",
      hubInstanceId: "hub-instance-test",
      onAuthenticated: () => {
        authenticated.push(1);
      },
      onFrame: (_channel, frame) => {
        frames.push(frame);
        options.onFrame?.(frame);
      },
      onClose: () => {
        closed.push(1);
      },
    });
    channels.push(channel);
  });
  return { pipeName, server, channels, frames, authenticated, closed };
}

async function expectRejected(
  line: string | Uint8Array,
  expectedCode: string,
  forbiddenText?: string,
): Promise<{ frames: ClientFrame[]; authenticated: number; closed: number }> {
  const { pipeName, frames, authenticated, closed, channels } = await createChannelServer();
  const socket = await connectPipe(pipeName);
  teardown.push(() => {
    socket.destroy();
  });
  const readLine = createLineReader(socket);
  socket.write(line);
  const responseText = await readLine();
  if (forbiddenText) expect(responseText).not.toContain(forbiddenText);
  const frame = decodeFrameLine(responseText);
  expect(frame).toMatchObject({
    type: "error",
    code: expectedCode,
  });
  await waitFor(() => channels[0]?.isClosed === true && closed.length === 1);
  expect(frames).toEqual([]);
  expect(authenticated).toEqual([]);
  expect(closed).toEqual([1]);
  return { frames, authenticated: authenticated.length, closed: closed.length };
}

function helloLine(overrides: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    type: "hello",
    protocolVersion: 1,
    token: "good-token",
    clientKind: "cli",
    clientInstanceId: "client-1",
    ...overrides,
  })}\n`;
}

function expectFailureCode(failure: Failure): void {
  expect(failure.ok).toBe(false);
}

describe("NdjsonDecoder", () => {
  it("reassembles lines split across chunks and emits multiple lines per chunk", () => {
    const lines: string[] = [];
    const errors: Failure[] = [];
    const decoder = new NdjsonDecoder({
      onLine: (line) => lines.push(Buffer.from(line).toString("utf8")),
      onError: (failure) => errors.push(failure),
    });
    const text = Buffer.from("one\ntwo\nthree\n", "utf8");
    decoder.push(text.subarray(0, 2));
    decoder.push(text.subarray(2, 4));
    decoder.push(text.subarray(4));
    expect(lines).toEqual(["one", "two", "three"]);
    expect(errors).toEqual([]);
  });

  it("does not emit an unterminated partial line and stops after oversized frame", () => {
    const lines: string[] = [];
    const errors: Failure[] = [];
    const decoder = new NdjsonDecoder({
      onLine: (line) => lines.push(Buffer.from(line).toString("utf8")),
      onError: (failure) => errors.push(failure),
    });
    decoder.push(Buffer.from("partial", "utf8"));
    expect(lines).toEqual([]);
    decoder.push(Buffer.alloc(MAX_FRAME_BYTES + 1, 0x61));
    expect(errors).toHaveLength(1);
    expectFailureCode(errors[0]!);
    expect(errors[0]!.code).toBe("PROTOCOL_ERROR");
    decoder.push(Buffer.from("\nafter\n", "utf8"));
    expect(lines).toEqual([]);
    expect(errors).toHaveLength(1);
  });
});

describe("IpcChannel authentication on real named windows pipe", () => {
  it("accepts valid hello, replies hello.result, and forwards subsequent client frames", async () => {
    const { pipeName, channels, frames, authenticated, closed } = await createChannelServer();
    const socket = await connectPipe(pipeName);
    teardown.push(() => {
      socket.destroy();
    });
    const readLine = createLineReader(socket);
    socket.write(helloLine());
    const helloResult = decodeFrameLine(await readLine());
    expect(helloResult).toEqual({
      type: "hello.result",
      ok: true,
      protocolVersion: 1,
      hubInstanceId: "hub-instance-test",
    });
    expect(channels[0]!.authenticated).toBe(true);
    expect(channels[0]!.clientKind).toBe("cli");
    expect(authenticated).toEqual([1]);

    const request = { type: "health.request" as const, requestId: "req-1" };
    socket.write(`${encodeFrame(request)}\n`);
    await waitFor(() => frames.length === 1);
    expect(frames[0]).toEqual(request);
    expect(closed).toEqual([]);
    socket.destroy();
    await waitFor(() => closed.length === 1);
  });

  it("rejects a hello without token and closes with PROTOCOL_ERROR", async () => {
    await expectRejected(
      `${JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        clientKind: "cli",
        clientInstanceId: "client-1",
      })}\n`,
      "PROTOCOL_ERROR",
    );
  });

  it("rejects wrong token, wrong version, non-hello first frame, illegal JSON and oversized frame without state change", async () => {
    await expectRejected(
      helloLine({ token: "bad-token-value" }),
      "AUTHENTICATION_FAILED",
      "good-token",
    );
    await expectRejected(helloLine({ protocolVersion: 2 }), "PROTOCOL_VERSION_MISMATCH");
    await expectRejected(
      `${JSON.stringify({ type: "health.request", requestId: "req-1" })}\n`,
      "PROTOCOL_ERROR",
    );
    await expectRejected("{not-json}\n", "PROTOCOL_ERROR");
    await expectRejected(
      `${JSON.stringify({ type: "unknown.frame", requestId: "req-1" })}\n`,
      "PROTOCOL_ERROR",
    );
    await expectRejected(Buffer.alloc(MAX_FRAME_BYTES + 64, 0x61), "PROTOCOL_ERROR");
  });

  it("rejects duplicate hello and server-originated frames after authentication", async () => {
    const { pipeName, channels, frames, closed } = await createChannelServer();
    const socket = await connectPipe(pipeName);
    teardown.push(() => {
      socket.destroy();
    });
    const readLine = createLineReader(socket);
    socket.write(helloLine());
    expect(decodeFrameLine(await readLine()).type).toBe("hello.result");
    socket.write(helloLine());
    const duplicate = decodeFrameLine(await readLine());
    expect(duplicate).toMatchObject({ type: "error", code: "PROTOCOL_ERROR" });
    await waitFor(() => channels[0]!.isClosed && closed.length === 1);
    expect(frames).toEqual([]);

    const second = await createChannelServer();
    const socket2 = await connectPipe(second.pipeName);
    teardown.push(() => {
      socket2.destroy();
    });
    const readLine2 = createLineReader(socket2);
    socket2.write(helloLine());
    expect(decodeFrameLine(await readLine2()).type).toBe("hello.result");
    socket2.write(
      `${JSON.stringify({ type: "hello.result", ok: true, protocolVersion: 1, hubInstanceId: "h" })}\n`,
    );
    const serverFrame = decodeFrameLine(await readLine2());
    expect(serverFrame).toMatchObject({ type: "error", code: "PROTOCOL_ERROR" });
    expect(second.frames).toEqual([]);
  });

  it("handles keepalive-less multiple frames in one write after hello", async () => {
    const { pipeName, frames } = await createChannelServer();
    const socket = await connectPipe(pipeName);
    teardown.push(() => {
      socket.destroy();
    });
    const readLine = createLineReader(socket);
    socket.write(
      `${helloLine()}${encodeFrame({ type: "health.request", requestId: "req-1" })}\n${encodeFrame({ type: "health.request", requestId: "req-2" })}\n`,
    );
    expect(decodeFrameLine(await readLine()).type).toBe("hello.result");
    await waitFor(() => frames.length === 2);
    expect(frames.map((frame) => (frame.type === "health.request" ? frame.requestId : ""))).toEqual(
      ["req-1", "req-2"],
    );
  });
});
