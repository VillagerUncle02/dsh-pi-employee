import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  encodeFrame,
  helloFrameSchema,
  parseFrameText,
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

const PROVIDER_EXTENSION_SOURCE = String.raw`
import { pathToFileURL } from "node:url";

export default async function providerExtension(pi) {
  const aiPath = process.env.DSH_PI_TEST_PI_AI_PATH;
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
  pi.registerProvider(faux.provider);
}
`;

interface RegistrationCapture {
  readonly hello: unknown;
  readonly register: WorkerRegisterFrame;
}

interface PipeHarness {
  readonly pipeName: string;
  readonly connections: number;
  readonly registration: Promise<RegistrationCapture>;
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

function createPipeHarness(pipeName: string): PipeHarness {
  let connections = 0;
  let resolveRegistration: ((capture: RegistrationCapture) => void) | undefined;
  let rejectRegistration: ((error: Error) => void) | undefined;
  const registration = new Promise<RegistrationCapture>((resolve, reject) => {
    resolveRegistration = resolve;
    rejectRegistration = reject;
  });
  const server = net.createServer((socket) => {
    connections += 1;
    let buffer = "";
    let hello: unknown;
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const index = buffer.indexOf("\n");
        if (index === -1) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim().length === 0) continue;
        const parsed = parseFrameText(line);
        if (!parsed.ok) {
          rejectRegistration?.(new Error(`invalid bridge frame: ${parsed.code}`));
          socket.destroy();
          return;
        }
        const frame = parsed.value;
        if (frame.type === "hello") {
          hello = helloFrameSchema.parse(frame);
          const result: ProtocolFrame = {
            type: "hello.result",
            ok: true,
            protocolVersion: 1,
            hubInstanceId: "hub-bridge-test-instance",
          };
          socket.write(`${encodeFrame(result)}\n`);
        } else if (frame.type === "worker.register") {
          const register = workerRegisterFrameSchema.parse(frame);
          resolveRegistration?.({ hello, register });
        }
      }
    });
    socket.on("error", () => {
      rejectRegistration?.(new Error("bridge fake hub socket error"));
    });
  });
  const listening = new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipeName, () => resolve());
  });
  cleanups.push(async () => {
    await listening.catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    pipeName,
    get connections() {
      return connections;
    },
    registration,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message));
    }, milliseconds);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(message));
      },
    );
  });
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
  env.DSH_PI_TEST_PI_AI_PATH = piAi;
  return env;
}

function piArgs(agentDir: string, providerExtension: string): string[] {
  return [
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
    "--provider",
    "bridge-test-faux",
    "--model",
    "bridge-test-faux-1",
  ];
}

describe("PI bridge real PI integration", () => {
  testIfRealPi(
    "loads through --extension and registers the PI session with the exact worker identity over a real named pipe",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-bridge-pi-"));
      cleanups.push(() => {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      });
      const workspace = path.join(root, "workspace");
      const agentDir = path.join(root, "agent");
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(agentDir, { recursive: true });
      const providerExtension = path.join(root, "provider-extension.js");
      fs.writeFileSync(providerExtension, PROVIDER_EXTENSION_SOURCE, "utf8");
      const pipeName = `\\\\.\\pipe\\dsh-pi-bridge-test-${randomUUID()}`;
      const harness = createPipeHarness(pipeName);
      const env = {
        ...filteredBaseEnv(),
        PI_CODING_AGENT_DIR: agentDir,
        DSH_PI_EMPLOYEE_HOME: path.join(root, "hub-home"),
        DSH_PI_HUB_PIPE: pipeName,
        DSH_PI_HUB_TOKEN: "real-pi-test-hub-token",
        DSH_PI_HUB_PROTOCOL_VERSION: "1",
        DSH_PI_THREAD_ID: randomUUID(),
        DSH_PI_WORKER_INSTANCE_ID: randomUUID(),
        DSH_PI_WORKER_TOKEN: "real-pi-test-worker-token",
      };
      expect(readBridgeConfig(env)).toBeDefined();
      const pty = new HubPtyHost({
        file: process.execPath,
        args: piArgs(agentDir, providerExtension),
        cwd: workspace,
        env,
        cols: 120,
        rows: 36,
      });
      cleanups.push(async () => {
        await pty.terminate().catch(() => undefined);
      });
      const capture = await withTimeout(
        harness.registration,
        25000,
        "timed out waiting for real PI bridge registration",
      );
      expect(harness.connections).toBe(1);
      expect(capture.hello).toMatchObject({
        type: "hello",
        protocolVersion: 1,
        token: env.DSH_PI_HUB_TOKEN,
        clientKind: "pi-bridge",
        clientInstanceId: env.DSH_PI_WORKER_INSTANCE_ID,
      });
      expect(capture.register.threadId).toBe(env.DSH_PI_THREAD_ID);
      expect(capture.register.workerInstanceId).toBe(env.DSH_PI_WORKER_INSTANCE_ID);
      expect(capture.register.workerToken).toBe(env.DSH_PI_WORKER_TOKEN);
      expect(capture.register.piSessionId.length).toBeGreaterThan(0);
      expect(capture.register.cwd.toLowerCase()).toBe(workspace.toLowerCase());
      await pty.terminate();
      await harness.close();
    },
    40000,
  );

  testIfRealPi(
    "leaves a normal PI startup inert with no bridge connection and no new files when any env item is missing",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-bridge-inert-"));
      cleanups.push(() => {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      });
      const workspace = path.join(root, "workspace");
      const agentDir = path.join(root, "agent");
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(agentDir, { recursive: true });
      const providerExtension = path.join(root, "provider-extension.js");
      fs.writeFileSync(providerExtension, PROVIDER_EXTENSION_SOURCE, "utf8");
      const pipeName = `\\\\.\\pipe\\dsh-pi-bridge-inert-${randomUUID()}`;
      const harness = createPipeHarness(pipeName);
      const hubHome = path.join(root, "hub-home");
      const env = {
        ...filteredBaseEnv(),
        PI_CODING_AGENT_DIR: agentDir,
        DSH_PI_EMPLOYEE_HOME: hubHome,
        DSH_PI_HUB_PIPE: pipeName,
        DSH_PI_HUB_TOKEN: "real-pi-inert-token",
        DSH_PI_HUB_PROTOCOL_VERSION: "1",
        DSH_PI_THREAD_ID: randomUUID(),
        DSH_PI_WORKER_INSTANCE_ID: randomUUID(),
        // DSH_PI_WORKER_TOKEN intentionally missing.
      };
      const workspaceBefore = listTree(workspace);
      const pty = new HubPtyHost({
        file: process.execPath,
        args: piArgs(agentDir, providerExtension),
        cwd: workspace,
        env,
        cols: 120,
        rows: 36,
      });
      cleanups.push(async () => {
        await pty.terminate().catch(() => undefined);
      });
      // Let PI load extensions and reach its idle TUI without any DSH connection.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(harness.connections).toBe(0);
      await pty.terminate();
      await harness.close();
      expect(listTree(workspace)).toEqual(workspaceBefore);
      expect(fs.existsSync(hubHome)).toBe(false);
      const bridgeArtifacts = listTree(root).filter(
        (entry) =>
          !entry.startsWith("agent/") &&
          entry !== "agent" &&
          entry !== "provider-extension.js" &&
          entry !== "workspace",
      );
      expect(bridgeArtifacts).toEqual([]);
    },
    40000,
  );
});

function listTree(root: string): string[] {
  const entries: string[] = [];
  const visit = (directory: string, relative: string): void => {
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const entryRelative = relative.length === 0 ? entry.name : `${relative}/${entry.name}`;
      entries.push(entryRelative);
      if (entry.isDirectory()) visit(path.join(directory, entry.name), entryRelative);
    }
  };
  visit(root, "");
  return entries;
}
