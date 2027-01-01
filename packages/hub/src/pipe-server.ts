import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

import type { TransportConnection, TransportServer } from "./transport.js";
import {
  closeHandle,
  currentUserProtectedSddl,
  getCurrentUserSid,
  isWindows,
  pipeCancelIo,
  pipeInfoFlags,
  pipePeekConnected,
  queryHandleSecuritySddl,
  type Win32Handle,
} from "./win32.js";

export function deterministicHubPipeName(userSid: string = getCurrentUserSid()): string {
  const hash = createHash("sha256").update(userSid).digest("hex").slice(0, 24);
  return `\\\\.\\pipe\\dsh-pi-employee-${hash}`;
}

export class PipeAlreadyRunningError extends Error {
  constructor() {
    super("a hub pipe listener already exists for this user");
    this.name = "PipeAlreadyRunningError";
  }
}

export interface Win32PipeServerOptions {
  readonly pipeName?: string;
  readonly sddl?: string;
  readonly maxInstances?: number;
  readonly acceptPoolSize?: number;
}

const PIPE_WORKER_SOURCE = String.raw`
(() => {
const { parentPort, workerData } = require("node:worker_threads");
const koffi = require(workerData.koffiPath);
const kernel32 = koffi.load("kernel32.dll");
const advapi32 = koffi.load("advapi32.dll");
const SECURITY_ATTRIBUTES = koffi.struct("SECURITY_ATTRIBUTES", {
  nLength: "uint32_t",
  lpSecurityDescriptor: "void *",
  bInheritHandle: "int"
});
const OVERLAPPED = koffi.struct("OVERLAPPED", {
  Internal: "uintptr_t",
  InternalHigh: "uintptr_t",
  Offset: "uint32_t",
  OffsetHigh: "uint32_t",
  hEvent: "void *"
});
const ConvertSD = advapi32.func("bool __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(const char16_t *sddl, uint32_t rev, _Out_ void **sd, _Out_ uint32_t *size)");
const CreateNamedPipeW = kernel32.func("void * __stdcall CreateNamedPipeW(const char16_t *name, uint32_t openMode, uint32_t pipeMode, uint32_t maxInstances, uint32_t outBuffer, uint32_t inBuffer, uint32_t defaultTimeout, _In_ SECURITY_ATTRIBUTES *sa)");
const ConnectNamedPipe = kernel32.func("bool __stdcall ConnectNamedPipe(void *h, void *overlapped)");
const ReadFile = kernel32.func("bool __stdcall ReadFile(void *h, void *buf, uint32_t n, _Out_ uint32_t *read, void *overlapped)");
const WriteFile = kernel32.func("bool __stdcall WriteFile(void *h, void *buf, uint32_t n, _Out_ uint32_t *written, void *overlapped)");
const CloseHandle = kernel32.func("bool __stdcall CloseHandle(void *h)");
const CreateEventW = kernel32.func("void * __stdcall CreateEventW(void *sa, bool manualReset, bool initialState, const char16_t *name)");
const WaitForSingleObject = kernel32.func("uint32_t __stdcall WaitForSingleObject(void *h, uint32_t ms)");
const GetOverlappedResult = kernel32.func("bool __stdcall GetOverlappedResult(void *h, void *ov, _Out_ uint32_t *bytes, bool wait)");
const GetLastError = kernel32.func("uint32_t __stdcall GetLastError()");
const LocalFree = kernel32.func("void * __stdcall LocalFree(void *h)");

function makeOverlapped(event) {
  const ptr = koffi.alloc(OVERLAPPED, 1);
  koffi.encode(ptr, OVERLAPPED, { Internal: 0n, InternalHigh: 0n, Offset: 0, OffsetHigh: 0, hEvent: event });
  return ptr;
}
function overlappedOp(handle, event, ov, start) {
  koffi.encode(ov, OVERLAPPED, { Internal: 0n, InternalHigh: 0n, Offset: 0, OffsetHigh: 0, hEvent: event });
  const bytes = [0];
  if (start(bytes)) return { ok: true, bytes: bytes[0], err: 0 };
  const err = GetLastError();
  if (err !== 997) return { ok: false, bytes: 0, err };
  const waited = WaitForSingleObject(event, 0xFFFFFFFF);
  if (waited !== 0) return { ok: false, bytes: 0, err: 10000 + waited };
  if (!GetOverlappedResult(handle, ov, bytes, false)) {
    return { ok: false, bytes: bytes[0], err: GetLastError() };
  }
  return { ok: true, bytes: bytes[0], err: 0 };
}

if (workerData.role === "acceptor") {
  const sd = [null];
  const size = [0];
  if (!ConvertSD(workerData.sddl, 1, sd, size)) {
    parentPort.postMessage({ event: "error", err: GetLastError() });
    return;
  }
  const sa = { nLength: koffi.sizeof(SECURITY_ATTRIBUTES), lpSecurityDescriptor: sd[0], bInheritHandle: 0 };
  const event = CreateEventW(null, false, false, null);
  const ov = makeOverlapped(event);
  const stop = new Int32Array(workerData.stopBuffer);
  let firstInstance = workerData.firstInstance === true;
  for (;;) {
    const openMode = 0x3 | 0x40000000 | (firstInstance ? 0x80000 : 0);
    firstInstance = false;
    const handle = CreateNamedPipeW(
      workerData.pipeName,
      openMode,
      0x8,
      workerData.maxInstances,
      65536,
      65536,
      0,
      sa
    );
    if (!handle || handle === 0n || handle === 0xffffffffffffffffn) {
      parentPort.postMessage({ event: "error", err: GetLastError() });
      break;
    }
    parentPort.postMessage({ event: "listening", handle });
    const result = overlappedOp(handle, event, ov, (bytes) => ConnectNamedPipe(handle, ov));
    if (!result.ok && result.err !== 535) {
      if (Atomics.load(stop, 0) !== 0) {
        parentPort.postMessage({ event: "released", handle });
        CloseHandle(handle);
        break;
      }
      parentPort.postMessage({ event: "released", handle });
      parentPort.postMessage({ event: "error", err: result.err });
      CloseHandle(handle);
      break;
    }
    if (Atomics.load(stop, 0) !== 0) {
      parentPort.postMessage({ event: "released", handle });
      CloseHandle(handle);
      break;
    }
    parentPort.postMessage({ event: "accepted", handle });
  }
  CloseHandle(event);
  koffi.free(ov);
} else if (workerData.role === "reader") {
  const handle = workerData.handle;
  const event = CreateEventW(null, false, false, null);
  const ov = makeOverlapped(event);
  for (;;) {
    const buffer = Buffer.allocUnsafe(65536);
    const result = overlappedOp(handle, event, ov, (bytes) =>
      ReadFile(handle, buffer, buffer.length, bytes, ov)
    );
    if (Atomics.load(new Int32Array(workerData.stopBuffer), 0) !== 0) break;
    if (!result.ok || result.bytes <= 0) {
      parentPort.postMessage({ event: "closed", err: result.err });
      break;
    }
    const copy = new Uint8Array(result.bytes);
    copy.set(buffer.subarray(0, result.bytes));
    parentPort.postMessage({ event: "data", data: copy }, [copy.buffer]);
  }
  CloseHandle(event);
  koffi.free(ov);
} else if (workerData.role === "writer") {
  const handle = workerData.handle;
  const event = CreateEventW(null, false, false, null);
  const ov = makeOverlapped(event);
  parentPort.on("message", (message) => {
    if (message.type === "close") {
      CloseHandle(event);
      koffi.free(ov);
      process.exit(0);
    }
    if (message.type === "write") {
      if (Atomics.load(new Int32Array(workerData.stopBuffer), 0) !== 0) {
        CloseHandle(event);
        koffi.free(ov);
        process.exit(0);
      }
      const buffer = Buffer.from(message.data);
      const result = overlappedOp(handle, event, ov, (bytes) =>
        WriteFile(handle, buffer, buffer.length, bytes, ov)
      );
      if (Atomics.load(new Int32Array(workerData.stopBuffer), 0) !== 0) {
        CloseHandle(event);
        koffi.free(ov);
        process.exit(0);
      }
      if (!result.ok || result.bytes !== buffer.length) {
        parentPort.postMessage({
          event: "write_error",
          id: message.id,
          err: result.err
        });
        return;
      }
      parentPort.postMessage({ event: "written", id: message.id });
    }
  });
  parentPort.postMessage({ event: "ready" });
}
})();
`;

interface PendingWrite {
  readonly id: number;
  readonly data: Uint8Array;
}

class Win32PipeConnection implements TransportConnection {
  readonly id = randomUUID();
  private readonly server: Win32PipeServer;
  private readonly handle: Win32Handle;
  private readonly stopBuffer = new SharedArrayBuffer(4);
  private readonly stopView = new Int32Array(this.stopBuffer);
  private cancelTimer: NodeJS.Timeout | undefined;
  private readonly dataListeners: Array<(chunk: Uint8Array) => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly drainListeners: Array<() => void> = [];
  private readonly pendingData: Uint8Array[] = [];
  private readonly writeQueue: PendingWrite[] = [];
  private reader: Worker | undefined;
  private writer: Worker | undefined;
  private writerReady = false;
  private writerBusy = false;
  private writeCounter = 0;
  private currentWrite: PendingWrite | undefined;
  private buffered = 0;
  private started = false;
  private closing = false;
  private closed = false;
  private workersExited = 0;

  constructor(server: Win32PipeServer, handle: Win32Handle) {
    this.server = server;
    this.handle = handle;
  }

  get bufferedBytes(): number {
    return this.buffered;
  }

  onData(listener: (chunk: Uint8Array) => void): void {
    this.dataListeners.push(listener);
    if (this.pendingData.length > 0) {
      for (const chunk of this.pendingData.splice(0)) listener(chunk);
    }
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
    if (this.closed) listener();
  }

  onDrain(listener: () => void): void {
    this.drainListeners.push(listener);
  }

  start(): void {
    if (this.started || this.closing || this.closed) return;
    this.started = true;
    const koffiPath = createRequire(import.meta.url).resolve("koffi");
    this.reader = new Worker(PIPE_WORKER_SOURCE, {
      eval: true,
      workerData: {
        role: "reader",
        handle: this.handle,
        koffiPath,
        stopBuffer: this.stopBuffer,
      },
    });
    this.writer = new Worker(PIPE_WORKER_SOURCE, {
      eval: true,
      workerData: {
        role: "writer",
        handle: this.handle,
        koffiPath,
        stopBuffer: this.stopBuffer,
      },
    });
    this.reader.on("message", (message: Record<string, unknown>) => {
      this.onReaderMessage(message);
    });
    this.reader.on("error", () => this.initiateClose());
    this.reader.on("exit", () => this.onWorkerExit());
    this.writer.on("message", (message: Record<string, unknown>) => {
      this.onWriterMessage(message);
    });
    this.writer.on("error", () => this.initiateClose());
    this.writer.on("exit", () => this.onWorkerExit());
  }

  write(data: Uint8Array): boolean {
    if (this.closed || this.closing) return false;
    const copy = new Uint8Array(data);
    if (copy.length === 0) return this.buffered === 0;
    this.writeQueue.push({ id: ++this.writeCounter, data: copy });
    this.buffered += copy.length;
    this.pumpWrites();
    return this.buffered === 0;
  }

  close(): void {
    this.initiateClose();
  }

  private onReaderMessage(message: Record<string, unknown>): void {
    if (this.closed || this.closing) return;
    if (message.event === "data" && message.data instanceof Uint8Array) {
      const chunk = new Uint8Array(message.data);
      try {
        if (this.dataListeners.length === 0) {
          this.pendingData.push(chunk);
        } else {
          for (const listener of this.dataListeners) listener(chunk);
        }
      } catch {
        this.initiateClose();
      }
      return;
    }
    if (message.event === "closed") {
      this.initiateClose();
    }
  }

  private onWriterMessage(message: Record<string, unknown>): void {
    if (this.closed) return;
    if (message.event === "ready") {
      this.writerReady = true;
      if (this.closing) {
        try {
          this.writer?.postMessage({ type: "close" });
        } catch {
          // Writer may already be gone.
        }
        return;
      }
      this.pumpWrites();
      return;
    }
    if (message.event === "written") {
      this.writerBusy = false;
      if (this.currentWrite && message.id === this.currentWrite.id) {
        this.buffered -= this.currentWrite.data.length;
        this.currentWrite = undefined;
      }
      if (this.buffered <= 0 && this.writeQueue.length === 0 && !this.closing) {
        for (const listener of this.drainListeners) listener();
      }
      this.pumpWrites();
      return;
    }
    if (message.event === "write_error") {
      this.initiateClose();
    }
  }

  private pumpWrites(): void {
    if (this.closing || this.closed || this.writerBusy || !this.writerReady) return;
    const next = this.writeQueue.shift();
    if (!next) return;
    this.writerBusy = true;
    this.currentWrite = next;
    try {
      this.writer?.postMessage({ type: "write", id: next.id, data: next.data });
    } catch {
      this.initiateClose();
    }
  }

  private initiateClose(): void {
    if (this.closing || this.closed) return;
    this.closing = true;
    Atomics.store(this.stopView, 0, 1);
    try {
      pipeCancelIo(this.handle);
    } catch {
      // The handle may already be gone.
    }
    this.cancelTimer = setInterval(() => {
      if (this.closed) return;
      try {
        pipeCancelIo(this.handle);
      } catch {
        // Ignore.
      }
    }, 10);
    this.cancelTimer.unref();
    if (this.writerReady) {
      try {
        this.writer?.postMessage({ type: "close" });
      } catch {
        // Writer may already be gone.
      }
    }
    if (!this.started) {
      this.finalizeClose();
      return;
    }
    // If workers do not exit promptly after cancel, terminate them.
    setTimeout(() => {
      if (this.closed) return;
      this.reader?.terminate().catch(() => undefined);
      this.writer?.terminate().catch(() => undefined);
    }, 1000).unref();
  }

  private onWorkerExit(): void {
    this.workersExited += 1;
    if (this.closing && this.workersExited >= 2) {
      this.finalizeClose();
    }
  }

  private finalizeClose(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.cancelTimer) {
      clearInterval(this.cancelTimer);
      this.cancelTimer = undefined;
    }
    this.writeQueue.length = 0;
    this.currentWrite = undefined;
    this.buffered = 0;
    closeHandle(this.handle);
    this.server.removeConnection(this);
    for (const listener of this.closeListeners) {
      try {
        listener();
      } catch {
        // Close callbacks must not break teardown.
      }
    }
  }
}

export class Win32PipeServer implements TransportServer {
  readonly pipeName: string;
  private readonly sddl: string;
  private readonly maxInstances: number;
  private readonly acceptPoolSize: number;
  private readonly pending = new Set<Win32Handle>();
  private readonly connections = new Set<Win32PipeConnection>();
  private readonly acceptors: Worker[] = [];
  private readonly stopBuffer = new SharedArrayBuffer(4);
  private readonly stopView = new Int32Array(this.stopBuffer);
  private onConnection: ((connection: TransportConnection) => void) | undefined;
  private cancelTimer: NodeJS.Timeout | undefined;
  private started = false;
  private closing = false;
  private closePromise: Promise<void> | undefined;
  private closeWaiters: Array<() => void> = [];

  constructor(options: Win32PipeServerOptions = {}) {
    if (!isWindows()) {
      throw new Error("Win32 named pipe transport requires Windows");
    }
    this.pipeName = options.pipeName ?? deterministicHubPipeName();
    this.sddl = options.sddl ?? currentUserProtectedSddl();
    this.maxInstances = options.maxInstances ?? 64;
    this.acceptPoolSize = options.acceptPoolSize ?? 2;
  }

  async start(onConnection: (connection: TransportConnection) => void): Promise<void> {
    if (this.started) throw new Error("pipe server already started");
    if (this.closing) throw new Error("pipe server is closed");
    this.onConnection = onConnection;
    this.started = true;
    try {
      await this.spawnAcceptor(true);
      const rest: Array<Promise<void>> = [];
      for (let index = 1; index < this.acceptPoolSize; index += 1) {
        rest.push(this.spawnAcceptor(false));
      }
      await Promise.all(rest);
    } catch (error) {
      this.started = false;
      Atomics.store(this.stopView, 0, 1);
      for (const handle of [...this.pending]) pipeCancelIo(handle);
      await Promise.all(
        this.acceptors.map((worker) =>
          worker
            .terminate()
            .then(() => undefined)
            .catch(() => undefined),
        ),
      );
      this.pending.clear();
      throw error;
    }
  }

  querySecuritySddl(): string {
    const handle = this.pending.values().next().value;
    if (handle === undefined) {
      throw new Error("no listening pipe instance available");
    }
    return queryHandleSecuritySddl(handle, 6);
  }

  queryPipeFlags(): number | undefined {
    const handle = this.pending.values().next().value;
    if (handle === undefined) return undefined;
    return pipeInfoFlags(handle);
  }

  removeConnection(connection: Win32PipeConnection): void {
    this.connections.delete(connection);
    this.checkClosed();
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.started = false;
    Atomics.store(this.stopView, 0, 1);
    for (const handle of [...this.pending]) {
      pipeCancelIo(handle);
    }
    this.cancelTimer = setInterval(() => {
      if (this.closeWaiters.length === 0) {
        if (this.cancelTimer) clearInterval(this.cancelTimer);
        this.cancelTimer = undefined;
        return;
      }
      for (const handle of [...this.pending]) {
        try {
          pipeCancelIo(handle);
        } catch {
          // Ignore.
        }
      }
    }, 10);
    this.cancelTimer.unref();
    for (const connection of [...this.connections]) {
      connection.close();
    }
    this.closePromise = new Promise((resolve) => {
      this.closeWaiters.push(resolve);
      this.checkClosed();
    });
    return this.closePromise;
  }

  private spawnAcceptor(firstInstance: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const koffiPath = createRequire(import.meta.url).resolve("koffi");
      const worker = new Worker(PIPE_WORKER_SOURCE, {
        eval: true,
        workerData: {
          role: "acceptor",
          pipeName: this.pipeName,
          sddl: this.sddl,
          koffiPath,
          firstInstance,
          maxInstances: this.maxInstances,
          stopBuffer: this.stopBuffer,
        },
      });
      this.acceptors.push(worker);
      let settled = false;
      worker.on("message", (message: Record<string, unknown>) => {
        if (message.event === "listening" && typeof message.handle === "bigint") {
          this.pending.add(message.handle);
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }
        if (message.event === "accepted" && typeof message.handle === "bigint") {
          this.handleAccepted(message.handle);
          return;
        }
        if (message.event === "released" && typeof message.handle === "bigint") {
          this.pending.delete(message.handle);
          this.checkClosed();
          return;
        }
        if (message.event === "error") {
          const code = typeof message.err === "number" ? message.err : 0;
          if (!settled) {
            settled = true;
            if (code === 5 || code === 231) reject(new PipeAlreadyRunningError());
            else reject(new Error(`CreateNamedPipeW failed (${code})`));
          }
        }
      });
      worker.on("error", (error) => {
        if (!settled) {
          settled = true;
          reject(error instanceof Error ? error : new Error("acceptor worker error"));
        }
      });
      worker.on("exit", () => {
        if (!settled) {
          settled = true;
          if (firstInstance && this.closing) reject(new Error("pipe server closed"));
          else reject(new Error("acceptor worker exited before listening"));
        }
        this.checkClosed();
      });
    });
  }

  private handleAccepted(handle: Win32Handle): void {
    this.pending.delete(handle);
    if (this.closing) {
      closeHandle(handle);
      this.checkClosed();
      return;
    }
    if (!pipePeekConnected(handle)) {
      closeHandle(handle);
      return;
    }
    const connection = new Win32PipeConnection(this, handle);
    this.connections.add(connection);
    try {
      this.onConnection?.(connection);
      connection.start();
    } catch {
      connection.close();
    }
  }

  private checkClosed(): void {
    if (!this.closing) return;
    const acceptorsRunning = this.acceptors.some((worker) => worker.threadId !== -1);
    if (this.pending.size > 0 || this.connections.size > 0 || acceptorsRunning) return;
    if (this.cancelTimer) {
      clearInterval(this.cancelTimer);
      this.cancelTimer = undefined;
    }
    const waiters = this.closeWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}
