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

const PROVIDER_SOURCE = String.raw`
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
  const reply = process.env.DSH_PI_TEST_REPLY || "E2E_DEFAULT_REPLY";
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
    ]
  });
  let requests = 0;
  faux.setResponses(Array.from({ length: 10 }, () => (context) => {
    requests += 1;
    if (logPath) {
      const fs = require("node:fs");
      fs.appendFileSync(logPath, JSON.stringify({ request: requests, userText: lastUserText(context), reply }) + "\n");
    }
    return ai.fauxAssistantMessage(reply);
  }));
  pi.registerProvider(faux.provider);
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
  const missing = [piCli, piAi, bridgeEntry, pluginEntry, scriptAdapterEntry, dshElectron].filter(
    (file) => !fs.existsSync(file),
  );
  if (!fs.existsSync(path.join(dshResources, "app.asar"))) {
    missing.push(path.join(dshResources, "app.asar"));
  }
  if (missing.length > 0) {
    throw new Error(`real host prerequisites missing: ${missing.join(", ")}`);
  }
}

function cleanWorkerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) continue;
    if (key.startsWith("DSH_PI_")) continue;
    if (key.startsWith("PI_") || key === "DSH_HOME" || key === "DSH_PACKAGE_ROOT") continue;
    env[key] = value;
  }
  return env;
}

function cleanDshEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) continue;
    if (key.startsWith("DSH_PI_") || key.startsWith("PI_")) continue;
    if (key === "DSH_HOME" || key === "DSH_PACKAGE_ROOT" || key === "ELECTRON_RUN_AS_NODE")
      continue;
    env[key] = value;
  }
  return env;
}

function queryRow<T>(dbPath: string, sql: string): T | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).get() as T | undefined;
  } finally {
    db.close();
  }
}

function readNdjson(filePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return [];
  const entries: Array<Record<string, unknown>> = [];
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    entries.push(JSON.parse(line) as Record<string, unknown>);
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

function runDsh(
  args: readonly string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(dshElectron, ["--expose-internals", dshCli, ...args], {
      cwd,
      env,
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
  });
}

describe("[delegated-loop] real DSH + plugin + hub + PI E2E", () => {
  it("delegates through PTC pi_delegate, runs real PI, and delivers one completed report to the original DSH agent", async () => {
    requireRealHosts();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-delegated-e2e-"));
    cleanups.push(() => {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    const workspace = path.join(root, "workspace");
    const dshHome = path.join(root, "dsh-home");
    const hubHome = path.join(root, "hub-home");
    const agentDir = path.join(root, "pi-agent");
    const providerExtension = path.join(root, "provider-extension.js");
    const providerLog = path.join(root, "provider.ndjson");
    const probeLog = path.join(root, "dsh-probe.ndjson");
    const signalFile = path.join(root, "release-wait");
    const overlayPath = path.join(root, "overlay.yml");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(dshHome, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");

    const taskMarker = `DSH_PI_TASK_${randomUUID()}`;
    const piReply = `PI_REPLY_${randomUUID()}`;
    const ptys: HubPtyHost[] = [];
    const createWorkerPty: WorkerPtyFactory = (options: HubPtyHostOptions): WorkerPtyHost => {
      const pty = new HubPtyHost(options);
      ptys.push(pty);
      return pty;
    };
    const resolver: WorkerCommandResolver = (request) => {
      expect(request.bridgeEntry).toBe(bridgeEntry);
      const env = {
        ...cleanWorkerEnv(),
        PI_OFFLINE: "1",
        PI_CODING_AGENT_DIR: agentDir,
        DSH_PI_TEST_PI_AI_PATH: piAi,
        DSH_PI_TEST_PROVIDER_LOG: providerLog,
        DSH_PI_TEST_REPLY: piReply,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      };
      return {
        file: process.execPath,
        args: [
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
          "--extension",
          request.bridgeEntry,
          "--provider",
          "bridge-test-faux",
          "--model",
          "bridge-test-faux-1",
        ],
        cwd: request.cwd,
        env,
      };
    };
    const service = await startHubService({
      home: hubHome,
      config: DEFAULT_HUB_CONFIG,
      pipeName: `\\\\.\\pipe\\dsh-pi-delegated-e2e-${randomUUID()}`,
      workerBridgeEntry: bridgeEntry,
      workerCommandResolver: resolver,
      createWorkerPty,
      piAgentDir: agentDir,
      logger: createDiagnosticLogger({ home: hubHome, component: "hub", env: {} }),
    });
    cleanups.push(async () => {
      await service.close();
    });

    const script = {
      "proto-fake-headless": [
        {
          label: "main:delegate",
          toolCalls: [
            {
              id: "call-delegate",
              name: "run_code",
              args: {
                description: "Call pi_delegate from PTC",
                code: [
                  `const receipt = await tools.pi_delegate(${JSON.stringify({
                    content: taskMarker,
                    workdir: workspace,
                    description: "e2e delegated task",
                  })});`,
                  "inspect(receipt);",
                ].join("\n"),
              },
            },
          ],
        },
        {
          label: "main:wait",
          toolCalls: [
            {
              id: "call-wait",
              name: "run_code",
              args: {
                description: "Wait inside PTC for the report delivery release signal",
                code: [
                  "const signaled = await tools.probe_wait({ ms: 30000 });",
                  "inspect({ signaled });",
                ].join("\n"),
              },
            },
          ],
        },
        { label: "main:done", text: "DSH_E2E_MAIN_DONE" },
        { label: "main:report", text: "DSH_E2E_REPORT_HANDLED" },
      ],
    };
    const overlay = [
      "- id: agent-default-model",
      "  config:",
      "    provider: proto-fake",
      "    model: proto-fake-headless",
      "- insert:",
      "    - id: pi-employee-test",
      `      name: ${JSON.stringify(pluginEntry)}`,
      "    - id: dsh-pi-test-script-adapter",
      `      name: ${JSON.stringify(scriptAdapterEntry)}`,
      "",
    ].join("\n");
    fs.writeFileSync(overlayPath, overlay, "utf8");

    const env: Record<string, string> = {
      ...cleanDshEnv(),
      ELECTRON_RUN_AS_NODE: "1",
      DSH_DESKTOP_NODE_EXECUTABLE: dshElectron,
      DSH_HOME: dshHome,
      DSH_PI_EMPLOYEE_HOME: hubHome,
      DSH_PACKAGE_ROOT: dshPackageRoot,
      DSH_PI_PROBE_LOG: probeLog,
      DSH_PI_SCRIPT: JSON.stringify(script),
      DSH_PI_SIGNAL_FILE: signalFile,
      DSH_PERMISSION_MODE: "danger-full-access",
    };
    const dshPromise = runDsh(
      [
        "--profile",
        "pi-employee-e2e",
        "--from-default-profile",
        "headless",
        "--patch",
        overlayPath,
        "--json",
        `E2E_MAIN_TASK_${randomUUID()}`,
      ],
      env,
      root,
      90000,
    );
    cleanups.push(() => {
      if (fs.existsSync(signalFile)) return;
      fs.writeFileSync(signalFile, "cleanup", "utf8");
    });

    const dbPath = service.paths.databasePath;
    await waitFor(
      () => {
        const row = queryRow<{ delivered_at: number | null; status: string; body: string }>(
          dbPath,
          "SELECT delivered_at, status, body FROM reports ORDER BY created_at DESC LIMIT 1",
        );
        return row !== undefined && row.delivered_at !== null;
      },
      60000,
      "completed report delivery",
    );
    const report = queryRow<{
      report_id: string;
      thread_id: string;
      interval_id: string;
      status: string;
      body: string;
      delivered_at: number | null;
    }>(
      dbPath,
      "SELECT report_id, thread_id, interval_id, status, body, delivered_at FROM reports LIMIT 1",
    )!;
    expect(report.status).toBe("completed");
    expect(report.delivered_at).not.toBeNull();
    expect(report.body).toContain(piReply);
    fs.writeFileSync(signalFile, "release", "utf8");
    const dshResult = await dshPromise;
    expect(dshResult.stderr.trim()).toBe("");
    expect(dshResult.code).toBe(0);
    expect(dshResult.stdout).toContain("DSH_E2E_REPORT_HANDLED");

    const providerRequests = readNdjson(providerLog);
    expect(providerRequests).toHaveLength(1);
    expect(String(providerRequests[0]!.userText)).toContain(taskMarker);

    const probeEvents = readNdjson(probeLog);
    const llmRequests = probeEvents.filter((entry) => entry.event === "llm_request");
    expect(llmRequests.length).toBeGreaterThanOrEqual(4);
    const messageTexts = llmRequests.flatMap((entry) =>
      Array.isArray(entry.messages)
        ? entry.messages.map((message) =>
            message &&
            typeof message === "object" &&
            typeof (message as { text?: unknown }).text === "string"
              ? (message as { text: string }).text
              : "",
          )
        : [],
    );
    expect(
      messageTexts.some(
        (text) =>
          text.includes("DSH PI report") &&
          text.includes("status: completed") &&
          text.includes(`thread_id: ${report.thread_id}`) &&
          text.includes(piReply),
      ),
    ).toBe(true);
    const reportFollowups = messageTexts.filter((text) => text.includes("DSH PI report"));
    expect(reportFollowups).toHaveLength(1);
    const threadCount = queryRow<{ count: number }>(
      dbPath,
      "SELECT COUNT(*) AS count FROM threads",
    )!.count;
    expect(threadCount).toBe(1);
    const reportCount = queryRow<{ count: number }>(
      dbPath,
      "SELECT COUNT(*) AS count FROM reports",
    )!.count;
    expect(reportCount).toBe(1);

    const stdoutEvents = dshResult.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const sessionEvent = stdoutEvents.find((entry) => entry.type === "session");
    expect(sessionEvent).toBeDefined();
    const sessionId = String(sessionEvent!.sessionId);
    const toolResult = stdoutEvents.find(
      (entry) => entry.type === "tool_result" && typeof entry.result === "string",
    );
    expect(toolResult).toBeDefined();
    const receipt = JSON.parse(String(toolResult!.result)) as {
      ok: boolean;
      accepted: boolean;
      thread_id: string;
      threadId: string;
      message_id: string;
      messageId: string;
    };
    expect(receipt).toMatchObject({ ok: true, accepted: true });
    expect(receipt.thread_id).toBe(report.thread_id);
    expect(receipt.threadId).toBe(report.thread_id);
    const threadRow = queryRow<{ dsh_session_id: string }>(
      dbPath,
      `SELECT dsh_session_id FROM threads WHERE thread_id = '${report.thread_id}'`,
    );
    expect(threadRow?.dsh_session_id).toBe(sessionId);
    const messageRow = queryRow<{ message_id: string }>(
      dbPath,
      `SELECT message_id FROM messages WHERE thread_id = '${report.thread_id}'`,
    );
    expect(messageRow?.message_id).toBe(receipt.message_id);
    expect(receipt.messageId).toBe(receipt.message_id);

    const logFiles: string[] = [];
    const walkLogs = (dir: string): void => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkLogs(full);
        else if (entry.name.endsWith(".jsonl")) logFiles.push(full);
      }
    };
    walkLogs(path.join(hubHome, "logs"));
    expect(logFiles.length).toBeGreaterThanOrEqual(3);
    const allLogText = logFiles.map((file) => fs.readFileSync(file, "utf8")).join("\n");
    expect(allLogText).not.toContain(taskMarker);
    expect(allLogText).not.toContain(piReply);
    expect(allLogText).not.toContain(service.runtimeInfo.token);
    const components = new Set<string>();
    let sawPluginCorrelation = false;
    let sawHubCorrelation = false;
    let sawBridgeCorrelation = false;
    for (const file of logFiles) {
      for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line) as Record<string, unknown>;
        expect(typeof entry.time).toBe("string");
        expect(typeof entry.level).toBe("string");
        expect(typeof entry.event).toBe("string");
        expect(typeof entry.component).toBe("string");
        expect(typeof entry.pid).toBe("number");
        expect(typeof entry.instanceId).toBe("string");
        expect(entry.level).not.toBe("debug");
        components.add(String(entry.component));
        if (typeof entry.correlationId === "string") {
          if (entry.component === "dsh-plugin") sawPluginCorrelation = true;
          if (entry.component === "hub") sawHubCorrelation = true;
          if (entry.component === "pi-bridge") sawBridgeCorrelation = true;
        }
      }
    }
    expect(components.has("hub")).toBe(true);
    expect(components.has("dsh-plugin")).toBe(true);
    expect(components.has("pi-bridge")).toBe(true);
    expect(sawPluginCorrelation).toBe(true);
    expect(sawHubCorrelation).toBe(true);
    expect(sawBridgeCorrelation).toBe(true);
  });
});
