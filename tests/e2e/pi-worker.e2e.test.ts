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
  type WorkerCommandResolver,
  type WorkerPtyFactory,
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
    return ai.fauxAssistantMessage("E2E_PI_WORKER_REPLY");
  };
  faux.setResponses(Array.from({ length: 20 }, () => response));
  pi.registerProvider(faux.provider);
}
`;

interface HarnessOptions {
  readonly includeBridge: boolean;
  readonly registerTimeoutMs?: number;
  readonly startupFailure?: boolean;
  readonly responseModes?: readonly string[];
  readonly persistSessions?: boolean;
  readonly withLogger?: boolean;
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
  const providerLog = path.join(root, "provider.ndjson");
  const home = path.join(root, "hub-home");
  const logsRoot = path.join(home, "logs");
  const loggerFile = path.join(logsRoot, "hub", "e2e-hub.jsonl");
  const secret = `SECRET_PROVIDER_ERROR_MARKER_${randomUUID()}`;
  const pipeName = `\\\\.\\pipe\\dsh-pi-e2e-pi-worker-${randomUUID()}`;
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");

  const modes = [...(options.responseModes ?? ["normal"])];
  const ptys: HubPtyHost[] = [];
  const createWorkerPty: WorkerPtyFactory = (ptyOptions) => {
    const pty = new HubPtyHost(ptyOptions);
    ptys.push(pty);
    return pty;
  };
  const envUsed: Array<Record<string, string | undefined>> = [];
  const resolver: WorkerCommandResolver = (request) => {
    expect(request.bridgeEntry).toBe(bridgeEntry);
    const mode = options.startupFailure ? "normal" : (modes.shift() ?? "normal");
    if (options.startupFailure) {
      const env = baseWorkerEnv(agentDir, providerLog, mode, secret);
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
      ...(options.includeBridge ? ["--extension", request.bridgeEntry] : []),
      "--provider",
      "bridge-test-faux",
      "--model",
      "bridge-test-faux-1",
    ];
    const env = baseWorkerEnv(agentDir, providerLog, mode, secret);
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
});
