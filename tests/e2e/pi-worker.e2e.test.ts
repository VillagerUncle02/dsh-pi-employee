import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  REPORT_CAPTURE_MAX_BYTES,
  REPORT_DELIVERY_MAX_BYTES,
  truncateUtf8Scalar,
  utf8ByteLength,
} from "../../packages/contracts/dist/index.js";
import type {
  DelegateRequestFrame,
  HealthRequestFrame,
  ProtocolFrame,
  ReportDeliverFrame,
} from "../../packages/contracts/dist/index.js";
import { createDiagnosticLogger } from "../../packages/diagnostics/dist/index.js";
import {
  DEFAULT_HUB_CONFIG,
  HubIpcClient,
  HubPtyHost,
  startHubService,
  type HubPtyExit,
  type WorkerCommandResolver,
  type WorkerPtyFactory,
  type WorkerPtyHost,
} from "../../packages/hub/dist/index.js";
import { afterEach, describe, expect, it } from "vitest";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const piVersion = "1.12.0";
const piInstallRoot = path.join(
  os.homedir(),
  ".pi",
  "agent",
  "install",
  "releases",
  piVersion,
  "node_modules",
  "@earendil-works",
);
const piCli = path.join(piInstallRoot, "pi-coding-agent", "dist", "bundle", "cli.js");
const piAi = path.join(piInstallRoot, "pi-ai", "dist", "index.js");
const bridgeEntry = path.join(projectRoot, "packages", "pi-bridge", "dist", "index.js");
const cliEntry = path.join(projectRoot, "packages", "cli", "dist", "index.js");

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // Best-effort test cleanup.
    }
  }
});

const HUGE_UNIT = 'Huge 中文😀 "quote" \\ slash\nline\ttab ';
const HUGE_TEXT = `HUGE_START_5F3A${HUGE_UNIT.repeat(2500)}HUGE_END_5F3A`;

const PROVIDER_SOURCE = String.raw`
import fs from "node:fs";
import { pathToFileURL } from "node:url";

function lastUserText(context) {
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((block) => {
          if (typeof block === "string") return block;
          if (block && block.type === "text" && typeof block.text === "string") return block.text;
          return "";
        })
        .join("");
    }
    return "";
  }
  return "";
}

export default async function providerExtension(pi) {
  const aiPath = process.env.DSH_PI_TEST_PI_AI_PATH;
  const logPath = process.env.DSH_PI_TEST_PROVIDER_LOG;
  const mode = process.env.DSH_PI_TEST_RESPONSE_MODE || "normal";
  const secret = process.env.DSH_PI_TEST_SECRET || "SECRET_PROVIDER_ERROR_MARKER";
  const tokensPerSecond = Number(process.env.DSH_PI_TEST_TOKENS_PER_SECOND || "0");
  const ai = await import(pathToFileURL(aiPath).href);
  const faux = ai.fauxProvider({
    provider: "bridge-test-faux",
    api: "bridge-test-faux",
    models: [
      {
        id: "bridge-test-faux-1",
        name: "Bridge Test Faux Model",
        reasoning: false,
        input: ["text"],
        contextWindow: 200000,
        maxTokens: 100000
      }
    ],
    ...(tokensPerSecond > 0 ? { tokensPerSecond } : {})
  });
  let requests = 0;
  const response = (context) => {
    requests += 1;
    if (logPath) {
      fs.appendFileSync(
        logPath,
        JSON.stringify({ request: requests, mode, userText: lastUserText(context) }) + "\n"
      );
    }
    if (mode === "huge") {
      const unit = 'Huge 中文😀 "quote" \\ slash\nline\ttab ';
      return ai.fauxAssistantMessage("HUGE_START_5F3A" + unit.repeat(2500) + "HUGE_END_5F3A");
    }
    if (mode === "empty") {
      return ai.fauxAssistantMessage("", { stopReason: "stop" });
    }
    if (mode === "length") {
      return ai.fauxAssistantMessage("partial length output: 中文", { stopReason: "length" });
    }
    if (mode === "error") {
      return ai.fauxAssistantMessage("partial error output should not leak", {
        stopReason: "error",
        errorMessage: secret
      });
    }
    if (mode === "abort") {
      return ai.fauxAssistantMessage("ABORT_PARTIAL_TEXT_MARKER: " + "z".repeat(120));
    }
    return ai.fauxAssistantMessage(process.env.DSH_PI_TEST_REPLY || "E2E_PI_WORKER_REPLY");
  };
  faux.setResponses(Array.from({ length: 20 }, () => response));
  pi.registerProvider(faux.provider);
}
`;

const TEST_EXTENSION_SOURCE = String.raw`
export default function testExtension(pi) {
  const mode = process.env.DSH_PI_TEST_EXTENSION_MODE;
  const delay = Number(process.env.DSH_PI_TEST_DELAY_MS || "0");
  if (mode === "delay-settle") {
    pi.on("agent_settled", async () => {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    });
  }
  if (mode === "delay-input") {
    pi.on("input", async (event) => {
      if (event.source === "extension" && delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    });
  }
}
`;

interface HarnessOptions {
  readonly includeBridge: boolean;
  readonly registerTimeoutMs?: number;
  readonly startupFailure?: boolean;
  readonly responseModes?: readonly string[];
  readonly persistSessions?: boolean;
  readonly withLogger?: boolean;
  readonly extensionMode?: "delay-settle" | "delay-input";
  readonly delayMs?: number;
  readonly terminateDelayMs?: number;
  readonly reply?: string;
  readonly tokensPerSecond?: number;
}

interface E2EHarness {
  readonly root: string;
  readonly workspace: string;
  readonly agentDir: string;
  readonly providerLog: string;
  readonly home: string;
  readonly pipeName: string;
  readonly service: Awaited<ReturnType<typeof startHubService>>;
  readonly ptys: HubPtyHost[];
  readonly envUsed: Array<Record<string, string | undefined>>;
  readonly secret: string;
  readonly logsRoot: string;
  readonly loggerFile: string;
}

function baseWorkerEnv(
  agentDir: string,
  providerLog: string,
  mode: string,
  secret: string,
  reply?: string,
  tokensPerSecond?: number,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) continue;
    if (key.startsWith("DSH_PI_")) continue;
    env[key] = value;
  }
  return {
    ...env,
    PI_OFFLINE: "1",
    PI_CODING_AGENT_DIR: agentDir,
    DSH_PI_TEST_PI_AI_PATH: piAi,
    DSH_PI_TEST_PROVIDER_LOG: providerLog,
    DSH_PI_TEST_RESPONSE_MODE: mode,
    DSH_PI_TEST_SECRET: secret,
    ...(reply !== undefined ? { DSH_PI_TEST_REPLY: reply } : {}),
    ...(tokensPerSecond !== undefined
      ? { DSH_PI_TEST_TOKENS_PER_SECOND: String(tokensPerSecond) }
      : {}),
    ...(mode === "abort" ? { DSH_PI_TEST_TOKENS_PER_SECOND: "1" } : {}),
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
  };
}

function requireRealPi(): void {
  if (!fs.existsSync(piCli) || !fs.existsSync(piAi)) {
    throw new Error(
      `real PI ${piVersion} is not installed at ${piInstallRoot}; missing required real PI files`,
    );
  }
  if (!fs.existsSync(bridgeEntry)) {
    throw new Error(
      `built pi-bridge entry is missing at ${bridgeEntry}; run pnpm build before pnpm test:e2e`,
    );
  }
}

async function createE2EHarness(options: HarnessOptions): Promise<E2EHarness> {
  requireRealPi();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-e2e-pi-worker-"));
  cleanups.push(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const workspace = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  const providerExtension = path.join(root, "provider-extension.js");
  const testExtension =
    options.extensionMode === undefined ? undefined : path.join(root, "test-extension.js");
  const providerLog = path.join(root, "provider.ndjson");
  const home = path.join(root, "hub-home");
  const logsRoot = path.join(home, "logs");
  const loggerFile = path.join(logsRoot, "hub", "e2e-hub.jsonl");
  const secret = `SECRET_PROVIDER_ERROR_MARKER_${randomUUID()}`;
  const pipeName = `\\\\.\\pipe\\dsh-pi-e2e-pi-worker-${randomUUID()}`;
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
  if (testExtension !== undefined) {
    fs.writeFileSync(testExtension, TEST_EXTENSION_SOURCE, "utf8");
  }

  const modes = [...(options.responseModes ?? ["normal"])];
  const ptys: HubPtyHost[] = [];
  const createWorkerPty: WorkerPtyFactory = (ptyOptions): WorkerPtyHost => {
    const pty = new HubPtyHost(ptyOptions);
    ptys.push(pty);
    if (options.terminateDelayMs === undefined) return pty;
    let terminatePromise: Promise<HubPtyExit> | undefined;
    const delayed: WorkerPtyHost = {
      get cols(): number {
        return pty.cols;
      },
      get rows(): number {
        return pty.rows;
      },
      onOutput: (listener) => pty.onOutput(listener),
      onExit: (listener) => pty.onExit(listener),
      write: (data) => pty.write(data),
      resize: (cols, rows) => pty.resize(cols, rows),
      terminate: () => {
        if (terminatePromise === undefined) {
          terminatePromise = new Promise<HubPtyExit>((resolve) => {
            setTimeout(() => {
              void pty.terminate().then(resolve);
            }, options.terminateDelayMs);
          });
        }
        return terminatePromise;
      },
    };
    return delayed;
  };
  const envUsed: Array<Record<string, string | undefined>> = [];
  const resolver: WorkerCommandResolver = (request) => {
    expect(request.bridgeEntry).toBe(bridgeEntry);
    const mode = options.startupFailure ? "normal" : (modes.shift() ?? "normal");
    if (options.startupFailure) {
      const env = baseWorkerEnv(
        agentDir,
        providerLog,
        mode,
        secret,
        options.reply,
        options.tokensPerSecond,
      );
      envUsed.push(env);
      return {
        file: process.execPath,
        args: ["-e", "process.exit(7)"],
        cwd: request.cwd,
        env,
      };
    }
    const args = [
      piCli,
      "--offline",
      ...(options.persistSessions ? [] : ["--no-session"]),
      "--agent-dir",
      agentDir,
      "--no-extensions",
      "--no-mcp",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-skills",
      "--extension",
      providerExtension,
      ...(testExtension !== undefined ? ["--extension", testExtension] : []),
      ...(options.includeBridge ? ["--extension", request.bridgeEntry] : []),
      "--provider",
      "bridge-test-faux",
      "--model",
      "bridge-test-faux-1",
    ];
    const env = baseWorkerEnv(
      agentDir,
      providerLog,
      mode,
      secret,
      options.reply,
      options.tokensPerSecond,
    );
    if (options.extensionMode !== undefined) {
      env.DSH_PI_TEST_EXTENSION_MODE = options.extensionMode;
      env.DSH_PI_TEST_DELAY_MS = String(options.delayMs ?? 1000);
    }
    envUsed.push(env);
    return {
      file: process.execPath,
      args,
      cwd: request.cwd,
      env,
    };
  };

  const config =
    options.registerTimeoutMs === undefined
      ? DEFAULT_HUB_CONFIG
      : { ...DEFAULT_HUB_CONFIG, workerRegisterTimeoutMs: options.registerTimeoutMs };
  const logger = options.withLogger
    ? createDiagnosticLogger({
        home,
        component: "hub",
        env: {},
        instanceId: "e2e-hub",
      })
    : undefined;
  const service = await startHubService({
    home,
    config,
    pipeName,
    workerBridgeEntry: bridgeEntry,
    workerCommandResolver: resolver,
    createWorkerPty,
    ...(logger !== undefined ? { logger } : {}),
  });
  cleanups.push(async () => {
    await service.close();
  });
  return {
    root,
    workspace,
    agentDir,
    providerLog,
    home,
    pipeName,
    service,
    ptys,
    envUsed,
    secret,
    logsRoot,
    loggerFile,
  };
}

function collectFiles(root: string, extension: string): string[] {
  const result: string[] = [];
  if (!fs.existsSync(root)) return result;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      result.push(...collectFiles(fullPath, extension));
    } else if (entry.isFile() && entry.name.endsWith(extension)) {
      result.push(fullPath);
    }
  }
  return result;
}

function containsString(value: unknown, target: string): boolean {
  if (typeof value === "string") return value.includes(target);
  if (Array.isArray(value)) return value.some((item) => containsString(item, target));
  if (typeof value === "object" && value !== null) {
    return Object.values(value).some((item) => containsString(item, target));
  }
  return false;
}

async function connectDsh(harness: E2EHarness): Promise<HubIpcClient> {
  const client = await HubIpcClient.connect({
    pipeName: harness.service.runtimeInfo.pipeName,
    token: harness.service.runtimeInfo.token,
    clientKind: "dsh-plugin",
    clientInstanceId: randomUUID(),
  });
  cleanups.push(() => {
    client.close();
  });
  return client;
}

async function announceSession(client: HubIpcClient, dshSessionId: string): Promise<void> {
  client.sendFrame({ type: "session.available", dshSessionIds: [dshSessionId] });
  const request: HealthRequestFrame = { type: "health.request", requestId: randomUUID() };
  const result = await client.request(request);
  if (result.type !== "health.result") {
    throw new Error(`expected health.result, got ${result.type}`);
  }
  expect(result.ok).toBe(true);
}

function nextReportDelivery(
  client: HubIpcClient,
  predicate: (frame: ReportDeliverFrame) => boolean,
  timeoutMs = 30000,
): Promise<ReportDeliverFrame> {
  return new Promise<ReportDeliverFrame>((resolve, reject) => {
    const onFrame = (frame: ProtocolFrame): void => {
      if (frame.type !== "report.deliver" || !predicate(frame)) return;
      clearTimeout(timer);
      off();
      resolve(frame);
    };
    const off = client.onFrame(onFrame);
    const timer = setTimeout(() => {
      off();
      reject(new Error("timed out waiting for report.deliver"));
    }, timeoutMs);
  });
}

async function waitFor<T>(
  condition: () => T | undefined,
  timeoutMs = 15000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = condition();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

async function sendDelegation(
  client: HubIpcClient,
  input: {
    readonly workdir: string;
    readonly dshSessionId: string;
    readonly content: string;
  },
): Promise<{
  readonly requestId: string;
  readonly messageId: string;
  readonly correlationId: string;
  readonly threadId: string;
}> {
  const requestId = randomUUID();
  const messageId = randomUUID();
  const correlationId = randomUUID();
  const request: DelegateRequestFrame = {
    type: "delegate.request",
    requestId,
    messageId,
    correlationId,
    dshSessionId: input.dshSessionId,
    workdir: input.workdir,
    content: input.content,
  };
  const result = await client.request(request);
  if (result.type !== "delegate.result") {
    throw new Error(`expected delegate.result, got ${result.type}`);
  }
  expect(result).toMatchObject({
    type: "delegate.result",
    requestId,
    messageId,
    ok: true,
    status: "accepted",
  });
  if (!result.ok) throw new Error("delegate result unexpectedly failed");
  return { requestId, messageId, correlationId, threadId: result.threadId };
}

interface RealAttach {
  readonly host: HubPtyHost;
  output(): string;
  write(data: string | Uint8Array): void;
  waitForOutput(text: string, timeoutMs?: number): Promise<void>;
}

function spawnRealAttach(
  harness: E2EHarness,
  threadId: string,
  cols = 100,
  rows = 32,
  extraArgs: readonly string[] = [],
): RealAttach {
  let output = "";
  const host = new HubPtyHost({
    file: process.execPath,
    args: [cliEntry, "attach", threadId, ...extraArgs],
    cwd: harness.workspace,
    env: { ...cleanBaseEnv(), DSH_PI_EMPLOYEE_HOME: harness.home },
    cols,
    rows,
  });
  cleanups.push(() => {
    if (!host.hasExited) void host.terminate().catch(() => undefined);
  });
  host.onOutput((chunk) => {
    output += chunk.data.toString("utf8");
  });
  return {
    host,
    output: () => output,
    write: (data) => host.write(data),
    waitForOutput: async (text, timeoutMs = 15000) => {
      await waitFor(
        () => (output.includes(text) ? true : undefined),
        timeoutMs,
        `attach output ${text}`,
      );
    },
  };
}

function cleanBaseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) continue;
    if (key.startsWith("DSH_PI_")) continue;
    env[key] = value;
  }
  return env;
}

async function connectCli(harness: E2EHarness): Promise<HubIpcClient> {
  const client = await HubIpcClient.connect({
    pipeName: harness.service.runtimeInfo.pipeName,
    token: harness.service.runtimeInfo.token,
    clientKind: "cli",
    clientInstanceId: randomUUID(),
  });
  cleanups.push(() => client.close());
  return client;
}

function readProviderEntries(filePath: string): Array<{ request: number; userText: string }> {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { request: number; userText: string });
}

function acknowledgeReport(client: HubIpcClient, delivery: ReportDeliverFrame): void {
  client.sendFrame({
    type: "report.ack",
    attemptId: delivery.attemptId,
    reportId: delivery.reportId,
    deliveryMessageId: delivery.deliveryMessageId,
  });
}

function findLocalFileContaining(
  root: string,
  extension: string,
  marker: string,
): string | undefined {
  for (const file of collectFiles(root, extension)) {
    const text = fs.readFileSync(file, "utf8");
    if (text.includes(marker)) return file;
  }
  return undefined;
}

describe("pi-worker real PI + hub E2E", () => {
  it("completes a delegated task through real PI with no attach and persists then delivers one completed report", async () => {
    const harness = await createE2EHarness({ includeBridge: true });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-session-${randomUUID()}`;
    await announceSession(client, dshSessionId);

    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: "E2E_PI_WORKER_TASK_MARKER_5A21",
    });

    const delivery = await reportPromise;
    expect(delivery).toMatchObject({
      type: "report.deliver",
      dshSessionId,
      threadId: delegation.threadId,
      status: "completed",
      text: "E2E_PI_WORKER_REPLY",
      truncated: false,
    });
    expect("diagnostic" in delivery).toBe(false);

    const persistedPending = harness.service.repository.getReport(delivery.reportId);
    expect(persistedPending).toMatchObject({
      report_id: delivery.reportId,
      thread_id: delegation.threadId,
      source_message_id: delegation.messageId,
      delivery_message_id: delivery.deliveryMessageId,
      correlation_id: delegation.correlationId,
      status: "completed",
      body: "E2E_PI_WORKER_REPLY",
      truncated: 0,
      delivered_at: null,
    });
    expect(persistedPending?.diagnostic_code).toBeNull();

    // Exactly one scripted model request received the injected task text.
    const requests = fs
      .readFileSync(harness.providerLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { request: number; userText: string });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.userText).toBe("E2E_PI_WORKER_TASK_MARKER_5A21");

    client.sendFrame({
      type: "report.ack",
      attemptId: delivery.attemptId,
      reportId: delivery.reportId,
      deliveryMessageId: delivery.deliveryMessageId,
    });
    const delivered = await waitFor(
      () => {
        const report = harness.service.repository.getReport(delivery.reportId);
        return report && report.delivered_at !== null ? report : undefined;
      },
      10000,
      "report ack",
    );
    expect(delivered.delivered_at).not.toBeNull();
    expect(harness.service.repository.listPendingReports()).toHaveLength(0);

    // No attach client was ever opened; the worker and PTY are hub-owned and
    // terminate cleanly on hub close.
    expect(harness.ptys).toHaveLength(1);
    client.close();
    await harness.service.close();
    await waitFor(
      () => (harness.ptys[0]?.hasExited ? true : undefined),
      10000,
      "worker PTY exit on hub close",
    );
    expect(fs.existsSync(harness.service.paths.runtimeFile)).toBe(false);
  }, 60000);

  it("records a bounded PI_START_FAILED report and reaps PTY when the worker process cannot start", async () => {
    const harness = await createE2EHarness({ includeBridge: true, startupFailure: true });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-session-${randomUUID()}`;
    await announceSession(client, dshSessionId);

    const startedAt = Date.now();
    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
      15000,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: "E2E_PI_START_FAILURE",
    });
    const delivery = await reportPromise;
    expect(Date.now() - startedAt).toBeLessThan(10000);
    expect(delivery).toMatchObject({
      type: "report.deliver",
      threadId: delegation.threadId,
      status: "failed",
      text: "",
      truncated: false,
      diagnostic: {
        code: "PI_START_FAILED",
        summary: "PI worker failed to start.",
      },
    });
    const report = harness.service.repository.getReport(delivery.reportId);
    expect(report).toMatchObject({
      status: "failed",
      body: "",
      diagnostic_code: "PI_START_FAILED",
      diagnostic_summary: "PI worker failed to start.",
    });
    expect(harness.service.repository.getIntervalByThread(delegation.threadId)?.state).toBe(
      "failed",
    );
    await waitFor(
      () => (harness.ptys.length > 0 && harness.ptys[0]?.hasExited ? true : undefined),
      10000,
      "failed worker PTY exit",
    );
    client.close();
  }, 30000);

  it("bounds extension registration timeout, writes one PI_START_FAILED report, and cleans up the real PI process tree", async () => {
    const harness = await createE2EHarness({
      includeBridge: false,
      registerTimeoutMs: 1200,
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-session-${randomUUID()}`;
    await announceSession(client, dshSessionId);

    const startedAt = Date.now();
    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
      20000,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: "E2E_PI_REGISTER_TIMEOUT",
    });
    const delivery = await reportPromise;
    expect(Date.now() - startedAt).toBeLessThan(12000);
    expect(delivery).toMatchObject({
      type: "report.deliver",
      threadId: delegation.threadId,
      status: "failed",
      text: "",
      truncated: false,
      diagnostic: {
        code: "PI_START_FAILED",
        summary: "PI worker failed to start.",
      },
    });
    expect(harness.service.repository.listPendingReports()).toHaveLength(1);
    expect(harness.ptys).toHaveLength(1);
    await waitFor(
      () => (harness.ptys[0]?.hasExited ? true : undefined),
      10000,
      "unregistered worker process exit",
    );
    expect(fs.existsSync(harness.providerLog)).toBe(false);
    client.close();
  }, 40000);

  it("enforces 64 KiB capture / 32 KiB delivery bounds, fixed diagnostics, secret redaction, and full text only in PI session", async () => {
    const harness = await createE2EHarness({
      includeBridge: true,
      persistSessions: true,
      withLogger: true,
      responseModes: ["huge", "empty", "length", "error", "abort"],
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-session-${randomUUID()}`;
    await announceSession(client, dshSessionId);

    const runCase = async (
      mode: string,
      content: string,
    ): Promise<{
      readonly delivery: ReportDeliverFrame;
      readonly report: NonNullable<ReturnType<typeof harness.service.repository.getReport>>;
      readonly delegation: Awaited<ReturnType<typeof sendDelegation>>;
    }> => {
      const reportPromise = nextReportDelivery(
        client,
        (frame) => frame.dshSessionId === dshSessionId,
      );
      const delegation = await sendDelegation(client, {
        workdir: harness.workspace,
        dshSessionId,
        content,
      });
      if (mode === "abort") {
        await waitFor(
          () => {
            if (!fs.existsSync(harness.providerLog)) return undefined;
            const entries = fs
              .readFileSync(harness.providerLog, "utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as { mode?: string });
            return entries.some((entry) => entry.mode === "abort") ? true : undefined;
          },
          15000,
          "abort model request start",
        );
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
        const pty = harness.ptys.at(-1);
        if (!pty) throw new Error("missing worker PTY for human abort");
        pty.write("\x1b");
      }
      const delivery = await reportPromise;
      const report = harness.service.repository.getReport(delivery.reportId);
      if (!report) throw new Error(`missing persisted report ${delivery.reportId}`);
      client.sendFrame({
        type: "report.ack",
        attemptId: delivery.attemptId,
        reportId: delivery.reportId,
        deliveryMessageId: delivery.deliveryMessageId,
      });
      await waitFor(
        () => {
          const current = harness.service.repository.getReport(delivery.reportId);
          return current && current.delivered_at !== null ? current : undefined;
        },
        10000,
        `report ack for ${mode}`,
      );
      return { delivery, report, delegation };
    };

    // Huge output: bridge capture <= 64 KiB, hub persistence <= 64 KiB,
    // delivery <= 32 KiB, both truncated flags set, valid parsed frames.
    expect(utf8ByteLength(HUGE_TEXT)).toBeGreaterThan(REPORT_CAPTURE_MAX_BYTES);
    const huge = await runCase("huge", "MODE_HUGE_TASK");
    expect(huge.delivery).toMatchObject({
      status: "completed",
      truncated: true,
    });
    expect("diagnostic" in huge.delivery).toBe(false);
    const expectedCapture = truncateUtf8Scalar(HUGE_TEXT, REPORT_CAPTURE_MAX_BYTES);
    expect(huge.report.body).toBe(expectedCapture.text);
    expect(huge.report.truncated).toBe(1);
    expect(utf8ByteLength(huge.report.body)).toBeLessThanOrEqual(REPORT_CAPTURE_MAX_BYTES);
    const expectedDelivery = truncateUtf8Scalar(huge.report.body, REPORT_DELIVERY_MAX_BYTES);
    expect(huge.delivery.text).toBe(expectedDelivery.text);
    expect(utf8ByteLength(huge.delivery.text)).toBeLessThanOrEqual(REPORT_DELIVERY_MAX_BYTES);
    expect(huge.delivery.text.includes("HUGE_END_5F3A")).toBe(false);
    expect(huge.report.body.includes("HUGE_END_5F3A")).toBe(false);

    // Full original remains only in PI's own local session file.
    const sessionFiles = collectFiles(harness.agentDir, ".jsonl");
    expect(sessionFiles.length).toBeGreaterThan(0);
    let fullTextInSession = false;
    for (const file of sessionFiles) {
      const content = fs.readFileSync(file, "utf8");
      for (const line of content.split(/\r?\n/)) {
        if (line.trim().length === 0) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (containsString(parsed, HUGE_TEXT)) fullTextInSession = true;
        } catch {
          // Ignore non-JSON lines if any.
        }
      }
    }
    expect(fullTextInSession).toBe(true);

    const empty = await runCase("empty", "MODE_EMPTY_TASK");
    expect(empty.delivery).toMatchObject({
      status: "incomplete",
      text: "",
      truncated: false,
      diagnostic: {
        code: "PI_NO_FINAL_TEXT",
        summary: "PI settled normally without non-empty final text.",
      },
    });
    expect(Object.keys(empty.delivery.diagnostic ?? {})).toEqual(["code", "summary"]);
    expect(empty.report).toMatchObject({
      status: "incomplete",
      body: "",
      truncated: 0,
      diagnostic_code: "PI_NO_FINAL_TEXT",
      diagnostic_summary: "PI settled normally without non-empty final text.",
    });

    const length = await runCase("length", "MODE_LENGTH_TASK");
    expect(length.delivery).toMatchObject({
      status: "incomplete",
      text: "partial length output: 中文",
      truncated: false,
      diagnostic: {
        code: "PI_INCOMPLETE_STOP",
        summary: "PI settled without a normal stop completion.",
      },
    });
    expect(Object.keys(length.delivery.diagnostic ?? {})).toEqual(["code", "summary"]);
    expect(length.report).toMatchObject({
      status: "incomplete",
      body: "partial length output: 中文",
      truncated: 0,
      diagnostic_code: "PI_INCOMPLETE_STOP",
      diagnostic_summary: "PI settled without a normal stop completion.",
    });

    const failed = await runCase("error", "MODE_ERROR_TASK");
    expect(failed.delivery).toMatchObject({
      status: "failed",
      text: "",
      truncated: false,
      diagnostic: {
        code: "PI_RUNTIME_FAILED",
        summary: "PI run failed at runtime.",
      },
    });
    expect(Object.keys(failed.delivery.diagnostic ?? {})).toEqual(["code", "summary"]);
    expect(failed.report).toMatchObject({
      status: "failed",
      body: "",
      truncated: 0,
      diagnostic_code: "PI_RUNTIME_FAILED",
      diagnostic_summary: "PI run failed at runtime.",
    });

    const aborted = await runCase("abort", "MODE_ABORT_TASK");
    expect(aborted.delivery).toMatchObject({
      status: "aborted",
      diagnostic: {
        code: "PI_ABORTED",
        summary: "PI run ended aborted.",
      },
    });
    expect(Object.keys(aborted.delivery.diagnostic ?? {})).toEqual(["code", "summary"]);
    expect(aborted.report).toMatchObject({
      status: "aborted",
      diagnostic_code: "PI_ABORTED",
      diagnostic_summary: "PI run ended aborted.",
    });

    // Secret error markers, raw env tokens, stack traces, and free text never
    // cross into delivery payloads or hub logs.
    const allHubSerialized = JSON.stringify({
      huge: huge.delivery,
      empty: empty.delivery,
      length: length.delivery,
      failed: failed.delivery,
      aborted: aborted.delivery,
      reports: [huge.report, empty.report, length.report, failed.report, aborted.report],
    });
    expect(allHubSerialized).not.toContain(harness.secret);
    expect(allHubSerialized).not.toContain("partial error output");
    expect(allHubSerialized).not.toContain("HUGE_END_5F3A");
    expect(allHubSerialized).not.toContain(harness.service.runtimeInfo.token);
    expect(harness.service.repository.listPendingReports()).toHaveLength(0);

    expect(fs.existsSync(harness.loggerFile)).toBe(true);
    const logText = fs.readFileSync(harness.loggerFile, "utf8");
    expect(logText).toContain("worker.spawned");
    expect(logText).toContain("worker.registered");
    expect(logText).not.toContain(harness.secret);
    expect(logText).not.toContain("partial error output");
    expect(logText).not.toContain("HUGE_START_5F3A");
    expect(logText).not.toContain("HUGE_END_5F3A");
    expect(logText).not.toContain("MODE_HUGE_TASK");
    expect(logText).not.toContain("MODE_ERROR_TASK");
    expect(logText).not.toContain(harness.service.runtimeInfo.token);
    expect(logText).not.toContain("DSH_PI_HUB_TOKEN");
    expect(logText).not.toContain('"stack"');
    client.close();
  }, 120000);

  it("fails a running interval with BRIDGE_DISCONNECTED and never replays after real PI TUI /reload", async () => {
    const harness = await createE2EHarness({
      includeBridge: true,
      withLogger: true,
      extensionMode: "delay-settle",
      delayMs: 3000,
      terminateDelayMs: 4000,
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-session-${randomUUID()}`;
    await announceSession(client, dshSessionId);

    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
      30000,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: "MODE_ACTIVE_RELOAD_TASK",
    });
    // Wait for the model request, then let the controlled delayed agent_settled
    // handler hold the active DSH interval while PI is already non-streaming.
    await waitFor(
      () =>
        fs.existsSync(harness.providerLog) &&
        fs.readFileSync(harness.providerLog, "utf8").includes("MODE_ACTIVE_RELOAD_TASK")
          ? true
          : undefined,
      15000,
      "active model request",
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 600));
    const pty = harness.ptys[0];
    if (!pty) throw new Error("missing active worker PTY");
    pty.write("/reload\r");

    const delivery = await reportPromise;
    expect(delivery).toMatchObject({
      status: "failed",
      text: "",
      truncated: false,
      diagnostic: {
        code: "BRIDGE_DISCONNECTED",
        summary: "PI bridge connection was lost.",
      },
    });
    expect(delivery.threadId).toBe(delegation.threadId);
    const report = harness.service.repository.getReport(delivery.reportId);
    expect(report).toMatchObject({
      status: "failed",
      diagnostic_code: "BRIDGE_DISCONNECTED",
      diagnostic_summary: "PI bridge connection was lost.",
    });
    expect(harness.service.repository.getIntervalByThread(delegation.threadId)?.state).toBe(
      "failed",
    );
    expect(harness.service.repository.getThread(delegation.threadId)?.status).toBe("retired");
    client.sendFrame({
      type: "report.ack",
      attemptId: delivery.attemptId,
      reportId: delivery.reportId,
      deliveryMessageId: delivery.deliveryMessageId,
    });
    await waitFor(
      () => {
        const current = harness.service.repository.getReport(delivery.reportId);
        return current && current.delivered_at !== null ? current : undefined;
      },
      10000,
      "active reload report ack",
    );

    // The reload's new bridge extension tries to register while the old worker
    // is retired; the hub rejects it (observed as worker.frame_ignored).
    await waitFor(
      () => {
        const text = fs.readFileSync(harness.loggerFile, "utf8");
        return text.includes("worker.frame_ignored") && text.includes("retired_worker")
          ? true
          : undefined;
      },
      10000,
      "retired worker re-registration rejection",
    );
    // The old task triggered exactly one model request. While the PTY is kept
    // live briefly, a human prompt in the reloaded PI must not create a DSH
    // report or revive the old interval.
    const requestsBeforeHuman = fs.readFileSync(harness.providerLog, "utf8").trim().split("\n");
    expect(requestsBeforeHuman).toHaveLength(1);
    pty.write("HUMAN_AFTER_RELOAD_TASK\r");
    await waitFor(
      () =>
        fs.readFileSync(harness.providerLog, "utf8").includes("HUMAN_AFTER_RELOAD_TASK")
          ? true
          : undefined,
      10000,
      "human prompt after reload",
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
    expect(harness.service.repository.getReportByInterval(delivery.intervalId)?.report_id).toBe(
      delivery.reportId,
    );
    expect(harness.service.repository.listPendingReports()).toHaveLength(0);
    await waitFor(
      () => (pty.hasExited ? true : undefined),
      15000,
      "reloaded active worker PTY exit",
    );
    const logText = fs.readFileSync(harness.loggerFile, "utf8");
    expect(logText).toContain("worker.bridge_disconnected");
    expect(logText).toContain("worker.retired");
    expect(logText).toContain("worker.task_accepted");
    client.close();
  }, 60000);

  it("clears pending injection and never accepts, replays, or requests a model after real PI TUI /reload in the pending window", async () => {
    const harness = await createE2EHarness({
      includeBridge: true,
      withLogger: true,
      extensionMode: "delay-input",
      delayMs: 2500,
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-session-${randomUUID()}`;
    await announceSession(client, dshSessionId);

    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
      30000,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: "MODE_PENDING_RELOAD_TASK",
    });
    // Wait until the hub offered worker.task; the controlled input extension
    // holds PI preflight while session.isStreaming stays false.
    await waitFor(
      () =>
        fs.existsSync(harness.loggerFile) &&
        fs.readFileSync(harness.loggerFile, "utf8").includes("worker.task_offered")
          ? true
          : undefined,
      15000,
      "worker.task offered",
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    const pty = harness.ptys[0];
    if (!pty) throw new Error("missing pending worker PTY");
    pty.write("/reload\r");

    const delivery = await reportPromise;
    expect(delivery).toMatchObject({
      status: "failed",
      text: "",
      truncated: false,
      diagnostic: {
        code: "BRIDGE_DISCONNECTED",
        summary: "PI bridge connection was lost.",
      },
    });
    expect(delivery.threadId).toBe(delegation.threadId);
    expect(harness.service.repository.getIntervalByThread(delegation.threadId)?.state).toBe(
      "failed",
    );
    expect(harness.service.repository.getThread(delegation.threadId)?.status).toBe("retired");
    client.sendFrame({
      type: "report.ack",
      attemptId: delivery.attemptId,
      reportId: delivery.reportId,
      deliveryMessageId: delivery.deliveryMessageId,
    });
    await waitFor(
      () => {
        const current = harness.service.repository.getReport(delivery.reportId);
        return current && current.delivered_at !== null ? current : undefined;
      },
      10000,
      "pending reload report ack",
    );

    // Wait past the bridge's 5s confirmation window: no PI_INPUT_FAILED, no
    // late taskAccepted/outcome, no model request, and no second report.
    await new Promise<void>((resolve) => setTimeout(resolve, 5500));
    expect(fs.existsSync(harness.providerLog)).toBe(false);
    expect(harness.service.repository.getReportByInterval(delivery.intervalId)?.report_id).toBe(
      delivery.reportId,
    );
    expect(harness.service.repository.listPendingReports()).toHaveLength(0);
    await waitFor(
      () => (pty.hasExited ? true : undefined),
      10000,
      "reloaded pending worker PTY exit",
    );
    const logText = fs.readFileSync(harness.loggerFile, "utf8");
    expect(logText).toContain("worker.task_offered");
    expect(logText).not.toContain("worker.task_accepted");
    expect(logText).not.toContain("PI_INPUT_FAILED");
    expect(logText).toContain("worker.bridge_disconnected");
    expect(logText).toContain("worker.retired");
    client.close();
  }, 60000);
  it("[stop-real] protects a running real PI task with HUB_BUSY, then explicit stop reaps the owned worker with no attach", async () => {
    const slowReply = `PI_SLOW_STOP_${randomUUID()}_${"x".repeat(220)}`;
    const harness = await createE2EHarness({
      includeBridge: true,
      reply: slowReply,
      tokensPerSecond: 8,
      withLogger: true,
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-session-${randomUUID()}`;
    await announceSession(client, dshSessionId);
    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
      45000,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: `REAL_STOP_ACTIVE_${randomUUID()}`,
    });
    await waitFor(
      () =>
        harness.service.repository.getIntervalByThread(delegation.threadId)?.state === "running"
          ? true
          : undefined,
      15000,
      "real PI interval running",
    );
    const operator = await connectCli(harness);
    const busy = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 10000);
    expect(busy).toMatchObject({ type: "hub.stop.result", ok: false, code: "HUB_BUSY" });
    const pty = harness.ptys[0];
    if (!pty) throw new Error("missing real worker PTY");
    expect(pty.hasExited).toBe(false);
    expect(fs.existsSync(harness.service.paths.runtimeFile)).toBe(true);

    const delivery = await reportPromise;
    expect(delivery).toMatchObject({
      type: "report.deliver",
      threadId: delegation.threadId,
      status: "completed",
      text: slowReply,
    });
    acknowledgeReport(client, delivery);
    await waitFor(
      () => {
        const report = harness.service.repository.getReport(delivery.reportId);
        return report && report.delivered_at !== null ? report : undefined;
      },
      10000,
      "real worker report acknowledged",
    );
    expect(harness.service.repository.listPendingReports()).toHaveLength(0);
    expect(harness.ptys).toHaveLength(1);
    expect(pty.hasExited).toBe(false);

    const stopped = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 10000);
    expect(stopped).toMatchObject({ type: "hub.stop.result", ok: true });
    await harness.service.stopped;
    await waitFor(() => (pty.hasExited ? true : undefined), 10000, "real worker PTY exit");
    expect(fs.existsSync(harness.service.paths.runtimeFile)).toBe(false);
    const providerRequests = fs
      .readFileSync(harness.providerLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { request: number });
    expect(providerRequests).toHaveLength(1);
    expect(fs.readFileSync(harness.loggerFile, "utf8")).not.toContain(slowReply);
    client.close();
  }, 70000);

  it("[stop-real] closes a real attach Controller and reaps the idle real PI worker on explicit stop", async () => {
    const harness = await createE2EHarness({
      includeBridge: true,
      persistSessions: true,
      withLogger: true,
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-session-${randomUUID()}`;
    await announceSession(client, dshSessionId);
    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: `REAL_STOP_IDLE_${randomUUID()}`,
    });
    const delivery = await reportPromise;
    expect(delivery.status).toBe("completed");
    acknowledgeReport(client, delivery);
    await waitFor(
      () => {
        const report = harness.service.repository.getReport(delivery.reportId);
        return report && report.delivered_at !== null ? report : undefined;
      },
      10000,
      "idle worker report acknowledged",
    );
    const pty = harness.ptys[0];
    if (!pty) throw new Error("missing idle real worker PTY");
    const controller = spawnRealAttach(harness, delegation.threadId);
    await controller.waitForOutput("E2E_PI_WORKER_REPLY", 15000);
    expect(controller.host.hasExited).toBe(false);
    expect(pty.hasExited).toBe(false);
    expect(harness.service.repository.listActiveIntervals()).toHaveLength(0);
    const reportsBefore = harness.service.repository.listPendingReports().length;
    expect(reportsBefore).toBe(0);

    const operator = await connectCli(harness);
    const stopped = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 10000);
    expect(stopped).toMatchObject({ type: "hub.stop.result", ok: true });
    await harness.service.stopped;
    await waitFor(() => (pty.hasExited ? true : undefined), 10000, "idle worker PTY exit");
    await waitFor(
      () => (controller.host.hasExited ? true : undefined),
      10000,
      "attach closed by stop",
    );
    expect(fs.existsSync(harness.service.paths.runtimeFile)).toBe(false);
    expect(fs.readFileSync(harness.loggerFile, "utf8")).not.toContain("E2E_PI_WORKER_REPLY");
    client.close();
  }, 60000);

  it("[stop-real] stops a real Controller executing only a pure-human PI turn without a report or hub log leak", async () => {
    const humanMarker = `HUMAN_ONLY_INPUT_${randomUUID()}`;
    const humanReply = `HUMAN_ONLY_REPLY_${randomUUID()}_${"h".repeat(220)}`;
    const harness = await createE2EHarness({
      includeBridge: true,
      persistSessions: true,
      withLogger: true,
      reply: humanReply,
      tokensPerSecond: 10,
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-session-${randomUUID()}`;
    await announceSession(client, dshSessionId);
    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
      45000,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: `REAL_STOP_HUMAN_BASE_${randomUUID()}`,
    });
    const delivery = await reportPromise;
    expect(delivery).toMatchObject({ status: "completed", text: humanReply });
    acknowledgeReport(client, delivery);
    await waitFor(
      () => {
        const report = harness.service.repository.getReport(delivery.reportId);
        return report && report.delivered_at !== null ? report : undefined;
      },
      10000,
      "baseline report acknowledged before human turn",
    );
    const pty = harness.ptys[0];
    if (!pty) throw new Error("missing real worker PTY for human turn");
    const controller = spawnRealAttach(harness, delegation.threadId);
    await controller.waitForOutput("HUMAN_ONLY_REPLY_", 15000);
    controller.write(humanMarker + "\r");
    await waitFor(
      () => {
        if (!fs.existsSync(harness.providerLog)) return undefined;
        const entries = fs
          .readFileSync(harness.providerLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { request: number; userText: string });
        return entries.length >= 2 && entries[1]?.userText.includes(humanMarker) ? true : undefined;
      },
      15000,
      "pure-human prompt reaches real PI provider",
    );
    expect(harness.service.repository.listActiveIntervals()).toHaveLength(0);
    expect(harness.service.repository.listPendingReports()).toHaveLength(0);
    const operator = await connectCli(harness);
    const stopped = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 10000);
    expect(stopped).toMatchObject({ type: "hub.stop.result", ok: true });
    await harness.service.stopped;
    await waitFor(() => (pty.hasExited ? true : undefined), 10000, "human-turn worker PTY exit");
    await waitFor(
      () => (controller.host.hasExited ? true : undefined),
      10000,
      "human attach closed",
    );
    expect(fs.existsSync(harness.service.paths.runtimeFile)).toBe(false);
    expect(findLocalFileContaining(harness.agentDir, ".jsonl", humanMarker)).toBeDefined();
    for (const file of collectFiles(harness.logsRoot, ".jsonl")) {
      const text = fs.readFileSync(file, "utf8");
      expect(text).not.toContain(humanMarker);
      expect(text).not.toContain(humanReply);
    }
    for (const file of collectFiles(harness.home, ".sqlite3")) {
      expect(fs.readFileSync(file).includes(Buffer.from(humanMarker, "utf8"))).toBe(false);
    }
    client.close();
  }, 90000);

  it("[attach-real] built attach CLI drives a real hub PTY worker through Controller/Observer, resize, takeover, detach, and reconnect", async () => {
    const harness = await createE2EHarness({
      includeBridge: true,
      persistSessions: true,
      withLogger: true,
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-session-${randomUUID()}`;
    await announceSession(client, dshSessionId);
    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: `REAL_ATTACH_TASK_${randomUUID()}`,
    });
    const delivery = await reportPromise;
    expect(delivery).toMatchObject({ status: "completed", text: "E2E_PI_WORKER_REPLY" });
    acknowledgeReport(client, delivery);
    await waitFor(
      () => {
        const report = harness.service.repository.getReport(delivery.reportId);
        return report && report.delivered_at !== null ? report : undefined;
      },
      10000,
      "initial real report acknowledged",
    );
    const pty = harness.ptys[0];
    if (!pty) throw new Error("missing real hub PTY worker");
    const controller = spawnRealAttach(harness, delegation.threadId, 100, 32);
    await controller.waitForOutput("E2E_PI_WORKER_REPLY", 20000);
    await waitFor(
      () => (pty.cols === 100 && pty.rows === 32 ? true : undefined),
      10000,
      "real worker accepts Controller geometry",
    );
    const observer = spawnRealAttach(harness, delegation.threadId, 80, 24);
    await observer.waitForOutput("E2E_PI_WORKER_REPLY", 20000);
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    expect(pty.cols).toBe(100);
    expect(pty.rows).toBe(32);
    const observerForbidden = `OBSERVER_FORBIDDEN_${randomUUID()}`;
    observer.write(`${observerForbidden}\r`);
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    expect(readProviderEntries(harness.providerLog)).toHaveLength(1);
    expect(readProviderEntries(harness.providerLog)[0]?.userText).not.toContain(observerForbidden);
    controller.host.resize(120, 34);
    await waitFor(
      () => (pty.cols === 120 && pty.rows === 34 ? true : undefined),
      10000,
      "real worker PTY resized by Controller",
    );
    await controller.waitForOutput("\u001b[8;34;120t", 10000);
    await observer.waitForOutput("\u001b[8;34;120t", 10000);
    const takeover = spawnRealAttach(harness, delegation.threadId, 90, 28, ["--takeover"]);
    await takeover.waitForOutput("E2E_PI_WORKER_REPLY", 20000);
    await waitFor(
      () => (pty.cols === 90 && pty.rows === 28 ? true : undefined),
      10000,
      "real worker PTY resized by takeover Controller",
    );
    expect(controller.host.hasExited).toBe(false);
    expect(observer.host.hasExited).toBe(false);
    const takeoverPrompt = `REAL_TAKEOVER_HUMAN_${randomUUID()}`;
    const demoted = `DEMOTED_MUST_NOT_REACH_${randomUUID()}`;
    controller.write(`${demoted}\r`);
    observer.write(`${observerForbidden}_AFTER\r`);
    takeover.write(`${takeoverPrompt}\r`);
    await waitFor(
      () => (readProviderEntries(harness.providerLog).length >= 2 ? true : undefined),
      15000,
      "takeover Controller input reaches real PI",
    );
    const providerEntries = readProviderEntries(harness.providerLog);
    expect(providerEntries).toHaveLength(2);
    expect(providerEntries[1]?.userText).toContain(takeoverPrompt);
    expect(providerEntries.map((entry) => entry.userText).join("\n")).not.toContain(demoted);
    expect(providerEntries.map((entry) => entry.userText).join("\n")).not.toContain(
      observerForbidden,
    );
    await waitFor(
      () =>
        fs.readFileSync(harness.loggerFile, "utf8").includes("worker.idle") ? true : undefined,
      15000,
      "real PI pure-human turn settles",
    );
    expect(controller.host.hasExited).toBe(false);
    expect(observer.host.hasExited).toBe(false);
    expect(takeover.host.hasExited).toBe(false);
    expect(pty.hasExited).toBe(false);
    expect(harness.service.repository.listActiveIntervals()).toHaveLength(0);
    expect(harness.service.repository.listPendingReports()).toHaveLength(0);
    controller.host.write(Buffer.from([0x1d]));
    observer.host.write(Buffer.from([0x1d]));
    takeover.host.write(Buffer.from([0x1d]));
    await waitFor(
      () =>
        controller.host.hasExited && observer.host.hasExited && takeover.host.hasExited
          ? true
          : undefined,
      10000,
      "all real attach clients detach",
    );
    expect(pty.hasExited).toBe(false);
    for (const realAttach of [controller, observer, takeover])
      expect(realAttach.output()).not.toContain('"level":"');
    const reconnect = spawnRealAttach(harness, delegation.threadId, 82, 26);
    await reconnect.waitForOutput("E2E_PI_WORKER_REPLY", 20000);
    await waitFor(
      () => (pty.cols === 82 && pty.rows === 26 ? true : undefined),
      10000,
      "reconnected real attach becomes Controller and resizes worker",
    );
    expect(pty.hasExited).toBe(false);
    expect(reconnect.output()).not.toContain(observerForbidden);
    const logText = collectFiles(harness.logsRoot, ".jsonl")
      .map((file) => fs.readFileSync(file, "utf8"))
      .join("\n");
    expect(logText).not.toContain(takeoverPrompt);
    expect(logText).not.toContain(observerForbidden);
    expect(logText).not.toContain(demoted);
    expect(logText).not.toContain("E2E_PI_WORKER_REPLY");
    client.close();
  }, 120000);
});
