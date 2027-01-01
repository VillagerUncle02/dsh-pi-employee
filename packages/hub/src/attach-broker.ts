import { randomUUID } from "node:crypto";

import {
  ATTACH_QUEUE_LIMIT_BYTES,
  MAX_FRAME_BYTES,
  attachOpenFrameSchema,
  controllerTakeoverFrameSchema,
  encodeFrame,
  fail,
  terminalInputFrameSchema,
  terminalResizeFrameSchema,
  type AttachClosedFrame,
  type AttachOpenFrame,
  type AttachOpenedFrame,
  type AttachRoleChangedFrame,
  type AttachmentRole,
  type ControllerTakeoverFrame,
  type Failure,
  type ProtocolFrame,
  type TerminalInputFrame,
  type TerminalOutputFrame,
  type TerminalResizeFrame,
  type TerminalResizedFrame,
  type TerminalSnapshotFrame,
} from "@dsh-pi-employee/contracts";
import type { DiagnosticLogger, SafeLogFields } from "@dsh-pi-employee/diagnostics";

import type { HubRepository } from "./repository.js";
import type { HubRouter, RouteContext, RouterConnection } from "./router.js";
import type { TerminalMirrorSnapshot } from "./terminal-mirror.js";
import type { WorkerManager } from "./worker-manager.js";

export interface AttachBrokerOptions {
  readonly repository: HubRepository;
  readonly router: HubRouter;
  readonly workerManager: WorkerManager;
  readonly logger?: DiagnosticLogger;
}

type CloseReason = AttachClosedFrame["reason"];
type RoleReason = AttachRoleChangedFrame["reason"];

interface BufferedTailItem {
  readonly kind: "output" | "resized";
  readonly seq: number;
  readonly frame: TerminalOutputFrame | TerminalResizedFrame;
  readonly bytes: number;
}

function encodeFrameLine(frame: ProtocolFrame): {
  readonly line: Buffer;
  readonly bytes: number;
  readonly jsonBytes: number;
} {
  const encoded = Buffer.from(encodeFrame(frame), "utf8");
  const line = Buffer.allocUnsafe(encoded.length + 1);
  encoded.copy(line, 0);
  line[encoded.length] = 0x0a;
  return { line, bytes: line.length, jsonBytes: encoded.length };
}

function transportBufferedBytes(connection: RouterConnection): number {
  try {
    const value = connection.channel.transport.bufferedBytes;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

class AttachClient {
  readonly id: string;
  readonly threadId: string;
  readonly connection: RouterConnection;
  readonly clientInstanceId: string;
  role: AttachmentRole = "observer";
  opening = true;
  closed = false;
  controllerReleased = false;
  private readonly broker: AttachBroker;
  private readonly queue: Buffer[] = [];
  private queueBytes = 0;
  private waitingDrain = false;
  private inFlightBytes = 0;
  private tail: BufferedTailItem[] = [];
  private tailBytes = 0;
  private unsubscribeClose: (() => void) | undefined;

  constructor(
    broker: AttachBroker,
    connection: RouterConnection,
    threadId: string,
    clientId: string,
  ) {
    this.broker = broker;
    this.connection = connection;
    this.threadId = threadId;
    this.id = clientId;
    this.clientInstanceId = connection.clientInstanceId;
    try {
      const transport = connection.channel.transport;
      const listener = (): void => {
        this.waitingDrain = false;
        this.inFlightBytes = 0;
        this.pump();
      };
      // TransportConnection has no unsubscribe for drain; keep one stable listener.
      transport.onDrain(listener);
    } catch {
      // Drain observation is best effort for non-standard transports.
    }
    this.unsubscribeClose = connection.onClose(() => {
      this.closed = true;
      this.queue.length = 0;
      this.queueBytes = 0;
      this.tail = [];
      this.tailBytes = 0;
      this.broker.handleClientConnectionClosed(this);
    });
  }

  get transport() {
    return this.connection.channel.transport;
  }

  get bufferedForLimit(): number {
    return Math.max(this.inFlightBytes, transportBufferedBytes(this.connection));
  }

  get tailLimitExceeded(): boolean {
    return this.tailBytes > ATTACH_QUEUE_LIMIT_BYTES;
  }

  get bufferedTailBytes(): number {
    return this.tailBytes;
  }

  dispose(): void {
    this.closed = true;
    this.queue.length = 0;
    this.queueBytes = 0;
    this.tail = [];
    this.tailBytes = 0;
    try {
      this.unsubscribeClose?.();
    } catch {
      // Best-effort cleanup.
    }
    this.unsubscribeClose = undefined;
  }

  bufferTail(kind: BufferedTailItem["kind"], seq: number, frame: BufferedTailItem["frame"]): void {
    if (this.closed) return;
    const encoded = encodeFrameLine(frame);
    this.tail.push({ kind, seq, frame, bytes: encoded.bytes });
    this.tailBytes += encoded.bytes;
  }

  finishOpening(): void {
    this.opening = false;
  }

  flushTail(snapshotSeq: number): void {
    const items = this.tail;
    this.tail = [];
    this.tailBytes = 0;
    for (const item of items) {
      if (this.closed) return;
      if (item.kind === "output" && item.seq <= snapshotSeq) continue;
      this.enqueueFrame(item.frame);
    }
  }

  enqueueFrame(frame: ProtocolFrame): boolean {
    if (this.closed) return false;
    const encoded = encodeFrameLine(frame);
    if (encoded.jsonBytes > MAX_FRAME_BYTES) {
      this.broker.logClientProblem(this, "frame_too_large", encoded.jsonBytes);
      return false;
    }
    if (this.opening) {
      this.bufferTail(
        frame.type === "terminal.output" ? "output" : "resized",
        "seq" in frame && typeof frame.seq === "number" ? frame.seq : 0,
        frame as TerminalOutputFrame | TerminalResizedFrame,
      );
      if (this.tailLimitExceeded) {
        this.broker.handleBackpressure(this, this.tailBytes);
      }
      return true;
    }
    const projected = this.queueBytes + this.bufferedForLimit + encoded.bytes;
    if (projected > ATTACH_QUEUE_LIMIT_BYTES) {
      this.broker.handleBackpressure(this, projected);
      return false;
    }
    this.queue.push(encoded.line);
    this.queueBytes += encoded.bytes;
    this.pump();
    return true;
  }

  enqueueEncodedFrame(
    frame: ProtocolFrame,
    encoded: { readonly line: Buffer; readonly bytes: number; readonly jsonBytes: number },
  ): boolean {
    if (this.closed) return false;
    if (encoded.jsonBytes > MAX_FRAME_BYTES) {
      this.broker.logClientProblem(this, "frame_too_large", encoded.jsonBytes);
      return false;
    }
    const projected = this.queueBytes + this.bufferedForLimit + encoded.bytes;
    if (projected > ATTACH_QUEUE_LIMIT_BYTES) {
      this.broker.handleBackpressure(this, projected);
      return false;
    }
    this.queue.push(encoded.line);
    this.queueBytes += encoded.bytes;
    this.pump();
    return true;
  }

  private pump(): void {
    if (this.closed || this.waitingDrain) return;
    while (this.queue.length > 0 && !this.waitingDrain && !this.closed) {
      const line = this.queue.shift();
      if (line === undefined) return;
      this.queueBytes -= line.length;
      let accepted: boolean;
      try {
        accepted = this.transport.write(line);
      } catch {
        accepted = false;
      }
      if (!accepted) {
        this.waitingDrain = true;
        this.inFlightBytes = line.length;
        return;
      }
      this.inFlightBytes = 0;
    }
  }

  forceCloseWithFrame(frame: AttachClosedFrame, delayMs: number): Promise<void> {
    if (this.closed) {
      this.broker.handleClientClosedForcibly(this);
      return Promise.resolve();
    }
    this.closed = true;
    this.queue.length = 0;
    this.queueBytes = 0;
    this.tail = [];
    this.tailBytes = 0;
    try {
      const line = encodeFrameLine(frame).line;
      this.transport.write(line);
    } catch {
      // The client may already be gone.
    }
    const close = (): void => {
      try {
        this.connection.channel.close();
      } catch {
        // Best-effort cleanup.
      }
    };
    this.broker.handleClientClosedForcibly(this);
    try {
      this.unsubscribeClose?.();
    } catch {
      // Best-effort cleanup.
    }
    this.unsubscribeClose = undefined;
    if (delayMs <= 0) {
      close();
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        close();
        resolve();
      }, delayMs);
      timer.unref?.();
    });
  }
}

interface ThreadAttachState {
  readonly threadId: string;
  readonly clients: Map<string, AttachClient>;
  controllerId: string | undefined;
}

export class AttachBroker {
  private readonly repository: HubRepository;
  private readonly router: HubRouter;
  private readonly workerManager: WorkerManager;
  private readonly logger: DiagnosticLogger | undefined;
  private readonly threads = new Map<string, ThreadAttachState>();
  private readonly clientsByConnection = new Map<string, AttachClient>();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: AttachBrokerOptions) {
    this.repository = options.repository;
    this.router = options.router;
    this.workerManager = options.workerManager;
    this.logger = options.logger;
    this.router.registerHandler("attach.open", "attach", attachOpenFrameSchema, (context, frame) =>
      this.handleOpen(context, frame),
    );
    this.router.registerHandler(
      "terminal.input",
      "attach",
      terminalInputFrameSchema,
      (context, frame) => this.handleInput(context, frame),
    );
    this.router.registerHandler(
      "terminal.resize",
      "attach",
      terminalResizeFrameSchema,
      (context, frame) => this.handleResize(context, frame),
    );
    this.router.registerHandler(
      "controller.takeover",
      "attach",
      controllerTakeoverFrameSchema,
      (context, frame) => this.handleTakeover(context, frame),
    );
    this.unsubscribers.push(
      this.workerManager.onAttachOutput((event) => {
        this.broadcastOutput(event.threadId, event.chunk.seq, event.chunk.data);
      }),
      this.workerManager.onAttachResize((event) => {
        this.broadcastResized(event.threadId, event);
      }),
      this.workerManager.onAttachClosed((threadId) => {
        void this.closeThread(threadId, "worker-exited");
      }),
    );
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      try {
        unsubscribe();
      } catch {
        // Best-effort cleanup.
      }
    }
    void this.closeAll("hub-stopped");
  }

  async closeAll(reason: CloseReason = "hub-stopped"): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const state of [...this.threads.values()]) {
      for (const client of [...state.clients.values()]) {
        waits.push(this.forceCloseClient(client, reason, reason === "backpressure" ? 0 : 10));
      }
      state.clients.clear();
      state.controllerId = undefined;
    }
    this.threads.clear();
    this.clientsByConnection.clear();
    await Promise.all(waits);
  }

  private ensureThread(threadId: string): ThreadAttachState {
    let state = this.threads.get(threadId);
    if (!state) {
      state = { threadId, clients: new Map(), controllerId: undefined };
      this.threads.set(threadId, state);
    }
    return state;
  }

  private clientForConnection(connectionId: string): AttachClient | undefined {
    return this.clientsByConnection.get(connectionId);
  }

  private async handleOpen(context: RouteContext, frame: AttachOpenFrame): Promise<Failure | void> {
    if (this.clientForConnection(context.connection.id) !== undefined) {
      return fail("PROTOCOL_ERROR");
    }
    if (context.connection.isClosed) return fail("HUB_UNAVAILABLE");
    const thread = this.repository.getThread(frame.threadId);
    if (!thread) return fail("THREAD_NOT_FOUND");
    const target = this.workerManager.getAttachTarget(frame.threadId);
    if (!target) return fail("TARGET_NOT_LIVE");

    const state = this.ensureThread(frame.threadId);
    const client = new AttachClient(this, context.connection, frame.threadId, randomUUID());
    state.clients.set(client.id, client);
    this.clientsByConnection.set(context.connection.id, client);

    let snapshot: TerminalMirrorSnapshot;
    try {
      snapshot = await target.snapshot();
    } catch {
      this.removeClient(client, false);
      return fail("TARGET_NOT_LIVE");
    }
    if (client.closed || context.connection.isClosed) {
      this.removeClient(client, false);
      return undefined;
    }
    if (this.workerManager.getAttachTarget(frame.threadId) === undefined) {
      this.removeClient(client, false);
      return fail("TARGET_NOT_LIVE");
    }
    const snapshotFrame: TerminalSnapshotFrame = {
      type: "terminal.snapshot",
      threadId: frame.threadId,
      seq: snapshot.seq,
      rows: snapshot.rows,
      cols: snapshot.cols,
      snapshot: snapshot.snapshot,
    };
    const snapshotEncoded = encodeFrameLine(snapshotFrame);
    if (snapshotEncoded.jsonBytes > MAX_FRAME_BYTES) {
      this.log("attach.snapshot_rejected", {
        threadId: frame.threadId,
        clientId: client.id,
        reason: "snapshot_too_large",
        limitBytes: MAX_FRAME_BYTES,
        bytes: snapshotEncoded.jsonBytes,
      });
      this.removeClient(client, false);
      return fail("PROTOCOL_ERROR");
    }
    if (client.tailLimitExceeded) {
      const bytes = client.bufferedTailBytes;
      this.removeClient(client, false);
      this.log("attach.backpressure", {
        threadId: frame.threadId,
        clientId: client.id,
        reason: "queue_limit",
        limitBytes: ATTACH_QUEUE_LIMIT_BYTES,
        bytes,
      });
      return fail("HUB_UNAVAILABLE");
    }

    let role: AttachmentRole = "observer";
    let roleReason: RoleReason | undefined;
    const previousController =
      state.controllerId !== undefined ? state.clients.get(state.controllerId) : undefined;
    if (previousController === undefined) {
      role = "controller";
      state.controllerId = client.id;
      client.role = "controller";
      roleReason = "first-controller";
    } else if (frame.takeover === true && previousController.id !== client.id) {
      previousController.role = "observer";
      state.controllerId = client.id;
      client.role = "controller";
      role = "controller";
      roleReason = "takeover";
      this.enqueueRoleChanged(previousController, "observer", "demoted");
    } else {
      client.role = "observer";
    }

    client.finishOpening();
    const opened: AttachOpenedFrame = {
      type: "attach.opened",
      requestId: frame.requestId,
      threadId: frame.threadId,
      clientId: client.id,
      role,
      rows: snapshot.rows,
      cols: snapshot.cols,
    };
    client.enqueueFrame(opened);
    if (roleReason !== undefined) {
      this.enqueueRoleChanged(client, "controller", roleReason);
    }
    client.enqueueEncodedFrame(snapshotFrame, snapshotEncoded);
    client.flushTail(snapshot.seq);
    this.log("attach.opened", {
      threadId: frame.threadId,
      clientId: client.id,
      role,
      rows: snapshot.rows,
      cols: snapshot.cols,
    });
    return undefined;
  }

  private handleInput(context: RouteContext, frame: TerminalInputFrame): Failure | void {
    const client = this.clientForConnection(context.connection.id);
    if (!client || client.threadId !== frame.threadId) return fail("ROLE_FORBIDDEN");
    if (client.role !== "controller") return fail("ROLE_FORBIDDEN");
    const target = this.workerManager.getAttachTarget(frame.threadId);
    if (!target) return fail("TARGET_NOT_LIVE");
    try {
      target.write(Buffer.from(frame.data, "base64"));
    } catch {
      return fail("TARGET_NOT_LIVE");
    }
    return undefined;
  }

  private async handleResize(
    context: RouteContext,
    frame: TerminalResizeFrame,
  ): Promise<Failure | void> {
    const client = this.clientForConnection(context.connection.id);
    if (!client || client.threadId !== frame.threadId) return fail("ROLE_FORBIDDEN");
    if (client.role !== "controller") return fail("ROLE_FORBIDDEN");
    const target = this.workerManager.getAttachTarget(frame.threadId);
    if (!target) return fail("TARGET_NOT_LIVE");
    try {
      await target.resize(frame.cols, frame.rows);
    } catch {
      return fail("TARGET_NOT_LIVE");
    }
    return undefined;
  }

  private handleTakeover(context: RouteContext, frame: ControllerTakeoverFrame): Failure | void {
    const client = this.clientForConnection(context.connection.id);
    if (!client || client.threadId !== frame.threadId) return fail("ROLE_FORBIDDEN");
    const state = this.threads.get(frame.threadId);
    if (!state) return fail("ROLE_FORBIDDEN");
    const previousController =
      state.controllerId !== undefined ? state.clients.get(state.controllerId) : undefined;
    if (previousController?.id === client.id) return undefined;
    if (previousController !== undefined) {
      previousController.role = "observer";
      this.enqueueRoleChanged(previousController, "observer", "demoted");
      state.controllerId = client.id;
      client.role = "controller";
      this.enqueueRoleChanged(client, "controller", "takeover");
    } else {
      state.controllerId = client.id;
      client.role = "controller";
      this.enqueueRoleChanged(client, "controller", "first-controller");
    }
    return undefined;
  }

  private enqueueRoleChanged(client: AttachClient, role: AttachmentRole, reason: RoleReason): void {
    const frame: AttachRoleChangedFrame = {
      type: "attach.roleChanged",
      threadId: client.threadId,
      clientId: client.id,
      role,
      reason,
    };
    client.enqueueFrame(frame);
  }

  private broadcastOutput(threadId: string, seq: number, data: Uint8Array | string): void {
    const state = this.threads.get(threadId);
    if (!state || state.clients.size === 0) return;
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    if (bytes.length === 0) return;
    const chunks = splitAttachOutput(bytes, seq);
    for (const chunk of chunks) {
      const frame: TerminalOutputFrame = {
        type: "terminal.output",
        threadId,
        seq: chunk.seq,
        data: chunk.data.toString("base64"),
      };
      for (const client of state.clients.values()) {
        if (client.opening) {
          client.bufferTail("output", chunk.seq, frame);
          if (client.tailLimitExceeded) this.handleBackpressure(client, client.bufferedTailBytes);
        } else {
          client.enqueueFrame(frame);
        }
      }
    }
  }

  private broadcastResized(
    threadId: string,
    event: { readonly seq: number; readonly rows: number; readonly cols: number },
  ): void {
    const state = this.threads.get(threadId);
    if (!state || state.clients.size === 0) return;
    const frame: TerminalResizedFrame = {
      type: "terminal.resized",
      threadId,
      rows: event.rows,
      cols: event.cols,
      seq: event.seq,
    };
    for (const client of state.clients.values()) {
      if (client.opening) {
        client.bufferTail("resized", event.seq, frame);
        if (client.tailLimitExceeded) this.handleBackpressure(client, client.bufferedTailBytes);
      } else {
        client.enqueueFrame(frame);
      }
    }
  }

  handleClientConnectionClosed(client: AttachClient): void {
    const state = this.threads.get(client.threadId);
    if (state) {
      if (state.clients.get(client.id) === client) state.clients.delete(client.id);
      if (state.controllerId === client.id) state.controllerId = undefined;
      this.broadcastClosedToOthers(state, client, "client-detached");
    }
    this.clientsByConnection.delete(client.connection.id);
    client.dispose();
    this.log("attach.detached", {
      threadId: client.threadId,
      clientId: client.id,
      reason: "client-detached",
    });
  }

  handleClientClosedForcibly(client: AttachClient): void {
    const state = this.threads.get(client.threadId);
    if (state) {
      if (state.clients.get(client.id) === client) state.clients.delete(client.id);
      if (state.controllerId === client.id) state.controllerId = undefined;
    }
    this.clientsByConnection.delete(client.connection.id);
    client.dispose();
  }

  handleBackpressure(client: AttachClient, bytes: number): void {
    if (client.closed) return;
    this.log("attach.backpressure", {
      threadId: client.threadId,
      clientId: client.id,
      reason: "queue_limit",
      limitBytes: ATTACH_QUEUE_LIMIT_BYTES,
      bytes,
    });
    void this.forceCloseClient(client, "backpressure", 0);
  }

  logClientProblem(client: AttachClient, reason: string, bytes: number): void {
    this.log("attach.frame_rejected", {
      threadId: client.threadId,
      clientId: client.id,
      reason,
      limitBytes: MAX_FRAME_BYTES,
      bytes,
    });
  }

  private closeThread(threadId: string, reason: CloseReason): Promise<void> {
    const state = this.threads.get(threadId);
    if (!state) return Promise.resolve();
    const waits: Promise<void>[] = [];
    for (const client of [...state.clients.values()]) {
      waits.push(this.forceCloseClient(client, reason, 0));
    }
    state.clients.clear();
    state.controllerId = undefined;
    this.threads.delete(threadId);
    return Promise.all(waits).then(() => undefined);
  }

  private forceCloseClient(
    client: AttachClient,
    reason: CloseReason,
    delayMs: number,
  ): Promise<void> {
    if (client.closed) {
      this.handleClientClosedForcibly(client);
      return Promise.resolve();
    }
    const frame: AttachClosedFrame = {
      type: "attach.closed",
      threadId: client.threadId,
      clientId: client.id,
      reason,
    };
    this.log("attach.closed", {
      threadId: client.threadId,
      clientId: client.id,
      reason,
    });
    return client.forceCloseWithFrame(frame, delayMs);
  }

  private removeClient(client: AttachClient, closeTransport: boolean): void {
    const state = this.threads.get(client.threadId);
    if (state) {
      if (state.clients.get(client.id) === client) state.clients.delete(client.id);
      if (state.controllerId === client.id) state.controllerId = undefined;
    }
    this.clientsByConnection.delete(client.connection.id);
    if (closeTransport && !client.closed) {
      client.dispose();
      try {
        client.connection.channel.close();
      } catch {
        // Best-effort cleanup.
      }
    } else {
      client.dispose();
    }
  }

  private broadcastClosedToOthers(
    state: ThreadAttachState,
    departed: AttachClient,
    reason: CloseReason,
  ): void {
    const frame: AttachClosedFrame = {
      type: "attach.closed",
      threadId: departed.threadId,
      clientId: departed.id,
      reason,
    };
    for (const client of state.clients.values()) {
      client.enqueueFrame(frame);
    }
  }

  private log(eventCode: string, fields: SafeLogFields): void {
    if (!this.logger) return;
    try {
      this.logger.info(eventCode, fields);
    } catch {
      // Diagnostics must not affect attach operations.
    }
  }
}

function splitAttachOutput(
  bytes: Buffer,
  startSeq: number,
): Array<{ readonly seq: number; readonly data: Buffer }> {
  const max = 256 * 1024;
  if (bytes.length <= max) return [{ seq: startSeq, data: bytes }];
  const chunks: Array<{ readonly seq: number; readonly data: Buffer }> = [];
  let seq = startSeq;
  for (let offset = 0; offset < bytes.length; offset += max) {
    chunks.push({
      seq: seq,
      data: Buffer.from(bytes.subarray(offset, Math.min(bytes.length, offset + max))),
    });
    seq += 1;
  }
  return chunks;
}
