import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HUB_HOME_ENV = "DSH_PI_EMPLOYEE_HOME";

export interface HubPaths {
  readonly home: string;
  readonly stateDir: string;
  readonly databasePath: string;
  readonly logsDir: string;
  readonly runDir: string;
  readonly runtimeFile: string;
}

export function resolveHubPaths(
  env: Readonly<Record<string, string | undefined>> = process.env,
): HubPaths {
  const override = env[HUB_HOME_ENV];
  let home: string;
  if (override !== undefined && override.length > 0) {
    if (!path.isAbsolute(override)) {
      throw new RangeError(`${HUB_HOME_ENV} must be an absolute path`);
    }
    home = path.resolve(override);
  } else {
    const localAppData =
      env.LOCALAPPDATA && env.LOCALAPPDATA.length > 0
        ? env.LOCALAPPDATA
        : path.join(os.homedir(), "AppData", "Local");
    home = path.join(localAppData, "dsh-pi-employee");
  }
  return {
    home,
    stateDir: path.join(home, "state"),
    databasePath: path.join(home, "state", "hub.sqlite3"),
    logsDir: path.join(home, "logs"),
    runDir: path.join(home, "run"),
    runtimeFile: path.join(home, "run", "hub.json"),
  };
}

export function ensureHubDirectories(paths: HubPaths): void {
  fs.mkdirSync(paths.stateDir, { recursive: true });
  fs.mkdirSync(paths.runDir, { recursive: true });
  fs.mkdirSync(paths.logsDir, { recursive: true });
}
