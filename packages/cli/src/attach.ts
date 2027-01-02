import { randomUUID } from "node:crypto";

import {
  ATTACH_QUEUE_LIMIT_BYTES,
  PTY_CHUNK_MAX_BYTES,
  attachOpenedFrameSchema,
  attachRoleChangedFrameSchema,
  attachClosedFrameSchema,
  terminalOutputFrameSchema,
  terminalResizedFrameSchema,
  terminalSnapshotFrameSchema,
  type AttachClosedFrame,
  type AttachOpenFrame,
  type AttachOpenedFrame,
  type AttachRoleChangedFrame,
  type AttachmentRole,
  type TerminalOutputFrame,
  type TerminalResizeFrame,
  type TerminalResizedFrame,
  type TerminalSnapshotFrame,
} from "@dsh-pi-employee/contracts";
import { createDiagnosticLogger, type DiagnosticLogger } from "@dsh-pi-employee/diagnostics";
import {
  HubIpcClient,
  HubIpcClientError,
  readRuntimeFile,
  resolveHubPaths,
} from "@dsh-pi-employee/hub";

import type { CliIo } from "./index.js";

export const ATTACH_HELP = [
  "Usage: dsh-pi attach <thread_id> [--takeover]",
  "",
  "Attach to a live hub-managed PI worker's native TUI.",
  "The first client is Controller; later clients are read-only Observers.",
  "Pass --takeover to explicitly take Controller from the current client.",
  "Press Ctrl+] (including ConPTY Win32 input-mode encoding) to detach.",
  "Detaching never stops the worker.",
  "",
].join("\n");

export interface AttachArgs {
  readonly threadId: string;
  readonly takeover: boolean;
  readonly help: boolean;
}

export function parseAttachArgs(args: readonly string[]): AttachArgs | { readonly error: string } {
  let threadId: string | undefined;
  let takeover = false;
  let help = false;
  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--takeover") {
      takeover = true;
      continue;
    }
    if (arg.startsWith("-")) return { error: `unknown option: ${arg}` };
    if (threadId !== undefined) return { error: "attach accepts exactly one thread_id" };
    threadId = arg;
  }
  if (help) return { threadId: threadId ?? "", takeover, help: true };
  if (threadId === undefined || threadId.length === 0) {
    return { error: "attach requires a thread_id" };
  }
  return { threadId, takeover, help };
}

// XTWINOPS 8 asks an xterm-compatible outer terminal to apply the remote PTY
// geometry. It is terminal output only (never a log or hub input frame), and the
// real PTY redraw at that geometry supplies the new screen contents.
export function terminalGeometrySequence(rows: number, cols: number): string {
  return `\x1b[8;${rows};${cols}t`;
}

export interface TerminalGeometry {
  readonly rows: number;
  readonly cols: number;
}

export type TerminalOutputWrite = "written" | "buffered" | "overflow";

// Windows Terminal can briefly report the requested geometry on a hidden tab
// and then restore its old size. Only paint held bytes once stdout has reported
// the matching geometry across a poll interval rather than reacting to that
// transient resize notification.
export const OUTPUT_GEOMETRY_SETTLE_MS = 50;

// A hidden Windows Terminal tab keeps its old grid dimensions when the remote
// PTY is resized by another Controller. Painting the wide redraw into that
// stale grid leaves the tab visibly corrupted when it is revealed. Hold raw
// terminal bytes until the local terminal reports the remote geometry, then
// replay them in order into the now correctly sized terminal. The same bound
// as the hub attach queue keeps an indefinitely hidden Observer bounded.
export class AttachOutputGate {
  private target: TerminalGeometry;
  private readonly pending: Buffer[] = [];
  private queuedBytes = 0;

  constructor(
    rows: number,
    cols: number,
    private readonly capacityBytes: number = ATTACH_QUEUE_LIMIT_BYTES,
  ) {
    this.target = { rows, cols };
  }

  setTarget(rows: number, cols: number): void {
    if (rows === this.target.rows && cols === this.target.cols) return;
    this.target = { rows, cols };
    // Output held for an older geometry must never be painted into a newer grid.
    // Subsequent hub frames are ordered after this resize and will be held anew.
    this.pending.length = 0;
    this.queuedBytes = 0;
  }

  get bufferedBytes(): number {
    return this.queuedBytes;
  }

  matches(local: TerminalGeometry): boolean {
    return local.rows === this.target.rows && local.cols === this.target.cols;
  }

  private localReady(local: TerminalGeometry | undefined, stable: boolean): boolean {
    // Non-TTY output has no local geometry to reconcile; behave as pass-through.
    return local === undefined || (stable && this.matches(local));
  }

  // Returns the number of bytes written. A zero return means output is still
  // held because the local terminal has not adopted the target geometry yet.
  drain(
    local: TerminalGeometry | undefined,
    sink: (data: Uint8Array) => void,
    stable = true,
  ): number {
    if (this.queuedBytes === 0 || !this.localReady(local, stable)) return 0;
    const chunks = this.pending.splice(0);
    const bytes = this.queuedBytes;
    this.queuedBytes = 0;
    for (const chunk of chunks) sink(chunk);
    return bytes;
  }

  write(
    data: string | Uint8Array,
    local: TerminalGeometry | undefined,
    sink: (data: Uint8Array) => void,
    stable = true,
  ): TerminalOutputWrite {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    if (bytes.length === 0) return "written";
    if (this.queuedBytes === 0 && this.localReady(local, stable)) {
      sink(bytes);
      return "written";
    }
    if (this.queuedBytes + bytes.length > this.capacityBytes) return "overflow";
    this.pending.push(bytes);
    this.queuedBytes += bytes.length;
    return "buffered";
  }
}

export function isDetachKeystroke(raw: string | Uint8Array): boolean {
  const buffer = typeof raw === "string" ? Buffer.from(raw, "latin1") : Buffer.from(raw);
  if (buffer.includes(0x1d)) return true;
  const text = buffer.toString("latin1");
  const esc = String.fromCharCode(0x1b);
  const pattern = new RegExp(`${esc}\\[(\\d+);(\\d+);(\\d+);([01]);(\\d+);(\\d+)_`, "g");
  for (const match of text.matchAll(pattern)) {
    const virtualKey = Number(match[1]);
    const keyDown = Number(match[4]);
    const controlState = Number(match[5]);
    // 221 = VK_OEM_6 (']'); control bits 4/8 = right/left Ctrl still held.
    if (virtualKey === 221 && keyDown === 1 && (controlState & 12) !== 0) return true;
  }
  return false;
}

interface SplitDetachResult {
  readonly detached: boolean;
  readonly forward: Buffer;
  readonly pending: Buffer;
}

function splitDetachInput(buffer: Buffer): SplitDetachResult {
  if (isDetachKeystroke(buffer)) {
    return { detached: true, forward: Buffer.alloc(0), pending: Buffer.alloc(0) };
  }
  const text = buffer.toString("latin1");
  const lastEsc = text.lastIndexOf("\x1b");
  if (lastEsc !== -1) {
    const tail = text.slice(lastEsc);
    const esc = String.fromCharCode(0x1b);
    const tailPattern = new RegExp(`^${esc}\\[[0-9;]*$`);
    if (tail.length > 2 && tail.length <= 64 && tailPattern.test(tail)) {
      const forward = buffer.subarray(0, lastEsc);
      return {
        detached: false,
        forward,
        pending: Buffer.from(buffer.subarray(lastEsc)),
      };
    }
  }
  return { detached: false, forward: buffer, pending: Buffer.alloc(0) };
}

function encodeError(error: unknown): {
  readonly message: string;
  readonly code?: string;
  readonly category?: string;
  readonly retryable?: boolean;
} {
  if (error instanceof HubIpcClientError) {
    return {
      message: `${error.code} - ${error.summary}`,
      code: error.code,
      category: error.category,
      retryable: error.retryable,
    };
  }
  return { message: "attach failed" };
}

function safeLabel(value: string): string {
  return value.replace(/[^A-Za-z0-9_.:@/\\-]/g, "_").slice(0, 160);
}

export async function runAttach(
  args: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): Promise<number> {
  const parsed = parseAttachArgs(args);
  if ("error" in parsed) {
    io.err(`dsh-pi: ${parsed.error}\n`);
    io.err(ATTACH_HELP);
    return 1;
  }
  if (parsed.help) {
    io.out(ATTACH_HELP);
    return 0;
  }

  const paths = resolveHubPaths(env);
  const runtime = readRuntimeFile(paths.runtimeFile);
  if (!runtime) {
    io.err("dsh-pi: attach failed: HUB_UNAVAILABLE - The local hub is unavailable.\n");
    return 1;
  }
  let logger: DiagnosticLogger | undefined;
  try {
    logger = createDiagnosticLogger({ home: paths.home, component: "attach", env });
  } catch {
    logger = undefined;
  }
  const clientInstanceId = logger?.instanceId ?? randomUUID();
  let client: HubIpcClient;
  try {
    client = await HubIpcClient.connect({
      pipeName: runtime.pipeName,
      token: runtime.token,
      clientKind: "attach",
      clientInstanceId,
      timeoutMs: 5000,
    });
  } catch (error) {
    const failure = encodeError(error);
    logger?.warn("attach.connect_failed", {
      clientKind: "attach",
      code: failure.code,
      category: failure.category,
      retryable: failure.retryable,
      ok: false,
    });
    io.err(`dsh-pi: attach failed: ${failure.message}\n`);
    return 1;
  }

  let rawEnabled = false;
  let finished = false;
  let exitCode = 1;
  let role: AttachmentRole = "observer";
  let clientId = "";
  let opened = false;
  let lastSentSize = "";
  let lastLocalGeometryKey = "";
  let lastLocalGeometryChange = Number.NEGATIVE_INFINITY;
  // Assigned when attach.opened arrives, before the first snapshot or output frame.
  // eslint-disable-next-line prefer-const
  let outputGate: AttachOutputGate | undefined;
  let pendingInput: Buffer = Buffer.alloc(0);
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  // Assigned once during setup; cleanup closures run only after setup completes.
  // eslint-disable-next-line prefer-const
  let unsubscribeFrames: (() => void) | undefined;
  // eslint-disable-next-line prefer-const
  let unsubscribeClose: (() => void) | undefined;
  // eslint-disable-next-line prefer-const
  let resizeHandler: (() => void) | undefined;
  // eslint-disable-next-line prefer-const
  let sigwinchHandler: (() => void) | undefined;
  // eslint-disable-next-line prefer-const
  let stdinDataHandler: ((chunk: Buffer | string) => void) | undefined;
  let stdinErrorHandler: (() => void) | undefined;
  // eslint-disable-next-line prefer-const
  let stdoutErrorHandler: (() => void) | undefined;
  let signalHandlers: Array<{ signal: NodeJS.Signals; handler: () => void }> = [];
  let exitHandler: (() => void) | undefined;

  const restoreTerminal = (): void => {
    if (!rawEnabled) return;
    rawEnabled = false;
    try {
      process.stdin.setRawMode?.(false);
    } catch {
      // Terminal may already be gone.
    }
  };

  const cleanup = (): void => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
    try {
      unsubscribeFrames?.();
    } catch {
      // Best-effort cleanup.
    }
    try {
      unsubscribeClose?.();
    } catch {
      // Best-effort cleanup.
    }
    if (resizeHandler) {
      try {
        process.stdout.off("resize", resizeHandler);
      } catch {
        // Ignore.
      }
    }
    if (sigwinchHandler) {
      try {
        process.off("SIGWINCH", sigwinchHandler);
      } catch {
        // Ignore.
      }
    }
    if (stdinDataHandler) {
      try {
        process.stdin.off("data", stdinDataHandler);
      } catch {
        // Ignore.
      }
    }
    if (stdinErrorHandler) {
      try {
        process.stdin.off("error", stdinErrorHandler);
      } catch {
        // Ignore.
      }
    }
    if (stdoutErrorHandler) {
      try {
        process.stdout.off("error", stdoutErrorHandler);
      } catch {
        // Ignore.
      }
    }
    for (const { signal, handler } of signalHandlers) {
      try {
        process.off(signal, handler);
      } catch {
        // Ignore.
      }
    }
    signalHandlers = [];
    if (exitHandler) {
      try {
        process.off("exit", exitHandler);
      } catch {
        // Ignore.
      }
      exitHandler = undefined;
    }
    restoreTerminal();
    try {
      process.stdin.pause();
    } catch {
      // Ignore.
    }
    try {
      client.close();
    } catch {
      // Ignore.
    }
  };

  const finish = (code: number, message?: string): void => {
    if (finished) return;
    finished = true;
    exitCode = code;
    cleanup();
    if (message !== undefined && message.length > 0) {
      try {
        io.err(`${message}\n`);
      } catch {
        // Ignore stderr failures.
      }
    }
    resolveDone(code);
  };

  const detach = (reason: string): void => {
    if (finished) return;
    logger?.info("attach.detached", {
      threadId: parsed.threadId,
      ...(clientId.length > 0 ? { clientId } : {}),
      reason: safeLabel(reason),
      ok: true,
    });
    finish(0, "dsh-pi: detached; the PI worker remains running.");
  };

  const safeStdoutWrite = (data: string | Uint8Array): void => {
    if (finished) return;
    try {
      process.stdout.write(data);
    } catch {
      finish(1, "dsh-pi: attach output failed: HUB_UNAVAILABLE - The local hub is unavailable.");
    }
  };

  const currentSize = (): { readonly cols: number; readonly rows: number } | undefined => {
    const cols = process.stdout.columns;
    const rows = process.stdout.rows;
    if (
      typeof cols !== "number" ||
      typeof rows !== "number" ||
      !Number.isInteger(cols) ||
      !Number.isInteger(rows) ||
      cols < 1 ||
      rows < 1 ||
      cols > 2000 ||
      rows > 2000
    ) {
      return undefined;
    }
    return { cols, rows };
  };

  const noteLocalGeometry = (): void => {
    const local = currentSize();
    if (!local) return;
    const key = `${local.cols}x${local.rows}`;
    if (key === lastLocalGeometryKey) return;
    if (lastLocalGeometryKey.length > 0) lastLocalGeometryChange = Date.now();
    lastLocalGeometryKey = key;
  };

  const localOutputStable = (): boolean =>
    Date.now() - lastLocalGeometryChange >= OUTPUT_GEOMETRY_SETTLE_MS;

  const flushTerminalOutput = (): void => {
    if (finished || !outputGate) return;
    const bytes = outputGate.drain(currentSize(), safeStdoutWrite, localOutputStable());
    if (bytes > 0) {
      logger?.info("attach.output_flushed", {
        threadId: parsed.threadId,
        ...(clientId.length > 0 ? { clientId } : {}),
        bytes,
        ok: true,
      });
    }
  };

  const writeTerminalOutput = (data: string | Uint8Array): void => {
    if (finished || !outputGate) return;
    flushTerminalOutput();
    if (finished) return;
    const result = outputGate.write(data, currentSize(), safeStdoutWrite, localOutputStable());
    if (result === "buffered") {
      logger?.info("attach.output_buffered", {
        threadId: parsed.threadId,
        ...(clientId.length > 0 ? { clientId } : {}),
        bytes: outputGate.bufferedBytes,
        rows: process.stdout.rows,
        cols: process.stdout.columns,
        state: localOutputStable() ? "stable" : "settling",
        ok: true,
      });
    }
    if (result === "overflow") {
      logger?.warn("attach.output_overflow", {
        threadId: parsed.threadId,
        ...(clientId.length > 0 ? { clientId } : {}),
        bytes: outputGate.bufferedBytes,
        maxBytes: ATTACH_QUEUE_LIMIT_BYTES,
        ok: false,
      });
      finish(1, "dsh-pi: attach output failed: local terminal did not adopt the remote size.");
    }
  };

  const maybeResize = (force = false): void => {
    if (finished || !opened || role !== "controller") return;
    const size = currentSize();
    if (!size) return;
    const key = `${size.cols}x${size.rows}`;
    if (!force && key === lastSentSize) return;
    lastSentSize = key;
    const frame: TerminalResizeFrame = {
      type: "terminal.resize",
      threadId: parsed.threadId,
      rows: size.rows,
      cols: size.cols,
    };
    try {
      client.sendFrame(frame);
      logger?.info("attach.resize_sent", {
        threadId: parsed.threadId,
        ...(clientId.length > 0 ? { clientId } : {}),
        rows: size.rows,
        cols: size.cols,
        ok: true,
      });
    } catch {
      finish(1, "dsh-pi: attach connection lost.");
    }
  };

  const handleFrame = (frame: unknown): void => {
    if (finished) return;
    const snapshotParsed = terminalSnapshotFrameSchema.safeParse(frame);
    if (snapshotParsed.success && snapshotParsed.data.threadId === parsed.threadId) {
      const snapshot: TerminalSnapshotFrame = snapshotParsed.data;
      writeTerminalOutput(snapshot.snapshot);
      return;
    }
    const outputParsed = terminalOutputFrameSchema.safeParse(frame);
    if (outputParsed.success && outputParsed.data.threadId === parsed.threadId) {
      const output: TerminalOutputFrame = outputParsed.data;
      writeTerminalOutput(Buffer.from(output.data, "base64"));
      return;
    }
    const resizedParsed = terminalResizedFrameSchema.safeParse(frame);
    if (resizedParsed.success && resizedParsed.data.threadId === parsed.threadId) {
      const resized: TerminalResizedFrame = resizedParsed.data;
      outputGate?.setTarget(resized.rows, resized.cols);
      safeStdoutWrite(terminalGeometrySequence(resized.rows, resized.cols));
      logger?.info("attach.resized", {
        threadId: parsed.threadId,
        ...(clientId.length > 0 ? { clientId } : {}),
        rows: resized.rows,
        cols: resized.cols,
        seq: resized.seq,
        ok: true,
      });
      flushTerminalOutput();
      return;
    }
    const roleParsed = attachRoleChangedFrameSchema.safeParse(frame);
    if (roleParsed.success && roleParsed.data.threadId === parsed.threadId) {
      const changed: AttachRoleChangedFrame = roleParsed.data;
      if (changed.clientId !== clientId) return;
      role = changed.role;
      if (role === "controller") {
        logger?.info("attach.role_changed", {
          threadId: parsed.threadId,
          clientId,
          role,
          reason: changed.reason,
          ok: true,
        });
        maybeResize();
      } else {
        lastSentSize = "";
        logger?.info("attach.role_changed", {
          threadId: parsed.threadId,
          clientId,
          role,
          reason: changed.reason,
          ok: true,
        });
      }
      return;
    }
    const closedParsed = attachClosedFrameSchema.safeParse(frame);
    if (closedParsed.success && closedParsed.data.threadId === parsed.threadId) {
      const closed: AttachClosedFrame = closedParsed.data;
      if (closed.clientId !== clientId) return;
      logger?.warn("attach.closed", {
        threadId: parsed.threadId,
        clientId,
        reason: closed.reason,
        ok: false,
      });
      const code = closed.reason === "client-detached" ? 0 : 1;
      const messages: Record<AttachClosedFrame["reason"], string> = {
        "client-detached": "dsh-pi: detached from the worker.",
        backpressure: "dsh-pi: attach closed: client could not keep up with terminal output.",
        "worker-exited": "dsh-pi: attach closed: PI worker exited.",
        "hub-stopped": "dsh-pi: attach closed: hub stopped.",
        error: "dsh-pi: attach closed because of an error.",
      };
      finish(code, messages[closed.reason]);
      return;
    }
  };

  const onStdinData = (chunk: Buffer | string): void => {
    if (finished) return;
    const raw = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    const combined = pendingInput.length === 0 ? raw : Buffer.concat([pendingInput, raw]);
    const split = splitDetachInput(combined);
    if (split.detached) {
      pendingInput = Buffer.alloc(0);
      detach("ctrl-]");
      return;
    }
    pendingInput = split.pending;
    if (split.forward.length === 0) return;
    if (role !== "controller") return;
    for (let offset = 0; offset < split.forward.length; offset += PTY_CHUNK_MAX_BYTES) {
      const slice = split.forward.subarray(
        offset,
        Math.min(split.forward.length, offset + PTY_CHUNK_MAX_BYTES),
      );
      try {
        client.sendFrame({
          type: "terminal.input",
          threadId: parsed.threadId,
          data: slice.toString("base64"),
        });
      } catch {
        finish(1, "dsh-pi: attach connection lost.");
        return;
      }
    }
  };

  unsubscribeFrames = client.onFrame((frame) => {
    handleFrame(frame);
  });
  unsubscribeClose = client.onClose(() => {
    if (finished) return;
    logger?.warn("attach.disconnected", {
      threadId: parsed.threadId,
      ...(clientId.length > 0 ? { clientId } : {}),
      reason: "connection_closed",
      ok: false,
    });
    finish(1, "dsh-pi: attach connection lost: HUB_UNAVAILABLE - The local hub is unavailable.");
  });

  try {
    if (process.stdin.isTTY) {
      process.stdin.setRawMode?.(true);
      rawEnabled = true;
    }
    process.stdin.resume?.();
  } catch {
    // Piped stdin still works without raw mode.
  }
  stdinDataHandler = onStdinData;
  process.stdin.on("data", onStdinData);
  if (typeof process.stdin.on === "function") {
    stdinErrorHandler = () => finish(1, "dsh-pi: attach input failed.");
    process.stdin.on("error", stdinErrorHandler);
  }
  stdoutErrorHandler = () => finish(1, "dsh-pi: attach output failed.");
  process.stdout.on("error", stdoutErrorHandler);
  resizeHandler = () => {
    noteLocalGeometry();
    maybeResize();
    flushTerminalOutput();
  };
  process.stdout.on("resize", resizeHandler);
  sigwinchHandler = () => {
    noteLocalGeometry();
    maybeResize();
    flushTerminalOutput();
  };
  try {
    process.on("SIGWINCH", sigwinchHandler);
  } catch {
    // Not available on all platforms.
  }
  pollTimer = setInterval(() => {
    noteLocalGeometry();
    maybeResize();
    flushTerminalOutput();
  }, 100);
  pollTimer.unref?.();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const handler = (): void => {
      logger?.info("attach.signal", {
        threadId: parsed.threadId,
        ...(clientId.length > 0 ? { clientId } : {}),
        reason: signal,
        ok: true,
      });
      finish(signal === "SIGINT" ? 0 : 1);
    };
    signalHandlers.push({ signal, handler });
    process.on(signal, handler);
  }
  exitHandler = () => restoreTerminal();
  process.on("exit", exitHandler);

  const openRequestId = randomUUID();
  const openFrame: AttachOpenFrame = {
    type: "attach.open",
    requestId: openRequestId,
    threadId: parsed.threadId,
    ...(parsed.takeover ? { takeover: true } : {}),
  };
  let openResponse: unknown;
  try {
    openResponse = await client.request(openFrame, 5000);
  } catch (error) {
    if (finished) return exitCode;
    const failure = encodeError(error);
    logger?.warn("attach.open_failed", {
      threadId: parsed.threadId,
      code: failure.code,
      category: failure.category,
      retryable: failure.retryable,
      ok: false,
    });
    finish(1, `dsh-pi: attach failed: ${failure.message}`);
    return await done;
  }
  const openedParsed = attachOpenedFrameSchema.safeParse(openResponse);
  if (!openedParsed.success) {
    finish(1, "dsh-pi: attach failed: PROTOCOL_ERROR - Protocol message is invalid.");
    return await done;
  }
  const openedFrame: AttachOpenedFrame = openedParsed.data;
  clientId = openedFrame.clientId;
  opened = true;
  role = openedFrame.role;
  outputGate = new AttachOutputGate(openedFrame.rows, openedFrame.cols);
  logger?.info("attach.opened", {
    threadId: parsed.threadId,
    clientId,
    role,
    rows: openedFrame.rows,
    cols: openedFrame.cols,
    ok: true,
  });
  if (role === "controller") {
    maybeResize();
  } else {
    // An Observer joins a screen already sized by the worker/Controller. Ask the
    // local emulator to adopt that geometry before subsequent output arrives.
    safeStdoutWrite(terminalGeometrySequence(openedFrame.rows, openedFrame.cols));
  }

  return await done;
}
