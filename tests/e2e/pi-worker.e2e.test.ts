import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type {
  DelegateRequestFrame,
  HealthRequestFrame,
  ProtocolFrame,
  ReportDeliverFrame,
} from "../../packages/contracts/dist/index.js";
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
        contextWindow: 128000,
        maxTokens: 4096
      }
    ]
  });
  let requests = 0;
  const response = (context) => {
    requests += 1;
    if (logPath) {
      fs.appendFileSync(
        logPath,
        JSON.stringify({ request: requests, userText: lastUserText(context) }) + "\n"
      );
    }
    return ai.fauxAssistantMessage("E2E_PI_WORKER_REPLY");
  };
  faux.setResponses(Array.from({ length: 10 }, () => response));
  pi.registerProvider(faux.provider);
}
`;

interface HarnessOptions {
  readonly includeBridge: boolean;
  readonly registerTimeoutMs?: number;
  readonly startupFailure?: boolean;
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
}

function baseWorkerEnv(agentDir: string, providerLog: string): Record<string, string> {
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
    DSH_PI_TEST_RESPONSE_MODE: "normal",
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
  const pipeName = `\\\\.\\pipe\\dsh-pi-e2e-pi-worker-${randomUUID()}`;
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");

  const ptys: HubPtyHost[] = [];
  const createWorkerPty: WorkerPtyFactory = (ptyOptions) => {
    const pty = new HubPtyHost(ptyOptions);
    ptys.push(pty);
    return pty;
  };
  const envUsed: Array<Record<string, string | undefined>> = [];
  const resolver: WorkerCommandResolver = (request) => {
    expect(request.bridgeEntry).toBe(bridgeEntry);
    if (options.startupFailure) {
      const env = baseWorkerEnv(agentDir, providerLog);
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
      "--no-session",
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
    const env = baseWorkerEnv(agentDir, providerLog);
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
  const service = await startHubService({
    home,
    config,
    pipeName,
    workerBridgeEntry: bridgeEntry,
    workerCommandResolver: resolver,
    createWorkerPty,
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
  };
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
});
