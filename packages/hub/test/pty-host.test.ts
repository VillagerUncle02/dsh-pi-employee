import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MAX_FRAME_BYTES,
  PTY_CHUNK_MAX_BYTES,
  encodeFrame,
  terminalOutputFrameSchema,
} from "@dsh-pi-employee/contracts";
import { afterEach, describe, expect, it } from "vitest";

import {
  HUB_PTY_DEFAULT_COLS,
  HUB_PTY_DEFAULT_ROWS,
  HubPtyHost,
  splitPtyOutput,
  type HubPtyChunk,
} from "../src/index.js";

const dirs: string[] = [];
const hosts: HubPtyHost[] = [];

const fixtureSource = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
function write(text) { process.stdout.write(text); }
write("ENV=" + (process.env.TEST_ENV_VALUE ?? "missing") + ":" + (process.env.DSH_PI_TEST_UNDEFINED ?? "absent") + "\\n");
function printSize() { write("SIZE=" + process.stdout.columns + "x" + process.stdout.rows + "\\n"); }
printSize();
process.stdout.on("resize", printSize);
try { process.stdin.setRawMode(true); } catch {}
process.stdin.resume();
let pending = "";
function handle(text) {
  if (text === "exit-now") {
    write("BYE\\n");
    setTimeout(() => process.exit(7), 20);
    return;
  }
  if (text === "spawn-tree") {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    write("TREE=" + process.pid + ":" + child.pid + "\\n");
    return;
  }
  if (text.startsWith("write-big:")) {
    const size = Number(text.slice("write-big:".length));
    const unit = "0123456789abcdef";
    const payload = "BEGIN" + unit.repeat(Math.ceil(size / unit.length)).slice(0, size) + "END";
    fs.writeFileSync(process.env.PAYLOAD_FILE, payload);
    write(payload);
    return;
  }
  write("SEEN=" + text + "\\n");
}
process.stdin.on("data", (chunk) => {
  pending += chunk.toString("utf8");
  for (;;) {
    const match = /[\\r\\n]/.exec(pending);
    if (!match) break;
    const index = match.index;
    const text = pending.slice(0, index);
    pending = pending.slice(index + 1);
    if (text.length > 0) handle(text);
  }
});
setInterval(() => {}, 1000);
`;

function makeFixture(): { dir: string; fixture: string; payloadFile: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-pty-"));
  dirs.push(dir);
  const fixture = path.join(dir, "fixture.cjs");
  fs.writeFileSync(fixture, fixtureSource, "utf8");
  return { dir, fixture, payloadFile: path.join(dir, "payload.txt") };
}

function createHost(
  fixture: { dir: string; fixture: string; payloadFile: string },
  extra: {
    onOutput?: (chunk: HubPtyChunk) => void;
    onExit?: (exit: { exitCode: number }) => void;
  } = {},
): HubPtyHost {
  const host = new HubPtyHost({
    file: process.execPath,
    args: [fixture.fixture],
    cwd: fixture.dir,
    env: {
      ...process.env,
      TEST_ENV_VALUE: "controlled",
      DSH_PI_TEST_UNDEFINED: undefined,
      PAYLOAD_FILE: fixture.payloadFile,
    },
    ...(extra.onOutput ? { onOutput: extra.onOutput } : {}),
    ...(extra.onExit ? { onExit: extra.onExit } : {}),
  });
  hosts.push(host);
  return host;
}

function decode(chunks: readonly HubPtyChunk[]): string {
  return Buffer.concat(chunks.map((chunk) => chunk.data)).toString("utf8");
}

async function waitFor(condition: () => boolean, timeoutMs = 5000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for PTY condition");
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  for (const host of hosts.splice(0)) {
    try {
      await host.terminate();
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("HubPtyHost", () => {
  it("starts a real ConPTY child with controlled env and default size, echoes input, resizes, and reports natural exit", async () => {
    const fixture = makeFixture();
    const chunks: HubPtyChunk[] = [];
    const exits: Array<{ exitCode: number; signal?: number }> = [];
    const host = createHost(fixture, {
      onOutput: (chunk) => chunks.push(chunk),
      onExit: (exit) => exits.push(exit),
    });
    const methodExit = new Promise<{ exitCode: number; signal?: number }>((resolve) => {
      host.onExit(resolve);
    });
    expect(host.cols).toBe(HUB_PTY_DEFAULT_COLS);
    expect(host.rows).toBe(HUB_PTY_DEFAULT_ROWS);
    expect(host.lastSeq).toBe(0);
    expect(host.hasExited).toBe(false);

    await waitFor(() => {
      const text = decode(chunks);
      return text.includes("ENV=controlled:absent") && text.includes("SIZE=120x36");
    });

    host.write("ping\r");
    await waitFor(() => decode(chunks).includes("SEEN=ping"));

    host.resize(100, 30);
    expect(host.cols).toBe(100);
    expect(host.rows).toBe(30);
    await waitFor(() => decode(chunks).includes("SIZE=100x30"));

    host.write("exit-now\r");
    await waitFor(() => host.hasExited);
    const exit = await host.waitForExit();
    expect(exit.exitCode).toBe(7);
    expect(await methodExit).toEqual(exit);
    expect(exits).toHaveLength(1);
    expect(host.exit).toEqual(exit);
    expect(await host.terminate()).toEqual(exit);

    expect(chunks.length).toBeGreaterThan(0);
    let previousSeq = 0;
    for (const chunk of chunks) {
      expect(chunk.seq).toBe(previousSeq + 1);
      expect(chunk.data.length).toBeGreaterThan(0);
      expect(chunk.data.length).toBeLessThanOrEqual(PTY_CHUNK_MAX_BYTES);
      previousSeq = chunk.seq;
    }
    expect(host.lastSeq).toBe(previousSeq);
  }, 15000);

  it("terminates the whole process tree and resolves only after exit", async () => {
    const fixture = makeFixture();
    const chunks: HubPtyChunk[] = [];
    const host = createHost(fixture, { onOutput: (chunk) => chunks.push(chunk) });
    let exited: { exitCode: number } | undefined;
    host.onExit((exit) => {
      exited = exit;
    });
    await waitFor(() => decode(chunks).includes("SIZE=120x36"));
    host.write("spawn-tree\r");
    await waitFor(() => /TREE=\d+:\d+/.test(decode(chunks)));
    const match = /TREE=(\d+):(\d+)/.exec(decode(chunks));
    if (!match) throw new Error("missing tree pids");
    const parentPid = Number(match[1]);
    const childPid = Number(match[2]);
    expect(isAlive(parentPid)).toBe(true);
    expect(isAlive(childPid)).toBe(true);

    const termination = await host.terminate();
    expect(exited).toEqual(termination);
    expect(host.hasExited).toBe(true);
    await waitFor(() => !isAlive(parentPid) && !isAlive(childPid), 3000);
    expect(isAlive(parentPid)).toBe(false);
    expect(isAlive(childPid)).toBe(false);
  }, 15000);

  it("splits large output into contiguous <=256KiB chunks that fit 1MiB frames and reassemble without byte loss", async () => {
    const fixture = makeFixture();
    const chunks: HubPtyChunk[] = [];
    const host = createHost(fixture, { onOutput: (chunk) => chunks.push(chunk) });
    await waitFor(() => decode(chunks).includes("SIZE=120x36"));
    const startSeq = host.lastSeq;
    chunks.length = 0;

    const payloadSize = 700_000;
    host.write(`write-big:${payloadSize}\r`);
    await waitFor(() => decode(chunks).includes("END"), 10000);
    const expectedPayload = fs.readFileSync(fixture.payloadFile, "utf8");
    expect(expectedPayload.length).toBe(payloadSize + 8);
    expect(chunks.length).toBeGreaterThanOrEqual(3);

    let previousSeq = startSeq;
    for (const chunk of chunks) {
      expect(chunk.seq).toBe(previousSeq + 1);
      expect(chunk.data.length).toBeLessThanOrEqual(PTY_CHUNK_MAX_BYTES);
      previousSeq = chunk.seq;
      const base64 = chunk.data.toString("base64");
      const frame = {
        type: "terminal.output" as const,
        threadId: "thread-1",
        seq: chunk.seq,
        data: base64,
      };
      expect(terminalOutputFrameSchema.safeParse(frame).success).toBe(true);
      const encoded = encodeFrame(frame);
      expect(Buffer.byteLength(encoded, "utf8")).toBeLessThan(MAX_FRAME_BYTES);
    }
    const output = Buffer.concat(chunks.map((chunk) => chunk.data)).toString("utf8");
    expect(output).toContain("BEGIN");
    expect(output).toContain("END");
    expect(output.length).toBeGreaterThanOrEqual(payloadSize);
    expect(output).toContain("0123456789abcdef");
    expect(expectedPayload.length).toBe(payloadSize + 8);
  }, 20000);

  it("splitPtyOutput preserves arbitrary raw bytes exactly across chunk boundaries", () => {
    const source = Buffer.alloc(700_000);
    for (let index = 0; index < source.length; index += 1) source[index] = index % 256;
    const chunks = splitPtyOutput(source, 5);
    expect(chunks.length).toBe(3);
    expect(chunks.map((chunk) => chunk.seq)).toEqual([6, 7, 8]);
    for (const chunk of chunks) {
      expect(chunk.data.length).toBeGreaterThan(0);
      expect(chunk.data.length).toBeLessThanOrEqual(PTY_CHUNK_MAX_BYTES);
    }
    expect(Buffer.concat(chunks.map((chunk) => chunk.data)).equals(source)).toBe(true);
    expect(splitPtyOutput(Buffer.alloc(0), 5)).toEqual([]);
  });

  it("resolves commands from PATH and rejects missing commands or invalid dimensions", () => {
    const fixture = makeFixture();
    const host = new HubPtyHost({
      command: process.platform === "win32" ? "node" : "node",
      args: [fixture.fixture],
      cwd: fixture.dir,
      env: {
        ...process.env,
        TEST_ENV_VALUE: "path-resolved",
        PAYLOAD_FILE: fixture.payloadFile,
      },
      cols: 90,
      rows: 24,
    });
    hosts.push(host);
    expect(() => host.resize(0, 24)).toThrow(RangeError);
    expect(() => host.resize(90, 2001)).toThrow(RangeError);
    expect(
      () =>
        new HubPtyHost({
          file: "definitely-not-a-real-command-dsh-pi",
          cwd: fixture.dir,
          env: process.env,
        }),
    ).toThrow(/not found/);
    void host.terminate();
  });
});
