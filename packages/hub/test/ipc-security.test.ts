import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  HUB_HOME_ENV,
  PipeAlreadyRunningError,
  Win32PipeServer,
  deterministicHubPipeName,
  ensureHubDirectories,
  getCurrentUserSid,
  queryFileSecuritySddl,
  readRuntimeFile,
  removeRuntimeFile,
  resolveHubPaths,
  writeRuntimeFileAtomically,
} from "../src/index.js";

const tempDirs: string[] = [];
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const teardown of cleanup.splice(0).reverse()) {
    try {
      await teardown();
    } catch {
      // best effort cleanup
    }
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-pipe-"));
  tempDirs.push(dir);
  return dir;
}

function parseSddl(sddl: string): {
  owner: string;
  group: string;
  protectedDacl: boolean;
  aces: string[];
} {
  const match = /^O:(S-[^G]+)G:(S-[^D]+)D:(P?)(.*)$/.exec(sddl);
  if (!match) throw new Error(`unexpected SDDL: ${sddl}`);
  const aces = [...sddl.matchAll(/\(A;;[^;]*;;;([^)]+)\)/g)].map((item) => item[1]!);
  return {
    owner: match[1]!,
    group: match[2]!,
    protectedDacl: match[3] === "P",
    aces,
  };
}

function expectProtectedUserOnly(sddl: string): void {
  const sid = getCurrentUserSid();
  const parsed = parseSddl(sddl);
  expect(parsed.owner).toBe(sid);
  expect(parsed.group).toBe(sid);
  expect(parsed.protectedDacl).toBe(true);
  expect([...parsed.aces].sort()).toEqual([sid, "BA", "SY"].sort());
  expect(sddl).not.toMatch(/WD|AN|AU|AC|S-1-1-0|S-1-5-7/);
}

function waitForData(socket: net.Socket, expected: string, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = "";
    const timer = setTimeout(() => {
      cleanupSocket();
      reject(new Error(`timed out waiting for ${expected}; got ${received}`));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      received += chunk.toString("utf8");
      if (received.includes(expected)) {
        cleanupSocket();
        resolve(received);
      }
    };
    const onError = (error: Error) => {
      cleanupSocket();
      reject(error);
    };
    const cleanupSocket = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
    };
    socket.on("data", onData);
    socket.on("error", onError);
  });
}

function connectPipe(pipeName: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipeName);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("connect timed out"));
    }, 5000);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe("Win32 runtime file security", () => {
  it("creates hub.json atomically with a protected user/SYSTEM/Admins DACL and no leftover temp file", () => {
    const home = tempDir();
    const paths = resolveHubPaths({ [HUB_HOME_ENV]: home });
    ensureHubDirectories(paths);
    const info = {
      protocolVersion: 1 as const,
      pipeName: deterministicHubPipeName(),
      token: "local-token-value",
      hubInstanceId: "hub-1",
      pid: process.pid,
    };
    writeRuntimeFileAtomically(paths.runtimeFile, info);
    expect(readRuntimeFile(paths.runtimeFile)).toEqual(info);
    expectProtectedUserOnly(queryFileSecuritySddl(paths.runtimeFile));
    expect(fs.readdirSync(paths.runDir)).toEqual(["hub.json"]);

    const replacement = { ...info, hubInstanceId: "hub-2", token: "second-token" };
    writeRuntimeFileAtomically(paths.runtimeFile, replacement);
    expect(readRuntimeFile(paths.runtimeFile)).toEqual(replacement);
    expectProtectedUserOnly(queryFileSecuritySddl(paths.runtimeFile));
    expect(fs.readdirSync(paths.runDir)).toEqual(["hub.json"]);

    removeRuntimeFile(paths.runtimeFile);
    expect(fs.existsSync(paths.runtimeFile)).toBe(false);
  });

  it("returns undefined for missing or malformed runtime files", () => {
    const dir = tempDir();
    const runtimeFile = path.join(dir, "hub.json");
    expect(readRuntimeFile(runtimeFile)).toBeUndefined();
    fs.writeFileSync(runtimeFile, "{bad json");
    expect(readRuntimeFile(runtimeFile)).toBeUndefined();
    fs.writeFileSync(runtimeFile, JSON.stringify({ protocolVersion: 2 }));
    expect(readRuntimeFile(runtimeFile)).toBeUndefined();
  });
});

describe("Win32 named pipe transport", () => {
  it("uses a deterministic per-user pipe name", () => {
    const sid = getCurrentUserSid();
    const first = deterministicHubPipeName(sid);
    expect(first).toBe(deterministicHubPipeName(sid));
    expect(first.startsWith("\\\\.\\pipe\\dsh-pi-employee-")).toBe(true);
    expect(first).not.toContain(sid);
  });

  it("creates a protected-DACL pipe, rejects a second listener, and echoes data to concurrent clients", async () => {
    const pipeName = `\\\\.\\pipe\\dsh-pi-test-${process.pid}-${Date.now()}`;
    const server = new Win32PipeServer({ pipeName, acceptPoolSize: 4 });
    cleanup.push(() => server.close());
    const accepted: Array<{ bufferedBytes: number }> = [];
    await server.start((connection) => {
      accepted.push({
        get bufferedBytes() {
          return connection.bufferedBytes;
        },
      });
      connection.onData((chunk) => {
        connection.write(chunk);
      });
    });
    const flags = server.queryPipeFlags();
    expect(flags).toBeDefined();
    expect(flags! & 0x4).toBe(0); // byte mode, not message mode
    expect(flags! & 0x8).toBe(0x8); // PIPE_REJECT_REMOTE_CLIENTS
    expectProtectedUserOnly(server.querySecuritySddl());

    const second = new Win32PipeServer({ pipeName });
    await expect(second.start(() => undefined)).rejects.toBeInstanceOf(PipeAlreadyRunningError);

    const firstClient = await connectPipe(pipeName);
    const secondClient = await connectPipe(pipeName);
    cleanup.push(() => {
      firstClient.destroy();
      secondClient.destroy();
    });
    const firstReply = waitForData(firstClient, "HELLO_FROM_PIPE_1");
    firstClient.write("HELLO_FROM_PIPE_1");
    expect(await firstReply).toBe("HELLO_FROM_PIPE_1");
    const secondReply = waitForData(secondClient, "HELLO_FROM_PIPE_2");
    secondClient.write("HELLO_FROM_PIPE_2");
    expect(await secondReply).toBe("HELLO_FROM_PIPE_2");
    expect(accepted.length).toBeGreaterThanOrEqual(2);

    firstClient.destroy();
    secondClient.destroy();
    await server.close();
  });

  it("closes cleanly with pending accepts and open connections", async () => {
    const pipeName = `\\\\.\\pipe\\dsh-pi-test-close-${process.pid}-${Date.now()}`;
    const server = new Win32PipeServer({ pipeName, acceptPoolSize: 3 });
    await server.start(() => undefined);
    const client = await connectPipe(pipeName);
    const closedPromise = server.close();
    await Promise.race([
      closedPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("server close timed out")), 5000),
      ),
    ]);
    expect(client.destroyed || client.readyState !== "open").toBe(true);
    client.destroy();
  });
});
