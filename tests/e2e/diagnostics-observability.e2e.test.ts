import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { createDiagnosticLogger } from "../../packages/diagnostics/dist/index.js";
import {
  DEFAULT_HUB_CONFIG,
  HubPtyHost,
  startHubService,
  type HubPtyHostOptions,
  type WorkerCommandResolver,
  type WorkerPtyFactory,
  type WorkerPtyHost,
} from "../../packages/hub/dist/index.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const piInstallRoot = path.join(
  os.homedir(),
  ".pi",
  "agent",
  "install",
  "releases",
  "1.12.0",
  "node_modules",
  "@earendil-works",
);
const piCli = path.join(piInstallRoot, "pi-coding-agent", "dist", "bundle", "cli.js");
const piAi = path.join(piInstallRoot, "pi-ai", "dist", "index.js");
const bridgeEntry = path.join(projectRoot, "packages", "pi-bridge", "dist", "index.js");
const pluginEntry = path.join(projectRoot, "packages", "dsh-plugin", "dist", "index.js");
const cliEntry = path.join(projectRoot, "packages", "cli", "dist", "index.js");
const scriptAdapterEntry = path.join(
  projectRoot,
  "packages",
  "dsh-plugin",
  "test",
  "fixtures",
  "dsh-script-adapter.mjs",
);
const dshResources =
  process.env.DSH_PROTO_RESOURCES ??
  path.join(
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"),
    "Programs",
    "DeepSeek Harness",
    "resources",
  );
const dshElectron =
  process.env.DSH_PROTO_ELECTRON ?? path.resolve(dshResources, "..", "DeepSeek Harness.exe");
const dshCli = path.join(
  dshResources,
  "app.asar",
  "dsh",
  "node_modules",
  "@deepseek-ai",
  "dsh-desktop-host",
  "lib",
  "cli.js",
);
const dshPackageRoot = path.join(dshResources, "app.asar", "dsh", "node_modules", "@deepseek-ai");

const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const LOG_RETENTION_DAYS = 7;

const EVENT_CODE_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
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
  const mode = process.env.DSH_PI_TEST_RESPONSE_MODE || "success";
  const humanPrefix = process.env.DSH_PI_TEST_HUMAN_PREFIX || "HUMAN_INPUT_";
  const reply = process.env.DSH_PI_TEST_REPLY || "OBS_REPLY";
  const humanReply = process.env.DSH_PI_TEST_HUMAN_REPLY || "OBS_HUMAN_REPLY";
  const secret = process.env.DSH_PI_TEST_SECRET || "OBS_SECRET";
  const partialError = process.env.DSH_PI_TEST_PARTIAL_ERROR || "OBS_PARTIAL_ERROR";
  const ai = await import(pathToFileURL(aiPath).href);
  const faux = ai.fauxProvider({
    provider: "bridge-test-faux",
    api: "bridge-test-faux",
    models: [
      {
        id: "bridge-test-faux-1",
        name: "Diagnostics Observability Faux",
        reasoning: false,
        input: ["text"],
        contextWindow: 200000,
        maxTokens: 100000,
      },
    ],
  });
  let humanRequests = 0;
  faux.setResponses(
    Array.from({ length: 20 }, () => (context) => {
      const userText = lastUserText(context);
      const human = userText.includes(humanPrefix);
      if (logPath) {
        fs.appendFileSync(
          logPath,
          JSON.stringify({ kind: human ? "human" : "delegated", userText }) + "\n",
        );
      }
      if (human) {
        humanRequests += 1;
        if (humanRequests === 1) {
          return ai.fauxAssistantMessage(
            [ai.fauxToolCall("ui_prompt_tool", {}, { id: "obs-ui-call-1" })],
            { stopReason: "toolUse" },
          );
        }
        return ai.fauxAssistantMessage(humanReply);
      }
      if (mode === "error") {
        return ai.fauxAssistantMessage(partialError, {
          stopReason: "error",
          errorMessage: secret,
        });
      }
      return ai.fauxAssistantMessage(reply);
    }),
  );
  pi.registerProvider(faux.provider);
}
`;

const UI_TOOL_EXTENSION_SOURCE = String.raw`
export default function uiToolExtension(pi) {
  const title = process.env.DSH_PI_TEST_UI_TITLE || "UI_TITLE";
  const body = process.env.DSH_PI_TEST_UI_BODY || "UI_BODY";
  pi.registerTool({
    name: "ui_prompt_tool",
    label: "UI Prompt Tool",
    description: "Test-only tool that opens the official confirm dialog for diagnostics privacy checks.",
    promptSnippet: "Test-only tool for UI prompt observation.",
    promptGuidelines: ["Use ui_prompt_tool only when the observability test requests it."],
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const answer = await ctx.ui.confirm(title, body);
      return {
        content: [{ type: "text", text: "UI_CONFIRMED:" + String(answer) }],
        details: { answer },
      };
    },
  });
}
`;

interface Cleanup {
  (): void | Promise<void>;
}
const cleanups: Cleanup[] = [];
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
  const missing = [
    piCli,
    piAi,
    bridgeEntry,
    pluginEntry,
    cliEntry,
    scriptAdapterEntry,
    dshElectron,
  ].filter((file) => !fs.existsSync(file));
  if (!fs.existsSync(path.join(dshResources, "app.asar"))) {
    missing.push(path.join(dshResources, "app.asar"));
  }
  if (missing.length > 0) throw new Error(`real host prerequisites missing: ${missing.join(", ")}`);
}

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) continue;
    if (key.startsWith("DSH_PI_") || key.startsWith("PI_")) continue;
    if (key === "DSH_HOME" || key === "DSH_PACKAGE_ROOT" || key === "ELECTRON_RUN_AS_NODE") {
      continue;
    }
    env[key] = value;
  }
  return env;
}

function readNdjson<T = Record<string, unknown>>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const entries: T[] = [];
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    entries.push(JSON.parse(line) as T);
  }
  return entries;
}

function waitFor(check: () => boolean, timeoutMs: number, description: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      let ok: boolean;
      try {
        ok = check();
      } catch {
        ok = false;
      }
      if (ok) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`timed out waiting for ${description}`));
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

interface RunningDsh {
  readonly child: ChildProcess;
  readonly result: Promise<{ code: number | null; stdout: string; stderr: string }>;
}

function spawnDsh(
  args: readonly string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
): RunningDsh {
  const child: ChildProcess = spawn(dshElectron, ["--expose-internals", dshCli, ...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const result = new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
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
        reject(new Error(`DSH timed out after ${timeoutMs}ms; stderr=${stderr.slice(0, 1000)}`));
      }, timeoutMs);
      timer.unref?.();
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    },
  );
  return { child, result };
}

function queryRow<T>(
  dbPath: string,
  sql: string,
  ...params: Array<string | number>
): T | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).get(...params) as T | undefined;
  } finally {
    db.close();
  }
}

function collectFiles(root: string, predicate: (name: string) => boolean): string[] {
  const result: string[] = [];
  if (!fs.existsSync(root)) return result;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) result.push(...collectFiles(fullPath, predicate));
    else if (entry.isFile() && predicate(entry.name)) result.push(fullPath);
  }
  return result;
}

function isLogFile(name: string): boolean {
  return name.endsWith(".jsonl") || /\.jsonl\.\d+$/.test(name);
}

function findLocalFileContaining(
  root: string,
  extension: string,
  marker: string,
): string | undefined {
  for (const file of collectFiles(root, (name) => name.endsWith(extension))) {
    if (fs.readFileSync(file, "utf8").includes(marker)) return file;
  }
  return undefined;
}

function spawnAttach(
  home: string,
  cwd: string,
  threadId: string,
  env: Record<string, string>,
  cols = 110,
  rows = 36,
): {
  host: HubPtyHost;
  output(): string;
  write(data: string | Uint8Array): void;
  waitForOutput(text: string, timeoutMs?: number): Promise<void>;
} {
  let output = "";
  const host = new HubPtyHost({
    file: process.execPath,
    args: [cliEntry, "attach", threadId],
    cwd,
    env: { ...env, DSH_PI_EMPLOYEE_HOME: home },
    cols,
    rows,
  });
  host.onOutput((chunk) => {
    output += chunk.data.toString("utf8");
  });
  return {
    host,
    output: () => output,
    write: (data) => host.write(data),
    waitForOutput: async (text, timeoutMs = 15000) => {
      await waitFor(() => output.includes(text), timeoutMs, `attach output ${text}`);
    },
  };
}

function seedLine(input: {
  component: string;
  instanceId: string;
  event: string;
  time: string;
  extra?: Record<string, string | number | boolean>;
}): string {
  return JSON.stringify({
    time: input.time,
    level: "info",
    event: input.event,
    component: input.component,
    pid: process.pid,
    instanceId: input.instanceId,
    ...input.extra,
  });
}

function seedRotationAndRetentionFixtures(input: {
  hubHome: string;
  hubInstanceId: string;
  runId: string;
}): {
  activePath: string;
  retainedOther: string;
  staleFiles: string[];
  seedMarkers: Record<string, string>;
} {
  const { hubHome, hubInstanceId, runId } = input;
  const logsRoot = path.join(hubHome, "logs");
  const hubDir = path.join(logsRoot, "hub");
  const bridgeDir = path.join(logsRoot, "pi-bridge");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(bridgeDir, { recursive: true });
  const now = new Date();
  const nowIso = now.toISOString();
  const activePath = path.join(hubDir, `${hubInstanceId}.jsonl`);
  const seedMarkers = {
    active: `SEED_ROTATE_ACTIVE_${runId}`,
    gen1: `SEED_GEN1_${runId}`,
    gen2: `SEED_GEN2_${runId}`,
    gen3: `SEED_GEN3_BEYOND_GENERATIONS_${runId}`,
    gen4: `SEED_GEN4_BEYOND_GENERATIONS_${runId}`,
    fresh: `SEED_RETAINED_FRESH_${runId}`,
    stale: `SEED_EXPIRED_STALE_${runId}`,
  };
  const targetBytes = LOG_ROTATE_BYTES - 1;
  const baseLine = seedLine({
    component: "hub",
    instanceId: hubInstanceId,
    event: "diagnostics.seed_rotation",
    time: nowIso,
    extra: { threadId: seedMarkers.active, durationMs: 1 },
  });
  const lineBytes = Buffer.byteLength(`${baseLine}\n`, "utf8");
  const count = Math.floor((targetBytes - 300) / lineBytes);
  const baseChunk = `${baseLine}\n`.repeat(count);
  const remaining = targetBytes - Buffer.byteLength(baseChunk, "utf8");
  const padding = "x".repeat(Math.max(0, remaining - 120));
  const finalLine = seedLine({
    component: "hub",
    instanceId: hubInstanceId,
    event: "diagnostics.seed_rotation",
    time: nowIso,
    extra: { threadId: seedMarkers.active, stage: padding, durationMs: 1 },
  });
  let lastLine = finalLine;
  let total = Buffer.byteLength(baseChunk, "utf8") + Buffer.byteLength(`${lastLine}\n`, "utf8");
  while (total > targetBytes && padding.length > 10) {
    const trimmed = padding.slice(0, Math.max(0, padding.length - (total - targetBytes)));
    lastLine = seedLine({
      component: "hub",
      instanceId: hubInstanceId,
      event: "diagnostics.seed_rotation",
      time: nowIso,
      extra: { threadId: seedMarkers.active, stage: trimmed, durationMs: 1 },
    });
    total = Buffer.byteLength(baseChunk, "utf8") + Buffer.byteLength(`${lastLine}\n`, "utf8");
  }
  fs.writeFileSync(activePath, `${baseChunk}${lastLine}\n`, "utf8");
  expect(fs.statSync(activePath).size).toBeLessThanOrEqual(LOG_ROTATE_BYTES);

  for (const [suffix, marker] of [
    [".1", seedMarkers.gen1],
    [".2", seedMarkers.gen2],
    [".3", seedMarkers.gen3],
    [".4", seedMarkers.gen4],
  ] as const) {
    fs.writeFileSync(
      `${activePath}${suffix}`,
      `${seedLine({
        component: "hub",
        instanceId: hubInstanceId,
        event: "diagnostics.seed_rotation",
        time: nowIso,
        extra: { threadId: marker },
      })}\n`,
      "utf8",
    );
  }

  const retainedOther = path.join(hubDir, "fresh-other.jsonl");
  fs.writeFileSync(
    retainedOther,
    `${seedLine({
      component: "hub",
      instanceId: "fresh-other",
      event: "diagnostics.seed_retained_fresh",
      time: nowIso,
      extra: { threadId: seedMarkers.fresh },
    })}\n`,
    "utf8",
  );

  const staleHub = path.join(hubDir, "stale-instance.jsonl");
  fs.writeFileSync(
    staleHub,
    `${seedLine({
      component: "hub",
      instanceId: "stale-instance",
      event: "diagnostics.seed_expired_stale",
      time: new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString(),
      extra: { threadId: seedMarkers.stale },
    })}\n`,
    "utf8",
  );
  const staleBridge = path.join(bridgeDir, "stale-bridge.jsonl");
  fs.writeFileSync(
    staleBridge,
    `${seedLine({
      component: "pi-bridge",
      instanceId: "stale-bridge",
      event: "diagnostics.seed_expired_stale",
      time: new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString(),
      extra: { threadId: seedMarkers.stale },
    })}\n`,
    "utf8",
  );
  const old = new Date(now.getTime() - (LOG_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000);
  fs.utimesSync(staleHub, old, old);
  fs.utimesSync(staleBridge, old, old);

  return {
    activePath,
    retainedOther,
    staleFiles: [staleHub, staleBridge],
    seedMarkers,
  };
}

interface LogEntry {
  readonly file: string;
  readonly component: string;
  readonly directoryComponent: string;
  readonly ordinal: number;
  readonly event: string;
  readonly level: string;
  readonly pid: number;
  readonly instanceId: string;
  readonly time: string;
  readonly raw: Record<string, unknown>;
}

function readAllLogs(logsRoot: string): {
  files: Array<{ path: string; component: string; instanceId: string; pid: number; count: number }>;
  entries: LogEntry[];
  rawTexts: Map<string, string>;
} {
  const files: Array<{
    path: string;
    component: string;
    instanceId: string;
    pid: number;
    count: number;
  }> = [];
  const entries: LogEntry[] = [];
  const rawTexts = new Map<string, string>();
  for (const file of collectFiles(logsRoot, isLogFile).sort()) {
    const relative = path.relative(logsRoot, file);
    const directoryComponent = relative.split(path.sep)[0] ?? "";
    const text = fs.readFileSync(file, "utf8");
    rawTexts.set(file, text);
    let fileComponent: string | undefined;
    let fileInstanceId: string | undefined;
    let filePid: number | undefined;
    let ordinal = 0;
    let count = 0;
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new Error(`invalid JSONL line in ${file} at ${ordinal}`);
      }
      ordinal += 1;
      count += 1;
      expect(typeof parsed.time).toBe("string");
      expect(Number.isNaN(Date.parse(String(parsed.time)))).toBe(false);
      expect(["debug", "info", "warn", "error"]).toContain(parsed.level);
      expect(typeof parsed.event).toBe("string");
      expect(EVENT_CODE_PATTERN.test(String(parsed.event))).toBe(true);
      expect(parsed.component).toBe(directoryComponent);
      expect(Number.isInteger(parsed.pid)).toBe(true);
      expect(Number(parsed.pid)).toBeGreaterThan(0);
      expect(typeof parsed.instanceId).toBe("string");
      expect(String(parsed.instanceId).length).toBeGreaterThan(0);
      if (fileComponent === undefined) fileComponent = String(parsed.component);
      else expect(parsed.component).toBe(fileComponent);
      if (fileInstanceId === undefined) fileInstanceId = String(parsed.instanceId);
      else expect(parsed.instanceId).toBe(fileInstanceId);
      if (filePid === undefined) filePid = Number(parsed.pid);
      else expect(parsed.pid).toBe(filePid);
      entries.push({
        file,
        component: String(parsed.component),
        directoryComponent,
        ordinal,
        event: String(parsed.event),
        level: String(parsed.level),
        pid: Number(parsed.pid),
        instanceId: String(parsed.instanceId),
        time: String(parsed.time),
        raw: parsed,
      });
    }
    files.push({
      path: file,
      component: fileComponent ?? directoryComponent,
      instanceId: fileInstanceId ?? "",
      pid: filePid ?? 0,
      count,
    });
  }
  return { files, entries, rawTexts };
}

function verifyStructuredSensitiveFieldsAreNotPersisted(root: string): void {
  const probeHome = path.join(root, "structured-logger-probe");
  const marker = `STRUCT_${randomUUID()}`;
  const escapedMarker = `STRUCT_ESC_${randomUUID()}_"quoted"\\slash`;
  const errorMarker = `STRUCT_ERROR_${randomUUID()}`;
  const logger = createDiagnosticLogger({
    home: probeHome,
    component: "hub",
    instanceId: "structured-probe",
    env: {},
    cliDebug: true,
  });
  const fields = {
    threadId: "thread-probe",
    content: marker,
    prompt: marker,
    body: marker,
    text: marker,
    pty: marker,
    token: marker,
    workerToken: marker,
    hubToken: marker,
    secret: marker,
    password: marker,
    credential: marker,
    apiKey: marker,
    authorization: marker,
    env: { DSH_PI_HUB_TOKEN: marker, NESTED_CREDENTIAL: marker },
    nested: { content: marker, token: marker, pty: marker },
    escapedContent: escapedMarker,
    reason: `${marker} free text with spaces`,
  } as unknown as Parameters<typeof logger.debug>[1];
  logger.debug("diagnostics.privacy_probe", fields);
  logger.info("diagnostics.privacy_probe", fields);
  logger.logUnexpectedError("diagnostics.privacy_probe_error", new Error(errorMarker), {
    threadId: "thread-probe",
  });
  const probeFile = path.join(probeHome, "logs", "hub", "structured-probe.jsonl");
  expect(fs.existsSync(probeFile)).toBe(true);
  const raw = fs.readFileSync(probeFile, "utf8");
  const escapedMarkerJson = JSON.stringify(escapedMarker).slice(1, -1);
  for (const forbidden of [
    marker,
    escapedMarker,
    escapedMarkerJson,
    errorMarker,
    "free text with spaces",
  ]) {
    expect(raw).not.toContain(forbidden);
  }
  const lines = readNdjson<{ event?: string; level?: string; errorName?: string; stack?: string }>(
    probeFile,
  );
  expect(lines.some((line) => line.event === "diagnostics.privacy_probe")).toBe(true);
  expect(
    lines.some((line) => line.event === "diagnostics.privacy_probe" && line.level === "debug"),
  ).toBe(true);
  const errorLine = lines.find((line) => line.event === "diagnostics.privacy_probe_error");
  expect(errorLine).toMatchObject({ level: "error", errorName: "Error" });
  expect(String(errorLine?.stack ?? "")).toContain("at ");
}

function assertRoleField(
  entry: LogEntry | undefined,
  event: string,
  fields: Record<string, unknown>,
): LogEntry {
  expect(entry, `missing event ${event}`).toBeDefined();
  expect(entry?.event).toBe(event);
  for (const [key, value] of Object.entries(fields)) {
    expect(entry?.raw[key], `${event}.${key}`).toBe(value);
  }
  return entry!;
}

function logFilesContainEvent(logsRoot: string, component: string, event: string): boolean {
  for (const file of collectFiles(logsRoot, isLogFile)) {
    try {
      if (fs.statSync(file).size > 1024 * 1024) continue;
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (!line.includes(`"component":"${component}"`)) continue;
        if (!line.includes(`"event":"${event}"`)) continue;
        try {
          const parsed = JSON.parse(line) as { component?: string; event?: string };
          if (parsed.component === component && parsed.event === event) return true;
        } catch {
          // Ignore a line being appended concurrently.
        }
      }
    } catch {
      // Ignore transient file state.
    }
  }
  return false;
}

async function runObservabilityScenario(options: {
  readonly debug: boolean;
  readonly errorMode: boolean;
}): Promise<void> {
  requireRealHosts();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-obs-e2e-"));
  cleanups.push(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const runId = randomUUID().replace(/-/g, "").slice(0, 12);
  const workspace = path.join(root, "workspace");
  const dshHome = path.join(root, "dsh-home");
  const hubHome = path.join(root, "hub-home");
  const agentDir = path.join(root, "pi-agent");
  const providerExtension = path.join(root, "provider-extension.js");
  const uiToolExtension = path.join(root, "ui-tool-extension.js");
  const providerLog = path.join(root, "provider.ndjson");
  const probeLog = path.join(root, "dsh-probe.ndjson");
  const overlayPath = path.join(root, "overlay.yml");
  const waitOne = path.join(root, "release-wait-one");
  const waitTwo = path.join(root, "release-wait-two");
  for (const dir of [workspace, dshHome, agentDir]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
  fs.writeFileSync(uiToolExtension, UI_TOOL_EXTENSION_SOURCE, "utf8");

  const taskMarker = `OBS_TASK_${runId}`;
  const reportMarker = `OBS_REPORT_${runId}_${"r".repeat(80)}_OBS_REPORT_END_${runId}`;
  const humanInput = `HUMAN_INPUT_${runId}`;
  const humanReply = `HUMAN_FINAL_${runId}_${"h".repeat(80)}_HUMAN_FINAL_END_${runId}`;
  const humanEnd = `_HUMAN_FINAL_END_${runId}`;
  const uiTitle = `PTY_UI_TITLE_${runId}`;
  const uiBody = `PTY_UI_BODY_${runId}`;
  const secretError = `SECRET_PROVIDER_ERROR_${runId}`;
  const partialError = `SECRET_PARTIAL_ERROR_${runId}`;
  const credential = `CREDENTIAL_MARKER_${runId}`;
  const debugEnv: Record<string, string> = options.debug ? { DSH_PI_DEBUG: "all" } : {};

  const hubInstanceId = `obs-hub-${runId}`;
  const seeded = seedRotationAndRetentionFixtures({ hubHome, hubInstanceId, runId });
  const hubLogger = createDiagnosticLogger({
    home: hubHome,
    component: "hub",
    env: debugEnv,
    instanceId: hubInstanceId,
  });

  const ptys: HubPtyHost[] = [];
  let rawPtyOutput = "";
  const workerEnvs: Array<Record<string, string>> = [];
  const createWorkerPty: WorkerPtyFactory = (ptyOptions: HubPtyHostOptions): WorkerPtyHost => {
    const pty = new HubPtyHost(ptyOptions);
    ptys.push(pty);
    pty.onOutput((chunk) => {
      rawPtyOutput += chunk.data.toString("utf8");
    });
    workerEnvs.push({ ...(ptyOptions.env as Record<string, string>) });
    return pty;
  };
  const resolver: WorkerCommandResolver = (request) => ({
    file: process.execPath,
    args: [
      piCli,
      "--offline",
      "--agent-dir",
      agentDir,
      "--no-extensions",
      "--no-mcp",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-skills",
      "--extension",
      providerExtension,
      "--extension",
      uiToolExtension,
      "--extension",
      request.bridgeEntry,
      "--provider",
      "bridge-test-faux",
      "--model",
      "bridge-test-faux-1",
    ],
    cwd: request.cwd,
    env: {
      ...cleanEnv(),
      PI_OFFLINE: "1",
      PI_CODING_AGENT_DIR: agentDir,
      DSH_PI_TEST_PI_AI_PATH: piAi,
      DSH_PI_TEST_PROVIDER_LOG: providerLog,
      DSH_PI_TEST_RESPONSE_MODE: options.errorMode ? "error" : "success",
      DSH_PI_TEST_REPLY: reportMarker,
      DSH_PI_TEST_HUMAN_PREFIX: "HUMAN_INPUT_",
      DSH_PI_TEST_HUMAN_REPLY: humanReply,
      DSH_PI_TEST_SECRET: secretError,
      DSH_PI_TEST_PARTIAL_ERROR: partialError,
      DSH_PI_TEST_UI_TITLE: uiTitle,
      DSH_PI_TEST_UI_BODY: uiBody,
      DEEPSEEK_API_KEY: credential,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      ...debugEnv,
    },
  });
  const pipeName = ["", "", ".", "pipe", `dsh-pi-obs-${runId}`].join(String.fromCharCode(92));
  const service = await startHubService({
    home: hubHome,
    config: DEFAULT_HUB_CONFIG,
    pipeName,
    workerBridgeEntry: bridgeEntry,
    workerCommandResolver: resolver,
    createWorkerPty,
    piAgentDir: agentDir,
    logger: hubLogger,
  });
  cleanups.push(async () => {
    await service.close();
  });

  const waitStep = (id: string, file: string) => ({
    id,
    name: "run_code",
    args: {
      description: "Wait test-only release file while keeping the real DSH Agent alive",
      code: `const signaled = await tools.probe_wait(${JSON.stringify({ ms: 45000, signalFile: file })}); inspect({ signaled });`,
    },
  });
  const script = {
    "proto-fake-headless": [
      {
        label: "obs:delegate",
        toolCalls: [
          {
            id: "obs-delegate",
            name: "run_code",
            args: {
              description: "Delegate a real PI task for diagnostics observability",
              code: `const receipt = await tools.pi_delegate(${JSON.stringify({ content: taskMarker, workdir: workspace, description: "diagnostics observability" })}); inspect(receipt);`,
            },
          },
        ],
      },
      { label: "obs:wait-one", toolCalls: [waitStep("obs-wait-one", waitOne)] },
      { label: "obs:report-consumed", text: "DSH_OBS_REPORT_HANDLED" },
      { label: "obs:wait-two", toolCalls: [waitStep("obs-wait-two", waitTwo)] },
      { label: "obs:complete", text: "DSH_OBS_DONE" },
    ],
  };
  fs.writeFileSync(
    overlayPath,
    [
      "- id: agent-default-model",
      "  config:",
      "    provider: proto-fake",
      "    model: proto-fake-headless",
      "- insert:",
      "    - id: pi-employee-test",
      `      name: ${JSON.stringify(pluginEntry)}`,
      "    - id: dsh-script-adapter-obs",
      `      name: ${JSON.stringify(scriptAdapterEntry)}`,
      "",
    ].join("\n"),
    "utf8",
  );
  const env: Record<string, string> = {
    ...cleanEnv(),
    ELECTRON_RUN_AS_NODE: "1",
    DSH_DESKTOP_NODE_EXECUTABLE: dshElectron,
    DSH_HOME: dshHome,
    DSH_PI_EMPLOYEE_HOME: hubHome,
    DSH_PACKAGE_ROOT: dshPackageRoot,
    DSH_PI_PROBE_LOG: probeLog,
    DSH_PI_SCRIPT: JSON.stringify(script),
    DSH_PERMISSION_MODE: "danger-full-access",
    ...debugEnv,
  };
  const dshPromise = spawnDsh(
    [
      "--profile",
      `pi-obs-${runId}`,
      "--from-default-profile",
      "headless",
      "--patch",
      overlayPath,
      "--json",
      `OBS_MAIN_${runId}`,
    ],
    env,
    root,
    120000,
  ).result;
  cleanups.push(() => {
    for (const file of [waitOne, waitTwo]) {
      if (!fs.existsSync(file)) fs.writeFileSync(file, "cleanup", "utf8");
    }
  });

  const dbPath = service.paths.databasePath;
  await waitFor(
    () => {
      const row = queryRow<{ delivered_at: number | null; status: string }>(
        dbPath,
        "SELECT delivered_at, status FROM reports LIMIT 1",
      );
      return row?.delivered_at !== null && row !== undefined;
    },
    60000,
    "report persisted and delivered to real DSH",
  );
  fs.writeFileSync(waitOne, "release-one", "utf8");
  await waitFor(
    () =>
      readNdjson<{ event?: string; signalFile?: string }>(probeLog).some(
        (entry) => entry.event === "probe_wait_enter" && entry.signalFile === waitTwo,
      ),
    30000,
    "DSH consumed report and reached second hold",
  );
  const beforeHumanEvents = readNdjson<{
    event?: string;
    messages?: Array<{ id?: string; sourceKind?: string; text?: string }>;
  }>(probeLog);
  const beforeHumanRequests = beforeHumanEvents.filter((entry) => entry.event === "llm_request");
  const reportMessages = beforeHumanRequests
    .flatMap((entry) => entry.messages ?? [])
    .filter((message) => message.sourceKind === "dsh-pi-report");
  const uniqueReportMessages = [
    ...new Map(reportMessages.map((message) => [String(message.id), message])).values(),
  ];
  expect(uniqueReportMessages).toHaveLength(1);

  const receiptRow = queryRow<{
    thread_id: string;
    message_id: string;
    correlation_id: string;
    content: string;
    dispatch_state: string;
  }>(
    dbPath,
    "SELECT thread_id, message_id, correlation_id, content, dispatch_state FROM messages LIMIT 1",
  )!;
  expect(receiptRow.content).toBe(taskMarker);
  expect(receiptRow.dispatch_state).toBe("closed");
  const threadId = receiptRow.thread_id;
  const messageId = receiptRow.message_id;
  const correlationId = receiptRow.correlation_id;
  const intervalRow = queryRow<{
    interval_id: string;
    thread_id: string;
    message_id: string;
    correlation_id: string;
    state: string;
    worker_instance_id: string | null;
  }>(
    dbPath,
    "SELECT interval_id, thread_id, message_id, correlation_id, state, worker_instance_id FROM interval_runs LIMIT 1",
  )!;
  expect(intervalRow.thread_id).toBe(threadId);
  expect(intervalRow.message_id).toBe(messageId);
  expect(intervalRow.correlation_id).toBe(correlationId);
  expect(intervalRow.state).toBe(options.errorMode ? "failed" : "completed");
  const workerInstanceId = String(intervalRow.worker_instance_id);
  expect(workerInstanceId.length).toBeGreaterThan(0);
  const reportRow = queryRow<Record<string, unknown>>(dbPath, "SELECT * FROM reports LIMIT 1")!;
  const reportId = String(reportRow.report_id);
  const deliveryMessageId = String(reportRow.delivery_message_id);
  expect(reportRow.thread_id).toBe(threadId);
  expect(reportRow.interval_id).toBe(intervalRow.interval_id);
  expect(reportRow.source_message_id).toBe(messageId);
  expect(reportRow.correlation_id).toBe(correlationId);
  expect(reportRow.delivered_at).not.toBeNull();
  expect(reportRow.truncated).toBe(0);
  if (options.errorMode) {
    expect(reportRow).toMatchObject({
      status: "failed",
      body: "",
      diagnostic_code: "PI_RUNTIME_FAILED",
      diagnostic_summary: "PI run failed at runtime.",
    });
  } else {
    expect(reportRow).toMatchObject({
      status: "completed",
      body: reportMarker,
      diagnostic_code: null,
      diagnostic_summary: null,
    });
  }
  expect(uniqueReportMessages[0]?.id).toBe(deliveryMessageId);
  const reportMessageText = String(uniqueReportMessages[0]?.text ?? "");
  expect(reportMessageText).toContain("DSH PI report");
  expect(reportMessageText).toContain(`thread_id: ${threadId}`);
  expect(reportMessageText).toContain(`report_id: ${reportId}`);
  expect(reportMessageText).toContain(`interval_id: ${intervalRow.interval_id}`);
  if (options.errorMode) {
    expect(reportMessageText).toContain("status: failed");
    expect(reportMessageText).toContain("diagnostic_code: PI_RUNTIME_FAILED");
    expect(reportMessageText).toContain("diagnostic_summary: PI run failed at runtime.");
    expect(reportMessageText).not.toContain("partial error output");
    expect(reportMessageText).not.toContain(secretError);
    expect(reportMessageText).not.toContain(partialError);
  } else {
    expect(reportMessageText).toContain("status: completed");
    expect(reportMessageText).toContain(reportMarker);
  }
  expect(reportMessageText).not.toContain(taskMarker);
  expect(reportMessageText).not.toContain(uiTitle);
  expect(reportMessageText).not.toContain(uiBody);
  expect(reportMessageText).not.toContain(humanInput);
  expect(reportMessageText).not.toContain(humanReply);

  const attach = spawnAttach(hubHome, workspace, threadId, {
    ...cleanEnv(),
    ...debugEnv,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
  });
  cleanups.push(() => {
    if (!attach.host.hasExited) void attach.host.terminate().catch(() => undefined);
  });
  await waitFor(
    () => logFilesContainEvent(path.join(hubHome, "logs"), "attach", "attach.opened"),
    15000,
    "attach CLI opened the thread",
  );
  await waitFor(() => attach.output().length > 0, 15000, "attach received initial snapshot/output");
  await new Promise<void>((resolve) => setTimeout(resolve, 400));
  attach.write(`${humanInput}\r`);
  await waitFor(
    () =>
      readNdjson<{ kind?: string; userText?: string }>(providerLog).some(
        (entry) => entry.kind === "human" && String(entry.userText ?? "").includes(humanInput),
      ),
    20000,
    "pure-human prompt reached real PI provider",
  );
  await waitFor(() => rawPtyOutput.includes(uiTitle), 20000, "raw PTY contained UI title marker");
  expect(rawPtyOutput).toContain(uiTitle);
  expect(rawPtyOutput).toContain(uiBody);
  await waitFor(
    () => attach.output().includes(uiTitle) || attach.output().includes(uiBody),
    10000,
    "attach rendered the raw PTY UI prompt bytes",
  );
  attach.write("\r");
  await waitFor(
    () =>
      readNdjson<{ kind?: string }>(providerLog).filter((entry) => entry.kind === "human").length >=
      2,
    20000,
    "real PI continued after confirm answer",
  );
  await waitFor(
    () => logFilesContainEvent(path.join(hubHome, "logs"), "pi-bridge", "pi.idle"),
    30000,
    "pure-human interval settled and bridge emitted pi.idle",
  );
  const duringHumanEvents = readNdjson<{ event?: string }>(probeLog);
  expect(duringHumanEvents.filter((entry) => entry.event === "llm_request")).toHaveLength(
    beforeHumanRequests.length,
  );
  attach.host.write(Buffer.from([0x1d]));
  await waitFor(() => attach.host.hasExited, 10000, "attach detached cleanly");
  await new Promise<void>((resolve) => setTimeout(resolve, 300));

  fs.writeFileSync(waitTwo, "release-two", "utf8");
  const dshResult = await dshPromise;
  expect(dshResult.stderr.trim()).toBe("");
  expect(dshResult.code).toBe(0);
  expect(dshResult.stdout).toContain("DSH_OBS_REPORT_HANDLED");
  expect(dshResult.stdout).toContain("DSH_OBS_DONE");

  const finalEvents = readNdjson<{
    event?: string;
    sessionId?: string;
    messages?: Array<{ id?: string; sourceKind?: string; text?: string }>;
  }>(probeLog);
  const finalRequests = finalEvents.filter((entry) => entry.event === "llm_request");
  expect(finalRequests).toHaveLength(beforeHumanRequests.length + 1);
  const finalReportMessages = finalRequests
    .flatMap((entry) => entry.messages ?? [])
    .filter((message) => message.sourceKind === "dsh-pi-report");
  expect(new Set(finalReportMessages.map((message) => String(message.id))).size).toBe(1);
  for (const entry of finalRequests) {
    for (const message of entry.messages ?? []) {
      expect(String(message.text ?? "")).not.toContain(humanInput);
      expect(String(message.text ?? "")).not.toContain(humanReply);
      expect(String(message.text ?? "")).not.toContain(humanEnd);
    }
  }
  expect(queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count).toBe(
    1,
  );
  expect(
    queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM interval_runs")?.count,
  ).toBe(1);
  expect(queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM threads")?.count).toBe(
    1,
  );

  const localSessionFile = findLocalFileContaining(agentDir, ".jsonl", humanInput);
  expect(localSessionFile).toBeDefined();
  const localSessionText = fs.readFileSync(localSessionFile!, "utf8");
  expect(localSessionText).toContain(humanInput);
  expect(localSessionText).toContain(humanReply);
  expect(localSessionText).toContain(humanEnd);

  await service.close();

  const logsRoot = path.join(hubHome, "logs");
  expect(fs.existsSync(seeded.activePath)).toBe(true);
  expect(fs.existsSync(`${seeded.activePath}.1`)).toBe(true);
  expect(fs.existsSync(`${seeded.activePath}.2`)).toBe(true);
  expect(fs.existsSync(`${seeded.activePath}.3`)).toBe(false);
  expect(fs.existsSync(`${seeded.activePath}.4`)).toBe(false);
  expect(fs.statSync(seeded.activePath).size).toBeLessThanOrEqual(LOG_ROTATE_BYTES);
  expect(fs.statSync(`${seeded.activePath}.1`).size).toBeLessThanOrEqual(LOG_ROTATE_BYTES);
  expect(fs.readFileSync(`${seeded.activePath}.1`, "utf8")).toContain(seeded.seedMarkers.active);
  expect(fs.readFileSync(`${seeded.activePath}.2`, "utf8")).toContain(seeded.seedMarkers.gen1);
  expect(fs.readFileSync(seeded.activePath, "utf8")).toContain("worker.spawned");
  expect(fs.readFileSync(seeded.activePath, "utf8")).not.toContain(seeded.seedMarkers.gen2);
  for (const stale of seeded.staleFiles) expect(fs.existsSync(stale)).toBe(false);
  expect(fs.existsSync(seeded.retainedOther)).toBe(true);
  expect(fs.readFileSync(seeded.retainedOther, "utf8")).toContain(seeded.seedMarkers.fresh);

  const { files, entries, rawTexts } = readAllLogs(logsRoot);
  expect(files.length).toBeGreaterThanOrEqual(5);
  const allLogText = [...rawTexts.values()].join("\n");
  const hubToken = service.runtimeInfo.token;
  const workerToken = String(workerEnvs[0]?.DSH_PI_WORKER_TOKEN ?? "");
  expect(workerToken.length).toBeGreaterThan(0);
  expect(workerEnvs[0]?.DSH_PI_HUB_TOKEN).toBe(hubToken);
  expect(workerEnvs[0]?.DSH_PI_THREAD_ID).toBe(threadId);
  expect(workerEnvs[0]?.DSH_PI_WORKER_INSTANCE_ID).toBe(workerInstanceId);
  expect(workerEnvs[0]?.DSH_PI_HUB_PROTOCOL_VERSION).toBe("1");
  expect(workerEnvs[0]?.DSH_PI_EMPLOYEE_HOME).toBe(hubHome);
  expect(workerEnvs[0]?.DEEPSEEK_API_KEY).toBe(credential);

  for (const forbidden of [
    taskMarker,
    reportMarker,
    humanInput,
    humanReply,
    humanEnd,
    uiTitle,
    uiBody,
    secretError,
    partialError,
    credential,
    hubToken,
    workerToken,
    seeded.seedMarkers.gen2,
    seeded.seedMarkers.gen3,
    seeded.seedMarkers.gen4,
  ]) {
    expect(allLogText).not.toContain(forbidden);
  }

  const realEntries = entries
    .filter((entry) => !entry.event.startsWith("diagnostics.seed"))
    .sort((left, right) => {
      const delta = Date.parse(left.time) - Date.parse(right.time);
      if (delta !== 0) return delta;
      return left.file.localeCompare(right.file) || left.ordinal - right.ordinal;
    });
  const roleEntries = (component: string): LogEntry[] =>
    realEntries.filter((entry) => entry.component === component);
  const observedComponents = new Set(realEntries.map((entry) => entry.component));
  for (const component of ["hub", "dsh-plugin", "pi-bridge", "attach"] as const) {
    expect(observedComponents.has(component)).toBe(true);
    expect(roleEntries(component).length).toBeGreaterThan(0);
  }

  const rolePids = new Set<number>();
  for (const component of ["hub", "dsh-plugin", "pi-bridge", "attach"] as const) {
    const entriesForRole = roleEntries(component);
    const pids = new Set(entriesForRole.map((entry) => entry.pid));
    expect(pids.size).toBe(1);
    rolePids.add([...pids][0]!);
    const instanceIds = new Set(entriesForRole.map((entry) => entry.instanceId));
    if (component !== "hub") expect(instanceIds.size).toBe(1);
  }
  expect(rolePids.size).toBe(4);

  const debugEntries = realEntries.filter((entry) => entry.level === "debug");
  if (!options.debug) {
    expect(debugEntries).toHaveLength(0);
  }

  const pluginEntries = roleEntries("dsh-plugin");
  const hubEntries = roleEntries("hub");
  const bridgeEntries = roleEntries("pi-bridge");
  const attachEntries = roleEntries("attach");
  const pluginRequested = assertRoleField(
    pluginEntries.find((entry) => entry.event === "delegation.requested"),
    "delegation.requested",
    { correlationId, messageId },
  );
  const pluginAccepted = assertRoleField(
    pluginEntries.find((entry) => entry.event === "delegation.accepted"),
    "delegation.accepted",
    { correlationId, messageId, threadId },
  );
  const pluginDelivered = assertRoleField(
    pluginEntries.find((entry) => entry.event === "report.delivered"),
    "report.delivered",
    {
      threadId,
      intervalId: intervalRow.interval_id,
      reportId,
      outcome: "followup",
      ok: true,
    },
  );
  assertRoleField(
    pluginEntries.find((entry) => entry.event === "report.ack_sent"),
    "report.ack_sent",
    { reportId, ok: true },
  );
  expect(pluginRequested.ordinal).toBeLessThan(pluginAccepted.ordinal);
  expect(pluginAccepted.ordinal).toBeLessThan(pluginDelivered.ordinal);
  expect(pluginDelivered.raw.attemptId).toBeUndefined();
  expect(pluginAccepted.instanceId).toBe(pluginRequested.instanceId);

  const hubSpawned = assertRoleField(
    hubEntries.find((entry) => entry.event === "worker.spawned"),
    "worker.spawned",
    { threadId, workerInstanceId, correlationId },
  );
  const hubRegistered = assertRoleField(
    hubEntries.find((entry) => entry.event === "worker.registered"),
    "worker.registered",
    { threadId, workerInstanceId, correlationId },
  );
  const hubOffered = assertRoleField(
    hubEntries.find((entry) => entry.event === "worker.task_offered"),
    "worker.task_offered",
    {
      threadId,
      workerInstanceId,
      intervalId: intervalRow.interval_id,
      messageId,
      correlationId,
    },
  );
  const hubAccepted = assertRoleField(
    hubEntries.find((entry) => entry.event === "worker.task_accepted"),
    "worker.task_accepted",
    {
      threadId,
      workerInstanceId,
      intervalId: intervalRow.interval_id,
      messageId,
      correlationId,
      outcome: "applied",
    },
  );
  const hubOutcome = assertRoleField(
    hubEntries.find((entry) => entry.event === "worker.outcome"),
    "worker.outcome",
    {
      threadId,
      workerInstanceId,
      intervalId: intervalRow.interval_id,
      messageId,
      reportId,
      correlationId,
      status: options.errorMode ? "failed" : "completed",
    },
  );
  const hubIdle = assertRoleField(
    hubEntries.find((entry) => entry.event === "worker.idle"),
    "worker.idle",
    { threadId, workerInstanceId },
  );
  expect(hubIdle.raw.intervalId).toBeUndefined();
  expect(hubIdle.raw.reportId).toBeUndefined();
  expect(hubIdle.raw.correlationId).toBeUndefined();
  expect(hubEntries.every((entry) => entry.instanceId === hubInstanceId)).toBe(true);
  const retirement = hubEntries.find(
    (entry) =>
      (entry.event === "worker.retired" || entry.event === "worker.retired_idle") &&
      entry.raw.threadId === threadId &&
      entry.raw.workerInstanceId === workerInstanceId,
  );
  expect(retirement, "missing worker retirement lifecycle event").toBeDefined();
  expect(queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count).toBe(
    1,
  );
  expect(hubSpawned.ordinal).toBeLessThan(hubRegistered.ordinal);
  expect(hubRegistered.ordinal).toBeLessThan(hubOffered.ordinal);
  expect(hubOffered.ordinal).toBeLessThan(hubAccepted.ordinal);
  expect(hubAccepted.ordinal).toBeLessThan(hubOutcome.ordinal);

  const bridgeConnected = assertRoleField(
    bridgeEntries.find((entry) => entry.event === "pi.connected"),
    "pi.connected",
    { threadId, workerInstanceId },
  );
  const bridgeRegistered = assertRoleField(
    bridgeEntries.find((entry) => entry.event === "pi.register_sent"),
    "pi.register_sent",
    { threadId, workerInstanceId },
  );
  const bridgeReceived = assertRoleField(
    bridgeEntries.find((entry) => entry.event === "pi.task_received"),
    "pi.task_received",
    {
      threadId,
      workerInstanceId,
      intervalId: intervalRow.interval_id,
      messageId,
      correlationId,
    },
  );
  const bridgeAccepted = assertRoleField(
    bridgeEntries.find((entry) => entry.event === "pi.task_accepted"),
    "pi.task_accepted",
    {
      threadId,
      workerInstanceId,
      intervalId: intervalRow.interval_id,
      messageId,
      correlationId,
    },
  );
  const bridgeOutcome = assertRoleField(
    bridgeEntries.find((entry) => entry.event === "pi.outcome_sent"),
    "pi.outcome_sent",
    {
      threadId,
      workerInstanceId,
      intervalId: intervalRow.interval_id,
      messageId,
      correlationId,
      status: options.errorMode ? "failed" : "completed",
    },
  );
  const bridgeWaiting = assertRoleField(
    bridgeEntries.find(
      (entry) => entry.event === "pi.human_attention" && entry.raw.state === "waiting",
    ),
    "pi.human_attention",
    { threadId, workerInstanceId, kind: "confirm", state: "waiting" },
  );
  const bridgeResolved = assertRoleField(
    bridgeEntries.find(
      (entry) => entry.event === "pi.human_attention" && entry.raw.state === "resolved",
    ),
    "pi.human_attention",
    { threadId, workerInstanceId, kind: "confirm", state: "resolved" },
  );
  const bridgeIdle = assertRoleField(
    bridgeEntries.find((entry) => entry.event === "pi.idle"),
    "pi.idle",
    { threadId, workerInstanceId, outcome: "idle" },
  );
  for (const humanEntry of [bridgeWaiting, bridgeResolved, bridgeIdle]) {
    expect(humanEntry.raw.intervalId).toBeUndefined();
    expect(humanEntry.raw.reportId).toBeUndefined();
    expect(humanEntry.raw.messageId).toBeUndefined();
    expect(humanEntry.raw.correlationId).toBeUndefined();
  }
  expect(bridgeConnected.instanceId).toBe(workerInstanceId);
  expect(bridgeEntries.every((entry) => entry.instanceId === workerInstanceId)).toBe(true);
  expect(bridgeConnected.ordinal).toBeLessThan(bridgeRegistered.ordinal);
  expect(bridgeRegistered.ordinal).toBeLessThan(bridgeReceived.ordinal);
  expect(bridgeReceived.ordinal).toBeLessThan(bridgeAccepted.ordinal);
  expect(bridgeAccepted.ordinal).toBeLessThan(bridgeOutcome.ordinal);
  expect(bridgeOutcome.ordinal).toBeLessThan(bridgeWaiting.ordinal);
  expect(bridgeWaiting.ordinal).toBeLessThan(bridgeResolved.ordinal);
  expect(bridgeResolved.ordinal).toBeLessThan(bridgeIdle.ordinal);

  const hubAttachOpened = assertRoleField(
    hubEntries.find((entry) => entry.event === "attach.opened"),
    "attach.opened",
    { threadId, role: "controller" },
  );
  const attachOpened = assertRoleField(
    attachEntries.find((entry) => entry.event === "attach.opened"),
    "attach.opened",
    { threadId, role: "controller" },
  );
  expect(attachOpened.raw.clientId).toBe(hubAttachOpened.raw.clientId);

  if (options.debug) {
    expect(debugEntries.length).toBeGreaterThan(0);
    const hubDebug = assertRoleField(
      hubEntries.find(
        (entry) => entry.event === "worker.human_attention" && entry.level === "debug",
      ),
      "worker.human_attention",
      {
        threadId,
        workerInstanceId,
        kind: "confirm",
        outcome: "ignored",
        reason: "no_interval",
      },
    );
    expect(hubDebug.raw.intervalId).toBeUndefined();
    expect(hubDebug.level).toBe("debug");
  }

  const dbBytes = fs.readFileSync(dbPath);
  for (const forbidden of [
    humanInput,
    humanReply,
    humanEnd,
    uiTitle,
    uiBody,
    secretError,
    partialError,
    credential,
    hubToken,
    workerToken,
  ]) {
    expect(dbBytes.includes(Buffer.from(forbidden, "utf8"))).toBe(false);
  }
  const serializedReport = JSON.stringify(reportRow);
  for (const forbidden of [
    taskMarker,
    uiTitle,
    uiBody,
    humanInput,
    humanReply,
    humanEnd,
    secretError,
    partialError,
    credential,
    hubToken,
    workerToken,
  ]) {
    expect(serializedReport).not.toContain(forbidden);
  }
  if (options.errorMode) {
    expect(serializedReport).not.toContain("partial error output");
  }
  const allProbeText = fs.existsSync(probeLog) ? fs.readFileSync(probeLog, "utf8") : "";
  for (const forbidden of [
    taskMarker,
    uiTitle,
    uiBody,
    humanInput,
    humanReply,
    humanEnd,
    secretError,
    partialError,
    credential,
    hubToken,
    workerToken,
  ]) {
    expect(allProbeText).not.toContain(forbidden);
  }
  for (const forbidden of [
    secretError,
    partialError,
    credential,
    hubToken,
    workerToken,
    uiTitle,
    uiBody,
    humanInput,
    humanReply,
    humanEnd,
  ]) {
    expect(dshResult.stdout).not.toContain(forbidden);
    expect(dshResult.stderr).not.toContain(forbidden);
  }
  const dshFileText = collectFiles(dshHome, () => true)
    .filter((file) => fs.statSync(file).isFile())
    .map((file) => fs.readFileSync(file).toString("utf8"))
    .join("\n");
  expect(dshFileText).not.toContain(secretError);
  expect(dshFileText).not.toContain(partialError);
  const stdoutEvents = dshResult.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const toolResult = stdoutEvents.find(
    (entry) => entry.type === "tool_result" && typeof entry.result === "string",
  );
  expect(toolResult).toBeDefined();
  const receipt = JSON.parse(String(toolResult!.result)) as {
    accepted?: boolean;
    thread_id?: string;
    message_id?: string;
  };
  expect(receipt).toMatchObject({
    accepted: true,
    thread_id: threadId,
    message_id: messageId,
  });
  expect(String(toolResult!.result)).not.toContain(taskMarker);
  expect(String(toolResult!.result)).not.toContain(secretError);
  expect(String(toolResult!.result)).not.toContain(hubToken);

  verifyStructuredSensitiveFieldsAreNotPersisted(root);
  expect(rawPtyOutput.length).toBeGreaterThan(0);
  expect(fs.existsSync(path.join(hubHome, "logs", "hub", `${hubInstanceId}.jsonl`))).toBe(true);
}

describe("[delegated-loop] diagnostics observability and privacy on real DSH/hub/PI/attach", () => {
  it("[delegated-loop] debug-off main flow: real JSONL chain, rotation/retention, PTY/task/report/human privacy", async () => {
    await runObservabilityScenario({ debug: false, errorMode: false });
  }, 180000);

  it("[delegated-loop] debug-on main flow: real debug event, secret provider error, fixed diagnostic, pure-human text local-only", async () => {
    await runObservabilityScenario({ debug: true, errorMode: true });
  }, 180000);
});
