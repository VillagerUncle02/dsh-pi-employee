import fs from "node:fs";

import {
  PROTOCOL_VERSION,
  delegateRequestFrameSchema,
  fail,
  failureFromUnknown,
  healthRequestFrameSchema,
  hubStopRequestFrameSchema,
  type ClientKind,
  type DelegateResultFrame,
  type Failure,
  type HealthResultFrame,
  type HubStopResultFrame,
  type ProtocolFrame,
} from "@dsh-pi-employee/contracts";
import type { ZodType } from "zod";

import { IpcChannel } from "./ipc.js";
import type { AcceptedDelegation, HubRepository } from "./repository.js";
import type { PiTrustResolver } from "./trust.js";
import type { TransportConnection } from "./transport.js";
import type { ClientFrame } from "./ipc.js";

export interface HubStopHooks {
  hasActiveWork(): boolean | Promise<boolean>;
  shutdownWorkers(): void | Promise<void>;
  closeAttachClients(): void | Promise<void>;
}

export interface HubRouterOptions {
  readonly token: string;
  readonly hubInstanceId: string;
  readonly repository: HubRepository;
  readonly stopHooks: HubStopHooks;
  readonly onStopped?: () => void | Promise<void>;
  readonly onDelegationAccepted?: (accepted: AcceptedDelegation) => void;
  readonly trustResolver?: Pick<PiTrustResolver, "resolve">;
}

export interface RouterConnection {
  readonly id: string;
  readonly role: ClientKind;
  readonly clientInstanceId: string;
  readonly channel: IpcChannel;
  readonly isClosed: boolean;
  sendFrame(frame: ProtocolFrame): boolean;
  sendFailure(failure: Failure, requestId?: string): boolean;
  onClose(listener: (connection: RouterConnection) => void): () => void;
}

export interface RouteContext {
  readonly router: HubRouter;
  readonly connection: RouterConnection;
  readonly requestId?: string;
  sendFrame(frame: ProtocolFrame): boolean;
  sendFailure(failure: Failure, requestId?: string): boolean;
}

export type RouteHandlerResult = ProtocolFrame | Failure | void;

export type RouteHandler<TFrame extends ClientFrame> = (
  context: RouteContext,
  frame: TFrame,
) => RouteHandlerResult | Promise<RouteHandlerResult>;

interface RouteEntry {
  readonly schema: ZodType;
  readonly handler: (
    context: RouteContext,
    frame: ClientFrame,
  ) => RouteHandlerResult | Promise<RouteHandlerResult>;
}

type StopState = "idle" | "stopping" | "stopped";

function requestIdOf(frame: ClientFrame): string | undefined {
  if ("requestId" in frame && typeof frame.requestId === "string") {
    return frame.requestId;
  }
  return undefined;
}

function isProtocolFrame(value: ProtocolFrame | Failure): value is ProtocolFrame {
  return "type" in value;
}

function isExistingDirectory(workdir: string): boolean {
  try {
    return fs.statSync(workdir).isDirectory();
  } catch {
    return false;
  }
}

function failureFields(failure: Failure): {
  ok: false;
  code: Failure["code"];
  category: Failure["category"];
  retryable: boolean;
  summary: string;
} {
  return {
    ok: false,
    code: failure.code,
    category: failure.category,
    retryable: failure.retryable,
    summary: failure.summary,
  };
}

function delegateFailure(
  requestId: string,
  messageId: string,
  failure: Failure,
): DelegateResultFrame {
  return {
    type: "delegate.result",
    requestId,
    messageId,
    ...failureFields(failure),
  };
}

function hubStopSuccess(requestId: string): HubStopResultFrame {
  return { type: "hub.stop.result", requestId, ok: true };
}

function hubStopFailure(requestId: string, failure: Failure): HubStopResultFrame {
  return {
    type: "hub.stop.result",
    requestId,
    ...failureFields(failure),
  };
}

class RouterConnectionImpl implements RouterConnection {
  readonly id: string;
  readonly role: ClientKind;
  readonly clientInstanceId: string;
  readonly channel: IpcChannel;
  private readonly closeListeners: Array<(connection: RouterConnection) => void> = [];
  private closed = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(channel: IpcChannel, role: ClientKind, clientInstanceId: string) {
    this.id = channel.id;
    this.role = role;
    this.clientInstanceId = clientInstanceId;
    this.channel = channel;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  sendFrame(frame: ProtocolFrame): boolean {
    if (this.closed) return false;
    return this.channel.sendFrame(frame);
  }

  sendFailure(failure: Failure, requestId?: string): boolean {
    if (this.closed) return false;
    return this.channel.sendFailure(failure, requestId);
  }

  onClose(listener: (connection: RouterConnection) => void): () => void {
    if (this.closed) {
      listener(this);
      return () => undefined;
    }
    this.closeListeners.push(listener);
    return () => {
      const index = this.closeListeners.indexOf(listener);
      if (index !== -1) this.closeListeners.splice(index, 1);
    };
  }

  enqueue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch(() => undefined);
  }

  markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners.splice(0)) {
      try {
        listener(this);
      } catch {
        // Close listeners must not break teardown.
      }
    }
  }
}

export class HubRouter {
  readonly hubInstanceId: string;
  private readonly token: string;
  private readonly repository: HubRepository;
  private readonly stopHooks: HubStopHooks;
  private readonly onStopped: (() => void | Promise<void>) | undefined;
  private readonly onDelegationAccepted: ((accepted: AcceptedDelegation) => void) | undefined;
  private readonly trustResolver: Pick<PiTrustResolver, "resolve"> | undefined;
  private readonly routes = new Map<string, Map<ClientKind, RouteEntry>>();
  private readonly connections = new Map<string, RouterConnectionImpl>();
  private readonly closeListeners: Array<(connection: RouterConnection) => void> = [];
  private stopState: StopState = "idle";
  private stopPromise: Promise<Failure | null> | undefined;

  constructor(options: HubRouterOptions) {
    if (options.token.length === 0) throw new Error("router token must not be empty");
    this.token = options.token;
    this.hubInstanceId = options.hubInstanceId;
    this.repository = options.repository;
    this.stopHooks = options.stopHooks;
    this.onStopped = options.onStopped;
    this.onDelegationAccepted = options.onDelegationAccepted;
    this.trustResolver = options.trustResolver;
    this.registerBuiltInRoutes();
  }

  get isStopping(): boolean {
    return this.stopState !== "idle";
  }

  registerHandler<TFrame extends ClientFrame>(
    messageType: TFrame["type"],
    allowedRole: ClientKind,
    schema: ZodType<TFrame>,
    handler: RouteHandler<TFrame>,
  ): void {
    if (messageType === "hello") {
      throw new Error("hello is handled by the IPC channel");
    }
    const roleMap = this.routes.get(messageType) ?? new Map<ClientKind, RouteEntry>();
    if (roleMap.has(allowedRole)) {
      throw new Error(`route already registered: ${messageType} for ${allowedRole}`);
    }
    roleMap.set(allowedRole, {
      schema,
      handler: handler as unknown as RouteEntry["handler"],
    });
    this.routes.set(messageType, roleMap);
  }

  onConnectionClose(listener: (connection: RouterConnection) => void): () => void {
    this.closeListeners.push(listener);
    return () => {
      const index = this.closeListeners.indexOf(listener);
      if (index !== -1) this.closeListeners.splice(index, 1);
    };
  }

  handleConnection(transport: TransportConnection): IpcChannel {
    const channel = new IpcChannel(transport, {
      token: this.token,
      hubInstanceId: this.hubInstanceId,
      onAuthenticated: (authenticated, hello) => {
        const connection = new RouterConnectionImpl(
          authenticated,
          hello.clientKind,
          hello.clientInstanceId,
        );
        this.connections.set(authenticated.id, connection);
      },
      onFrame: (authenticated, frame) => {
        const connection = this.connections.get(authenticated.id);
        if (!connection) return;
        connection.enqueue(() => this.dispatch(connection, frame));
      },
      onClose: (closedChannel) => {
        const connection = this.connections.get(closedChannel.id);
        if (!connection) return;
        this.connections.delete(closedChannel.id);
        connection.markClosed();
        for (const listener of [...this.closeListeners]) {
          try {
            listener(connection);
          } catch {
            // Close listeners must not break other listeners.
          }
        }
      },
    });
    return channel;
  }

  private registerBuiltInRoutes(): void {
    const healthHandler: RouteHandler<{ type: "health.request"; requestId: string }> = async (
      _context,
      frame,
    ): Promise<HealthResultFrame> => {
      const active = await this.stopHooks.hasActiveWork();
      return {
        type: "health.result",
        requestId: frame.requestId,
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        hubInstanceId: this.hubInstanceId,
        busy: active || this.stopState !== "idle",
      };
    };
    for (const role of ["cli", "dsh-plugin", "attach", "pi-bridge"] as const) {
      this.registerHandler("health.request", role, healthRequestFrameSchema, healthHandler);
    }

    this.registerHandler(
      "delegate.request",
      "dsh-plugin",
      delegateRequestFrameSchema,
      (_context, frame) => {
        if (this.stopState !== "idle") {
          return delegateFailure(frame.requestId, frame.messageId, fail("HUB_BUSY"));
        }
        if (!isExistingDirectory(frame.workdir)) {
          return delegateFailure(frame.requestId, frame.messageId, fail("INVALID_WORKDIR"));
        }
        if (this.trustResolver !== undefined) {
          const trust = this.trustResolver.resolve(frame.workdir);
          if (!trust.ok) {
            return delegateFailure(frame.requestId, frame.messageId, trust);
          }
        }
        const result = this.repository.acceptDelegation({
          messageId: frame.messageId,
          correlationId: frame.correlationId,
          dshSessionId: frame.dshSessionId,
          workdir: frame.workdir,
          content: frame.content,
          ...(frame.description !== undefined ? { description: frame.description } : {}),
        });
        if (!result.ok) {
          return delegateFailure(frame.requestId, frame.messageId, result);
        }
        if (result.value.created && this.onDelegationAccepted) {
          const accepted = result.value;
          const hook = this.onDelegationAccepted;
          setImmediate(() => {
            try {
              hook(accepted);
            } catch {
              // Worker startup is asynchronous and must not break the accepted response.
            }
          });
        }
        return {
          type: "delegate.result",
          requestId: frame.requestId,
          messageId: result.value.messageId,
          ok: true,
          threadId: result.value.threadId,
          status: "accepted",
        };
      },
    );

    this.registerHandler("hub.stop", "cli", hubStopRequestFrameSchema, async (_context, frame) => {
      if (this.stopState === "stopped") {
        return hubStopSuccess(frame.requestId);
      }
      if (this.stopState === "stopping") {
        if (this.stopPromise !== undefined) {
          const failure = await this.stopPromise;
          return failure
            ? hubStopFailure(frame.requestId, failure)
            : hubStopSuccess(frame.requestId);
        }
        return hubStopFailure(frame.requestId, fail("HUB_BUSY"));
      }
      this.stopState = "stopping";
      const attempt = (async (): Promise<Failure | null> => {
        let active: boolean;
        try {
          active = await this.stopHooks.hasActiveWork();
        } catch (error) {
          this.stopState = "idle";
          return failureFromUnknown(error);
        }
        if (active) {
          this.stopState = "idle";
          return fail("HUB_BUSY");
        }
        const settled = await Promise.allSettled([
          Promise.resolve().then(() => this.stopHooks.shutdownWorkers()),
          Promise.resolve().then(() => this.stopHooks.closeAttachClients()),
        ]);
        const rejected = settled.find(
          (item): item is PromiseRejectedResult => item.status === "rejected",
        );
        if (rejected) {
          this.stopState = "idle";
          return failureFromUnknown(rejected.reason);
        }
        this.stopState = "stopped";
        if (this.onStopped) {
          const callback = this.onStopped;
          setImmediate(() => {
            void Promise.resolve()
              .then(() => callback())
              .catch(() => undefined);
          });
        }
        return null;
      })();
      this.stopPromise = attempt;
      const failure = await attempt;
      if ((this.stopState as StopState) === "idle" && this.stopPromise === attempt) {
        this.stopPromise = undefined;
      }
      return failure ? hubStopFailure(frame.requestId, failure) : hubStopSuccess(frame.requestId);
    });
  }

  private currentStopState(): StopState {
    return this.stopState;
  }

  private async runStopHooks(): Promise<Failure | null> {
    const settled = await Promise.allSettled([
      Promise.resolve().then(() => this.stopHooks.shutdownWorkers()),
      Promise.resolve().then(() => this.stopHooks.closeAttachClients()),
    ]);
    const rejected = settled.find(
      (item): item is PromiseRejectedResult => item.status === "rejected",
    );
    if (rejected) {
      this.stopState = "idle";
      this.stopPromise = undefined;
      return failureFromUnknown(rejected.reason);
    }
    this.stopState = "stopped";
    if (this.onStopped) {
      const callback = this.onStopped;
      setImmediate(() => {
        void Promise.resolve()
          .then(() => callback())
          .catch(() => undefined);
      });
    }
    return null;
  }

  private async dispatch(connection: RouterConnectionImpl, frame: ClientFrame): Promise<void> {
    if (connection.isClosed) return;
    const requestId = requestIdOf(frame);
    const roleMap = this.routes.get(frame.type);
    if (!roleMap) {
      connection.sendFailure(fail("PROTOCOL_ERROR", { issue: "unknown_route" }), requestId);
      return;
    }
    const route = roleMap.get(connection.role);
    if (!route) {
      connection.sendFailure(fail("ROLE_FORBIDDEN"), requestId);
      return;
    }
    const parsed = route.schema.safeParse(frame);
    if (!parsed.success) {
      connection.sendFailure(fail("PROTOCOL_ERROR", { issue: "invalid_route_frame" }), requestId);
      return;
    }
    const context: RouteContext = {
      router: this,
      connection,
      ...(requestId !== undefined ? { requestId } : {}),
      sendFrame: (outgoing) => connection.sendFrame(outgoing),
      sendFailure: (failure, responseRequestId) =>
        connection.sendFailure(failure, responseRequestId ?? requestId),
    };
    let result: RouteHandlerResult;
    try {
      result = await route.handler(context, parsed.data as ClientFrame);
    } catch (error) {
      connection.sendFailure(failureFromUnknown(error), requestId);
      return;
    }
    if (result === undefined || connection.isClosed) return;
    if (isProtocolFrame(result)) {
      connection.sendFrame(result);
    } else {
      connection.sendFailure(result, requestId);
    }
  }
}

export type { HealthResultFrame, HubStopResultFrame, DelegateResultFrame };
