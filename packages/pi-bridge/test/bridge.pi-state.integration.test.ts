import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  REPORT_CAPTURE_MAX_BYTES,
  encodeFrame,
  parseFrameText,
  truncateUtf8Scalar,
  utf8ByteLength,
  workerRegisterFrameSchema,
  type ProtocolFrame,
  type WorkerRegisterFrame,
} from "@dsh-pi-employee/contracts";
import { HubPtyHost } from "@dsh-pi-employee/hub";
import { afterEach, describe, expect, it } from "vitest";

import { readBridgeConfig } from "../src/index.js";

const bridgeBundle = fileURLToPath(new URL("../dist/index.js", import.meta.url));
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
const canRunRealPi =
  process.platform === "win32" &&
  fs.existsSync(piCli) &&
  fs.existsSync(piAi) &&
  fs.existsSync(bridgeBundle);
const testIfRealPi = canRunRealPi ? it : it.skip;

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
  const mode = process.env.DSH_PI_TEST_RESPONSE_MODE || "normal";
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
    const userText = lastUserText(context);
    if (logPath) {
      fs.appendFileSync(
        logPath,
        JSON.stringify({ request: requests, mode, userTextLength: userText.length, userText }) + "\n"
      );
    }
    if (mode === "empty") {
      return ai.fauxAssistantMessage("", { stopReason: "stop" });
    }
    if (mode === "length") {
      return ai.fauxAssistantMessage("partial length output", { stopReason: "length" });
    }
    if (mode === "error") {
      return ai.fauxAssistantMessage("partial error output", {
        stopReason: "error",
        errorMessage: "SECRET_PROVIDER_ERROR_MARKER_6A91"
      });
    }
    if (mode === "aborted") {
      return ai.fauxAssistantMessage("partial aborted output", { stopReason: "aborted" });
    }
    if (mode === "huge") {
      const unit = "Huge 中文😀 \"quote\" \\ slash\nline\ttab ";
      return ai.fauxAssistantMessage("HUGE_START_5F3A" + unit.repeat(2500) + "HUGE_END_5F3A");
    }
    if (mode === "ui") {
      if (requests === 1) {
        return ai.fauxAssistantMessage(
          [ai.fauxToolCall("ui_prompt_tool", {}, { id: "ui-call-1" })],
          { stopReason: "toolUse" },
        );
      }
      return ai.fauxAssistantMessage("BRIDGE_AFTER_UI_REPLY");
    }
    return ai.fauxAssistantMessage("BRIDGE_REAL_PI_REPLY");
  };
  faux.setResponses(Array.from({ length: 20 }, () => response));
  pi.registerProvider(faux.provider);
}
`;

const INPUT_EXTENSION_SOURCE = String.raw`
export default function inputExtension(pi) {
  const mode = process.env.DSH_PI_TEST_INPUT_EXTENSION || "none";
  if (mode === "handled") {
    pi.on("input", (event) => {
      if (event.source === "extension") return { action: "handled" };
    });
  } else if (mode === "transform") {
    pi.on("input", (event) => {
      if (event.source === "extension") {
        return { action: "transform", text: "TRANSFORMED_INPUT:" + event.text };
      }
    });
  }
}
`;

const UI_TOOL_EXTENSION_SOURCE = String.raw`
export default function uiToolExtension(pi) {
  pi.registerTool({
    name: "ui_prompt_tool",
    label: "UI Prompt Tool",
    description: "Test-only tool that opens the official confirm dialog.",
    promptSnippet: "Test-only tool for UI prompt observation.",
    promptGuidelines: ["Use ui_prompt_tool only when the bridge integration test requests it."],
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false
    },
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const answer = await ctx.ui.confirm("SECRET_UI_TITLE_6A91", "SECRET_UI_BODY_6A91");
      return {
        content: [{ type: "text", text: "UI_CONFIRMED:" + String(answer) }],
        details: { answer }
      };
    }
  });
}
`;

interface PiHarness {
  readonly root: string;
  readonly workspace: string;
  readonly agentDir: string;
  readonly providerLog: string;
  readonly pipeName: string;
  readonly env: Record<string, string>;
  readonly receivedFrames: ProtocolFrame[];
  readonly spawn: (
    mode: string,
    options?: { readonly inputExtensionMode?: string },
  ) => Promise<{ pty: HubPtyHost; register: WorkerRegisterFrame }>;
  send(frame: ProtocolFrame): void;
  waitForFrame<T extends ProtocolFrame>(
    predicate: (frame: ProtocolFrame) => frame is T,
    timeoutMs?: number,
  ): Promise<T>;
  close(): Promise<void>;
}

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

async function waitFor<T>(condition: () => T | undefined, timeoutMs = 15000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = condition();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

async function createPiHarness(): Promise<PiHarness> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-bridge-state-pi-"));
  cleanups.push(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const workspace = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  const providerExtension = path.join(root, "provider-extension.js");
  const inputExtension = path.join(root, "input-extension.js");
  const uiToolExtension = path.join(root, "ui-tool-extension.js");
  const providerLog = path.join(root, "provider.ndjson");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(providerExtension, PROVIDER_SOURCE, "utf8");
  fs.writeFileSync(inputExtension, INPUT_EXTENSION_SOURCE, "utf8");
  fs.writeFileSync(uiToolExtension, UI_TOOL_EXTENSION_SOURCE, "utf8");
  const pipeName = `\\\\.\\pipe\\dsh-pi-bridge-state-pi-${randomUUID()}`;
  const receivedFrames: ProtocolFrame[] = [];
  let socket: net.Socket | undefined;
  let registerResolve: ((frame: WorkerRegisterFrame) => void) | undefined;
  const registration = new Promise<WorkerRegisterFrame>((resolve) => {
    registerResolve = resolve;
  });
  // Make the harness expose registration indirectly via first spawn.
  let currentMode = "normal";
  const envBase = filteredBaseEnv();
  const env: Record<string, string> = {
    ...envBase,
    PI_CODING_AGENT_DIR: agentDir,
    DSH_PI_TEST_PI_AI_PATH: piAi,
    DSH_PI_TEST_PROVIDER_LOG: providerLog,
    DSH_PI_EMPLOYEE_HOME: path.join(root, "hub-home"),
    DSH_PI_HUB_PIPE: pipeName,
    DSH_PI_HUB_TOKEN: "state-pi-hub-token",
    DSH_PI_HUB_PROTOCOL_VERSION: "1",
    DSH_PI_THREAD_ID: randomUUID(),
    DSH_PI_WORKER_INSTANCE_ID: randomUUID(),
    DSH_PI_WORKER_TOKEN: "state-pi-worker-token",
  };
  const server = net.createServer((connection) => {
    socket = connection;
    let buffer = "";
    connection.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const index = buffer.indexOf("\n");
        if (index === -1) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim().length === 0) continue;
        const parsed = parseFrameText(line);
        if (!parsed.ok) {
          connection.destroy();
          return;
        }
        const frame = parsed.value;
        if (frame.type === "hello") {
          connection.write(
            `${encodeFrame({
              type: "hello.result",
              ok: true,
              protocolVersion: 1,
              hubInstanceId: "hub-state-test-instance",
            })}\n`,
          );
        } else if (frame.type === "worker.register") {
          registerResolve?.(workerRegisterFrameSchema.parse(frame));
        } else {
          receivedFrames.push(frame);
        }
      }
    });
    connection.on("error", () => undefined);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipeName, () => resolve());
  });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const harness: PiHarness = {
    root,
    workspace,
    agentDir,
    providerLog,
    pipeName,
    env,
    receivedFrames,
    async spawn(mode: string, options: { readonly inputExtensionMode?: string } = {}) {
      currentMode = mode;
      env.DSH_PI_TEST_RESPONSE_MODE = currentMode;
      env.DSH_PI_TEST_INPUT_EXTENSION = options.inputExtensionMode ?? "none";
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
        "--extension",
        bridgeBundle,
        "--extension",
        inputExtension,
        "--extension",
        uiToolExtension,
        "--provider",
        "bridge-test-faux",
        "--model",
        "bridge-test-faux-1",
      ];
      const pty = new HubPtyHost({
        file: process.execPath,
        args,
        cwd: workspace,
        env,
        cols: 120,
        rows: 36,
      });
      cleanups.push(async () => {
        await Promise.race([
          pty.terminate().catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1000)),
        ]);
      });
      const register = await Promise.race([
        registration,
        new Promise<WorkerRegisterFrame>((_, reject) => {
          setTimeout(
            () => reject(new Error("timed out waiting for real PI worker.register")),
            25000,
          );
        }),
      ]);
      return { pty, register };
    },
    send(frame) {
      if (!socket || socket.destroyed) throw new Error("no bridge socket");
      socket.write(`${encodeFrame(frame)}\n`);
    },
    waitForFrame(predicate, timeoutMs = 15000) {
      return waitFor(() => receivedFrames.find(predicate), timeoutMs);
    },
    async close() {
      socket?.destroy();
      socket = undefined;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return harness;
}

function filteredBaseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)) continue;
    env[key] = value;
  }
  env.PI_OFFLINE = "1";
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  return env;
}

interface TaskFrameInput {
  readonly intervalId: string;
  readonly messageId: string;
  readonly correlationId: string;
  readonly content: string;
}

function makeTaskInput(content: string): TaskFrameInput {
  return {
    intervalId: randomUUID(),
    messageId: randomUUID(),
    correlationId: randomUUID(),
    content,
  };
}

async function runRealPiTask(
  mode: string,
  content: string,
): Promise<{
  readonly harness: PiHarness;
  readonly task: TaskFrameInput;
  readonly frames: ProtocolFrame[];
  readonly outcome: Extract<ProtocolFrame, { type: "worker.outcome" }>;
}> {
  const harness = await createPiHarness();
  expect(readBridgeConfig(harness.env)).toBeDefined();
  await harness.spawn(mode);
  const task = makeTaskInput(content);
  harness.send({
    type: "worker.task",
    intervalId: task.intervalId,
    messageId: task.messageId,
    correlationId: task.correlationId,
    content: task.content,
  });
  const accepted = await harness.waitForFrame(
    (frame): frame is Extract<ProtocolFrame, { type: "worker.taskAccepted" }> =>
      frame.type === "worker.taskAccepted",
  );
  const outcome = await harness.waitForFrame(
    (frame): frame is Extract<ProtocolFrame, { type: "worker.outcome" }> =>
      frame.type === "worker.outcome",
  );
  const frames = [...harness.receivedFrames];
  expect(accepted).toMatchObject({
    intervalId: task.intervalId,
    messageId: task.messageId,
    workerInstanceId: harness.env.DSH_PI_WORKER_INSTANCE_ID,
  });
  expect(frames.indexOf(accepted)).toBeLessThan(frames.indexOf(outcome));
  return { harness, task, frames, outcome };
}

const HUGE_UNIT = 'Huge 中文😀 "quote" \\ slash\nline\ttab ';
const HUGE_TEXT = `HUGE_START_5F3A${HUGE_UNIT.repeat(2500)}HUGE_END_5F3A`;

describe("bridge real PI state machine", () => {
  testIfRealPi(
    "injects idle text, accepts before the outcome, and completes with exactly one scripted model request",
    async () => {
      const { harness, task, frames, outcome } = await runRealPiTask(
        "normal",
        "REAL_PI_TASK_MARKER_A1",
      );
      expect(frames.map((frame) => frame.type)).toEqual(["worker.taskAccepted", "worker.outcome"]);
      expect(outcome).toMatchObject({
        intervalId: task.intervalId,
        messageId: task.messageId,
        workerInstanceId: harness.env.DSH_PI_WORKER_INSTANCE_ID,
        correlationId: task.correlationId,
        status: "completed",
        capturedText: "BRIDGE_REAL_PI_REPLY",
        captureTruncated: false,
      });
      const requests = fs
        .readFileSync(harness.providerLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { request: number; userText: string });
      expect(requests).toHaveLength(1);
      expect(requests[0]!.userText).toBe("REAL_PI_TASK_MARKER_A1");
      await harness.close();
    },
    40000,
  );

  testIfRealPi(
    "classifies empty, length, error, and aborted stop reasons from real PI events",
    async () => {
      const empty = await runRealPiTask("empty", "REAL_PI_EMPTY");
      expect(empty.outcome).toMatchObject({
        status: "incomplete",
        captureTruncated: false,
        diagnostic: {
          code: "PI_NO_FINAL_TEXT",
          summary: "PI settled normally without non-empty final text.",
        },
      });
      expect("capturedText" in empty.outcome).toBe(false);
      await empty.harness.close();

      const length = await runRealPiTask("length", "REAL_PI_LENGTH");
      expect(length.outcome).toMatchObject({
        status: "incomplete",
        capturedText: "partial length output",
        captureTruncated: false,
        diagnostic: {
          code: "PI_INCOMPLETE_STOP",
          summary: "PI settled without a normal stop completion.",
        },
      });
      await length.harness.close();

      const error = await runRealPiTask("error", "REAL_PI_ERROR");
      expect(error.outcome).toMatchObject({
        status: "failed",
        captureTruncated: false,
        diagnostic: {
          code: "PI_RUNTIME_FAILED",
          summary: "PI run failed at runtime.",
        },
      });
      expect(JSON.stringify(error.outcome)).not.toContain("SECRET_PROVIDER_ERROR_MARKER_6A91");
      expect(JSON.stringify(error.outcome)).not.toContain("partial error output");
      await error.harness.close();

      const aborted = await runRealPiTask("aborted", "REAL_PI_ABORTED");
      expect(aborted.outcome).toMatchObject({
        status: "aborted",
        diagnostic: {
          code: "PI_ABORTED",
          summary: "PI run ended aborted.",
        },
      });
      await aborted.harness.close();
    },
    120000,
  );

  testIfRealPi(
    "runs two consecutive idle injections on one bridge instance without cross-talk",
    async () => {
      const harness = await createPiHarness();
      expect(readBridgeConfig(harness.env)).toBeDefined();
      await harness.spawn("normal");
      const first = makeTaskInput("REAL_PI_ROUND_ONE");
      const second = makeTaskInput("REAL_PI_ROUND_TWO");
      harness.send({
        type: "worker.task",
        intervalId: first.intervalId,
        messageId: first.messageId,
        correlationId: first.correlationId,
        content: first.content,
      });
      const firstOutcome = await harness.waitForFrame(
        (frame): frame is Extract<ProtocolFrame, { type: "worker.outcome" }> =>
          frame.type === "worker.outcome" && frame.intervalId === first.intervalId,
        15000,
      );
      expect(firstOutcome.status).toBe("completed");
      harness.send({
        type: "worker.task",
        intervalId: second.intervalId,
        messageId: second.messageId,
        correlationId: second.correlationId,
        content: second.content,
      });
      const secondOutcome = await harness.waitForFrame(
        (frame): frame is Extract<ProtocolFrame, { type: "worker.outcome" }> =>
          frame.type === "worker.outcome" && frame.intervalId === second.intervalId,
        15000,
      );
      expect(secondOutcome).toMatchObject({
        status: "completed",
        capturedText: "BRIDGE_REAL_PI_REPLY",
        messageId: second.messageId,
      });
      expect(
        harness.receivedFrames.map((frame) =>
          frame.type === "worker.taskAccepted" || frame.type === "worker.outcome"
            ? `${frame.type}:${frame.intervalId}`
            : frame.type,
        ),
      ).toEqual([
        `worker.taskAccepted:${first.intervalId}`,
        `worker.outcome:${first.intervalId}`,
        `worker.taskAccepted:${second.intervalId}`,
        `worker.outcome:${second.intervalId}`,
      ]);
      const requests = fs
        .readFileSync(harness.providerLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { userText: string });
      expect(requests.map((entry) => entry.userText)).toEqual([
        "REAL_PI_ROUND_ONE",
        "REAL_PI_ROUND_TWO",
      ]);
      await harness.close();
    },
    40000,
  );

  testIfRealPi(
    "accepts a transformed input from another extension and attributes it to the pending DSH task",
    async () => {
      const harness = await createPiHarness();
      await harness.spawn("normal", { inputExtensionMode: "transform" });
      const task = makeTaskInput("REAL_PI_TRANSFORM_SOURCE");
      harness.send({
        type: "worker.task",
        intervalId: task.intervalId,
        messageId: task.messageId,
        correlationId: task.correlationId,
        content: task.content,
      });
      const outcome = await harness.waitForFrame(
        (frame): frame is Extract<ProtocolFrame, { type: "worker.outcome" }> =>
          frame.type === "worker.outcome" && frame.intervalId === task.intervalId,
        15000,
      );
      expect(outcome).toMatchObject({
        status: "completed",
        capturedText: "BRIDGE_REAL_PI_REPLY",
      });
      expect(
        harness.receivedFrames.filter((frame) => frame.type === "worker.taskAccepted"),
      ).toHaveLength(1);
      const request = JSON.parse(
        fs.readFileSync(harness.providerLog, "utf8").trim().split("\n")[0]!,
      ) as { userText: string };
      expect(request.userText).toBe("TRANSFORMED_INPUT:REAL_PI_TRANSFORM_SOURCE");
      await harness.close();
    },
    40000,
  );

  testIfRealPi(
    "fails at the real 5s window with PI_INPUT_FAILED when another extension handles the input",
    async () => {
      const harness = await createPiHarness();
      await harness.spawn("normal", { inputExtensionMode: "handled" });
      const task = makeTaskInput("REAL_PI_HANDLED_INPUT");
      const startedAt = Date.now();
      harness.send({
        type: "worker.task",
        intervalId: task.intervalId,
        messageId: task.messageId,
        correlationId: task.correlationId,
        content: task.content,
      });
      const outcome = await harness.waitForFrame(
        (frame): frame is Extract<ProtocolFrame, { type: "worker.outcome" }> =>
          frame.type === "worker.outcome" && frame.intervalId === task.intervalId,
        12000,
      );
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeGreaterThanOrEqual(4500);
      expect(elapsed).toBeLessThan(10000);
      expect(outcome).toMatchObject({
        status: "failed",
        captureTruncated: false,
        diagnostic: {
          code: "PI_INPUT_FAILED",
          summary: "PI did not confirm the injected task input.",
        },
      });
      expect(
        harness.receivedFrames.filter((frame) => frame.type === "worker.taskAccepted"),
      ).toHaveLength(0);
      expect(fs.existsSync(harness.providerLog)).toBe(false);
      await harness.close();
    },
    30000,
  );

  testIfRealPi(
    "observes a real PI confirm dialog without auto-answering and resumes to one completed outcome",
    async () => {
      const harness = await createPiHarness();
      const { pty } = await harness.spawn("ui");
      const task = makeTaskInput("REAL_PI_UI_TASK");
      harness.send({
        type: "worker.task",
        intervalId: task.intervalId,
        messageId: task.messageId,
        correlationId: task.correlationId,
        content: task.content,
      });
      const waiting = await harness.waitForFrame(
        (frame): frame is Extract<ProtocolFrame, { type: "worker.humanAttention" }> =>
          frame.type === "worker.humanAttention" && frame.state === "waiting",
        15000,
      );
      expect(waiting).toEqual({
        type: "worker.humanAttention",
        workerInstanceId: harness.env.DSH_PI_WORKER_INSTANCE_ID,
        threadId: harness.env.DSH_PI_THREAD_ID,
        intervalId: task.intervalId,
        state: "waiting",
        kind: "confirm",
      });
      expect(JSON.stringify(harness.receivedFrames)).not.toContain("SECRET_UI_TITLE_6A91");
      expect(JSON.stringify(harness.receivedFrames)).not.toContain("SECRET_UI_BODY_6A91");
      // Nobody answered yet: the dialog stays waiting with no outcome.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(
        harness.receivedFrames.filter(
          (frame) => frame.type === "worker.humanAttention" && frame.state === "resolved",
        ),
      ).toHaveLength(0);
      expect(
        harness.receivedFrames.filter((frame) => frame.type === "worker.outcome"),
      ).toHaveLength(0);
      pty.write("\r");
      const resolved = await harness.waitForFrame(
        (frame): frame is Extract<ProtocolFrame, { type: "worker.humanAttention" }> =>
          frame.type === "worker.humanAttention" && frame.state === "resolved",
        10000,
      );
      expect(resolved).toEqual({
        type: "worker.humanAttention",
        workerInstanceId: harness.env.DSH_PI_WORKER_INSTANCE_ID,
        threadId: harness.env.DSH_PI_THREAD_ID,
        intervalId: task.intervalId,
        state: "resolved",
        kind: "confirm",
      });
      const outcome = await harness.waitForFrame(
        (frame): frame is Extract<ProtocolFrame, { type: "worker.outcome" }> =>
          frame.type === "worker.outcome" && frame.intervalId === task.intervalId,
        10000,
      );
      expect(outcome).toMatchObject({
        status: "completed",
        capturedText: "BRIDGE_AFTER_UI_REPLY",
      });
      expect(harness.receivedFrames.map((frame) => frame.type)).toEqual([
        "worker.taskAccepted",
        "worker.humanAttention",
        "worker.humanAttention",
        "worker.outcome",
      ]);
      await harness.close();
    },
    40000,
  );

  testIfRealPi(
    "keeps a pure human interval local and only emits worker.idle",
    async () => {
      const harness = await createPiHarness();
      const { pty } = await harness.spawn("normal");
      await new Promise((resolve) => setTimeout(resolve, 500));
      pty.write("REAL_PI_HUMAN_ONLY_PROMPT\r");
      const idle = await harness.waitForFrame(
        (frame): frame is Extract<ProtocolFrame, { type: "worker.idle" }> =>
          frame.type === "worker.idle",
        15000,
      );
      expect(idle).toEqual({
        type: "worker.idle",
        workerInstanceId: harness.env.DSH_PI_WORKER_INSTANCE_ID,
      });
      expect(
        harness.receivedFrames.filter((frame) => frame.type === "worker.outcome"),
      ).toHaveLength(0);
      expect(
        harness.receivedFrames.filter((frame) => frame.type === "worker.taskAccepted"),
      ).toHaveLength(0);
      const requests = fs
        .readFileSync(harness.providerLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { userText: string });
      expect(requests).toHaveLength(1);
      expect(requests[0]!.userText).toContain("REAL_PI_HUMAN_ONLY_PROMPT");
      await harness.close();
    },
    30000,
  );

  testIfRealPi(
    "bounds real PI final text capture to 64 KiB on a Unicode scalar boundary and sets captureTruncated",
    async () => {
      expect(utf8ByteLength(HUGE_TEXT)).toBeGreaterThan(REPORT_CAPTURE_MAX_BYTES);
      const { harness, outcome } = await runRealPiTask("huge", "REAL_PI_HUGE_TEXT");
      expect(outcome).toMatchObject({
        status: "completed",
        captureTruncated: true,
      });
      expect("diagnostic" in outcome).toBe(false);
      if (outcome.type !== "worker.outcome") throw new Error("expected worker.outcome");
      const captured = outcome.capturedText ?? "";
      const expected = truncateUtf8Scalar(HUGE_TEXT, REPORT_CAPTURE_MAX_BYTES);
      expect(expected.truncated).toBe(true);
      expect(utf8ByteLength(captured)).toBeLessThanOrEqual(REPORT_CAPTURE_MAX_BYTES);
      expect(captured).toBe(expected.text);
      expect(HUGE_TEXT.startsWith(captured)).toBe(true);
      expect(captured.includes("\uFFFD")).toBe(false);
      expect(captured.includes("HUGE_END_5F3A")).toBe(false);
      await harness.close();
    },
    40000,
  );
});
