import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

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
  const defaultReply = process.env.DSH_PI_TEST_REPLY || "STOP_E2E_DEFAULT_REPLY";
  const rulesPath = process.env.DSH_PI_TEST_RULES_PATH;
  const rules = rulesPath ? JSON.parse(fs.readFileSync(rulesPath, "utf8")) : [];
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
    const userText = lastUserText(context);
    if (logPath) {
      fs.appendFileSync(
        logPath,
        JSON.stringify({ request: requests, mode, userText }) + "\n"
      );
    }
    if (mode === "ui" && requests === 1) {
      return ai.fauxAssistantMessage(
        [ai.fauxToolCall("ui_prompt_tool", {}, { id: "ui-call-1" })],
        { stopReason: "toolUse" }
      );
    }
    const rule = rules.find((entry) => userText.includes(entry.contains));
    return ai.fauxAssistantMessage(rule ? rule.reply : defaultReply);
  };
  faux.setResponses(Array.from({ length: 20 }, () => response));
  pi.registerProvider(faux.provider);
}
`;

const UI_TOOL_EXTENSION_SOURCE = String.raw`
export default function uiToolExtension(pi) {
  pi.registerTool({
    name: "ui_prompt_tool",
    label: "UI Prompt Tool",
    description: "Test-only tool that opens the official confirm dialog.",
    promptSnippet: "Test-only tool for UI prompt observation.",
    promptGuidelines: ["Use ui_prompt_tool only when the test fixture requests it."],
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false
    },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const answer = await ctx.ui.confirm("STOP_E2E_UI_TITLE", "STOP_E2E_UI_BODY");
      return {
        content: [{ type: "text", text: "UI_CONFIRMED:" + String(answer) }],
        details: { answer }
      };
    }
  });
}
`;

const DELAY_EXTENSION_SOURCE = String.raw`
export default async function delayExtension(_pi) {
  const ms = Number(process.env.DSH_PI_TEST_BOOT_DELAY_MS || "0");
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}
`;

interface ProviderRule {
  readonly contains: string;
  readonly reply: string;
}

interface HarnessOptions {
  readonly providerMode?: "normal" | "ui";
  readonly rules?: readonly ProviderRule[];
  readonly reply?: string;
  readonly tokensPerSecond?: number;
  readonly persistSessions?: boolean;
  readonly bootDelayMs?: number;
}

interface PtyRecord {
  readonly host: HubPtyHost;
  exit: HubPtyExit | undefined;
}

interface RealAttach {
  readonly host: HubPtyHost;
  output(): string;
  write(data: string | Uint8Array): void;
  waitForOutput(text: string, timeoutMs?: number): Promise<void>;
}

interface Harness {
  readonly root: string;
  readonly workspace: string;
  readonly agentDir: string;
  readonly marker: string;
  readonly providerLog: string;
  readonly home: string;
  readonly hubLogFile: string;
  readonly pipeName: string;
  readonly service: Awaited<ReturnType<typeof startHubService>>;
  readonly ptys: PtyRecord[];
  readonly attachHosts: RealAttach[];
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // Best-effort cleanup.
    }
  }
});

function requireRealHosts(): void {
  const missing = [piCli, piAi, bridgeEntry, cliEntry].filter((file) => !fs.existsSync(file));
  if (missing.length > 0) {
    throw new Error(`real host prerequisites missing: ${missing.join(", ")}`);
  }
}

function cleanBaseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) continue;
    if (key.startsWith("DSH_PI_") || key.startsWith("PI_")) continue;
    if (key === "DSH_HOME" || key === "DSH_PACKAGE_ROOT") continue;
    env[key] = value;
  }
  return env;
}

async function waitFor<T>(
  condition: () => T | undefined,
  timeoutMs: number,
  description: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = condition();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${description}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function queryMarkerProcesses(marker: string): Promise<Array<{ pid: number; name: string }>> {
  const script = [
    "$ErrorActionPreference='Stop'",
    "$m=$env:DSH_PI_STOP_MARKER",
    'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($m) } | ForEach-Object { "{0}|{1}" -f $_.ProcessId,$_.Name }',
  ].join("; ");
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...cleanBaseEnv(), DSH_PI_STOP_MARKER: marker },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore.
      }
      reject(new Error("marker process query timed out"));
    }, 15000);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`marker process query failed (${code}): ${stderr.trim()}`));
        return;
      }
      const entries: Array<{ pid: number; name: string }> = [];
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [pidText, name] = trimmed.split("|");
        const pid = Number(pidText);
        if (Number.isInteger(pid) && pid > 0) {
          entries.push({ pid, name: name ?? "" });
        }
      }
      resolve(entries);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function waitForMarkerPresence(
  marker: string,
  timeoutMs = 8000,
): Promise<Array<{ pid: number; name: string }>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await queryMarkerProcesses(marker);
    if (current.length > 0) return current;
    if (Date.now() >= deadline) {
      throw new Error("timed out waiting for owned PI worker process by OS command line");
    }
    await sleep(150);
  }
}

async function waitForMarkerEmpty(
  marker: string,
  timeoutMs = 15000,
): Promise<Array<{ pid: number; name: string }>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await queryMarkerProcesses(marker);
    if (current.length === 0) return current;
    if (Date.now() >= deadline) {
      throw new Error(
        `owned PI worker processes still alive after stop: ${current
          .map((entry) => `${entry.pid}:${entry.name}`)
          .join(", ")}`,
      );
    }
    await sleep(200);
  }
}

function readProviderEntries(
  filePath: string,
): Array<{ request: number; mode: string; userText: string }> {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { request: number; mode: string; userText: string });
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

function findFileContainingBytes(root: string, needle: Buffer): string | undefined {
  if (!fs.existsSync(root)) return undefined;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const nested = findFileContainingBytes(fullPath, needle);
      if (nested !== undefined) return nested;
    } else if (entry.isFile()) {
      const bytes = fs.readFileSync(fullPath);
      if (bytes.includes(needle)) return fullPath;
    }
  }
  return undefined;
}

function readReportSnapshot(dbPath: string): Array<Record<string, string | number | null>> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT report_id, interval_id, thread_id, source_message_id, delivery_message_id, correlation_id, status, body, truncated, diagnostic_code, diagnostic_summary, created_at, delivered_at FROM reports ORDER BY report_id",
      )
      .all() as Array<Record<string, string | number | null>>;
  } finally {
    db.close();
  }
}

function readIntervalSnapshot(dbPath: string): Array<Record<string, string | number | null>> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT interval_id, thread_id, message_id, correlation_id, state, worker_instance_id, started_at, terminal_at, attention_kind FROM interval_runs ORDER BY interval_id",
      )
      .all() as Array<Record<string, string | number | null>>;
  } finally {
    db.close();
  }
}

async function waitForAttachOpened(home: string, timeoutMs = 15000): Promise<void> {
  await waitFor(
    () => {
      for (const file of collectFiles(path.join(home, "logs", "attach"), ".jsonl")) {
        if (fs.readFileSync(file, "utf8").includes('"event":"attach.opened"')) return true;
      }
      return undefined;
    },
    timeoutMs,
    "real attach client opened",
  );
}

async function createHarness(options: HarnessOptions): Promise<Harness> {
  requireRealHosts();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-stop-recovery-e2e-"));
  cleanups.push(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const workspace = path.join(root, "workspace");
  const agentDir = path.join(root, `pi-agent-${randomUUID()}`);
  const providerExtension = path.join(root, "provider-extension.js");
  const uiToolExtension = path.join(root, "ui-tool-extension.js");
  const delayExtension = path.join(root, "delay-extension.js");
  const rulesPath = path.join(root, "provider-rules.json");
  const providerLog = path.join(root, "provider.ndjson");
  const home = path.join(root, "hub-home");
  const pipeName = `\\\\.\\pipe\\dsh-pi-stop-recovery-e2e-${randomUUID()}`;
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
  fs.writeFileSync(uiToolExtension, UI_TOOL_EXTENSION_SOURCE, "utf8");
  fs.writeFileSync(delayExtension, DELAY_EXTENSION_SOURCE, "utf8");
  fs.writeFileSync(rulesPath, JSON.stringify(options.rules ?? []), "utf8");

  const ptys: PtyRecord[] = [];
  const attachHosts: RealAttach[] = [];
  const createWorkerPty: WorkerPtyFactory = (ptyOptions): WorkerPtyHost => {
    const host = new HubPtyHost(ptyOptions);
    const record: PtyRecord = { host, exit: undefined };
    host.onExit((exit) => {
      record.exit = exit;
    });
    ptys.push(record);
    return host;
  };
  const resolver: WorkerCommandResolver = (request) => {
    expect(request.bridgeEntry).toBe(bridgeEntry);
    const env = cleanBaseEnv();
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
      ...(options.providerMode === "ui" ? ["--extension", uiToolExtension] : []),
      ...(options.bootDelayMs !== undefined ? ["--extension", delayExtension] : []),
      "--extension",
      request.bridgeEntry,
      "--provider",
      "bridge-test-faux",
      "--model",
      "bridge-test-faux-1",
    ];
    return {
      file: process.execPath,
      args,
      cwd: request.cwd,
      env: {
        ...env,
        PI_OFFLINE: "1",
        PI_CODING_AGENT_DIR: agentDir,
        DSH_PI_TEST_PI_AI_PATH: piAi,
        DSH_PI_TEST_PROVIDER_LOG: providerLog,
        DSH_PI_TEST_RESPONSE_MODE: options.providerMode ?? "normal",
        DSH_PI_TEST_RULES_PATH: rulesPath,
        ...(options.reply !== undefined ? { DSH_PI_TEST_REPLY: options.reply } : {}),
        ...(options.tokensPerSecond !== undefined
          ? { DSH_PI_TEST_TOKENS_PER_SECOND: String(options.tokensPerSecond) }
          : {}),
        ...(options.bootDelayMs !== undefined
          ? { DSH_PI_TEST_BOOT_DELAY_MS: String(options.bootDelayMs) }
          : {}),
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      },
    };
  };
  const logger = createDiagnosticLogger({
    home,
    component: "hub",
    env: {},
    instanceId: "stop-e2e-hub",
  });
  const hubLogFile = path.join(home, "logs", "hub", "stop-e2e-hub.jsonl");
  const service = await startHubService({
    home,
    config: DEFAULT_HUB_CONFIG,
    pipeName,
    workerBridgeEntry: bridgeEntry,
    workerCommandResolver: resolver,
    createWorkerPty,
    piAgentDir: agentDir,
    logger,
  });
  cleanups.push(async () => {
    for (const attach of attachHosts) {
      if (!attach.host.hasExited) {
        await attach.host.terminate().catch(() => undefined);
      }
    }
    for (const record of ptys) {
      if (!record.host.hasExited) {
        await record.host.terminate().catch(() => undefined);
      }
    }
    await service.close().catch(() => undefined);
  });
  const harness: Harness = {
    root,
    workspace,
    agentDir,
    marker: agentDir,
    providerLog,
    home,
    hubLogFile,
    pipeName,
    service,
    ptys,
    attachHosts,
  };
  return harness;
}

async function connectDsh(harness: Harness): Promise<HubIpcClient> {
  const client = await HubIpcClient.connect({
    pipeName: harness.service.runtimeInfo.pipeName,
    token: harness.service.runtimeInfo.token,
    clientKind: "dsh-plugin",
    clientInstanceId: randomUUID(),
    timeoutMs: 5000,
  });
  cleanups.push(() => {
    client.close();
  });
  return client;
}

async function connectCli(harness: Harness): Promise<HubIpcClient> {
  const client = await HubIpcClient.connect({
    pipeName: harness.service.runtimeInfo.pipeName,
    token: harness.service.runtimeInfo.token,
    clientKind: "cli",
    clientInstanceId: randomUUID(),
    timeoutMs: 5000,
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

async function sendDelegation(
  client: HubIpcClient,
  input: {
    readonly workdir: string;
    readonly dshSessionId: string;
    readonly content: string;
  },
): Promise<{
  readonly messageId: string;
  readonly threadId: string;
}> {
  const request: DelegateRequestFrame = {
    type: "delegate.request",
    requestId: randomUUID(),
    messageId: randomUUID(),
    correlationId: randomUUID(),
    dshSessionId: input.dshSessionId,
    workdir: input.workdir,
    content: input.content,
  };
  const result = await client.request(request);
  if (result.type !== "delegate.result" || !result.ok) {
    throw new Error("delegate request was not accepted");
  }
  return { messageId: result.messageId, threadId: result.threadId };
}

function acknowledgeReport(client: HubIpcClient, delivery: ReportDeliverFrame): void {
  client.sendFrame({
    type: "report.ack",
    attemptId: delivery.attemptId,
    reportId: delivery.reportId,
    deliveryMessageId: delivery.deliveryMessageId,
  });
}

async function completeTask(
  harness: Harness,
  client: HubIpcClient,
  dshSessionId: string,
  content: string,
): Promise<{
  readonly threadId: string;
  readonly messageId: string;
  readonly delivery: ReportDeliverFrame;
}> {
  const reportPromise = nextReportDelivery(
    client,
    (frame) => frame.dshSessionId === dshSessionId,
    45000,
  );
  const delegation = await sendDelegation(client, {
    workdir: harness.workspace,
    dshSessionId,
    content,
  });
  const delivery = await reportPromise;
  expect(delivery).toMatchObject({
    type: "report.deliver",
    dshSessionId,
    threadId: delegation.threadId,
    status: "completed",
    truncated: false,
  });
  acknowledgeReport(client, delivery);
  await waitFor(
    () => {
      const report = harness.service.repository.getReport(delivery.reportId);
      return report && report.delivered_at !== null ? report : undefined;
    },
    10000,
    "baseline report acknowledged",
  );
  return { ...delegation, delivery };
}

function spawnRealAttach(
  harness: Harness,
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
  host.onOutput((chunk) => {
    output += chunk.data.toString("utf8");
  });
  const attach: RealAttach = {
    host,
    output: () => output,
    write: (data) => host.write(data),
    waitForOutput: async (text, timeoutMs = 20000) => {
      await waitFor(
        () => (output.includes(text) ? true : undefined),
        timeoutMs,
        `real attach output containing ${text}`,
      );
    },
  };
  harness.attachHosts.push(attach);
  cleanups.push(() => {
    if (!host.hasExited) void host.terminate().catch(() => undefined);
  });
  return attach;
}

function waitForHostExit(host: HubPtyHost, timeoutMs = 15000): Promise<HubPtyExit> {
  return new Promise<HubPtyExit>((resolve, reject) => {
    if (host.hasExited) {
      void host.waitForExit().then(resolve, reject);
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error("timed out waiting for real process exit"));
    }, timeoutMs);
    timer.unref?.();
    host.onExit((exit) => {
      clearTimeout(timer);
      resolve(exit);
    });
  });
}

async function assertAttachClosedNormally(attach: RealAttach): Promise<void> {
  const exit = await waitForHostExit(attach.host, 15000);
  expect(attach.host.hasExited).toBe(true);
  expect(exit.exitCode).toBe(1);
  expect(attach.output()).toContain("dsh-pi:");
}

async function assertOwnedPtyExited(
  record: PtyRecord | undefined,
  timeoutMs = 15000,
): Promise<void> {
  if (record === undefined) throw new Error("missing real worker PTY record");
  const exit = await waitForHostExit(record.host, timeoutMs);
  expect(record.host.hasExited).toBe(true);
  expect(record.exit).toBeDefined();
  expect(exit).toEqual(record.exit);
}

async function assertReconnectFails(
  harness: Harness,
  operator: HubIpcClient,
  threadId: string,
): Promise<void> {
  await waitFor(
    () => (operator.isClosed ? true : undefined),
    5000,
    "operator connection closed after hub stop",
  );
  await expect(
    operator.request({ type: "health.request", requestId: randomUUID() }, 1000),
  ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
  await expect(
    HubIpcClient.connect({
      pipeName: harness.service.runtimeInfo.pipeName,
      token: harness.service.runtimeInfo.token,
      clientKind: "cli",
      timeoutMs: 2000,
    }),
  ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });

  const result = await new Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    const child: ChildProcess = spawn(process.execPath, [cliEntry, "attach", threadId], {
      cwd: harness.workspace,
      env: { ...cleanBaseEnv(), DSH_PI_EMPLOYEE_HOME: harness.home },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore.
      }
      reject(new Error("attach reconnect to closed hub did not exit"));
    }, 10000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("HUB_UNAVAILABLE");
}

async function assertStopReapedAndClean(
  harness: Harness,
  operator: HubIpcClient,
  input: {
    readonly threadId: string;
    readonly markerProcesses: ReadonlyArray<{ pid: number; name: string }>;
    readonly reportsBefore: Array<Record<string, string | number | null>>;
    readonly intervalsBefore: Array<Record<string, string | number | null>>;
    readonly attach?: RealAttach;
  },
): Promise<void> {
  await harness.service.stopped;
  expect(fs.existsSync(harness.service.paths.runtimeFile)).toBe(false);
  expect(harness.ptys.length).toBeGreaterThan(0);
  for (const record of harness.ptys) {
    await assertOwnedPtyExited(record);
  }
  const remaining = await waitForMarkerEmpty(harness.marker, 15000);
  expect(remaining).toEqual([]);
  for (const process of input.markerProcesses) {
    expect(processAlive(process.pid)).toBe(false);
  }
  if (input.attach !== undefined) {
    await assertAttachClosedNormally(input.attach);
  }
  expect(readReportSnapshot(harness.service.paths.databasePath)).toEqual(input.reportsBefore);
  expect(readIntervalSnapshot(harness.service.paths.databasePath)).toEqual(input.intervalsBefore);
  await assertReconnectFails(harness, operator, input.threadId);
}

describe("[stop-recovery] real hub + WorkerManager + HubPtyHost + attach broker explicit stop E2E", () => {
  it("[stop-recovery] reaps a live completed-task PI worker with no attach, no new reports, and fails reconnect", async () => {
    const harness = await createHarness({ reply: "STOP_NO_ATTACH_REPLY" });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-stop-no-attach-${randomUUID()}`;
    await announceSession(client, dshSessionId);
    const completed = await completeTask(
      harness,
      client,
      dshSessionId,
      `STOP_NO_ATTACH_TASK_${randomUUID()}`,
    );
    expect(completed.delivery.text).toBe("STOP_NO_ATTACH_REPLY");
    expect(harness.attachHosts).toHaveLength(0);
    expect(harness.ptys).toHaveLength(1);
    expect(harness.service.repository.listActiveIntervals()).toHaveLength(0);
    expect(harness.service.repository.listPendingReports()).toHaveLength(0);

    const markerProcesses = await waitForMarkerPresence(harness.marker);
    expect(markerProcesses.length).toBeGreaterThan(0);
    const reportsBefore = readReportSnapshot(harness.service.paths.databasePath);
    const intervalsBefore = readIntervalSnapshot(harness.service.paths.databasePath);
    expect(reportsBefore).toHaveLength(1);
    expect(fs.existsSync(harness.service.paths.runtimeFile)).toBe(true);

    const operator = await connectCli(harness);
    const stopped = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 15000);
    expect(stopped).toMatchObject({ type: "hub.stop.result", ok: true });
    await assertStopReapedAndClean(harness, operator, {
      threadId: completed.threadId,
      markerProcesses,
      reportsBefore,
      intervalsBefore,
    });
  }, 90000);

  it("[stop-recovery] closes a real idle Controller attach and reaps the live PI worker on explicit stop", async () => {
    const harness = await createHarness({ reply: "STOP_IDLE_ATTACH_REPLY" });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-stop-idle-attach-${randomUUID()}`;
    await announceSession(client, dshSessionId);
    const completed = await completeTask(
      harness,
      client,
      dshSessionId,
      `STOP_IDLE_ATTACH_TASK_${randomUUID()}`,
    );
    expect(harness.service.repository.listActiveIntervals()).toHaveLength(0);
    const controller = spawnRealAttach(harness, completed.threadId, 100, 32);
    await waitForAttachOpened(harness.home);
    await controller.waitForOutput("STOP_IDLE_ATTACH_REPLY", 20000);
    expect(controller.host.hasExited).toBe(false);
    expect(harness.ptys[0]?.host.hasExited).toBe(false);

    const markerProcesses = await waitForMarkerPresence(harness.marker);
    const reportsBefore = readReportSnapshot(harness.service.paths.databasePath);
    const intervalsBefore = readIntervalSnapshot(harness.service.paths.databasePath);
    expect(reportsBefore).toHaveLength(1);
    const operator = await connectCli(harness);
    const stopped = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 15000);
    expect(stopped).toMatchObject({ type: "hub.stop.result", ok: true });
    await assertStopReapedAndClean(harness, operator, {
      threadId: completed.threadId,
      markerProcesses,
      reportsBefore,
      intervalsBefore,
      attach: controller,
    });
  }, 90000);

  it("[stop-recovery] reaps a real Controller executing only a pure-human PI turn without hub state or report leakage", async () => {
    const humanMarker = `STOP_PURE_HUMAN_INPUT_${randomUUID()}`;
    const humanReply = `STOP_PURE_HUMAN_REPLY_${randomUUID()}_${"h".repeat(1800)}`;
    const baselineReply = "STOP_HUMAN_BASELINE_REPLY";
    const harness = await createHarness({
      persistSessions: true,
      reply: baselineReply,
      tokensPerSecond: 25,
      rules: [{ contains: humanMarker, reply: humanReply }],
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-stop-human-turn-${randomUUID()}`;
    await announceSession(client, dshSessionId);
    const completed = await completeTask(
      harness,
      client,
      dshSessionId,
      `STOP_HUMAN_BASELINE_TASK_${randomUUID()}`,
    );
    expect(harness.service.repository.listActiveIntervals()).toHaveLength(0);
    expect(harness.service.repository.listPendingReports()).toHaveLength(0);
    const controller = spawnRealAttach(harness, completed.threadId, 100, 32);
    await waitForAttachOpened(harness.home);
    await controller.waitForOutput(baselineReply, 20000);
    controller.write(`${humanMarker}\r`);
    await waitFor(
      () =>
        readProviderEntries(harness.providerLog).some(
          (entry) => entry.request >= 2 && entry.userText.includes(humanMarker),
        )
          ? true
          : undefined,
      20000,
      "pure-human input reaches real PI provider",
    );
    await waitFor(
      () =>
        findLocalFileContaining(harness.agentDir, ".jsonl", humanMarker) !== undefined
          ? true
          : undefined,
      15000,
      "pure-human input persisted in local PI session",
    );
    expect(fs.existsSync(harness.hubLogFile)).toBe(true);
    expect(fs.readFileSync(harness.hubLogFile, "utf8")).not.toContain('"event":"worker.idle"');

    const markerProcesses = await waitForMarkerPresence(harness.marker);
    const reportsBefore = readReportSnapshot(harness.service.paths.databasePath);
    const intervalsBefore = readIntervalSnapshot(harness.service.paths.databasePath);
    expect(reportsBefore).toHaveLength(1);
    const operator = await connectCli(harness);
    const stopped = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 15000);
    expect(stopped).toMatchObject({ type: "hub.stop.result", ok: true });
    await assertStopReapedAndClean(harness, operator, {
      threadId: completed.threadId,
      markerProcesses,
      reportsBefore,
      intervalsBefore,
      attach: controller,
    });

    expect(findLocalFileContaining(harness.agentDir, ".jsonl", humanMarker)).toBeDefined();
    expect(findFileContainingBytes(harness.home, Buffer.from(humanMarker, "utf8"))).toBeUndefined();
    expect(findFileContainingBytes(harness.home, Buffer.from(humanReply, "utf8"))).toBeUndefined();
  }, 120000);

  it("[stop-recovery] protects a real queued DSH interval with HUB_BUSY and completes after release before a successful stop", async () => {
    const taskContent = `STOP_QUEUED_TASK_${randomUUID()}`;
    const harness = await createHarness({
      bootDelayMs: 7000,
      reply: "STOP_QUEUED_REPLY",
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-stop-queued-${randomUUID()}`;
    await announceSession(client, dshSessionId);
    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
      45000,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: taskContent,
    });
    await waitFor(() => (harness.ptys.length === 1 ? true : undefined), 10000, "worker PTY spawn");
    const controller = spawnRealAttach(harness, delegation.threadId, 100, 32);
    await waitForAttachOpened(harness.home, 10000);
    await waitFor(
      () =>
        harness.service.repository.getIntervalByThread(delegation.threadId)?.state === "queued" &&
        harness.service.repository.getMessage(delegation.messageId)?.dispatch_state === "queued"
          ? true
          : undefined,
      8000,
      "real queued interval and message before bridge registration",
    );
    const markerProcesses = await waitForMarkerPresence(harness.marker);
    const reportsBefore = readReportSnapshot(harness.service.paths.databasePath);
    const intervalsBefore = readIntervalSnapshot(harness.service.paths.databasePath);
    expect(reportsBefore).toHaveLength(0);
    expect(controller.host.hasExited).toBe(false);
    expect(harness.ptys[0]?.host.hasExited).toBe(false);

    const operator = await connectCli(harness);
    const busy = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 10000);
    expect(busy).toMatchObject({ type: "hub.stop.result", ok: false, code: "HUB_BUSY" });
    expect(fs.existsSync(harness.service.paths.runtimeFile)).toBe(true);
    expect(controller.host.hasExited).toBe(false);
    expect(harness.ptys[0]?.host.hasExited).toBe(false);
    expect(harness.service.repository.getIntervalByThread(delegation.threadId)?.state).toBe(
      "queued",
    );
    expect(harness.service.repository.getMessage(delegation.messageId)?.dispatch_state).toBe(
      "queued",
    );
    expect(readReportSnapshot(harness.service.paths.databasePath)).toEqual(reportsBefore);
    expect(readIntervalSnapshot(harness.service.paths.databasePath)).toEqual(intervalsBefore);
    const markerAfterBusy = await queryMarkerProcesses(harness.marker);
    expect(markerAfterBusy.map((entry) => entry.pid).sort()).toEqual(
      markerProcesses.map((entry) => entry.pid).sort(),
    );

    const delivery = await reportPromise;
    expect(delivery).toMatchObject({
      type: "report.deliver",
      threadId: delegation.threadId,
      status: "completed",
      text: "STOP_QUEUED_REPLY",
    });
    acknowledgeReport(client, delivery);
    await waitFor(
      () => {
        const report = harness.service.repository.getReport(delivery.reportId);
        return report && report.delivered_at !== null ? report : undefined;
      },
      10000,
      "queued task report acknowledged",
    );
    await waitFor(
      () =>
        harness.service.repository.getIntervalByThread(delegation.threadId)?.state === "completed"
          ? true
          : undefined,
      10000,
      "queued task completed after release",
    );
    expect(harness.service.repository.listActiveIntervals()).toHaveLength(0);
    const reportsBeforeStop = readReportSnapshot(harness.service.paths.databasePath);
    const intervalsBeforeStop = readIntervalSnapshot(harness.service.paths.databasePath);
    expect(reportsBeforeStop).toHaveLength(1);

    const stopped = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 15000);
    expect(stopped).toMatchObject({ type: "hub.stop.result", ok: true });
    await assertStopReapedAndClean(harness, operator, {
      threadId: delegation.threadId,
      markerProcesses,
      reportsBefore: reportsBeforeStop,
      intervalsBefore: intervalsBeforeStop,
      attach: controller,
    });
  }, 120000);

  it("[stop-recovery] protects a real running DSH interval with HUB_BUSY, lets it finish, and then reaps on stop", async () => {
    const slowReply = `STOP_RUNNING_REPLY_${randomUUID()}_${"r".repeat(1500)}`;
    const harness = await createHarness({
      reply: slowReply,
      tokensPerSecond: 30,
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-stop-running-${randomUUID()}`;
    await announceSession(client, dshSessionId);
    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
      60000,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: `STOP_RUNNING_TASK_${randomUUID()}`,
    });
    await waitFor(
      () =>
        harness.service.repository.getIntervalByThread(delegation.threadId)?.state === "running"
          ? true
          : undefined,
      20000,
      "real running interval",
    );
    expect(harness.ptys).toHaveLength(1);
    const controller = spawnRealAttach(harness, delegation.threadId, 100, 32);
    await waitForAttachOpened(harness.home, 10000);
    const markerProcesses = await waitForMarkerPresence(harness.marker);
    const reportsBefore = readReportSnapshot(harness.service.paths.databasePath);
    expect(reportsBefore).toHaveLength(0);
    expect(controller.host.hasExited).toBe(false);
    expect(harness.ptys[0]?.host.hasExited).toBe(false);

    const operator = await connectCli(harness);
    const busy = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 10000);
    expect(busy).toMatchObject({ type: "hub.stop.result", ok: false, code: "HUB_BUSY" });
    expect(fs.existsSync(harness.service.paths.runtimeFile)).toBe(true);
    expect(controller.host.hasExited).toBe(false);
    expect(harness.ptys[0]?.host.hasExited).toBe(false);
    expect(harness.service.repository.getIntervalByThread(delegation.threadId)?.state).toBe(
      "running",
    );
    expect(harness.service.repository.getMessage(delegation.messageId)?.dispatch_state).toBe(
      "injected",
    );
    expect(readReportSnapshot(harness.service.paths.databasePath)).toEqual(reportsBefore);
    const markerAfterBusy = await queryMarkerProcesses(harness.marker);
    expect(markerAfterBusy.map((entry) => entry.pid).sort()).toEqual(
      markerProcesses.map((entry) => entry.pid).sort(),
    );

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
      "running task report acknowledged",
    );
    await waitFor(
      () =>
        harness.service.repository.getIntervalByThread(delegation.threadId)?.state === "completed"
          ? true
          : undefined,
      10000,
      "running task completed naturally",
    );
    expect(harness.service.repository.listActiveIntervals()).toHaveLength(0);
    const reportsBeforeStop = readReportSnapshot(harness.service.paths.databasePath);
    const intervalsBeforeStop = readIntervalSnapshot(harness.service.paths.databasePath);
    expect(reportsBeforeStop).toHaveLength(1);

    const stopped = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 15000);
    expect(stopped).toMatchObject({ type: "hub.stop.result", ok: true });
    await assertStopReapedAndClean(harness, operator, {
      threadId: delegation.threadId,
      markerProcesses,
      reportsBefore: reportsBeforeStop,
      intervalsBefore: intervalsBeforeStop,
      attach: controller,
    });
  }, 120000);

  it("[stop-recovery] protects a real waiting_human DSH interval with HUB_BUSY, completes after human resolution, then stops cleanly", async () => {
    const harness = await createHarness({
      providerMode: "ui",
      reply: "STOP_AFTER_UI_REPLY",
    });
    const client = await connectDsh(harness);
    const dshSessionId = `dsh-stop-waiting-${randomUUID()}`;
    await announceSession(client, dshSessionId);
    const reportPromise = nextReportDelivery(
      client,
      (frame) => frame.dshSessionId === dshSessionId,
      45000,
    );
    const delegation = await sendDelegation(client, {
      workdir: harness.workspace,
      dshSessionId,
      content: `STOP_WAITING_TASK_${randomUUID()}`,
    });
    await waitFor(
      () => {
        const interval = harness.service.repository.getIntervalByThread(delegation.threadId);
        return interval?.state === "waiting_human" ? interval : undefined;
      },
      25000,
      "real waiting_human interval",
    );
    expect(harness.service.repository.getIntervalByThread(delegation.threadId)).toMatchObject({
      state: "waiting_human",
      attention_kind: "confirm",
    });
    expect(harness.ptys).toHaveLength(1);
    const controller = spawnRealAttach(harness, delegation.threadId, 100, 32);
    await waitForAttachOpened(harness.home, 10000);
    const markerProcesses = await waitForMarkerPresence(harness.marker);
    const reportsBefore = readReportSnapshot(harness.service.paths.databasePath);
    expect(reportsBefore).toHaveLength(0);
    expect(controller.host.hasExited).toBe(false);
    expect(harness.ptys[0]?.host.hasExited).toBe(false);

    const operator = await connectCli(harness);
    const busy = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 10000);
    expect(busy).toMatchObject({ type: "hub.stop.result", ok: false, code: "HUB_BUSY" });
    expect(fs.existsSync(harness.service.paths.runtimeFile)).toBe(true);
    expect(controller.host.hasExited).toBe(false);
    expect(harness.ptys[0]?.host.hasExited).toBe(false);
    expect(harness.service.repository.getIntervalByThread(delegation.threadId)?.state).toBe(
      "waiting_human",
    );
    expect(harness.service.repository.getMessage(delegation.messageId)?.dispatch_state).toBe(
      "injected",
    );
    expect(readReportSnapshot(harness.service.paths.databasePath)).toEqual(reportsBefore);
    const markerAfterBusy = await queryMarkerProcesses(harness.marker);
    expect(markerAfterBusy.map((entry) => entry.pid).sort()).toEqual(
      markerProcesses.map((entry) => entry.pid).sort(),
    );

    controller.write("\r");
    const delivery = await reportPromise;
    expect(delivery).toMatchObject({
      type: "report.deliver",
      threadId: delegation.threadId,
      status: "completed",
      text: "STOP_AFTER_UI_REPLY",
    });
    acknowledgeReport(client, delivery);
    await waitFor(
      () => {
        const report = harness.service.repository.getReport(delivery.reportId);
        return report && report.delivered_at !== null ? report : undefined;
      },
      10000,
      "waiting_human report acknowledged",
    );
    await waitFor(
      () =>
        harness.service.repository.getIntervalByThread(delegation.threadId)?.state === "completed"
          ? true
          : undefined,
      10000,
      "waiting_human task completed after resolution",
    );
    expect(harness.service.repository.listActiveIntervals()).toHaveLength(0);
    const reportsBeforeStop = readReportSnapshot(harness.service.paths.databasePath);
    const intervalsBeforeStop = readIntervalSnapshot(harness.service.paths.databasePath);
    expect(reportsBeforeStop).toHaveLength(1);

    const stopped = await operator.request({ type: "hub.stop", requestId: randomUUID() }, 15000);
    expect(stopped).toMatchObject({ type: "hub.stop.result", ok: true });
    await assertStopReapedAndClean(harness, operator, {
      threadId: delegation.threadId,
      markerProcesses,
      reportsBefore: reportsBeforeStop,
      intervalsBefore: intervalsBeforeStop,
      attach: controller,
    });
  }, 120000);
});
