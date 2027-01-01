import fs from "node:fs";
import path from "node:path";

import { spawn as spawnPty } from "@homebridge/node-pty-prebuilt-multiarch";
import { PTY_CHUNK_MAX_BYTES } from "@dsh-pi-employee/contracts";

export const HUB_PTY_DEFAULT_COLS = 120;
export const HUB_PTY_DEFAULT_ROWS = 36;
export const HUB_PTY_MAX_DIMENSION = 2000;

export interface HubPtyChunk {
  readonly seq: number;
  readonly data: Buffer;
}

export interface HubPtyExit {
  readonly exitCode: number;
  readonly signal?: number;
}

export interface HubPtyHostOptions {
  readonly file?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cols?: number;
  readonly rows?: number;
  readonly name?: string;
  readonly onOutput?: (chunk: HubPtyChunk) => void;
  readonly onExit?: (exit: HubPtyExit) => void;
}

export interface ResolvedPtyCommand {
  readonly file: string;
  readonly args: readonly string[] | string;
}

export function resolvePtyCommand(options: {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): ResolvedPtyCommand {
  const command = options.command;
  if (command.length === 0) throw new Error("PTY command must not be empty");
  const args = options.args ?? [];
  const env = options.env ?? {};
  const explicitPath = path.isAbsolute(command) || command.includes("/") || command.includes("\\");
  let resolved: string | undefined;
  if (explicitPath) {
    const candidate = path.isAbsolute(command) ? command : path.resolve(options.cwd, command);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) resolved = candidate;
  } else {
    const pathValue = env.PATH ?? env.Path ?? process.env.PATH ?? process.env.Path ?? "";
    const pathextValue =
      process.platform === "win32"
        ? (env.PATHEXT ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
        : "";
    const extensions = pathextValue
      .split(";")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const commandHasExtension = path.extname(command).length > 0;
    const searchDirs = pathValue.split(path.delimiter).filter((entry) => entry.length > 0);
    const candidatesFor = (dir: string): string[] => {
      if (commandHasExtension) return [path.join(dir, command)];
      if (process.platform === "win32") {
        return [
          ...extensions.map((extension) => path.join(dir, `${command}${extension}`)),
          path.join(dir, command),
        ];
      }
      return [path.join(dir, command)];
    };
    outer: for (const dir of searchDirs) {
      for (const candidate of candidatesFor(dir)) {
        try {
          if (fs.statSync(candidate).isFile()) {
            resolved = candidate;
            break outer;
          }
        } catch {
          // Continue searching PATH.
        }
      }
    }
  }
  if (!resolved) throw new Error(`PTY command not found: ${command}`);
  if (/\.(cmd|bat)$/i.test(resolved)) {
    const comspec = env.ComSpec ?? env.COMSPEC ?? process.env.ComSpec ?? "cmd.exe";
    const quoteCmd = (value: string): string => `"${value.replaceAll('"', '""')}"`;
    const inner = [resolved, ...args].map(quoteCmd).join(" ");
    return { file: comspec, args: `/d /s /c "${inner}"` };
  }
  return { file: resolved, args };
}

function sanitizeEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string> {
  const source = env ?? process.env;
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") sanitized[key] = value;
  }
  return sanitized;
}

export function splitPtyOutput(
  data: string | Uint8Array,
  startSeq = 0,
  maxBytes = PTY_CHUNK_MAX_BYTES,
): HubPtyChunk[] {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > PTY_CHUNK_MAX_BYTES) {
    throw new RangeError(`maxBytes must be an integer in [1, ${PTY_CHUNK_MAX_BYTES}]`);
  }
  const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  if (buffer.length === 0) return [];
  const chunks: HubPtyChunk[] = [];
  let seq = startSeq;
  for (let offset = 0; offset < buffer.length; offset += maxBytes) {
    const end = Math.min(buffer.length, offset + maxBytes);
    chunks.push({ seq: ++seq, data: Buffer.from(buffer.subarray(offset, end)) });
  }
  return chunks;
}

function validateDimensions(cols: number, rows: number): void {
  if (
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols < 1 ||
    rows < 1 ||
    cols > HUB_PTY_MAX_DIMENSION ||
    rows > HUB_PTY_MAX_DIMENSION
  ) {
    throw new RangeError(`PTY dimensions must be integers in [1, ${HUB_PTY_MAX_DIMENSION}]`);
  }
}

export class HubPtyHost {
  private readonly process: ReturnType<typeof spawnPty>;
  private readonly outputListeners: Array<(chunk: HubPtyChunk) => void> = [];
  private readonly exitListeners: Array<(exit: HubPtyExit) => void> = [];
  private readonly exitWaiters: Array<(exit: HubPtyExit) => void> = [];
  private currentCols: number;
  private currentRows: number;
  private seq = 0;
  private exited = false;
  private exitValue: HubPtyExit | undefined;
  private terminatePromise: Promise<HubPtyExit> | undefined;

  constructor(options: HubPtyHostOptions) {
    const command = options.file ?? options.command;
    if (command === undefined) throw new Error("PTY host requires a file or command");
    const cols = options.cols ?? HUB_PTY_DEFAULT_COLS;
    const rows = options.rows ?? HUB_PTY_DEFAULT_ROWS;
    validateDimensions(cols, rows);
    const resolvedCwd = path.resolve(options.cwd);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedCwd);
    } catch {
      throw new Error(`PTY cwd does not exist: ${options.cwd}`);
    }
    if (!stat.isDirectory()) throw new Error(`PTY cwd is not a directory: ${options.cwd}`);
    this.currentCols = cols;
    this.currentRows = rows;
    if (options.onOutput) this.outputListeners.push(options.onOutput);
    if (options.onExit) this.exitListeners.push(options.onExit);

    const env = sanitizeEnv(options.env);
    const spawnSpec = resolvePtyCommand({
      command,
      args: options.args ?? [],
      cwd: resolvedCwd,
      env,
    });
    this.process = spawnPty(spawnSpec.file, spawnSpec.args as string[] | string, {
      name: options.name ?? "xterm-256color",
      cols,
      rows,
      cwd: resolvedCwd,
      env,
    });
    this.process.onData((data: string | Buffer) => {
      this.handleData(data);
    });
    this.process.onExit((event: { exitCode: number; signal?: number }) => {
      this.handleExit(event.exitCode, event.signal);
    });
  }

  get cols(): number {
    return this.currentCols;
  }

  get rows(): number {
    return this.currentRows;
  }

  get lastSeq(): number {
    return this.seq;
  }

  get hasExited(): boolean {
    return this.exited;
  }

  get exit(): HubPtyExit | undefined {
    return this.exitValue;
  }

  onOutput(listener: (chunk: HubPtyChunk) => void): () => void {
    this.outputListeners.push(listener);
    return () => {
      const index = this.outputListeners.indexOf(listener);
      if (index >= 0) this.outputListeners.splice(index, 1);
    };
  }

  onExit(listener: (exit: HubPtyExit) => void): () => void {
    if (this.exitValue) {
      listener(this.exitValue);
      return () => undefined;
    }
    this.exitListeners.push(listener);
    return () => {
      const index = this.exitListeners.indexOf(listener);
      if (index >= 0) this.exitListeners.splice(index, 1);
    };
  }

  write(data: string | Uint8Array): void {
    if (this.exited) throw new Error("PTY host has exited");
    this.process.write(typeof data === "string" ? data : Buffer.from(data));
  }

  resize(cols: number, rows: number): void {
    validateDimensions(cols, rows);
    if (this.exited) throw new Error("PTY host has exited");
    this.process.resize(cols, rows);
    this.currentCols = cols;
    this.currentRows = rows;
  }

  waitForExit(): Promise<HubPtyExit> {
    if (this.exitValue) return Promise.resolve(this.exitValue);
    return new Promise<HubPtyExit>((resolve) => {
      this.exitWaiters.push(resolve);
    });
  }

  terminate(): Promise<HubPtyExit> {
    if (this.exitValue) return Promise.resolve(this.exitValue);
    if (this.terminatePromise) return this.terminatePromise;
    this.terminatePromise = (async () => {
      try {
        this.process.kill();
      } catch {
        // Exit may already be in flight; wait for the lifecycle event below.
      }
      const exit = await this.waitForExitWithTimeout(10000);
      // Give node-pty's console process list cleanup a moment to finish before
      // resolving termination, so callers observe a reaped process tree.
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      return exit;
    })();
    return this.terminatePromise;
  }

  kill(): Promise<HubPtyExit> {
    return this.terminate();
  }

  dispose(): Promise<HubPtyExit> {
    return this.terminate();
  }

  close(): Promise<HubPtyExit> {
    return this.terminate();
  }

  private waitForExitWithTimeout(timeoutMs: number): Promise<HubPtyExit> {
    if (this.exitValue) return Promise.resolve(this.exitValue);
    return new Promise<HubPtyExit>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.exitWaiters.indexOf(waiter);
        if (index >= 0) this.exitWaiters.splice(index, 1);
        reject(new Error("PTY host did not exit"));
      }, timeoutMs);
      timer.unref();
      const waiter = (exit: HubPtyExit): void => {
        clearTimeout(timer);
        resolve(exit);
      };
      this.exitWaiters.push(waiter);
    });
  }

  private handleData(data: string | Buffer): void {
    if (this.exited) return;
    const chunks = splitPtyOutput(data, this.seq);
    for (const chunk of chunks) {
      this.seq = chunk.seq;
      for (const listener of [...this.outputListeners]) listener(chunk);
    }
  }

  private handleExit(exitCode: number, signal?: number): void {
    if (this.exited) return;
    this.exited = true;
    this.exitValue = signal !== undefined ? { exitCode, signal } : { exitCode };
    for (const waiter of this.exitWaiters.splice(0)) waiter(this.exitValue);
    for (const listener of [...this.exitListeners]) listener(this.exitValue);
  }
}
