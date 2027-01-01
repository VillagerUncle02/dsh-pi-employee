import { createRequire } from "node:module";

import { HUB_PTY_DEFAULT_COLS, HUB_PTY_DEFAULT_ROWS, HUB_PTY_MAX_DIMENSION } from "./pty-host.js";

const loadModule = createRequire(import.meta.url);
const { Terminal } = loadModule("@xterm/headless") as typeof import("@xterm/headless");
const { SerializeAddon } = loadModule(
  "@xterm/addon-serialize",
) as typeof import("@xterm/addon-serialize");

export interface TerminalMirrorOptions {
  readonly cols?: number;
  readonly rows?: number;
}

export interface TerminalMirrorChunk {
  readonly seq: number;
  readonly data: string | Uint8Array;
}

export interface TerminalMirrorSnapshot {
  readonly seq: number;
  readonly rows: number;
  readonly cols: number;
  readonly snapshot: string;
}

type XtermTerminal = InstanceType<typeof Terminal>;
type XtermSerializeAddon = InstanceType<typeof SerializeAddon>;

function validateDimensions(cols: number, rows: number): void {
  if (
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols < 1 ||
    rows < 1 ||
    cols > HUB_PTY_MAX_DIMENSION ||
    rows > HUB_PTY_MAX_DIMENSION
  ) {
    throw new RangeError(`terminal dimensions must be integers in [1, ${HUB_PTY_MAX_DIMENSION}]`);
  }
}

export class TerminalMirror {
  private readonly terminal: XtermTerminal;
  private readonly serializeAddon: XtermSerializeAddon;
  private currentCols: number;
  private currentRows: number;
  private processedSeq = 0;
  private acceptedSeq = 0;
  private acceptedAny = false;
  private closed = false;
  private disposed = false;
  private operationChain: Promise<void> = Promise.resolve();

  constructor(options: TerminalMirrorOptions | number = {}, rows?: number) {
    const cols = typeof options === "number" ? options : (options.cols ?? HUB_PTY_DEFAULT_COLS);
    const resolvedRows =
      typeof options === "number"
        ? (rows ?? HUB_PTY_DEFAULT_ROWS)
        : (options.rows ?? HUB_PTY_DEFAULT_ROWS);
    validateDimensions(cols, resolvedRows);
    this.currentCols = cols;
    this.currentRows = resolvedRows;
    this.terminal = new Terminal({
      cols,
      rows: resolvedRows,
      allowProposedApi: true,
      scrollback: 0,
    });
    this.serializeAddon = new SerializeAddon();
    this.terminal.loadAddon(this.serializeAddon);
  }

  get cols(): number {
    return this.currentCols;
  }

  get rows(): number {
    return this.currentRows;
  }

  get seq(): number {
    return this.processedSeq;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  write(chunk: TerminalMirrorChunk): Promise<void>;
  write(seq: number, data: string | Uint8Array): Promise<void>;
  write(data: string | Uint8Array, seq: number): Promise<void>;
  write(data: string | Uint8Array): Promise<void>;
  write(
    first: TerminalMirrorChunk | number | string | Uint8Array,
    second?: string | Uint8Array | number,
  ): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Terminal mirror is closed"));
    let seq: number;
    let data: string | Uint8Array;
    if (typeof first === "object" && !(first instanceof Uint8Array)) {
      seq = first.seq;
      data = first.data;
    } else if (typeof first === "number") {
      seq = first;
      if (second === undefined || typeof second === "number") {
        return Promise.reject(new Error("Terminal mirror write requires data"));
      }
      data = second;
    } else if (typeof second === "number") {
      seq = second;
      data = first;
    } else {
      seq = this.acceptedSeq + 1;
      data = first;
    }
    if (!Number.isInteger(seq) || seq < 0) {
      return Promise.reject(new RangeError("Terminal chunk seq must be a nonnegative integer"));
    }
    if (this.acceptedAny && seq <= this.acceptedSeq) {
      return Promise.resolve();
    }
    if (!this.acceptedAny) {
      if (seq !== 0 && seq !== 1) {
        return Promise.reject(new Error("Terminal chunk sequence must start at 0 or 1"));
      }
    } else if (seq !== this.acceptedSeq + 1) {
      return Promise.reject(new Error("Terminal chunk sequence is out of order"));
    }
    this.acceptedAny = true;
    this.acceptedSeq = seq;
    const payload = typeof data === "string" ? data : Buffer.from(data);
    return this.enqueue(async () => {
      await new Promise<void>((resolve, reject) => {
        try {
          this.terminal.write(payload, () => resolve());
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      this.processedSeq = seq;
    });
  }

  consume(chunk: TerminalMirrorChunk): Promise<void> {
    return this.write(chunk);
  }

  resize(cols: number, rows: number): Promise<number> {
    validateDimensions(cols, rows);
    if (this.closed) return Promise.reject(new Error("Terminal mirror is closed"));
    return this.enqueue(() => {
      this.terminal.resize(cols, rows);
      this.currentCols = cols;
      this.currentRows = rows;
      return this.processedSeq;
    });
  }

  flush(): Promise<void> {
    return this.operationChain;
  }

  async snapshot(): Promise<TerminalMirrorSnapshot> {
    if (this.closed) throw new Error("Terminal mirror is closed");
    await this.operationChain;
    if (this.closed) throw new Error("Terminal mirror is closed");
    return {
      seq: this.processedSeq,
      rows: this.currentRows,
      cols: this.currentCols,
      snapshot: this.serializeAddon.serialize({ scrollback: 0 }),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    void this.operationChain.finally(() => {
      if (this.disposed) return;
      this.disposed = true;
      try {
        this.serializeAddon.dispose();
      } catch {
        // Best-effort cleanup.
      }
      try {
        this.terminal.dispose();
      } catch {
        // Best-effort cleanup.
      }
    });
  }

  dispose(): void {
    this.close();
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.operationChain.then(operation);
    this.operationChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export { TerminalMirror as HeadlessTerminalMirror };
