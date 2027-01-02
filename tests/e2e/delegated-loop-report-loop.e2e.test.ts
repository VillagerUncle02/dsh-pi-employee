import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_HUB_CONFIG,
  HubPtyHost,
  resolveHubPaths,
  startHubService,
  Win32PipeServer,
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
const hubDistIndex = path.join(projectRoot, "packages", "hub", "dist", "index.js");
const diagnosticsDistIndex = path.join(
  projectRoot,
  "packages",
  "diagnostics",
  "dist",
  "index.js",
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
  const tokensPerSecond = Number(process.env.DSH_PI_TEST_TOKENS_PER_SECOND || "0");
  const ai = await import(pathToFileURL(aiPath).href);
  const faux = ai.fauxProvider({
    provider: "bridge-test-faux", api: "bridge-test-faux",
    models: [{ id: "bridge-test-faux-1", name: "Bridge Report Loop Faux", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 100000 }],
    ...(tokensPerSecond > 0 ? { tokensPerSecond } : {}),
  });
  let requests = 0;
  faux.setResponses(Array.from({ length: 20 }, () => (context) => {
    requests += 1;
    const userText = lastUserText(context);
    if (logPath) {
      const fs = require("node:fs");
      fs.appendFileSync(logPath, JSON.stringify({ request: requests, userText }) + "\n");
    }
    return ai.fauxAssistantMessage(reply);
  }));
  pi.registerProvider(faux.provider);
}
`;

// Child-process hub source: identical shape to the acceptance child hub, except the
// report timing config comes from the child's own environment via parseHubConfig so the
// three short DSH_PI_REPORT_* env values are proven to take effect in a real hub process.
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
    home, config: hub.parseHubConfig(env), pipeName: env.ACCEPT_HUB_PIPE,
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
    scriptAdapterEntry,
    hubDistIndex,
    diagnosticsDistIndex,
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

function queryRow<T>(dbPath: string, sql: string): T | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).get() as T | undefined;
  } finally {
    db.close();
  }
}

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

interface WrapperFrame {
  readonly t: number;
  readonly conn: number;
  readonly dir: "plugin→hub" | "hub→plugin";
  readonly type: string;
  readonly dropped: boolean;
  readonly reportId?: string;
  readonly attemptId?: string;
  readonly deliveryMessageId?: string;
  readonly dshSessionIds?: string[];
}

interface AckDroppingWrapper {
  readonly logPath: string;
  frames(): WrapperFrame[];
  /** Destroy every live proxied connection pair; the plugin side then observes a transport
   *  close and (per hub-link) reconnects with backoff, re-announcing session.available. */
  dropConnections(): void;
  close(): Promise<void>;
}

// A transport-boundary fixture: a named-pipe proxy between the DSH plugin and the real
// hub. It forwards every NDJSON frame verbatim but drops the FIRST plugin→hub
// report.ack it observes, simulating an ack lost after the hub accepted delivery.
// The production binaries are untouched; only the test transport boundary intercepts.
// The proxy side must be a real Win32 pipe server: node's net.createServer({path}) does
// not produce a connectable named pipe on Windows, so the hub's own exported
// Win32PipeServer (same CreateNamedPipeW transport the hub uses) serves the proxy pipe.
// dropFirstAck=true drops the FIRST plugin→hub report.ack (W1 ack-loss fixture);
// dropFirstAck=false forwards everything (W7 reconnect fixture).
function startAckDroppingWrapper(
  realPipe: string,
  proxyPipe: string,
  logPath: string,
  options: { dropFirstAck: boolean },
): Promise<AckDroppingWrapper> {
  const log: WrapperFrame[] = [];
  let ackDropped = false;
  const upstreams: net.Socket[] = [];
  const server = new Win32PipeServer({ pipeName: proxyPipe });
  let connectionCount = 0;
  const server_ready = server.start((conn) => {
    connectionCount += 1;
    const connIndex = connectionCount;
    const upstream = net.createConnection({ path: realPipe });
    upstreams.push(upstream);
    let pluginToHub = Buffer.alloc(0);
    let hubToPlugin = Buffer.alloc(0);
    const handleLine = (
      dir: WrapperFrame["dir"],
      lineBuffer: Buffer,
      forward: () => void,
    ): void => {
      const line = lineBuffer.toString("utf8");
      let parsed: Record<string, unknown> | undefined;
      try {
        const candidate: unknown = JSON.parse(line);
        if (candidate !== null && typeof candidate === "object")
          parsed = candidate as Record<string, unknown>;
      } catch {
        parsed = undefined;
      }
      const rawType = parsed?.type;
      const type = typeof rawType === "string" ? rawType : "unparsed";
      let dropped = false;
      if (dir === "plugin→hub" && type === "report.ack" && options.dropFirstAck && !ackDropped) {
        ackDropped = true;
        dropped = true;
      }
      log.push({
        t: Date.now(),
        conn: connIndex,
        dir,
        type,
        dropped,
        ...(typeof parsed?.reportId === "string" ? { reportId: parsed.reportId } : {}),
        ...(typeof parsed?.attemptId === "string" ? { attemptId: parsed.attemptId } : {}),
        ...(typeof parsed?.deliveryMessageId === "string"
          ? { deliveryMessageId: parsed.deliveryMessageId }
          : {}),
        ...(Array.isArray(parsed?.dshSessionIds)
          ? { dshSessionIds: parsed.dshSessionIds.map((item) => String(item)) }
          : {}),
      });
      if (dropped) return;
      forward();
    };
    conn.onData((chunk) => {
      pluginToHub = Buffer.concat([pluginToHub, Buffer.from(chunk)]);
      let boundary = pluginToHub.indexOf(0x0a);
      while (boundary >= 0) {
        const lineBuffer = pluginToHub.subarray(0, boundary);
        pluginToHub = pluginToHub.subarray(boundary + 1);
        handleLine("plugin→hub", lineBuffer, () => {
          upstream.write(`${lineBuffer.toString("utf8")}\n`);
        });
        boundary = pluginToHub.indexOf(0x0a);
      }
    });
    conn.onClose(() => upstream.destroy());
    upstream.on("data", (chunk) => {
      hubToPlugin = Buffer.concat([hubToPlugin, chunk]);
      let boundary = hubToPlugin.indexOf(0x0a);
      while (boundary >= 0) {
        const lineBuffer = hubToPlugin.subarray(0, boundary);
        hubToPlugin = hubToPlugin.subarray(boundary + 1);
        handleLine("hub→plugin", lineBuffer, () => {
          conn.write(Buffer.from(`${lineBuffer.toString("utf8")}\n`));
        });
        boundary = hubToPlugin.indexOf(0x0a);
      }
    });
    upstream.on("close", () => conn.close());
    upstream.on("error", () => conn.close());
  });
  return server_ready.then(() => ({
    logPath,
    frames: () => [...log],
    dropConnections: () => {
      for (const socket of upstreams.splice(0)) socket.destroy();
    },
    close: async () => {
      for (const socket of upstreams.splice(0)) socket.destroy();
      await server.close();
    },
  }));
}

interface ProbeRequest {
  event?: string;
  sessionId?: string;
  messages?: Array<{ id?: string; role?: string; sourceKind?: string; text?: string }>;
}

function parseEvents(stdout: string): Array<Record<string, unknown>> {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function writeOverlay(overlayPath: string, extraEntry: string[] = []): void {
  fs.writeFileSync(
    overlayPath,
    [
      "- id: agent-default-model",
      "  config:",
      "    provider: proto-fake",
      "    model: proto-fake-headless",
      ...extraEntry,
      "- insert:",
      "    - id: pi-employee-test",
      `      name: ${JSON.stringify(pluginEntry)}`,
      "    - id: dsh-pi-test-script-adapter",
      `      name: ${JSON.stringify(scriptAdapterEntry)}`,
      "",
    ].join("\n"),
    "utf8",
  );
}

describe("[delegated-loop] report delivery loop: lost acks redelivered, sessions stay isolated", () => {
  it("[delegated-loop] report-loop W1: a lost report.ack is redelivered on schedule by short-env hub timings and the report is consumed exactly once", async () => {
    requireRealHosts();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-report-loop-w1-"));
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
    const releaseFile = path.join(root, "release-w1");
    const wrapperLog = path.join(root, "wrapper.ndjson");
    const childHubScript = path.join(root, "child-hub.mjs");
    for (const dir of [workspace, dshHome, agentDir]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
    fs.writeFileSync(childHubScript, CHILD_HUB_SOURCE, "utf8");
    writeOverlay(overlayPath);

    const taskMarker = `W1_TASK_${randomUUID()}`;
    const initialPiReply = `W1_PI_REPLY_${randomUUID()}`;
    const realPipe = ["", "", ".", "pipe", `dsh-pi-report-loop-real-${randomUUID()}`].join(
      String.fromCharCode(92),
    );
    const proxyPipe = ["", "", ".", "pipe", `dsh-pi-report-loop-proxy-${randomUUID()}`].join(
      String.fromCharCode(92),
    );

    // Real hub in a child process; its report timing config is parsed from its own
    // environment so the three short values below are the ones actually in force.
    const hubChildEnv: Record<string, string> = {
      ...cleanEnv(),
      ACCEPT_HUB_IMPORT_URL: pathToFileURL(hubDistIndex).href,
      ACCEPT_DIAG_IMPORT_URL: pathToFileURL(diagnosticsDistIndex).href,
      DSH_PI_EMPLOYEE_HOME: hubHome,
      ACCEPT_PI_AGENT_DIR: agentDir,
      ACCEPT_PI_CLI: piCli,
      ACCEPT_PROVIDER_EXT: providerExtension,
      ACCEPT_BRIDGE_ENTRY: bridgeEntry,
      ACCEPT_HUB_PIPE: realPipe,
      DSH_PI_REPORT_ACK_TIMEOUT_MS: "1500",
      DSH_PI_REPORT_RETRY_BASE_MS: "200",
      DSH_PI_REPORT_RETRY_MAX_MS: "2000",
      DSH_PI_TEST_PI_AI_PATH: piAi,
      DSH_PI_TEST_PROVIDER_LOG: providerLog,
      DSH_PI_TEST_REPLY: initialPiReply,
    };
    const hubChild = spawn(process.execPath, [childHubScript], {
      cwd: root,
      env: hubChildEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let hubStdout = "";
    let hubStderr = "";
    hubChild.stdout?.on("data", (chunk: Buffer) => {
      hubStdout += chunk.toString("utf8");
    });
    hubChild.stderr?.on("data", (chunk: Buffer) => {
      hubStderr += chunk.toString("utf8");
    });
    cleanups.push(() => killChildTree(hubChild));
    await waitFor(() => hubStdout.includes("ACCEPT_HUB_READY"), 30000, "child hub ready");
    const hubPaths = resolveHubPaths({ DSH_PI_EMPLOYEE_HOME: hubHome });
    expect(fs.existsSync(hubPaths.runtimeFile)).toBe(true);

    // Point the plugin at the proxy pipe before DSH starts; the hub only writes the
    // runtime file once at startup, so this rewrite sticks for the whole run.
    const wrapper = await startAckDroppingWrapper(realPipe, proxyPipe, wrapperLog, {
      dropFirstAck: true,
    });
    cleanups.push(() => wrapper.close());
    const runtime = JSON.parse(fs.readFileSync(hubPaths.runtimeFile, "utf8")) as {
      pipeName: string;
    };
    expect(runtime.pipeName).toBe(realPipe);
    fs.writeFileSync(
      hubPaths.runtimeFile,
      JSON.stringify({ ...runtime, pipeName: proxyPipe }),
      "utf8",
    );

    const scriptA = {
      "proto-fake-headless": [
        {
          label: "w1:delegate",
          toolCalls: [
            {
              id: "w1-delegate",
              name: "run_code",
              args: {
                description: "Delegate the task to PI",
                code: `const receipt = await tools.pi_delegate(${JSON.stringify({ content: taskMarker, workdir: workspace, description: "report-loop W1" })}); inspect(receipt);`,
              },
            },
          ],
        },
        {
          label: "w1:hold",
          toolCalls: [
            {
              id: "w1-hold",
              name: "run_code",
              args: {
                description: "Hold the turn until the test releases it",
                code: `const signaled = await tools.probe_wait(${JSON.stringify({ ms: 60000, signalFile: releaseFile })}); inspect({ signaled });`,
              },
            },
          ],
        },
        { label: "w1:exit", text: "W1_EXIT_MARKER" },
        // The report is spliced as a next-turn message and claimed at the turn boundary,
        // which starts one more turn; this step absorbs that report turn so the scripted
        // queue is not exhausted.
        { label: "w1:report-absorb", text: "W1_REPORT_ABSORBED" },
      ],
    };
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
    const running = spawnDsh(
      [
        "--profile",
        "pi-report-loop-w1",
        "--from-default-profile",
        "headless",
        "--patch",
        overlayPath,
        "--json",
        `W1_OPERATOR_${randomUUID()}`,
      ],
      env,
      root,
      110000,
    );
    const aStdoutParts: string[] = [];
    const aStderrParts: string[] = [];
    running.child.stdout?.on("data", (chunk: Buffer) => aStdoutParts.push(chunk.toString("utf8")));
    running.child.stderr?.on("data", (chunk: Buffer) => aStderrParts.push(chunk.toString("utf8")));

    const dbPath = hubPaths.databasePath;
    try {
      await waitFor(
        () =>
          queryRow<{ report_id: string }>(dbPath, "SELECT report_id FROM reports LIMIT 1") !==
          undefined,
        60000,
        "W1 report committed",
      );
    } catch (error) {
      throw new Error(
        `W1 report never committed; hubStderr=${hubStderr.slice(-600)}; wrapper=${JSON.stringify(
          wrapper.frames().map((frame) => ({ dir: frame.dir, type: frame.type, dropped: frame.dropped })),
        )}; dshStderr=${aStderrParts.join("").slice(-600)}; dshStdout=${aStdoutParts.join("").slice(-1000)}`,
        { cause: error },
      );
    }
    // The first deliver gets through and is acked, but the wrapper drops that ack; the
    // hub must redeliver on its own schedule (ack timeout then first backoff step).
    await waitFor(
      () => wrapper.frames().filter((frame) => frame.type === "report.deliver").length >= 2,
      30000,
      "W1 redelivered report.deliver",
    );
    await waitFor(
      () =>
        queryRow<{ delivered_at: number | null }>(
          dbPath,
          "SELECT delivered_at FROM reports LIMIT 1",
        )?.delivered_at !== null,
      15000,
      "W1 report acknowledged after redelivery",
    );
    // Delivered idempotency: no further deliveries once the ack landed.
    await new Promise((resolve) => setTimeout(resolve, 4000));
    fs.writeFileSync(releaseFile, "release", "utf8");
    const result = await running.result;
    expect(result.stderr.trim()).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("W1_EXIT_MARKER");

    const frames = wrapper.frames();
    const delivers = frames.filter((frame) => frame.type === "report.deliver");
    expect(delivers).toHaveLength(2);
    const first = delivers[0]!;
    const second = delivers[1]!;
    expect(first.reportId).toBeTruthy();
    expect(second.reportId).toBe(first.reportId);
    expect(second.deliveryMessageId).toBe(first.deliveryMessageId);
    expect(second.attemptId).toBeTruthy();
    expect(second.attemptId).not.toBe(first.attemptId);
    // Short-env timing: first retry lands at ackTimeout(1500) + retryBase(200) ≈ 1700ms
    // after the first deliver, not immediately and not at the 10s default.
    const gap = second.t - first.t;
    expect(gap).toBeGreaterThanOrEqual(1200);
    expect(gap).toBeLessThanOrEqual(6000);
    const acks = frames.filter((frame) => frame.type === "report.ack");
    expect(acks).toHaveLength(2);
    expect(acks[0]?.dropped).toBe(true);
    expect(acks[1]?.dropped).toBe(false);
    expect(acks[1]?.attemptId).toBe(second.attemptId);
    expect(frames.filter((frame) => frame.type === "report.notDelivered")).toHaveLength(0);

    const events = parseEvents(result.stdout);
    const sessionId = String(events.find((entry) => entry.type === "session")?.sessionId);
    expect(sessionId.length).toBeGreaterThan(0);
    const requests = readNdjson<ProbeRequest>(probeLog).filter(
      (entry) => entry.event === "llm_request",
    );
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(requests.every((entry) => entry.sessionId === sessionId)).toBe(true);
    const reportMessages = requests
      .flatMap((entry) => entry.messages ?? [])
      .filter((message) => message.sourceKind === "dsh-pi-report");
    const uniqueReports = [
      ...new Map(reportMessages.map((message) => [String(message.id), message])).values(),
    ];
    expect(uniqueReports).toHaveLength(1);
    expect(uniqueReports[0]?.id).toBe(first.deliveryMessageId);
    expect(String(uniqueReports[0]?.text)).toContain("DSH PI report");
    expect(String(uniqueReports[0]?.text)).toContain("status: completed");
    expect(String(uniqueReports[0]?.text)).toContain(initialPiReply);
    expect(readNdjson<{ request: number }>(providerLog)).toHaveLength(1);

    const report = queryRow<{
      status: string;
      delivered_at: number | null;
      delivery_message_id: string;
    }>(dbPath, "SELECT status, delivered_at, delivery_message_id FROM reports LIMIT 1");
    expect(report).toMatchObject({ status: "completed" });
    expect(report?.delivered_at).not.toBeNull();
    expect(report?.delivery_message_id).toBe(first.deliveryMessageId);
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count,
    ).toBe(1);
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM threads")?.count,
    ).toBe(1);
    expect(
      queryRow<{ state: string }>(dbPath, "SELECT state FROM interval_runs LIMIT 1")?.state,
    ).toBe("completed");
  }, 180000);

  it("[delegated-loop] report-loop W3: a second concurrent DSH session on the same hub receives neither the report nor any wake, and keeps its own snapshot", async () => {
    requireRealHosts();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-report-loop-w3-"));
    cleanups.push(() => {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    const workspaceA = path.join(root, "workspace-a");
    const workspaceB = path.join(root, "workspace-b");
    const dshHomeA = path.join(root, "dsh-home-a");
    const dshHomeB = path.join(root, "dsh-home-b");
    const hubHome = path.join(root, "hub-home");
    const agentDirA = path.join(root, "pi-agent-a");
    const agentDirB = path.join(root, "pi-agent-b");
    const providerExtension = path.join(root, "provider-extension.js");
    const providerLogA = path.join(root, "provider-a.ndjson");
    const providerLogB = path.join(root, "provider-b.ndjson");
    const probeLogA = path.join(root, "dsh-probe-a.ndjson");
    const probeLogB = path.join(root, "dsh-probe-b.ndjson");
    const overlayPath = path.join(root, "overlay.yml");
    const releaseFile = path.join(root, "release-w3");
    for (const dir of [workspaceA, workspaceB, dshHomeA, dshHomeB, agentDirA, agentDirB])
      fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
    writeOverlay(overlayPath);

    const taskMarker = `W3_TASK_${randomUUID()}`;
    const initialPiReply = `W3_PI_REPLY_${randomUUID()}`;
    const bTaskMarker = `W3_B_TASK_${randomUUID()}`;
    const createWorkerPty: WorkerPtyFactory = (options: HubPtyHostOptions): WorkerPtyHost =>
      new HubPtyHost(options);
    const resolver: WorkerCommandResolver = (request) => {
      const isA = request.cwd === workspaceA;
      return {
        file: process.execPath,
        args: [
          piCli,
          "--offline",
          "--no-session",
          "--agent-dir",
          isA ? agentDirA : agentDirB,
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
          PI_CODING_AGENT_DIR: isA ? agentDirA : agentDirB,
          DSH_PI_TEST_PI_AI_PATH: piAi,
          DSH_PI_TEST_PROVIDER_LOG: isA ? providerLogA : providerLogB,
          DSH_PI_TEST_REPLY: isA ? initialPiReply : "W3_B_PI_REPLY",
          TERM: "xterm-256color",
          COLORTERM: "truecolor",
        },
      };
    };
    const pipeName = ["", "", ".", "pipe", `dsh-pi-report-loop-w3-${randomUUID()}`].join(
      String.fromCharCode(92),
    );
    const service = await startHubService({
      home: hubHome,
      config: DEFAULT_HUB_CONFIG,
      pipeName,
      workerBridgeEntry: bridgeEntry,
      workerCommandResolver: resolver,
      createWorkerPty,
      piAgentDir: agentDirA,
    });
    cleanups.push(async () => {
      await service.close();
    });
    const dbPath = service.paths.databasePath;

    const scriptA = {
      "proto-fake-headless": [
        {
          label: "w3a:delegate",
          toolCalls: [
            {
              id: "w3a-delegate",
              name: "run_code",
              args: {
                description: "Delegate the task to PI",
                code: `const receipt = await tools.pi_delegate(${JSON.stringify({ content: taskMarker, workdir: workspaceA, description: "report-loop W3" })}); inspect(receipt);`,
              },
            },
          ],
        },
        {
          label: "w3a:hold",
          toolCalls: [
            {
              id: "w3a-hold",
              name: "run_code",
              args: {
                description: "Hold the turn until the test releases it",
                code: `const signaled = await tools.probe_wait(${JSON.stringify({ ms: 90000, signalFile: releaseFile })}); inspect({ signaled });`,
              },
            },
          ],
        },
        { label: "w3a:exit", text: "W3_A_EXIT_MARKER" },
        // Absorbs the extra turn started when the spliced next-turn report is claimed
        // at the turn boundary (see W1 for the same pattern).
        { label: "w3a:report-absorb", text: "W3_A_REPORT_ABSORBED" },
      ],
    };
    const baseEnvA: Record<string, string> = {
      ...cleanEnv(),
      ELECTRON_RUN_AS_NODE: "1",
      DSH_DESKTOP_NODE_EXECUTABLE: dshElectron,
      DSH_HOME: dshHomeA,
      DSH_PI_EMPLOYEE_HOME: hubHome,
      DSH_PACKAGE_ROOT: dshPackageRoot,
      DSH_PI_PROBE_LOG: probeLogA,
      DSH_PERMISSION_MODE: "danger-full-access",
    };
    const runningA = spawnDsh(
      [
        "--profile",
        "pi-report-loop-w3a",
        "--from-default-profile",
        "headless",
        "--patch",
        overlayPath,
        "--json",
        `W3_A_OPERATOR_${randomUUID()}`,
      ],
      { ...baseEnvA, DSH_PI_SCRIPT: JSON.stringify(scriptA) },
      root,
      140000,
    );

    // Wait until A's delegation is accepted (thread row exists), then run B concurrently
    // while A is still holding its turn.
    await waitFor(
      () =>
        (queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM threads")?.count ??
          0) >= 1,
      60000,
      "W3 A delegation accepted",
    );
    const scriptB = {
      "proto-fake-headless": [{ label: "w3b:text", text: "W3_B_DONE" }],
    };
    const resultB = await spawnDsh(
        [
          "--profile",
          "pi-report-loop-w3b",
          "--from-default-profile",
          "headless",
          "--patch",
          overlayPath,
          "--json",
          bTaskMarker,
        ],
        {
          ...baseEnvA,
          DSH_HOME: dshHomeB,
          DSH_PI_PROBE_LOG: probeLogB,
          DSH_PI_SCRIPT: JSON.stringify(scriptB),
        },
        root,
        90000,
      ).result;
    expect(resultB.stderr.trim()).toBe("");
    expect(resultB.code).toBe(0);
    expect(resultB.stdout).toContain("W3_B_DONE");
    // B's own session never saw the report: no dsh-pi-report message ever entered its
    // context, and its single LLM request completed without any wake or report frame.
    const requestsB = readNdjson<ProbeRequest>(probeLogB).filter(
      (entry) => entry.event === "llm_request",
    );
    expect(requestsB).toHaveLength(1);
    expect(
      requestsB.flatMap((entry) => entry.messages ?? []).filter(
        (message) => message.sourceKind === "dsh-pi-report",
      ),
    ).toHaveLength(0);
    expect(readNdjson<{ event?: string }>(probeLogB).filter((entry) => entry.event === "probe_wait_enter")).toHaveLength(0);

    // Release A; its report was acked while B ran concurrently and must be consumed once.
    fs.writeFileSync(releaseFile, "release", "utf8");
    const resultA = await runningA.result;
    expect(resultA.stderr.trim()).toBe("");
    expect(resultA.code).toBe(0);
    expect(resultA.stdout).toContain("W3_A_EXIT_MARKER");
    await waitFor(
      () =>
        queryRow<{ delivered_at: number | null }>(
          dbPath,
          "SELECT delivered_at FROM reports LIMIT 1",
        )?.delivered_at !== null,
      15000,
      "W3 report acknowledged",
    );

    const eventsA = parseEvents(resultA.stdout);
    const sessionIdA = String(eventsA.find((entry) => entry.type === "session")?.sessionId);
    expect(sessionIdA.length).toBeGreaterThan(0);
    const requestsA = readNdjson<ProbeRequest>(probeLogA).filter(
      (entry) => entry.event === "llm_request",
    );
    expect(requestsA.every((entry) => entry.sessionId === sessionIdA)).toBe(true);
    const reportMessages = requestsA
      .flatMap((entry) => entry.messages ?? [])
      .filter((message) => message.sourceKind === "dsh-pi-report");
    const uniqueReports = [
      ...new Map(reportMessages.map((message) => [String(message.id), message])).values(),
    ];
    expect(uniqueReports).toHaveLength(1);
    expect(String(uniqueReports[0]?.text)).toContain("DSH PI report");
    expect(String(uniqueReports[0]?.text)).toContain("status: completed");
    expect(String(uniqueReports[0]?.text)).toContain(initialPiReply);
    expect(readNdjson<{ request: number }>(providerLogA).length).toBeGreaterThanOrEqual(1);

    // B stayed untouched by A's report even after A finished.
    const requestsBFinal = readNdjson<ProbeRequest>(probeLogB).filter(
      (entry) => entry.event === "llm_request",
    );
    expect(requestsBFinal).toHaveLength(1);
    expect(
      requestsBFinal
        .flatMap((entry) => entry.messages ?? [])
        .filter((message) => message.sourceKind === "dsh-pi-report"),
    ).toHaveLength(0);

    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count,
    ).toBe(1);
    expect(
      queryRow<{ state: string }>(dbPath, "SELECT state FROM interval_runs LIMIT 1")?.state,
    ).toBe("completed");
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM threads")?.count,
    ).toBe(1);
  }, 240000);

  it("[delegated-loop] report-loop W7: after a normal ack, a transport-level reconnect re-announces the full snapshot and the next report still reaches that session exactly once", async () => {
    requireRealHosts();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-report-loop-w7-"));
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
    const release1 = path.join(root, "release-w7-1");
    const release2 = path.join(root, "release-w7-2");
    const wrapperLog = path.join(root, "wrapper.ndjson");
    for (const dir of [workspace, dshHome, agentDir]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
    writeOverlay(overlayPath);

    const task1 = `W7_TASK1_${randomUUID()}`;
    const task2 = `W7_TASK2_${randomUUID()}`;
    const piReply = `W7_PI_REPLY_${randomUUID()}`;
    const realPipe = ["", "", ".", "pipe", `dsh-pi-report-loop-w7-real-${randomUUID()}`].join(
      String.fromCharCode(92),
    );
    const proxyPipe = ["", "", ".", "pipe", `dsh-pi-report-loop-w7-proxy-${randomUUID()}`].join(
      String.fromCharCode(92),
    );

    // In-process real hub (W3 shape) behind a pass-through proxy wrapper: no ack is
    // dropped here; the fixture only observes and can sever the transport.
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
    const service = await startHubService({
      home: hubHome,
      config: DEFAULT_HUB_CONFIG,
      pipeName: realPipe,
      workerBridgeEntry: bridgeEntry,
      workerCommandResolver: resolver,
      createWorkerPty,
      piAgentDir: agentDir,
    });
    cleanups.push(async () => {
      await service.close();
    });
    const dbPath = service.paths.databasePath;

    const wrapper = await startAckDroppingWrapper(realPipe, proxyPipe, wrapperLog, {
      dropFirstAck: false,
    });
    cleanups.push(() => wrapper.close());
    const runtimeFile = path.join(hubHome, "run", "hub.json");
    const runtime = JSON.parse(fs.readFileSync(runtimeFile, "utf8")) as { pipeName: string };
    expect(runtime.pipeName).toBe(realPipe);
    fs.writeFileSync(runtimeFile, JSON.stringify({ ...runtime, pipeName: proxyPipe }), "utf8");

    // Seven scripted steps: two delegate turns, each held until the test releases it so
    // both deliveries land while the agent is busy; the two absorb steps consume the
    // spliced report messages at turn boundaries; the last text is the exit marker.
    const scriptA = {
      "proto-fake-headless": [
        {
          label: "w7:delegate1",
          toolCalls: [
            {
              id: "w7-delegate1",
              name: "run_code",
              args: {
                description: "Delegate the first task to PI",
                code: `const receipt = await tools.pi_delegate(${JSON.stringify({ content: task1, workdir: workspace, description: "report-loop W7 t1" })}); inspect(receipt);`,
              },
            },
          ],
        },
        {
          label: "w7:hold1",
          toolCalls: [
            {
              id: "w7-hold1",
              name: "run_code",
              args: {
                description: "Hold until released",
                code: `const signaled = await tools.probe_wait(${JSON.stringify({ ms: 90000, signalFile: release1 })}); inspect({ signaled });`,
              },
            },
          ],
        },
        {
          label: "w7:delegate2",
          toolCalls: [
            {
              id: "w7-delegate2",
              name: "run_code",
              args: {
                description: "Delegate the second task to PI",
                code: `const receipt = await tools.pi_delegate(${JSON.stringify({ content: task2, workdir: workspace, description: "report-loop W7 t2" })}); inspect(receipt);`,
              },
            },
          ],
        },
        {
          label: "w7:hold2",
          toolCalls: [
            {
              id: "w7-hold2",
              name: "run_code",
              args: {
                description: "Hold until released",
                code: `const signaled = await tools.probe_wait(${JSON.stringify({ ms: 90000, signalFile: release2 })}); inspect({ signaled });`,
              },
            },
          ],
        },
        { label: "w7:turn1-done", text: "W7_TURN1_DONE" },
        { label: "w7:absorb1", text: "W7_REPORT1_ABSORBED" },
        { label: "w7:absorb2", text: "W7_FINAL_MARKER" },
      ],
    };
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
    const running = spawnDsh(
      [
        "--profile",
        "pi-report-loop-w7",
        "--from-default-profile",
        "headless",
        "--patch",
        overlayPath,
        "--json",
        `W7_OPERATOR_${randomUUID()}`,
      ],
      env,
      root,
      140000,
    );

    // Report 1 commits and is acked while hold1 keeps the agent busy.
    await waitFor(
      () => wrapper.frames().filter((frame) => frame.type === "report.ack").length >= 1,
      60000,
      "W7 first report acked",
    );
    // Sever the transport: the plugin observes a close, reconnects with backoff, and
    // re-announces the full session.available snapshot (duplicate available after a
    // normal ack, driven by the real hub-link reconnect path).
    wrapper.dropConnections();
    await waitFor(
      () => {
        const frames = wrapper.frames();
        return (
          frames.filter((frame) => frame.type === "hello").length >= 2 &&
          frames.filter((frame) => frame.type === "session.available").length >= 2
        );
      },
      30000,
      "W7 reconnect and duplicate available",
    );
    fs.writeFileSync(release1, "release", "utf8");
    // Report 2 commits after the second delegate and is acked over the reconnected
    // transport while hold2 keeps the agent busy.
    await waitFor(
      () => wrapper.frames().filter((frame) => frame.type === "report.ack").length >= 2,
      60000,
      "W7 second report acked",
    );
    fs.writeFileSync(release2, "release", "utf8");

    const result = await running.result;
    expect(result.stderr.trim()).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("W7_FINAL_MARKER");

    const frames = wrapper.frames();
    expect(frames.filter((frame) => frame.type === "hello").length).toBeGreaterThanOrEqual(2);
    expect(
      frames.filter((frame) => frame.type === "hello.result" && !frame.dropped).length,
    ).toBeGreaterThanOrEqual(2);
    const availables = frames.filter((frame) => frame.type === "session.available");
    expect(availables.length).toBeGreaterThanOrEqual(2);
    const reconnectAvailable = availables.find((frame) => frame.conn === 2);
    expect(reconnectAvailable).toBeDefined();

    const events = parseEvents(result.stdout);
    const sessionId = String(events.find((entry) => entry.type === "session")?.sessionId);
    expect(sessionId.length).toBeGreaterThan(0);
    // The reconnect re-announced the FULL snapshot: exactly the one live session.
    expect(reconnectAvailable?.dshSessionIds).toEqual([sessionId]);

    const delivers = frames.filter((frame) => frame.type === "report.deliver");
    expect(delivers).toHaveLength(2);
    expect(delivers[0]?.conn).toBe(1);
    expect(delivers[1]?.conn).toBe(2);
    expect(delivers[0]?.reportId).toBeTruthy();
    expect(delivers[1]?.reportId).not.toBe(delivers[0]?.reportId);
    const acks = frames.filter((frame) => frame.type === "report.ack");
    expect(acks).toHaveLength(2);
    expect(acks.every((frame) => !frame.dropped)).toBe(true);
    expect(acks.map((frame) => frame.reportId).sort()).toEqual(
      delivers.map((frame) => frame.reportId).sort(),
    );
    expect(frames.filter((frame) => frame.type === "report.notDelivered")).toHaveLength(0);

    const requests = readNdjson<ProbeRequest>(probeLog).filter(
      (entry) => entry.event === "llm_request",
    );
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(requests.every((entry) => entry.sessionId === sessionId)).toBe(true);
    const reportMessages = requests
      .flatMap((entry) => entry.messages ?? [])
      .filter((message) => message.sourceKind === "dsh-pi-report");
    const uniqueReports = [
      ...new Map(reportMessages.map((message) => [String(message.id), message])).values(),
    ];
    // Both reports consumed exactly once, each with its own delivery message id.
    expect(uniqueReports).toHaveLength(2);
    expect(uniqueReports.map((message) => message.id).sort()).toEqual(
      delivers.map((frame) => frame.deliveryMessageId).sort(),
    );
    for (const message of uniqueReports) {
      expect(String(message.text)).toContain("DSH PI report");
      expect(String(message.text)).toContain("status: completed");
      expect(String(message.text)).toContain(piReply);
    }
    expect(readNdjson<{ request: number }>(providerLog)).toHaveLength(2);

    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count,
    ).toBe(2);
    expect(
      queryRow<{ count: number }>(
        dbPath,
        "SELECT COUNT(*) AS count FROM reports WHERE status = 'completed' AND delivered_at IS NOT NULL",
      )?.count,
    ).toBe(2);
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM threads")?.count,
    ).toBe(2);
    expect(
      queryRow<{ count: number }>(
        dbPath,
        "SELECT COUNT(*) AS count FROM interval_runs WHERE state = 'completed'",
      )?.count,
    ).toBe(2);
  }, 240000);

  it("[delegated-loop] report-loop W4: real pressure compaction lands after consumption, and a later redelivery dedups against the compacted raw log with an ack-only reply", async () => {
    requireRealHosts();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-report-loop-w4-"));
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
    const release1 = path.join(root, "release-w4-1");
    const releaseFinal = path.join(root, "release-w4-final");
    const wrapperLog = path.join(root, "wrapper.ndjson");
    for (const dir of [workspace, dshHome, agentDir]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
    // thresholdRatio 0.05 × the adapter-declared 200000-token window => a
    // 10000-token pressure threshold. Arithmetic that keeps the pressure
    // compaction transaction clean (see compactPressure + selectCompactableRange):
    // pre-consumption surface ≈ 7k tokens (below threshold: no early compaction),
    // post-consumption ≈ 11.7k (fires), and the committed checkpoint (quote
    // shortened under checkpointLimitTokens) leaves the surface ≈ 9k < threshold
    // (no "compaction still above threshold" failure, no maxPressureFailures
    // stall). The 16KB report body is the in-range pressure source that the
    // post-consumption compaction shadows; the unread aftermath step stays small
    // so out-of-range tokens leave a positive checkpoint limit.
    writeOverlay(overlayPath, [
      "- id: compaction-basic",
      "  config:",
      "    thresholdRatio: 0.05",
    ]);

    const task1 = `W4_TASK1_${randomUUID()}`;
    // 16KB report body ≈ 4k tokens: the consumed report node carries the
    // pressure that pushes the post-consumption surface over the threshold.
    const piReply = `W4_PI_REPLY_${randomUUID()}_${"w".repeat(16000)}`;
    const realPipe = ["", "", ".", "pipe", `dsh-pi-report-loop-w4-real-${randomUUID()}`].join(
      String.fromCharCode(92),
    );
    const proxyPipe = ["", "", ".", "pipe", `dsh-pi-report-loop-w4-proxy-${randomUUID()}`].join(
      String.fromCharCode(92),
    );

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
    const service = await startHubService({
      home: hubHome,
      config: {
        ...DEFAULT_HUB_CONFIG,
        reportAckTimeoutMs: 2000,
        reportRetryBaseMs: 8000,
        reportRetryMaxMs: 20000,
      },
      pipeName: realPipe,
      workerBridgeEntry: bridgeEntry,
      workerCommandResolver: resolver,
      createWorkerPty,
      piAgentDir: agentDir,
    });
    cleanups.push(async () => {
      await service.close();
    });
    const dbPath = service.paths.databasePath;

    const wrapper = await startAckDroppingWrapper(realPipe, proxyPipe, wrapperLog, {
      dropFirstAck: true,
    });
    cleanups.push(() => wrapper.close());
    const runtimeFile = path.join(hubHome, "run", "hub.json");
    const runtime = JSON.parse(fs.readFileSync(runtimeFile, "utf8")) as { pipeName: string };
    expect(runtime.pipeName).toBe(realPipe);
    fs.writeFileSync(runtimeFile, JSON.stringify({ ...runtime, pipeName: proxyPipe }), "utf8");

    // Turn 1 = delegate + hold + exit text. The wake turn then claims and
    // consumes the spliced 16KB report; its aftermath step adds a small tool
    // result so a post-consumption pre-step exists, and the pressure over the
    // 10000-token threshold comes from the report body itself — a real
    // compaction lands AFTER the consumption and shadows the consumed report.
    // The final hold keeps the agent alive for the redelivery.
    const scriptA = {
      "proto-fake-headless": [
        {
          label: "w4:delegate1",
          toolCalls: [
            {
              id: "w4-delegate1",
              name: "run_code",
              args: {
                description: "Delegate the task to PI",
                code: `const receipt = await tools.pi_delegate(${JSON.stringify({ content: task1, workdir: workspace, description: "report-loop W4" })}); inspect(receipt);`,
              },
            },
          ],
        },
        {
          label: "w4:hold1",
          toolCalls: [
            {
              id: "w4-hold1",
              name: "run_code",
              args: {
                description: "Hold until released",
                code: `const signaled = await tools.probe_wait(${JSON.stringify({ ms: 90000, signalFile: release1 })}); inspect({ signaled });`,
              },
            },
          ],
        },
        { label: "w4:turn1-done", text: "W4_TURN1_DONE" },
        {
          label: "w4:aftermath",
          toolCalls: [
            {
              id: "w4-aftermath",
              name: "run_code",
              args: {
                description: "Produce a small unread tool result",
                code: `inspect("W4_BIG_RESULT_MARKER" + "x".repeat(3000));`,
              },
            },
          ],
        },
        {
          label: "w4:hold-final",
          toolCalls: [
            {
              id: "w4-hold-final",
              name: "run_code",
              args: {
                description: "Hold until released",
                code: `const signaled = await tools.probe_wait(${JSON.stringify({ ms: 90000, signalFile: releaseFinal })}); inspect({ signaled });`,
              },
            },
          ],
        },
        { label: "w4:exit-final", text: "W4_FINAL_MARKER" },
      ],
    };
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
    const running = spawnDsh(
      [
        "--profile",
        "pi-report-loop-w4",
        "--from-default-profile",
        "headless",
        "--patch",
        overlayPath,
        "--json",
        `W4_OPERATOR_${randomUUID()}`,
      ],
      env,
      root,
      140000,
    );

    // 1. The report commits and its first ack is dropped at the boundary.
    await waitFor(
      () =>
        queryRow<{ report_id: string }>(dbPath, "SELECT report_id FROM reports LIMIT 1") !==
        undefined,
      60000,
      "W4 report committed",
    );
    await waitFor(
      () => wrapper.frames().some((frame) => frame.type === "report.ack" && frame.dropped),
      60000,
      "W4 first ack dropped",
    );
    // 2. Release the hold: turn 1 finishes and the wake turn claims report 1.
    fs.writeFileSync(release1, "release", "utf8");
    // 3. A real compaction summary call lands (purpose-routed through the
    //    scripted adapter's fixed purpose answer).
    await waitFor(
      () =>
        readNdjson<{ event?: string; purpose?: string }>(probeLog).some(
          (entry) => entry.event === "llm_purpose_request" && entry.purpose === "compaction",
        ),
      60000,
      "W4 compaction summary call",
    );
    // 4. The hub redelivers after the ack timeout; the adapter must dedup
    //    against the compacted raw log and answer with an ack only.
    await waitFor(
      () => wrapper.frames().filter((frame) => frame.type === "report.deliver").length >= 2,
      60000,
      "W4 redelivery after compaction",
    );
    await waitFor(
      () => wrapper.frames().filter((frame) => frame.type === "report.ack").length >= 2,
      60000,
      "W4 redelivery answered",
    );
    const countRequests = (): number =>
      readNdjson(probeLog).filter((entry) => entry.event === "llm_request").length;
    const requestsAtRedelivery = countRequests();
    // 5. The dedup ack-only reply must not wake, splice, or start a new turn.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(countRequests()).toBe(requestsAtRedelivery);
    fs.writeFileSync(releaseFinal, "release", "utf8");

    const result = await running.result;
    expect(result.stderr.trim()).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("W4_FINAL_MARKER");

    const frames = wrapper.frames();
    const delivers = frames.filter((frame) => frame.type === "report.deliver");
    const acks = frames.filter((frame) => frame.type === "report.ack");
    expect(delivers).toHaveLength(2);
    expect(acks).toHaveLength(2);
    expect(acks[0]?.dropped).toBe(true);
    expect(acks[1]?.dropped).toBe(false);
    expect(delivers[0]?.reportId).toBe(delivers[1]?.reportId);
    expect(delivers[0]?.deliveryMessageId).toBe(delivers[1]?.deliveryMessageId);
    expect(delivers[0]?.attemptId).not.toBe(delivers[1]?.attemptId);
    expect(frames.filter((frame) => frame.type === "report.notDelivered")).toHaveLength(0);

    const requests = readNdjson<ProbeRequest>(probeLog).filter(
      (entry) => entry.event === "llm_request",
    );
    const sessionId = String(
      parseEvents(result.stdout).find((entry) => entry.type === "session")?.sessionId,
    );
    expect(requests.every((entry) => entry.sessionId === sessionId)).toBe(true);
    const hasReport = (entry: ProbeRequest): boolean =>
      (entry.messages ?? []).some((message) => message.sourceKind === "dsh-pi-report");
    const reportRequests = requests.filter(hasReport);
    expect(reportRequests.length).toBeGreaterThanOrEqual(1);
    const reportIds = [
      ...new Set(
        reportRequests
          .flatMap((entry) => entry.messages ?? [])
          .filter((message) => message.sourceKind === "dsh-pi-report")
          .map((message) => String(message.id)),
      ),
    ];
    // Consumed exactly once, with the redelivered delivery message id.
    expect(reportIds).toEqual([delivers[0]?.deliveryMessageId]);
    // A compaction checkpoint (the fixed "Title" purpose answer) is visible in
    // a request AFTER the consuming request that no longer carries the report
    // node: compaction shadowed the consumed report post-consumption. (Earlier
    // pre-consumption checkpoints may exist; they carry no report node either.)
    const firstConsumingIndex = requests.indexOf(reportRequests[0]!);
    const postCheckpointIndex = requests.findIndex(
      (entry, index) =>
        index > firstConsumingIndex &&
        !hasReport(entry) &&
        (entry.messages ?? []).some((message) => String(message.text ?? "").includes("Title")),
    );
    expect(postCheckpointIndex).toBeGreaterThan(firstConsumingIndex);
    // Dedup against the compacted log: no report node re-enters any later
    // request (no re-insertion, no second consumption).
    expect(requests.slice(postCheckpointIndex).some(hasReport)).toBe(false);

    expect(readNdjson<{ request: number }>(providerLog)).toHaveLength(1);
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count,
    ).toBe(1);
    const reportRow = queryRow<{ delivered_at: number | null; status: string }>(
      dbPath,
      "SELECT delivered_at, status FROM reports LIMIT 1",
    )!;
    expect(reportRow.status).toBe("completed");
    expect(reportRow.delivered_at).toBeTypeOf("number");
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM threads")?.count,
    ).toBe(1);
  }, 240000);

  it("[delegated-loop] report-loop W5: spawning an in-process subagent child fires agent/created and the plugin publishes full snapshots containing parent and child", async () => {
    requireRealHosts();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-report-loop-w5-"));
    cleanups.push(() => {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    const workspace = path.join(root, "workspace");
    const dshHome = path.join(root, "dsh-home");
    const hubHome = path.join(root, "hub-home");
    const agentDir = path.join(root, "pi-agent");
    const providerExtension = path.join(root, "provider-extension.js");
    const probeLog = path.join(root, "dsh-probe.ndjson");
    const overlayPath = path.join(root, "overlay.yml");
    const releaseHold = path.join(root, "release-w5-hold");
    const wrapperLog = path.join(root, "wrapper.ndjson");
    for (const dir of [workspace, dshHome, agentDir]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
    writeOverlay(overlayPath);

    const realPipe = ["", "", ".", "pipe", `dsh-pi-report-loop-w5-real-${randomUUID()}`].join(
      String.fromCharCode(92),
    );
    const proxyPipe = ["", "", ".", "pipe", `dsh-pi-report-loop-w5-proxy-${randomUUID()}`].join(
      String.fromCharCode(92),
    );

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
        DSH_PI_TEST_PROVIDER_LOG: path.join(root, "provider.ndjson"),
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      },
    });
    const service = await startHubService({
      home: hubHome,
      config: DEFAULT_HUB_CONFIG,
      pipeName: realPipe,
      workerBridgeEntry: bridgeEntry,
      workerCommandResolver: resolver,
      createWorkerPty,
      piAgentDir: agentDir,
    });
    cleanups.push(async () => {
      await service.close();
    });
    const dbPath = service.paths.databasePath;

    const wrapper = await startAckDroppingWrapper(realPipe, proxyPipe, wrapperLog, {
      dropFirstAck: false,
    });
    cleanups.push(() => wrapper.close());
    const runtimeFile = path.join(hubHome, "run", "hub.json");
    const runtime = JSON.parse(fs.readFileSync(runtimeFile, "utf8")) as { pipeName: string };
    expect(runtime.pipeName).toBe(realPipe);
    fs.writeFileSync(runtimeFile, JSON.stringify({ ...runtime, pipeName: proxyPipe }), "utf8");

    // Step 1 spawns an in-process subagent child through the base bundle's
    // subagent runtime (provider: spawn). The headless direct tool surface only
    // exposes run_code, so the spawn goes through the PTC tools namespace
    // (tools.subagent), the same surface that carries tools.pi_delegate and
    // tools.probe_wait. The child inherits the scripted route, so parent and
    // child both reach the probe/adapter. Step 2 holds the parent so the
    // snapshots can be observed while the run is alive.
    const scriptA = {
      "proto-fake-headless": [
        {
          label: "w5:spawn-child",
          toolCalls: [
            {
              id: "w5-spawn-1",
              name: "run_code",
              args: {
                description: "Spawn an in-process subagent child",
                code: `const receipt = await tools.subagent(${JSON.stringify({ description: "W5 child agent", prompt: "W5_CHILD_TASK" })}); inspect(receipt);`,
              },
            },
          ],
        },
        {
          label: "w5:hold",
          toolCalls: [
            {
              id: "w5-hold",
              name: "run_code",
              args: {
                description: "Hold until released",
                code: `const signaled = await tools.probe_wait(${JSON.stringify({ ms: 90000, signalFile: releaseHold })}); inspect({ signaled });`,
              },
            },
          ],
        },
      ],
    };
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
    const running = spawnDsh(
      [
        "--profile",
        "pi-report-loop-w5",
        "--from-default-profile",
        "headless",
        "--patch",
        overlayPath,
        "--json",
        `W5_OPERATOR_${randomUUID()}`,
      ],
      env,
      root,
      120000,
    );

    // Parent and child each make model calls on the shared scripted route; their
    // session ids identify the two live agents.
    await waitFor(
      () => {
        const ids = new Set(
          readNdjson<{ event?: string; sessionId?: string }>(probeLog)
            .filter((entry) => entry.event === "llm_request")
            .map((entry) => String(entry.sessionId)),
        );
        return ids.size >= 2;
      },
      60000,
      "W5 parent and child model calls",
    );
    // The post-creation snapshot (agent/created -> syncLiveAgents) must carry
    // both sessions.
    await waitFor(
      () =>
        wrapper
          .frames()
          .some((frame) => frame.type === "session.available" && (frame.dshSessionIds?.length ?? 0) >= 2),
      60000,
      "W5 snapshot with two sessions",
    );

    const probeEntries = readNdjson<ProbeRequest>(probeLog).filter(
      (entry) => entry.event === "llm_request",
    );
    const sessionIds = [...new Set(probeEntries.map((entry) => String(entry.sessionId)))];
    expect(sessionIds).toHaveLength(2);
    const [sessionIdA, sessionIdB] = sessionIds as [string, string];
    // No delegation happened in W5: neither agent ever sees a report message.
    expect(
      probeEntries.some((entry) =>
        (entry.messages ?? []).some((message) => message.sourceKind === "dsh-pi-report"),
      ),
    ).toBe(false);

    const availables = wrapper.frames().filter((frame) => frame.type === "session.available");
    expect(availables.length).toBeGreaterThanOrEqual(2);
    const last = availables[availables.length - 1]!;
    expect([...(last.dshSessionIds ?? [])].sort()).toEqual([sessionIdA, sessionIdB].sort());
    // The earlier snapshot (parent only) preceded the child's creation.
    expect(
      availables.some(
        (frame) => [...(frame.dshSessionIds ?? [])].sort().join(",") === sessionIdA ||
          [...(frame.dshSessionIds ?? [])].sort().join(",") === sessionIdB,
      ),
    ).toBe(true);

    // W5 delegates nothing: the hub database holds no reports or threads.
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM reports")?.count,
    ).toBe(0);
    expect(
      queryRow<{ count: number }>(dbPath, "SELECT COUNT(*) AS count FROM threads")?.count,
    ).toBe(0);

    // Whether the parent still holds or the child raced it off the scripted
    // route first does not affect the snapshot assertions above; end the run
    // best-effort (the tree may already have exited on its own).
    fs.writeFileSync(releaseHold, "release", "utf8");
    try {
      await killChildTree(running.child);
    } catch {
      // Best-effort teardown; the exit state carries no W5 evidence.
    }
    await Promise.race([
      running.result.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
  }, 180000);
});