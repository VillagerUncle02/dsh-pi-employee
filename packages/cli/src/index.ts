#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";

import { systemClock, systemTimers } from "@dsh-pi-employee/contracts";
import { createDiagnosticLogger, type DiagnosticLogger } from "@dsh-pi-employee/diagnostics";
import {
  parseHubConfig,
  PipeAlreadyRunningError,
  resolveHubPaths,
  startHubService,
  type HubService,
} from "@dsh-pi-employee/hub";

import { runAttach } from "./attach.js";
import {
  formatHubStatus,
  HubStartTimeoutError,
  queryHubHealth,
  startHub,
  stopHub,
} from "./hub-client.js";

export const CLI_PACKAGE = "@dsh-pi-employee/cli";
export { ATTACH_HELP, parseAttachArgs, isDetachKeystroke } from "./attach.js";

export const CLI_HELP = [
  "Usage: dsh-pi <command> [options]",
  "",
  "Commands:",
  "  dsh-pi hub start     Start the local hub in the background if not running",
  "  dsh-pi hub stop      Stop the local hub and remove its runtime file",
  "  dsh-pi hub status    Check the local hub via authenticated IPC",
  "  dsh-pi attach <thread_id> [--takeover]",
  "                       Attach to a live worker's native PI TUI",
  "  dsh-pi --help        Show this help",
  "",
].join("\n");

export const HUB_HELP = [
  "Usage: dsh-pi hub <start|stop|status>",
  "",
  "Commands:",
  "  dsh-pi hub start     Start the local hub in the background if not running",
  "  dsh-pi hub stop      Stop the local hub and remove its runtime file",
  "  dsh-pi hub status    Check the local hub via authenticated IPC",
  "",
].join("\n");

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
}

const defaultIo: CliIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

function rangeErrorMessage(error: unknown): string | undefined {
  if (error instanceof RangeError) return error.message;
  return undefined;
}

async function runHubServe(env: Record<string, string | undefined>): Promise<number> {
  let service: HubService;
  try {
    const paths = resolveHubPaths(env);
    const config = parseHubConfig(env);
    let logger: DiagnosticLogger | undefined;
    try {
      logger = createDiagnosticLogger({ home: paths.home, component: "hub", env });
    } catch {
      logger = undefined;
    }
    service = await startHubService({
      home: paths.home,
      clock: systemClock,
      timers: systemTimers,
      config,
      ...(logger !== undefined ? { logger } : {}),
    });
  } catch (error) {
    if (error instanceof PipeAlreadyRunningError) {
      return 0;
    }
    const rangeMessage = rangeErrorMessage(error);
    if (rangeMessage) {
      process.stderr.write(`dsh-pi: hub start failed: ${rangeMessage}\n`);
      return 1;
    }
    process.stderr.write("dsh-pi: hub service failed to start.\n");
    return 1;
  }
  const onSignal = () => {
    void service.close();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await service.stopped;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  return 0;
}

async function runHubCommand(
  args: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo,
): Promise<number> {
  const subcommand = args[0];
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
    io.out(HUB_HELP);
    return 0;
  }
  if (subcommand === "__serve") {
    return runHubServe(env);
  }
  if (subcommand === "start") {
    const extra = args.slice(1);
    const allowed = extra.every((arg) => arg === "--debug");
    if (!allowed) {
      io.err("dsh-pi: unknown option for hub start.\n");
      return 1;
    }
    const effectiveEnv = extra.includes("--debug")
      ? { ...env, DSH_PI_DEBUG: env.DSH_PI_DEBUG ?? "hub" }
      : env;
    try {
      const result = await startHub({ env: effectiveEnv });
      io.out(result.alreadyRunning ? "Hub is already running.\n" : "Hub started.\n");
      return 0;
    } catch (error) {
      if (error instanceof HubStartTimeoutError) {
        io.err(`dsh-pi: hub start failed: ${error.message}\n`);
        return 1;
      }
      const rangeMessage = rangeErrorMessage(error);
      if (rangeMessage) {
        io.err(`dsh-pi: hub start failed: ${rangeMessage}\n`);
        return 1;
      }
      io.err("dsh-pi: hub start failed: HUB_UNAVAILABLE - The local hub is unavailable.\n");
      return 1;
    }
  }
  if (subcommand === "status") {
    try {
      const paths = resolveHubPaths(env);
      const status = await queryHubHealth({ runtimeFile: paths.runtimeFile });
      if (status.ok) {
        io.out(`${formatHubStatus(status)}\n`);
        return 0;
      }
      io.err(`Hub is not available: ${status.failure.code} - ${status.failure.summary}\n`);
      return 1;
    } catch (error) {
      const rangeMessage = rangeErrorMessage(error);
      if (rangeMessage) {
        io.err(`dsh-pi: hub status failed: ${rangeMessage}\n`);
        return 1;
      }
      io.err("dsh-pi: hub status failed: HUB_UNAVAILABLE - The local hub is unavailable.\n");
      return 1;
    }
  }
  if (subcommand === "stop") {
    try {
      const result = await stopHub({ env });
      if (result.ok) {
        io.out("Hub stopped.\n");
        return 0;
      }
      io.err(`Hub stop failed: ${result.failure.code} - ${result.failure.summary}\n`);
      return 1;
    } catch (error) {
      const rangeMessage = rangeErrorMessage(error);
      if (rangeMessage) {
        io.err(`dsh-pi: hub stop failed: ${rangeMessage}\n`);
        return 1;
      }
      io.err("dsh-pi: hub stop failed: HUB_UNAVAILABLE - The local hub is unavailable.\n");
      return 1;
    }
  }
  io.err(`dsh-pi: unknown hub command: ${subcommand}\n`);
  io.err(HUB_HELP);
  return 1;
}

export async function main(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  io: CliIo = defaultIo,
): Promise<number> {
  const args = [...argv];
  const command = args[0];
  if (command === undefined || command === "--help" || command === "-h") {
    io.out(CLI_HELP);
    return 0;
  }
  if (command === "--version") {
    io.out("dsh-pi 0.0.0\n");
    return 0;
  }
  if (command === "hub") {
    return runHubCommand(args.slice(1), env, io);
  }
  if (command === "attach") {
    return runAttach(args.slice(1), env, io);
  }
  io.err(`dsh-pi: unknown command: ${command}\n`);
  io.err(CLI_HELP);
  return 1;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      process.stderr.write("dsh-pi: command failed.\n");
      process.exitCode = 1;
    });
}
