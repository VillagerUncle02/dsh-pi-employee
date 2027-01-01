import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { HUB_HOME_ENV, HubIpcClient, readRuntimeFile, resolveHubPaths } from "@dsh-pi-employee/hub";

const cliEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const hasBuiltCli = fs.existsSync(cliEntry);
const testIfBuilt = hasBuiltCli ? it : it.skip;

const homes: string[] = [];
const pids: number[] = [];

afterEach(async () => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // Process already exited.
    }
  }
  if (pids.length === 0) await new Promise((resolve) => setTimeout(resolve, 100));
  for (const home of homes.splice(0)) {
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
      try {
        fs.rmSync(home, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  }
});

function runCli(
  args: readonly string[],
  home: string,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cliEntry, ...args], {
    env: { ...process.env, [HUB_HOME_ENV]: home },
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("dsh-pi hub CLI", () => {
  testIfBuilt(
    "runs start/status/stop from a clean isolated home, keeps a single instance, and preserves runtime on HUB_BUSY",
    async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-cli-hub-"));
      homes.push(home);
      const workdir = path.join(home, "workdir");
      fs.mkdirSync(workdir, { recursive: true });
      const paths = resolveHubPaths({ [HUB_HOME_ENV]: home });

      const help = runCli(["--help"], home);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("dsh-pi hub start");
      expect(help.stdout).toContain("dsh-pi hub stop");
      expect(help.stdout).toContain("dsh-pi hub status");

      const before = runCli(["hub", "status"], home);
      expect(before.status).toBe(1);
      expect(before.stderr).toContain("HUB_UNAVAILABLE");

      const firstStart = runCli(["hub", "start"], home);
      expect(firstStart.status).toBe(0);
      expect(firstStart.stdout).toContain("Hub started.");
      const runtime1 = readRuntimeFile(paths.runtimeFile);
      expect(runtime1).toBeDefined();
      expect(runtime1?.pipeName).toMatch(/^\\\\\.\\pipe\\dsh-pi-employee-/);
      pids.push(runtime1!.pid);

      const status = runCli(["hub", "status"], home);
      expect(status.status).toBe(0);
      expect(status.stdout).toContain("Hub is running.");
      expect(status.stdout).toContain(`hubInstanceId: ${runtime1!.hubInstanceId}`);
      expect(status.stdout).toContain(`pid: ${runtime1!.pid}`);
      expect(status.stdout).toContain("busy: false");

      const secondStart = runCli(["hub", "start"], home);
      expect(secondStart.status).toBe(0);
      expect(secondStart.stdout).toContain("Hub is already running.");
      expect(readRuntimeFile(paths.runtimeFile)).toEqual(runtime1);

      const stop = runCli(["hub", "stop"], home);
      expect(stop.status).toBe(0);
      expect(stop.stdout).toContain("Hub stopped.");
      expect(fs.existsSync(paths.runtimeFile)).toBe(false);
      const afterStop = runCli(["hub", "status"], home);
      expect(afterStop.status).toBe(1);
      expect(afterStop.stderr).toContain("HUB_UNAVAILABLE");

      const activeStart = runCli(["hub", "start"], home);
      expect(activeStart.status).toBe(0);
      const runtime3 = readRuntimeFile(paths.runtimeFile);
      expect(runtime3).toBeDefined();
      pids.push(runtime3!.pid);
      const runtimeBytesBefore = fs.readFileSync(paths.runtimeFile);

      const client = await HubIpcClient.connect({
        pipeName: runtime3!.pipeName,
        token: runtime3!.token,
        clientKind: "dsh-plugin",
        timeoutMs: 5000,
      });
      try {
        const accepted = await client.request(
          {
            type: "delegate.request",
            requestId: "req-active",
            messageId: "msg-active",
            correlationId: "corr-active",
            dshSessionId: "dsh-active",
            workdir,
            content: "active task",
          },
          5000,
        );
        expect(accepted).toMatchObject({
          type: "delegate.result",
          ok: true,
          status: "accepted",
        });
      } finally {
        client.close();
      }

      const busyStop = runCli(["hub", "stop"], home);
      expect(busyStop.status).toBe(1);
      expect(busyStop.stderr).toContain("HUB_BUSY");
      expect(busyStop.stderr).toContain("The hub is busy with active DSH work.");
      expect(fs.readFileSync(paths.runtimeFile).equals(runtimeBytesBefore)).toBe(true);
      const busyStatus = runCli(["hub", "status"], home);
      expect(busyStatus.status).toBe(0);
      expect(busyStatus.stdout).toContain("busy: true");
    },
  );
});
