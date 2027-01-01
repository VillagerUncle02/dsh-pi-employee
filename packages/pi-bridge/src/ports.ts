import type { Clock, ProtocolFrame, Timers } from "@dsh-pi-employee/contracts";

import type { BridgeEnvConfig } from "./env.js";

export interface BridgeRuntime {
  readonly clock: Clock;
  readonly timers: Timers;
}

export interface BridgeConnection {
  send(frame: ProtocolFrame): void;
  onFrame(listener: (frame: ProtocolFrame) => void): () => void;
  onClose(listener: (error?: unknown) => void): () => void;
  close(): void;
}

export interface BridgeSessionStartEvent {
  readonly sessionId: string;
  readonly cwd: string;
  readonly reason?: string;
}

export interface BridgeSessionShutdownEvent {
  readonly reason?: string;
}

export interface BridgeInputEvent {
  readonly text: string;
  readonly source: "interactive" | "rpc" | "extension";
  readonly streamingBehavior?: "steer" | "followUp";
}

export interface BridgeBeforeAgentStartEvent {
  readonly messageType: "user" | "custom";
  readonly prompt?: string;
}

export interface BridgeMessageEndEvent {
  readonly message: {
    readonly role: string;
    readonly stopReason?: string;
    readonly errorMessage?: string;
    readonly text?: string;
  };
}

export interface BridgeTurnEndEvent {
  readonly turnIndex: number;
  readonly message: {
    readonly role: string;
    readonly stopReason?: string;
    readonly errorMessage?: string;
    readonly text?: string;
  };
}

export interface BridgeAgentSettledEvent {
  readonly aborted: boolean;
}

export interface BridgeUiPromptEvent {
  readonly kind: "select" | "confirm" | "input" | "editor" | "custom";
}

export interface BridgePorts {
  readonly env: Readonly<Record<string, string | undefined>>;
  onSessionStart(handler: (event: BridgeSessionStartEvent) => void | Promise<void>): () => void;
  onSessionShutdown(
    handler: (event: BridgeSessionShutdownEvent) => void | Promise<void>,
  ): () => void;
  connect(config: BridgeEnvConfig, runtime: BridgeRuntime): Promise<BridgeConnection>;
  isIdle?(): boolean;
  sendUserMessage?(content: string): void;
  onInput?(handler: (event: BridgeInputEvent) => void): () => void;
  onBeforeAgentStart?(handler: (event: BridgeBeforeAgentStartEvent) => void): () => void;
  onMessageEnd?(handler: (event: BridgeMessageEndEvent) => void): () => void;
  onTurnEnd?(handler: (event: BridgeTurnEndEvent) => void): () => void;
  onAgentSettled?(handler: (event: BridgeAgentSettledEvent) => void): () => void;
  onUiPromptStart?(handler: (event: BridgeUiPromptEvent) => void): () => void;
  onUiPromptEnd?(handler: (event: BridgeUiPromptEvent) => void): () => void;
}
