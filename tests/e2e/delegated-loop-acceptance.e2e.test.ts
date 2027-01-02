import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { createDiagnosticLogger } from "../../packages/diagnostics/dist/index.js";
import {
  DEFAULT_HUB_CONFIG,
  HubPtyHost,
  resolveHubPaths,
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

const PROVIDER_SOURCE = String.raw`
import { pathToFileURL } from "node:url";
function lastUserText(context) {
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((block) => typeof block === "string" ? block : block && block.type === "text" && typeof block.text === "string" ? block.text : "").join("");
    return "";
  }
  return "";
}
export default async function providerExtension(pi) {
  const aiPath = process.env.DSH_PI_TEST_PI_AI_PATH;
  const logPath = process.env.DSH_PI_TEST_PROVIDER_LOG;
  const reply = process.env.DSH_PI_TEST_REPLY || "E2E_DEFAULT_REPLY";
  const humanPrefix = process.env.DSH_PI_TEST_HUMAN_PREFIX || "";
  const humanReply = process.env.DSH_PI_TEST_HUMAN_REPLY || reply;
  const tokensPerSecond = Number(process.env.DSH_PI_TEST_TOKENS_PER_SECOND || "0");
  const ai = await import(pathToFileURL(aiPath).href);
  const faux = ai.fauxProvider({
    provider: "bridge-test-faux", api: "bridge-test-faux",
    models: [{ id: "bridge-test-faux-1", name: "Bridge Acceptance Faux", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 100000 }],
    ...(tokensPerSecond > 0 ? { tokensPerSecond } : {}),
  });
  let requests = 0;
  faux.setResponses(Array.from({ length: 20 }, () => (context) => {
    requests += 1;
    const userText = lastUserText(context);
    const human = humanPrefix.length > 0 && userText.includes(humanPrefix);
    if (logPath) {
      const fs = require("node:fs");
      fs.appendFileSync(logPath, JSON.stringify({ request: requests, userText, kind: human ? "human" : "delegated" }) + "\n");
    }
    return ai.fauxAssistantMessage(human ? humanReply : reply);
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
      /* Best-effort cleanup. */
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
  if (!fs.existsSync(path.join(dshResources, "app.asar")))
    missing.push(path.join(dshResources, "app.asar"));
  if (missing.length > 0) throw new Error(`real host prerequisites missing: ${missing.join(", ")}`);
}

function cleanEnv(): Record<string, string> {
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

function readNdjson<T = Record<string, unknown>>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T);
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
          /* Ignore. */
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

function runDsh(
  args: readonly string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return spawnDsh(args, env, cwd, timeoutMs).result;
}

function queryRow<T>(dbPath: string, sql: string): T | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).get() as T | undefined;
  } finally {
    db.close();
  }
}

function collectFiles(root: string, extension: string): string[] {
  const result: string[] = [];
  if (!fs.existsSync(root)) return result;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) result.push(...collectFiles(fullPath, extension));
    else if (entry.isFile() && entry.name.endsWith(extension)) result.push(fullPath);
  }
  return result;
}

function findLocalFileContaining(
  root: string,
  extension: string,
  marker: string,
): string | undefined {
  for (const file of collectFiles(root, extension)) {
    if (fs.readFileSync(file, "utf8").includes(marker)) return file;
  }
  return undefined;
}

function spawnAttach(
  home: string,
  cwd: string,
  threadId: string,
  env: Record<string, string>,
  cols = 100,
  rows = 32,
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

const CHILD_HUB_SOURCE = String.raw`
const hub = await import(process.env.ACCEPT_HUB_IMPORT_URL);
const diagnostics = await import(process.env.ACCEPT_DIAG_IMPORT_URL);
const env = process.env;
const home = env.DSH_PI_EMPLOYEE_HOME;
const agentDir = env.ACCEPT_PI_AGENT_DIR;
const resolver = (request) => ({
  file: process.execPath,
  args: [env.ACCEPT_PI_CLI, "--offline", "--no-session", "--agent-dir", agentDir, "--no-extensions", "--no-mcp", "--no-prompt-templates", "--no-context-files", "--no-skills", "--extension", env.ACCEPT_PROVIDER_EXT, "--extension", request.bridgeEntry, "--provider", "bridge-test-faux", "--model", "bridge-test-faux-1"],
  cwd: request.cwd,
  env: { ...env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agentDir, TERM: "xterm-256color", COLORTERM: "truecolor" },
});
try {
  const service = await hub.startHubService({
    home, config: hub.DEFAULT_HUB_CONFIG, pipeName: env.ACCEPT_HUB_PIPE,
    workerBridgeEntry: env.ACCEPT_BRIDGE_ENTRY, workerCommandResolver: resolver, piAgentDir: agentDir,
    logger: diagnostics.createDiagnosticLogger({ home, component: "hub", env }),
  });
  process.stdout.write("ACCEPT_HUB_READY\n");
  process.once("SIGINT", () => { void service.close(); });
  process.once("SIGTERM", () => { void service.close(); });
  await service.stopped;
  process.exit(0);
} catch (error) {
  process.stderr.write(String(error?.stack ?? error) + "\n");
  process.exit(1);
}
`;

function killChildTree(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const pid = child.pid;
    if (pid === undefined) {
      reject(new Error("hub child has no pid"));
      return;
    }
    const closed = new Promise<void>((done) => child.once("close", () => done()));
    const killer = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      encoding: "utf8",
    });
    if (killer.status !== 0) {
      reject(new Error(`taskkill failed: ${killer.stderr || killer.stdout}`));
      return;
    }
    void closed.then(resolve);
  });
}

describe("[delegated-loop] real DSH acceptance scenarios beyond the baseline", () => {
  it("[delegated-loop] scenario B: DSH exits with a real pending report, then the resumed original session receives it exactly once", async () => {
    requireRealHosts();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-accept-offline-"));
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
    const overlayPath = path.join(root, "overlay.yml");
    for (const dir of [workspace, dshHome, agentDir]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
    const taskMarker = `OFFLINE_TASK_${randomUUID()}`;
    const initialPiReply = `OFFLINE_PI_REPLY_${randomUUID()}_${"r".repeat(160)}`;
    const createWorkerPty: WorkerPtyFactory = (options: HubPtyHostOptions): WorkerPtyHost =>
      new HubPtyHost(options);
    const resolver: WorkerCommandResolver = (request) => ({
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
      env: {
        ...cleanEnv(),
        PI_OFFLINE: "1",
        PI_CODING_AGENT_DIR: agentDir,
        DSH_PI_TEST_PI_AI_PATH: piAi,
        DSH_PI_TEST_PROVIDER_LOG: providerLog,
        DSH_PI_TEST_REPLY: initialPiReply,
        DSH_PI_TEST_TOKENS_PER_SECOND: "12",
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      },
    });
    const pipeName = ["", "", ".", "pipe", `dsh-pi-accept-offline-${randomUUID()}`].join(
      String.fromCharCode(92),
    );
    const service = await startHubService({
      home: hubHome,
      config: DEFAULT_HUB_CONFIG,
      pipeName,
      workerBridgeEntry: bridgeEntry,
      workerCommandResolver: resolver,
      createWorkerPty,
      piAgentDir: agentDir,
    });
    cleanups.push(async () => {
      await service.close();
    });
    const scriptA = {
      "proto-fake-headless": [
        {
          label: "offline:delegate",
          toolCalls: [
            {
              id: "offline-delegate",
              name: "run_code",
              args: {
                description: "Delegate then exit before PI finishes",
                code: `const receipt = await tools.pi_delegate(${JSON.stringify({ content: taskMarker, workdir: workspace, description: "offline acceptance" })}); inspect(receipt);`,
              },
            },
          ],
        },
        { label: "offline:exit", text: "DSH_EXITS_BEFORE_REPORT" },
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
        "    - id: dsh-pi-test-script-adapter",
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
      DSH_PI_SCRIPT: JSON.stringify(scriptA),
      DSH_PERMISSION_MODE: "danger-full-access",
    };
    const baseArgs = [
      "--profile",
      "pi-accept-offline",
      "--from-default-profile",
      "headless",
      "--patch",
      overlayPath,
      "--json",
    ];
    const first = await runDsh([...baseArgs, `OFFLINE_MAIN_${randomUUID()}`], env, root, 60000);
    expect(first.stderr.trim()).toBe("");
    expect(first.code).toBe(0);
    const firstEvents = first.stdout
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(first.stdout).toContain("DSH_EXITS_BEFORE_REPORT");
    const sessionId = String(firstEvents.find((entry) => entry.type === "session")?.sessionId);
    expect(sessionId.length).toBeGreaterThan(0);
    const toolResult = firstEvents.find(
      (entry) => entry.type === "tool_result" && typeof entry.result === "string",
    );
    const receipt = JSON.parse(String(toolResult?.result)) as {
      thread_id: string;
      message_id: string;
      accepted: boolean;
    };
    expect(receipt.accepted).toBe(true);
    const dbPath = service.paths.databasePath;
    await waitFor(
      () =>
        queryRow<{ report_id: string }>(dbPath, "SELECT report_id FROM reports LIMIT 1") !==
        undefined,
      30000,
      "offline completed report persisted",
    );
    const pending = queryRow<{
      report_id: string;
      delivered_at: number | null;
      status: string;
      body: string;
      delivery_message_id: string;
    }>(
      dbPath,
      "SELECT report_id, delivered_at, status, body, delivery_message_id FROM reports LIMIT 1",
    )!;
    expect(pending).toMatchObject({ status: "completed", delivered_at: null });
    expect(pending.body).toBe(initialPiReply);
    expect(readNdjson<{ request: number; userText: string }>(providerLog)).toHaveLength(1);
    const scriptResume = {
      "proto-fake-headless": [
        { label: "offline:resume-first", preDelayMs: 800, text: "RESUME_TURN_ONE" },
        { label: "offline:resume-second", text: "RESUME_TURN_TWO" },
      ],
    };
    const resumed = await runDsh(
      [...baseArgs, "--session-id", sessionId, `RESUME_OPERATOR_${randomUUID()}`],
      { ...env, DSH_PI_SCRIPT: JSON.stringify(scriptResume) },
      root,
      60000,
    );
    expect(resumed.stderr.trim()).toBe("");
    expect(resumed.code).toBe(0);
    expect(
      resumed.stdout.includes("RESUME_TURN_ONE") || resumed.stdout.includes("RESUME_TURN_TWO"),
    ).toBe(true);
    await waitFor(
      () =>
        queryRow<{ delivered_at: number | null }>(
          dbPath,
          "SELECT delivered_at FROM reports LIMIT 1",
        )?.delivered_at !== null,
      10000,
      "resumed report acknowledged",
    );
    const requests = readNdjson<{
      event?: string;
      sessionId?: string;
      messages?: Array<{ id?: string; role?: string; sourceKind?: string; text?: string }>;
    }>(probeLog).filter((entry) => entry.event === "llm_request");
    expect(requests.length).toBeGreaterThanOrEqual(4);
    expect(requests.every((entry) => entry.sessionId === sessionId)).toBe(true);
    const reportMessages = requests
      .flatMap((entry) => entry.messages ?? [])
      .filter((message) => message.sourceKind === "dsh-pi-report");
    const uniqueReports = [
      ...new Map(reportMessages.map((message) => [String(message.id), message])).values(),
    ];
    expect(uniqueReports).toHaveLength(1);
    expect(String(uniqueReports[0]?.text)).toContain("DSH PI report");
    expect(String(uniqueReports[0]?.text)).toContain("status: completed");
    expect(String(uniqueReports[0]?.text)).toContain(`thread_id: ${receipt.thread_id}`);
    expect(String(uniqueReports[0]?.text)).toContain(initialPiReply);
    expect(uniqueReports[0]?.id).toBe(pending.delivery_message_id);
    expect(readNdjson<{ request: number; userText: string }>(providerLog)).toHaveLength(1);
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM threads")?.count,
    ).toBe(1);
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count,
    ).toBe(1);
    expect(
      queryRow<{ state: string }>(dbPath, "SELECT state FROM interval_runs LIMIT 1")?.state,
    ).toBe("completed");
  }, 120000);

  it("[delegated-loop] scenario D + debug-on privacy: a pure-human interval on a completed real PI thread neither reports nor wakes the live original DSH session", async () => {
    requireRealHosts();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-accept-human-"));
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
    const overlayPath = path.join(root, "overlay.yml");
    const waitOne = path.join(root, "release-wait-one");
    const waitTwo = path.join(root, "release-wait-two");
    for (const dir of [workspace, dshHome, agentDir]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
    const taskMarker = `HUMAN_CASE_TASK_${randomUUID()}`;
    const initialReply = `PI_INITIAL_DONE_${randomUUID()}`;
    const humanInput = `HUMAN_ONLY_INPUT_${randomUUID()}`;
    const humanReply = `HUMAN_LOCAL_REPLY_${randomUUID()}_${"h".repeat(120)}_HUMAN_LOCAL_END_${randomUUID()}`;
    const humanEnd = humanReply.slice(humanReply.lastIndexOf("_HUMAN_LOCAL_END_"));
    const debugEnv = { DSH_PI_DEBUG: "all" };
    const createWorkerPty: WorkerPtyFactory = (options: HubPtyHostOptions): WorkerPtyHost =>
      new HubPtyHost(options);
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
        DSH_PI_TEST_REPLY: initialReply,
        DSH_PI_TEST_HUMAN_PREFIX: "HUMAN_ONLY_INPUT_",
        DSH_PI_TEST_HUMAN_REPLY: humanReply,
        DSH_PI_TEST_TOKENS_PER_SECOND: "30",
        ...debugEnv,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      },
    });
    const pipeName = ["", "", ".", "pipe", `dsh-pi-accept-human-${randomUUID()}`].join(
      String.fromCharCode(92),
    );
    const logger = createDiagnosticLogger({
      home: hubHome,
      component: "hub",
      env: debugEnv,
      instanceId: "accept-human-hub",
    });
    const service = await startHubService({
      home: hubHome,
      config: DEFAULT_HUB_CONFIG,
      pipeName,
      workerBridgeEntry: bridgeEntry,
      workerCommandResolver: resolver,
      createWorkerPty,
      piAgentDir: agentDir,
      logger,
    });
    cleanups.push(async () => {
      await service.close();
    });
    const waitCode = (file: string): string =>
      `const signaled = await tools.probe_wait(${JSON.stringify({ ms: 45000, signalFile: file })}); inspect({ signaled });`;
    const waitStep = (id: string, file: string) => ({
      id,
      name: "run_code",
      args: {
        description: "Wait test-only release file while keeping the real DSH Agent alive",
        code: waitCode(file),
      },
    });
    const script = {
      "proto-fake-headless": [
        {
          label: "human:delegate",
          toolCalls: [
            {
              id: "human-delegate",
              name: "run_code",
              args: {
                description: "Delegate a real PI task",
                code: `const receipt = await tools.pi_delegate(${JSON.stringify({ content: taskMarker, workdir: workspace, description: "human interval acceptance" })}); inspect(receipt);`,
              },
            },
          ],
        },
        { label: "human:wait-one", toolCalls: [waitStep("human-wait-one", waitOne)] },
        { label: "human:intermediate", text: "DSH_INTERMEDIATE_TURN_DONE" },
        { label: "human:wait-two", toolCalls: [waitStep("human-wait-two", waitTwo)] },
        { label: "human:complete", text: "DSH_HUMAN_ACCEPTANCE_DONE" },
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
        "    - id: dsh-pi-test-script-adapter",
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
    const dshPromise = runDsh(
      [
        "--profile",
        "pi-accept-human",
        "--from-default-profile",
        "headless",
        "--patch",
        overlayPath,
        "--json",
        `HUMAN_CASE_MAIN_${randomUUID()}`,
      ],
      env,
      root,
      120000,
    );
    cleanups.push(() => {
      for (const file of [waitOne, waitTwo])
        if (!fs.existsSync(file)) fs.writeFileSync(file, "cleanup", "utf8");
    });
    const dbPath = service.paths.databasePath;
    await waitFor(
      () => {
        const row = queryRow<{ delivered_at: number | null; status: string; body: string }>(
          dbPath,
          "SELECT delivered_at, status, body FROM reports LIMIT 1",
        );
        return row?.delivered_at !== null && row !== undefined;
      },
      60000,
      "completed report delivered to live original DSH while busy",
    );
    const baseline = queryRow<{
      report_id: string;
      thread_id: string;
      interval_id: string;
      delivery_message_id: string;
      delivered_at: number;
      status: string;
      body: string;
    }>(
      dbPath,
      "SELECT report_id, thread_id, interval_id, delivery_message_id, delivered_at, status, body FROM reports LIMIT 1",
    )!;
    expect(baseline).toMatchObject({ status: "completed", body: initialReply });
    fs.writeFileSync(waitOne, "release-one", "utf8");
    await waitFor(
      () =>
        readNdjson<{ event?: string }>(probeLog).some((entry) => entry.event === "probe_wait_exit"),
      30000,
      "first wait release observed",
    );
    await waitFor(
      () =>
        readNdjson<{ event?: string; signalFile?: string }>(probeLog).some(
          (entry) => entry.event === "probe_wait_enter" && entry.signalFile === waitTwo,
        ),
      30000,
      "second wait entered after report consumption",
    );
    const beforeHumanEvents = readNdjson<{
      event?: string;
      sessionId?: string;
      messages?: Array<{ id?: string; sourceKind?: string; text?: string }>;
    }>(probeLog);
    const beforeHumanRequests = beforeHumanEvents.filter((entry) => entry.event === "llm_request");
    expect(beforeHumanRequests.length).toBe(4);
    const reportMessagesBefore = beforeHumanRequests
      .flatMap((entry) => entry.messages ?? [])
      .filter((message) => message.sourceKind === "dsh-pi-report");
    const uniqueBefore = [
      ...new Map(reportMessagesBefore.map((message) => [String(message.id), message])).values(),
    ];
    expect(uniqueBefore).toHaveLength(1);
    expect(uniqueBefore[0]?.id).toBe(baseline.delivery_message_id);
    expect(service.repository.listActiveIntervals()).toHaveLength(0);
    const attach = spawnAttach(
      hubHome,
      workspace,
      baseline.thread_id,
      { ...cleanEnv(), ...debugEnv, TERM: "xterm-256color", COLORTERM: "truecolor" },
      110,
      36,
    );
    cleanups.push(() => {
      if (!attach.host.hasExited) void attach.host.terminate().catch(() => undefined);
    });
    await attach.waitForOutput(initialReply, 30000);
    const idleEventCount = (): number => {
      let count = 0;
      for (const file of collectFiles(path.join(hubHome, "logs"), ".jsonl")) {
        for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            if ((JSON.parse(line) as { event?: string }).event === "worker.idle") count += 1;
          } catch {
            // A live logger may be appending the last line while it is polled.
          }
        }
      }
      return count;
    };
    const idleBeforeHuman = idleEventCount();
    attach.write(`${humanInput}\r`);
    await waitFor(
      () =>
        readNdjson<{ request: number; userText: string; kind: string }>(providerLog).some(
          (entry) => entry.kind === "human" && entry.userText.includes(humanInput),
        ),
      15000,
      "pure-human prompt received by real PI provider",
    );
    await waitFor(
      () => idleEventCount() > idleBeforeHuman,
      30000,
      "real pure-human PI turn settled and emitted worker.idle",
    );
    const duringHumanRequests = readNdjson<{ event?: string }>(probeLog).filter(
      (entry) => entry.event === "llm_request",
    );
    expect(duringHumanRequests).toHaveLength(4);
    const afterHumanRow = queryRow<{
      report_id: string;
      delivered_at: number;
      status: string;
      body: string;
    }>(dbPath, "SELECT report_id, delivered_at, status, body FROM reports LIMIT 1")!;
    expect(afterHumanRow).toEqual({
      report_id: baseline.report_id,
      delivered_at: baseline.delivered_at,
      status: "completed",
      body: initialReply,
    });
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count,
    ).toBe(1);
    expect(service.repository.listPendingReports()).toHaveLength(0);
    expect(service.repository.listActiveIntervals()).toHaveLength(0);
    const localSessionFile = findLocalFileContaining(agentDir, ".jsonl", humanInput);
    expect(localSessionFile).toBeDefined();
    expect(fs.readFileSync(localSessionFile!, "utf8")).toContain(humanReply);
    fs.writeFileSync(waitTwo, "release-two", "utf8");
    const dshResult = await dshPromise;
    expect(dshResult.stderr.trim()).toBe("");
    expect(dshResult.code).toBe(0);
    expect(dshResult.stdout).toContain("DSH_HUMAN_ACCEPTANCE_DONE");
    const finalEvents = readNdjson<{
      event?: string;
      sessionId?: string;
      messages?: Array<{ id?: string; sourceKind?: string; text?: string }>;
    }>(probeLog);
    const finalRequests = finalEvents.filter((entry) => entry.event === "llm_request");
    expect(finalRequests).toHaveLength(5);
    const reportMessagesAfter = finalRequests
      .flatMap((entry) => entry.messages ?? [])
      .filter((message) => message.sourceKind === "dsh-pi-report");
    expect(new Set(reportMessagesAfter.map((message) => String(message.id))).size).toBe(1);
    for (const entry of finalRequests) {
      for (const message of entry.messages ?? []) {
        expect(String(message.text ?? "")).not.toContain(humanInput);
        expect(String(message.text ?? "")).not.toContain("HUMAN_LOCAL_REPLY_");
      }
    }
    const logFiles = collectFiles(path.join(hubHome, "logs"), ".jsonl");
    expect(logFiles.length).toBeGreaterThanOrEqual(3);
    const observedComponents = new Set<string>();
    for (const file of logFiles) {
      const text = fs.readFileSync(file, "utf8");
      for (const forbidden of [
        taskMarker,
        initialReply,
        humanInput,
        humanReply,
        humanEnd,
        service.runtimeInfo.token,
      ])
        expect(text).not.toContain(forbidden);
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line) as { component?: string; level?: string };
        observedComponents.add(String(entry.component));
      }
    }
    // DSH_PI_DEBUG=all was active for hub, bridge, plugin and attach. Debug-level
    // events exist only on rare idempotency paths, so absence of debug entries is
    // not failure; the privacy guarantee must hold regardless of verbosity.
    expect(observedComponents.has("hub")).toBe(true);
    expect(observedComponents.has("pi-bridge")).toBe(true);
    expect(observedComponents.has("dsh-plugin")).toBe(true);
    for (const file of collectFiles(hubHome, ".sqlite3")) {
      const bytes = fs.readFileSync(file);
      for (const forbidden of [humanInput, "HUMAN_LOCAL_REPLY_", humanEnd])
        expect(bytes.includes(Buffer.from(forbidden, "utf8"))).toBe(false);
    }
    expect(fs.readdirSync(path.join(hubHome, "logs")).length).toBeGreaterThan(0);
  }, 150000);

  it("[delegated-loop] scenario C: killing the real hub mid-task and restarting it yields exactly one interrupted report and no second PI run", async () => {
    requireRealHosts();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-accept-crash-"));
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
    const overlayPath = path.join(root, "overlay.yml");
    const releaseFile = path.join(root, "release-crash-wait");
    const hubScript = path.join(root, "accept-hub-child.mjs");
    for (const dir of [workspace, dshHome, agentDir]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
    fs.writeFileSync(hubScript, CHILD_HUB_SOURCE, "utf8");
    const taskMarker = `CRASH_TASK_${randomUUID()}`;
    const slowReply = `INTERRUPTED_TASK_REPLY_${randomUUID()}_${"x".repeat(240)}`;
    const pipeName = ["", "", ".", "pipe", `dsh-pi-accept-crash-${randomUUID()}`].join(
      String.fromCharCode(92),
    );
    const childEnv: Record<string, string> = {
      ...cleanEnv(),
      DSH_PI_EMPLOYEE_HOME: hubHome,
      ACCEPT_HUB_IMPORT_URL: pathToFileURL(
        path.join(projectRoot, "packages", "hub", "dist", "index.js"),
      ).href,
      ACCEPT_DIAG_IMPORT_URL: pathToFileURL(
        path.join(projectRoot, "packages", "diagnostics", "dist", "index.js"),
      ).href,
      ACCEPT_PI_CLI: piCli,
      ACCEPT_PI_AGENT_DIR: agentDir,
      ACCEPT_PROVIDER_EXT: providerExtension,
      ACCEPT_BRIDGE_ENTRY: bridgeEntry,
      ACCEPT_HUB_PIPE: pipeName,
      DSH_PI_TEST_PI_AI_PATH: piAi,
      DSH_PI_TEST_PROVIDER_LOG: providerLog,
      DSH_PI_TEST_REPLY: slowReply,
      DSH_PI_TEST_TOKENS_PER_SECOND: "8",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    };
    const runtimeFile = resolveHubPaths({ DSH_PI_EMPLOYEE_HOME: hubHome }).runtimeFile;
    let hubChild: ChildProcess | undefined;
    let hubStderr = "";
    const instanceId = (): string | undefined => {
      try {
        return (JSON.parse(fs.readFileSync(runtimeFile, "utf8")) as { hubInstanceId?: string })
          .hubInstanceId;
      } catch {
        return undefined;
      }
    };
    const startChild = async (): Promise<{ child: ChildProcess; instance: string }> => {
      const child = spawn(process.execPath, [hubScript], {
        cwd: root,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      hubChild = child;
      child.stderr?.on("data", (chunk: Buffer) => {
        hubStderr += chunk.toString("utf8");
      });
      let current = instanceId();
      await waitFor(
        () => {
          const next = instanceId();
          if (next !== undefined && next !== current) {
            current = next;
            return true;
          }
          return false;
        },
        15000,
        `hub child ready (${hubStderr.slice(0, 500)})`,
      );
      return { child, instance: current! };
    };
    cleanups.push(async () => {
      if (hubChild && hubChild.exitCode === null && hubChild.signalCode === null)
        await killChildTree(hubChild).catch(() => undefined);
    });
    const firstHub = await startChild();
    const dbPath = resolveHubPaths({ DSH_PI_EMPLOYEE_HOME: hubHome }).databasePath;
    const script = {
      "proto-fake-headless": [
        {
          label: "crash:delegate",
          toolCalls: [
            {
              id: "crash-delegate",
              name: "run_code",
              args: {
                description: "Delegate a slow real PI task",
                code: `const receipt = await tools.pi_delegate(${JSON.stringify({ content: taskMarker, workdir: workspace, description: "hub crash recovery" })}); inspect(receipt);`,
              },
            },
          ],
        },
        {
          label: "crash:hold",
          toolCalls: [
            {
              id: "crash-hold",
              name: "run_code",
              args: {
                description: "Hold the original DSH agent live across hub crash and restart",
                code: `const signaled = await tools.probe_wait(${JSON.stringify({ ms: 60000, signalFile: releaseFile })}); inspect({ signaled });`,
              },
            },
          ],
        },
        { label: "crash:before-report", text: "DSH_INTERMEDIATE_BEFORE_INTERRUPTED" },
        { label: "crash:report-handled", text: "DSH_INTERRUPTED_REPORT_HANDLED" },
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
        "    - id: dsh-pi-test-script-adapter",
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
    };
    const dshPromise = runDsh(
      [
        "--profile",
        "pi-accept-crash",
        "--from-default-profile",
        "headless",
        "--patch",
        overlayPath,
        "--json",
        `CRASH_MAIN_${randomUUID()}`,
      ],
      env,
      root,
      120000,
    );
    cleanups.push(() => {
      if (!fs.existsSync(releaseFile)) fs.writeFileSync(releaseFile, "cleanup", "utf8");
    });
    await waitFor(
      () => {
        const row = queryRow<{ state: string }>(dbPath, "SELECT state FROM interval_runs LIMIT 1");
        return row?.state === "running";
      },
      30000,
      "real PI interval running before hub crash",
    );
    await killChildTree(firstHub.child);
    expect(hubChild?.exitCode !== null || hubChild?.signalCode !== null).toBe(true);
    expect(instanceId()).toBe(firstHub.instance);
    await new Promise<void>((resolve) => setTimeout(resolve, 350));
    const secondHub = await startChild();
    expect(secondHub.instance).not.toBe(firstHub.instance);
    await waitFor(
      () => {
        const row = queryRow<{ delivered_at: number | null; status: string }>(
          dbPath,
          "SELECT delivered_at, status FROM reports LIMIT 1",
        );
        return row?.status === "interrupted" && row.delivered_at !== null;
      },
      30000,
      "interrupted report delivered after hub restart",
    );
    const report = queryRow<{
      report_id: string;
      thread_id: string;
      interval_id: string;
      status: string;
      body: string;
      diagnostic_code: string;
      diagnostic_summary: string;
      delivered_at: number;
      delivery_message_id: string;
    }>(
      dbPath,
      "SELECT report_id, thread_id, interval_id, status, body, diagnostic_code, diagnostic_summary, delivered_at, delivery_message_id FROM reports LIMIT 1",
    )!;
    expect(report).toMatchObject({
      status: "interrupted",
      body: "",
      diagnostic_code: "HUB_INTERRUPTED",
      diagnostic_summary: "Hub lost the active task before a terminal outcome.",
    });
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM threads")?.count,
    ).toBe(1);
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count,
    ).toBe(1);
    expect(
      queryRow<{ state: string }>(dbPath, "SELECT state FROM interval_runs LIMIT 1")?.state,
    ).toBe("interrupted");
    expect(readNdjson<{ request: number; userText: string }>(providerLog)).toHaveLength(1);
    fs.writeFileSync(releaseFile, "release-interrupted", "utf8");
    const dshResult = await dshPromise;
    expect(dshResult.stderr.trim()).toBe("");
    expect(dshResult.code).toBe(0);
    expect(dshResult.stdout).toContain("DSH_INTERRUPTED_REPORT_HANDLED");
    const events = readNdjson<{
      event?: string;
      sessionId?: string;
      messages?: Array<{ id?: string; sourceKind?: string; text?: string }>;
    }>(probeLog).filter((entry) => entry.event === "llm_request");
    expect(events).toHaveLength(4);
    const reportMessages = events
      .flatMap((entry) => entry.messages ?? [])
      .filter((message) => message.sourceKind === "dsh-pi-report");
    const uniqueEvents = [
      ...new Map(reportMessages.map((message) => [String(message.id), message])).values(),
    ];
    expect(uniqueEvents).toHaveLength(1);
    const text = String(uniqueEvents[0]?.text);
    expect(uniqueEvents[0]?.id).toBe(report.delivery_message_id);
    expect(text).toContain("DSH PI report");
    expect(text).toContain("status: interrupted");
    expect(text).toContain("diagnostic_code: HUB_INTERRUPTED");
    expect(text).toContain(
      "diagnostic_summary: Hub lost the active task before a terminal outcome.",
    );
    expect(text).toContain(`thread_id: ${report.thread_id}`);
    expect(readNdjson<{ request: number; userText: string }>(providerLog)).toHaveLength(1);
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count,
    ).toBe(1);
    await killChildTree(secondHub.child);
    expect(secondHub.child.exitCode !== null || secondHub.child.signalCode !== null).toBe(true);
  }, 150000);

  it("[delegated-loop] recovery: an already delivered report left pending by an abruptly killed real DSH is woken once on reopen without hub resend", async () => {
    requireRealHosts();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-accept-wake-"));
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
    const overlayPath = path.join(root, "overlay.yml");
    const releaseFile = path.join(root, "release-never-during-first-process");
    for (const dir of [workspace, dshHome, agentDir]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
    const taskMarker = `WAKE_TASK_${randomUUID()}`;
    const piReply = `WAKE_REPLY_${randomUUID()}`;
    const createWorkerPty: WorkerPtyFactory = (options: HubPtyHostOptions): WorkerPtyHost =>
      new HubPtyHost(options);
    const resolver: WorkerCommandResolver = (request) => ({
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
      env: {
        ...cleanEnv(),
        PI_OFFLINE: "1",
        PI_CODING_AGENT_DIR: agentDir,
        DSH_PI_TEST_PI_AI_PATH: piAi,
        DSH_PI_TEST_PROVIDER_LOG: providerLog,
        DSH_PI_TEST_REPLY: piReply,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      },
    });
    const pipeName = ["", "", ".", "pipe", `dsh-pi-accept-wake-${randomUUID()}`].join(
      String.fromCharCode(92),
    );
    const service = await startHubService({
      home: hubHome,
      config: DEFAULT_HUB_CONFIG,
      pipeName,
      workerBridgeEntry: bridgeEntry,
      workerCommandResolver: resolver,
      createWorkerPty,
      piAgentDir: agentDir,
    });
    cleanups.push(async () => {
      await service.close();
    });
    const scriptFirst = {
      "proto-fake-headless": [
        {
          label: "wake:delegate",
          toolCalls: [
            {
              id: "wake-delegate",
              name: "run_code",
              args: {
                description:
                  "Delegate and keep DSH busy so the report is durably queued but not consumed",
                code: `const receipt = await tools.pi_delegate(${JSON.stringify({ content: taskMarker, workdir: workspace, description: "delivered pending wake recovery" })}); inspect(receipt);`,
              },
            },
          ],
        },
        {
          label: "wake:hold",
          toolCalls: [
            {
              id: "wake-hold",
              name: "run_code",
              args: {
                description: "Hold until the test kills this DSH process",
                code: `const signaled = await tools.probe_wait(${JSON.stringify({ ms: 60000, signalFile: releaseFile })}); inspect({ signaled });`,
              },
            },
          ],
        },
        { label: "wake:must-not-run-before-kill", text: "SHOULD_NOT_FINISH_FIRST_PROCESS" },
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
        "    - id: dsh-pi-test-script-adapter",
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
      DSH_PI_SCRIPT: JSON.stringify(scriptFirst),
      DSH_PERMISSION_MODE: "danger-full-access",
    };
    const baseArgs = [
      "--profile",
      "pi-accept-wake",
      "--from-default-profile",
      "headless",
      "--patch",
      overlayPath,
      "--json",
    ];
    const firstRun = spawnDsh([...baseArgs, `WAKE_MAIN_${randomUUID()}`], env, root, 90000);
    const dbPath = service.paths.databasePath;
    await waitFor(
      () => {
        const row = queryRow<{ delivered_at: number | null; status: string }>(
          dbPath,
          "SELECT delivered_at, status FROM reports LIMIT 1",
        );
        return row?.status === "completed" && row.delivered_at !== null;
      },
      60000,
      "report acked delivered while real DSH is busy and has not consumed it",
    );
    const delivered = queryRow<{
      report_id: string;
      delivery_message_id: string;
      delivered_at: number;
      body: string;
    }>(dbPath, "SELECT report_id, delivery_message_id, delivered_at, body FROM reports LIMIT 1")!;
    expect(delivered.body).toBe(piReply);
    const held = readNdjson<{ event?: string }>(probeLog).some(
      (entry) => entry.event === "probe_wait_enter",
    );
    expect(held).toBe(true);
    expect(
      readNdjson<{ event?: string }>(probeLog).filter((entry) => entry.event === "llm_request"),
    ).toHaveLength(2);
    await killChildTree(firstRun.child);
    const firstResult = await firstRun.result;
    const sessionEvent = firstResult.stdout
      .split(/\r?\n/)
      .map((line): Record<string, unknown> | undefined => {
        try {
          return line.trim().length > 0 ? (JSON.parse(line) as Record<string, unknown>) : undefined;
        } catch {
          return undefined;
        }
      })
      .find((entry) => entry?.type === "session");
    const sessionId = String(sessionEvent?.sessionId);
    expect(sessionId.length).toBeGreaterThan(0);
    expect(firstResult.stdout).not.toContain("SHOULD_NOT_FINISH_FIRST_PROCESS");
    expect(
      queryRow<{ delivered_at: number; report_id: string }>(
        dbPath,
        "SELECT delivered_at, report_id FROM reports LIMIT 1",
      ),
    ).toEqual({ delivered_at: delivered.delivered_at, report_id: delivered.report_id });
    expect(
      readNdjson<{ event?: string; messages?: Array<{ sourceKind?: string }> }>(probeLog)
        .filter((entry) => entry.event === "llm_request")
        .flatMap((entry) => entry.messages ?? [])
        .some((message) => message.sourceKind === "dsh-pi-report"),
    ).toBe(false);
    const scriptResume = {
      "proto-fake-headless": [
        { label: "wake:after-reopen-one", text: "REOPEN_WAKE_TURN_ONE" },
        { label: "wake:after-reopen-two", text: "REOPEN_WAKE_TURN_TWO" },
        { label: "wake:after-reopen-three", text: "REOPEN_WAKE_TURN_THREE" },
      ],
    };
    const resumed = await runDsh(
      [...baseArgs, "--session-id", sessionId, `WAKE_OPERATOR_${randomUUID()}`],
      { ...env, DSH_PI_SCRIPT: JSON.stringify(scriptResume) },
      root,
      60000,
    );
    expect(resumed.stderr.trim()).toBe("");
    expect(resumed.code).toBe(0);
    expect(
      ["REOPEN_WAKE_TURN_ONE", "REOPEN_WAKE_TURN_TWO", "REOPEN_WAKE_TURN_THREE"].some((text) =>
        resumed.stdout.includes(text),
      ),
    ).toBe(true);
    const requests = readNdjson<{
      event?: string;
      sessionId?: string;
      messages?: Array<{ id?: string; sourceKind?: string; text?: string }>;
    }>(probeLog).filter((entry) => entry.event === "llm_request");
    expect(requests.length).toBeGreaterThanOrEqual(4);
    expect(requests.every((entry) => entry.sessionId === sessionId)).toBe(true);
    const reportMessages = requests
      .flatMap((entry) => entry.messages ?? [])
      .filter((message) => message.sourceKind === "dsh-pi-report");
    const uniqueReports = [
      ...new Map(reportMessages.map((message) => [String(message.id), message])).values(),
    ];
    expect(uniqueReports).toHaveLength(1);
    expect(uniqueReports[0]?.id).toBe(delivered.delivery_message_id);
    expect(String(uniqueReports[0]?.text)).toContain(piReply);
    expect(readNdjson<{ request: number }>(providerLog)).toHaveLength(1);
    expect(
      queryRow<{ delivered_at: number; report_id: string }>(
        dbPath,
        "SELECT delivered_at, report_id FROM reports LIMIT 1",
      ),
    ).toEqual({ delivered_at: delivered.delivered_at, report_id: delivered.report_id });
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count,
    ).toBe(1);
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM interval_runs")?.count,
    ).toBe(1);
  }, 150000);
});
