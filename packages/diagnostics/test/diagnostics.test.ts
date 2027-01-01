import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_LOG_THRESHOLDS,
  DIAGNOSTICS_PACKAGE,
  PINO_REDACT_PATHS,
  createDiagnosticLogger,
  parseDebugEnv,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-diagnostics-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function readLines(filePath: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("diagnostics logger", () => {
  it("keeps the package identity", () => {
    expect(DIAGNOSTICS_PACKAGE).toBe("@dsh-pi-employee/diagnostics");
  });

  it("writes one JSONL file per process instance with the required envelope", () => {
    const home = tempHome();
    const fixedNow = new Date("2027-01-01T12:00:00.000Z");
    const clock = () => fixedNow;
    const first = createDiagnosticLogger({
      home,
      component: "hub",
      instanceId: "instance-a",
      pid: 1001,
      clock,
    });
    const second = createDiagnosticLogger({
      home,
      component: "hub",
      instanceId: "instance-b",
      pid: 1002,
      clock,
    });
    expect(first.component).toBe("hub");
    expect(first.instanceId).toBe("instance-a");
    first.info("delegation.accepted", { correlationId: "corr-1", threadId: "thread-1" });
    first
      .child({ messageId: "message-1" })
      .child({ intervalId: "interval-1", reportId: "report-1" })
      .info("report.delivered", { correlationId: "corr-1", threadId: "thread-1" });
    second.warn("worker.started", { workerInstanceId: "worker-1" });

    const firstPath = path.join(home, "logs", "hub", "instance-a.jsonl");
    const secondPath = path.join(home, "logs", "hub", "instance-b.jsonl");
    expect(fs.existsSync(firstPath)).toBe(true);
    expect(fs.existsSync(secondPath)).toBe(true);
    expect(firstPath).not.toBe(secondPath);

    const firstLines = readLines(firstPath);
    expect(firstLines).toHaveLength(2);
    for (const line of firstLines) {
      expect(line).toMatchObject({
        time: fixedNow.toISOString(),
        level: "info",
        component: "hub",
        pid: 1001,
        instanceId: "instance-a",
      });
      expect(typeof line.event).toBe("string");
    }
    expect(firstLines[0]).toMatchObject({
      event: "delegation.accepted",
      correlationId: "corr-1",
      threadId: "thread-1",
    });
    expect(firstLines[1]).toMatchObject({
      event: "report.delivered",
      correlationId: "corr-1",
      threadId: "thread-1",
      messageId: "message-1",
      intervalId: "interval-1",
      reportId: "report-1",
    });

    const secondLines = readLines(secondPath);
    expect(secondLines).toHaveLength(1);
    expect(secondLines[0]).toMatchObject({
      level: "warn",
      component: "hub",
      pid: 1002,
      instanceId: "instance-b",
      event: "worker.started",
      workerInstanceId: "worker-1",
    });
  });

  it("writes separate files from two independent OS processes", async () => {
    const home = tempHome();
    const entry = path.resolve(import.meta.dirname, "../src/index.ts");
    const contracts = path.resolve(import.meta.dirname, "../../contracts/src/index.ts");
    const bundlePath = path.join(home, "diagnostics-bundle.mjs");
    await build({
      entryPoints: [entry],
      outfile: bundlePath,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      banner: {
        js: 'import { createRequire as __dshCreateRequire } from "node:module"; const require = __dshCreateRequire(import.meta.url);',
      },
      alias: { "@dsh-pi-employee/contracts": contracts },
    });
    const moduleUrl = pathToFileURL(bundlePath).href;
    const script = `
      import { createDiagnosticLogger } from ${JSON.stringify(moduleUrl)};
      const logger = createDiagnosticLogger({ home: process.env.DIAG_HOME, component: "hub", instanceId: process.env.DIAG_INSTANCE });
      logger.info("process.instance_event", { threadId: "thread-1" });
    `;
    const runChild = (instanceId: string) =>
      execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, DSH_PI_DEBUG: "", DIAG_HOME: home, DIAG_INSTANCE: instanceId },
      });
    await Promise.all([runChild("proc-a"), runChild("proc-b")]);
    const fileA = path.join(home, "logs", "hub", "proc-a.jsonl");
    const fileB = path.join(home, "logs", "hub", "proc-b.jsonl");
    expect(fs.existsSync(fileA)).toBe(true);
    expect(fs.existsSync(fileB)).toBe(true);
    const linesA = readLines(fileA);
    const linesB = readLines(fileB);
    expect(linesA).toHaveLength(1);
    expect(linesB).toHaveLength(1);
    expect(linesA[0]).toMatchObject({
      event: "process.instance_event",
      component: "hub",
      instanceId: "proc-a",
    });
    expect(linesB[0]).toMatchObject({
      event: "process.instance_event",
      component: "hub",
      instanceId: "proc-b",
    });
    expect(linesA[0]?.pid).not.toBe(linesB[0]?.pid);
  });

  it("does not disguise human interval logs as DSH reports", () => {
    const home = tempHome();
    const logger = createDiagnosticLogger({
      home,
      component: "pi-bridge",
      instanceId: "bridge-1",
      clock: () => new Date("2027-01-01T00:00:00.000Z"),
    });
    logger.info("worker.human_interval.settled", {
      threadId: "thread-1",
      workerInstanceId: "worker-1",
      state: "settled",
    });
    const lines = readLines(path.join(home, "logs", "pi-bridge", "bridge-1.jsonl"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      event: "worker.human_interval.settled",
      threadId: "thread-1",
      workerInstanceId: "worker-1",
    });
    expect(lines[0]).not.toHaveProperty("reportId");
    expect(lines[0]).not.toHaveProperty("intervalId");
    expect(lines[0]).not.toHaveProperty("messageId");
  });
});

describe("debug levels and safety filtering", () => {
  it("defaults to info and enables debug per component via DSH_PI_DEBUG", () => {
    const home = tempHome();
    const clock = () => new Date("2027-01-01T00:00:00.000Z");
    const defaultLogger = createDiagnosticLogger({
      home,
      component: "hub",
      instanceId: "default",
      clock,
      env: {},
    });
    defaultLogger.debug("hub.debug_only", {});
    defaultLogger.info("hub.info_only", {});
    const defaultLines = readLines(path.join(home, "logs", "hub", "default.jsonl"));
    expect(defaultLines.map((line) => line.event)).toEqual(["hub.info_only"]);

    const hubDebug = createDiagnosticLogger({
      home,
      component: "hub",
      instanceId: "hub-debug",
      clock,
      env: { DSH_PI_DEBUG: "hub" },
    });
    hubDebug.debug("hub.debug_only", {});
    hubDebug.info("hub.info_only", {});
    const hubLines = readLines(path.join(home, "logs", "hub", "hub-debug.jsonl"));
    expect(hubLines.map((line) => line.event)).toEqual(["hub.debug_only", "hub.info_only"]);
    expect(hubLines[0]?.level).toBe("debug");

    const cliLogger = createDiagnosticLogger({
      home,
      component: "cli",
      instanceId: "cli-info",
      clock,
      env: { DSH_PI_DEBUG: "hub" },
    });
    cliLogger.debug("cli.debug_only", {});
    cliLogger.info("cli.info_only", {});
    const cliLines = readLines(path.join(home, "logs", "cli", "cli-info.jsonl"));
    expect(cliLines.map((line) => line.event)).toEqual(["cli.info_only"]);

    const allDebug = parseDebugEnv("all");
    expect([...allDebug.enabled].sort()).toEqual(
      ["attach", "cli", "dsh-plugin", "hub", "pi-bridge"].sort(),
    );
    expect(allDebug.unknown).toEqual([]);
  });

  it("ignores unknown debug tokens with a safe warning and supports per-process cliDebug", () => {
    const home = tempHome();
    const clock = () => new Date("2027-01-01T00:00:00.000Z");
    const unknownToken = "SECRET_DEBUG_TOKEN";
    const logger = createDiagnosticLogger({
      home,
      component: "hub",
      instanceId: "unknown-debug",
      clock,
      env: { DSH_PI_DEBUG: `hub,${unknownToken}` },
    });
    logger.debug("hub.debug_only", {});
    const lines = readLines(path.join(home, "logs", "hub", "unknown-debug.jsonl"));
    expect(lines.some((line) => line.event === "diagnostics.unknown_debug_component")).toBe(true);
    const warning = lines.find((line) => line.event === "diagnostics.unknown_debug_component");
    expect(warning).toMatchObject({ level: "warn", count: 1 });
    expect(
      fs.readFileSync(path.join(home, "logs", "hub", "unknown-debug.jsonl"), "utf8"),
    ).not.toContain(unknownToken);
    expect(lines.some((line) => line.event === "hub.debug_only")).toBe(true);

    const cliDebug = createDiagnosticLogger({
      home,
      component: "attach",
      instanceId: "attach-debug",
      clock,
      env: {},
      cliDebug: true,
    });
    const normal = createDiagnosticLogger({
      home,
      component: "attach",
      instanceId: "attach-normal",
      clock,
      env: {},
    });
    cliDebug.debug("attach.debug_only", {});
    normal.debug("attach.debug_only", {});
    expect(
      readLines(path.join(home, "logs", "attach", "attach-debug.jsonl")).map((line) => line.event),
    ).toEqual(["attach.debug_only"]);
    expect(fs.existsSync(path.join(home, "logs", "attach", "attach-normal.jsonl"))).toBe(false);
  });

  it("drops non-allowlisted fields and never writes content, prompt, PTY, or credentials", () => {
    const home = tempHome();
    const logger = createDiagnosticLogger({
      home,
      component: "hub",
      instanceId: "safe",
      clock: () => new Date("2027-01-01T00:00:00.000Z"),
      cliDebug: true,
    });
    const secretFields = {
      threadId: "thread-1",
      content: "PROMPT_SECRET_MARKER",
      prompt: "PROMPT_SECRET_MARKER",
      body: "REPORT_BODY_MARKER",
      text: "REPORT_TEXT_MARKER",
      pty: "PTY_SECRET_MARKER",
      token: "TOKEN_SECRET_MARKER",
      workerToken: "WORKER_TOKEN_MARKER",
      env: { DEEPSEEK_API_KEY: "CREDENTIAL_SECRET_MARKER" },
      reason: "free text with spaces should be dropped",
    } as unknown as Parameters<typeof logger.info>[1];
    logger.debug("safe.test_event", secretFields);
    logger.info("safe.test_event", { threadId: "thread-1", reason: "worker-busy" });
    logger.logUnexpectedError("safe.internal_error", new Error("ERROR_MESSAGE_SECRET_MARKER"), {
      threadId: "thread-1",
    });
    const lines = readLines(path.join(home, "logs", "hub", "safe.jsonl"));
    const raw = fs.readFileSync(path.join(home, "logs", "hub", "safe.jsonl"), "utf8");
    for (const marker of [
      "PROMPT_SECRET_MARKER",
      "REPORT_BODY_MARKER",
      "REPORT_TEXT_MARKER",
      "PTY_SECRET_MARKER",
      "TOKEN_SECRET_MARKER",
      "WORKER_TOKEN_MARKER",
      "CREDENTIAL_SECRET_MARKER",
      "ERROR_MESSAGE_SECRET_MARKER",
      "free text with spaces",
    ]) {
      expect(raw).not.toContain(marker);
    }
    expect(lines.some((line) => line.reason === "worker-busy")).toBe(true);
    expect(lines.some((line) => line.reason === "free text with spaces should be dropped")).toBe(
      false,
    );
    const errorLine = lines.find((line) => line.event === "safe.internal_error");
    expect(errorLine).toMatchObject({ level: "error", errorName: "Error", threadId: "thread-1" });
    expect(typeof errorLine?.stack).toBe("string");
    expect(String(errorLine?.stack)).toContain("at ");
  });

  it("keeps Pino redaction as a second defense for sensitive keys", () => {
    const chunks: string[] = [];
    const logger = pino(
      {
        redact: { paths: [...PINO_REDACT_PATHS], censor: "[REDACTED]" },
      },
      { write: (line: string) => chunks.push(line) },
    );
    logger.info(
      {
        token: "DIRECT_TOKEN",
        workerToken: "DIRECT_WORKER_TOKEN",
        password: "DIRECT_PASSWORD",
        content: "DIRECT_CONTENT",
        prompt: "DIRECT_PROMPT",
        pty: "DIRECT_PTY",
        nested: { secret: "NESTED_SECRET", content: "NESTED_CONTENT" },
      },
      "",
    );
    const raw = chunks.join("");
    for (const marker of [
      "DIRECT_TOKEN",
      "DIRECT_WORKER_TOKEN",
      "DIRECT_PASSWORD",
      "DIRECT_CONTENT",
      "DIRECT_PROMPT",
      "DIRECT_PTY",
      "NESTED_SECRET",
      "NESTED_CONTENT",
    ]) {
      expect(raw).not.toContain(marker);
    }
    expect(raw).toContain("[REDACTED]");
  });
});

describe("rotation, retention and directory cap", () => {
  it("uses the documented default thresholds", () => {
    expect(DEFAULT_LOG_THRESHOLDS).toEqual({
      rotateBytes: 5 * 1024 * 1024,
      generations: 3,
      retentionMs: 7 * 24 * 60 * 60 * 1000,
      dirMaxBytes: 200 * 1024 * 1024,
    });
  });

  it("rotates within 3 total files and evicts expired files", () => {
    const home = tempHome();
    const now = new Date("2027-01-01T00:00:00.000Z");
    const clock = () => now;
    const logsDir = path.join(home, "logs", "hub");
    fs.mkdirSync(logsDir, { recursive: true });
    const oldFile = path.join(logsDir, "old-instance.jsonl");
    fs.writeFileSync(oldFile, `${"old-line".repeat(200)}\n`);
    const eightDaysAgo = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldFile, eightDaysAgo, eightDaysAgo);
    const oldArchive = path.join(logsDir, "old-instance.jsonl.1");
    fs.writeFileSync(oldArchive, "old-archive\n");
    fs.utimesSync(oldArchive, eightDaysAgo, eightDaysAgo);

    const logger = createDiagnosticLogger({
      home,
      component: "hub",
      instanceId: "rotating",
      clock,
      thresholds: { rotateBytes: 320, generations: 3, retentionMs: 24 * 60 * 60 * 1000 },
    });
    for (let index = 0; index < 40; index += 1) {
      logger.info("rotation.event", { count: index, threadId: `thread-${index}` });
    }
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(oldArchive)).toBe(false);
    const files = fs.readdirSync(logsDir).filter((name) => name.startsWith("rotating.jsonl"));
    expect(files.sort()).toEqual(["rotating.jsonl", "rotating.jsonl.1", "rotating.jsonl.2"]);
    for (const file of files) {
      const size = fs.statSync(path.join(logsDir, file)).size;
      expect(size).toBeLessThanOrEqual(320);
    }
    const lines = files.flatMap((file) => readLines(path.join(logsDir, file)));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(40);
    for (const line of lines) {
      expect(line.event).toBe("rotation.event");
      expect(line.component).toBe("hub");
    }
  });

  it("keeps the whole diagnostic directory under the configured cap", () => {
    const home = tempHome();
    const now = new Date("2027-01-01T00:00:00.000Z");
    const clock = () => now;
    const logsDir = path.join(home, "logs", "hub");
    fs.mkdirSync(logsDir, { recursive: true });
    // Three recent fixture files, 400 bytes each, plus a slightly newer one.
    const fixturePaths: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const fixture = path.join(logsDir, `fixture-${index}.jsonl`);
      fs.writeFileSync(fixture, "x".repeat(400));
      const mtime = new Date(now.getTime() - (4 - index) * 60_000);
      fs.utimesSync(fixture, mtime, mtime);
      fixturePaths.push(fixture);
    }
    const logger = createDiagnosticLogger({
      home,
      component: "hub",
      instanceId: "capped",
      clock,
      thresholds: {
        rotateBytes: 1024,
        generations: 3,
        retentionMs: 24 * 60 * 60 * 1000,
        dirMaxBytes: 900,
      },
    });
    logger.info("cap.event", { count: 1 });
    const allFiles: string[] = [];
    const walk = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(full);
        else allFiles.push(full);
      }
    };
    walk(path.join(home, "logs"));
    const total = allFiles.reduce((sum, file) => sum + fs.statSync(file).size, 0);
    expect(total).toBeLessThanOrEqual(900);
    // The oldest fixtures must be the evicted ones.
    expect(fs.existsSync(fixturePaths[0]!)).toBe(false);
    expect(fs.existsSync(path.join(home, "logs", "hub", "capped.jsonl"))).toBe(true);
  });

  it("reports a sink failure once on stderr without throwing", () => {
    const home = tempHome();
    // Make a file where the logs directory would be created so mkdir fails.
    const blockingPath = path.join(home, "logs");
    fs.writeFileSync(blockingPath, "not a directory");
    const stderrMessages: string[] = [];
    const logger = createDiagnosticLogger({
      home,
      component: "hub",
      instanceId: "fail",
      clock: () => new Date("2027-01-01T00:00:00.000Z"),
      stderr: (line) => stderrMessages.push(line),
    });
    expect(() => {
      logger.info("one", {});
      logger.info("two", {});
      logger.error("three", {});
    }).not.toThrow();
    expect(stderrMessages).toHaveLength(1);
    expect(stderrMessages[0]).toBe("dsh-pi: diagnostic log write failed\n");
  });
});
