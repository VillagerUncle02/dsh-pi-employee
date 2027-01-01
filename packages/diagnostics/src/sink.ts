import fs from "node:fs";
import path from "node:path";

import {
  LOG_DIR_MAX_BYTES,
  LOG_RETENTION_DAYS,
  LOG_ROTATE_BYTES,
  LOG_ROTATE_GENERATIONS,
} from "@dsh-pi-employee/contracts";

import type { LogComponent } from "./types.js";

export interface LogThresholds {
  readonly rotateBytes: number;
  readonly generations: number;
  readonly retentionMs: number;
  readonly dirMaxBytes: number;
}

export const DEFAULT_LOG_THRESHOLDS: LogThresholds = {
  rotateBytes: LOG_ROTATE_BYTES,
  generations: LOG_ROTATE_GENERATIONS,
  retentionMs: LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  dirMaxBytes: LOG_DIR_MAX_BYTES,
};

export function resolveThresholds(partial?: Partial<LogThresholds>): LogThresholds {
  const merged = { ...DEFAULT_LOG_THRESHOLDS, ...partial };
  if (!Number.isInteger(merged.rotateBytes) || merged.rotateBytes < 1) {
    throw new RangeError("rotateBytes must be a positive integer");
  }
  if (!Number.isInteger(merged.generations) || merged.generations < 1) {
    throw new RangeError("generations must be a positive integer");
  }
  if (!Number.isFinite(merged.retentionMs) || merged.retentionMs < 0) {
    throw new RangeError("retentionMs must be a non-negative finite number");
  }
  if (!Number.isInteger(merged.dirMaxBytes) || merged.dirMaxBytes < 1) {
    throw new RangeError("dirMaxBytes must be a positive integer");
  }
  return merged;
}

interface LogFileEntry {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

function listFilesRecursive(directory: string): LogFileEntry[] {
  const entries: LogFileEntry[] = [];
  let names: fs.Dirent[];
  try {
    names = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return entries;
  }
  for (const entry of names) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      entries.push(...listFilesRecursive(fullPath));
    } else if (entry.isFile()) {
      try {
        const stat = fs.statSync(fullPath);
        entries.push({ path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        // File disappeared between readdir and stat; ignore.
      }
    }
  }
  return entries;
}

export class RotatingFileSink {
  readonly logsRoot: string;
  readonly directory: string;
  readonly activePath: string;
  private readonly component: LogComponent;
  private readonly instanceId: string;
  private readonly clock: () => Date;
  private readonly thresholds: LogThresholds;
  private readonly stderr: (line: string) => void;
  private failed = false;
  private estimatedDirBytes = 0;

  constructor(options: {
    home: string;
    component: LogComponent;
    instanceId: string;
    clock: () => Date;
    thresholds: LogThresholds;
    stderr: (line: string) => void;
  }) {
    this.logsRoot = path.join(options.home, "logs");
    this.component = options.component;
    this.directory = path.join(this.logsRoot, options.component);
    this.instanceId = options.instanceId;
    this.activePath = path.join(this.directory, `${options.instanceId}.jsonl`);
    this.clock = options.clock;
    this.thresholds = options.thresholds;
    this.stderr = options.stderr;
    try {
      fs.mkdirSync(this.directory, { recursive: true });
      this.cleanup();
      this.estimatedDirBytes = this.totalBytes();
    } catch {
      this.reportOnce();
    }
  }

  write(line: string): void {
    if (this.failed) return;
    try {
      fs.mkdirSync(this.directory, { recursive: true });
      const withNewline = line.endsWith("\n") ? line : `${line}\n`;
      const lineBytes = Buffer.byteLength(withNewline, "utf8");
      let currentSize = 0;
      try {
        currentSize = fs.statSync(this.activePath).size;
      } catch {
        currentSize = 0;
      }
      let rotated = false;
      if (currentSize > 0 && currentSize + lineBytes > this.thresholds.rotateBytes) {
        this.rotate();
        rotated = true;
        currentSize = 0;
      }
      fs.appendFileSync(this.activePath, withNewline, "utf8");
      this.estimatedDirBytes += lineBytes;
      if (rotated || this.estimatedDirBytes > this.thresholds.dirMaxBytes) {
        this.cleanup();
        this.estimatedDirBytes = this.totalBytes();
      }
      void currentSize;
    } catch {
      this.reportOnce();
    }
  }

  private rotate(): void {
    const totalFiles = this.thresholds.generations;
    if (totalFiles <= 1) {
      try {
        fs.unlinkSync(this.activePath);
      } catch {
        // Active file may not exist yet.
      }
      return;
    }
    const oldest = `${this.activePath}.${totalFiles - 1}`;
    try {
      fs.unlinkSync(oldest);
    } catch {
      // Oldest archive may not exist.
    }
    for (let index = totalFiles - 2; index >= 1; index -= 1) {
      const source = `${this.activePath}.${index}`;
      const target = `${this.activePath}.${index + 1}`;
      try {
        fs.renameSync(source, target);
      } catch {
        // Archive may not exist.
      }
    }
    try {
      fs.renameSync(this.activePath, `${this.activePath}.1`);
    } catch {
      // Active file may not exist.
    }
  }

  private cleanup(): void {
    // Remove own archives beyond the configured generation count.
    for (
      let index = this.thresholds.generations;
      index <= this.thresholds.generations + 8;
      index += 1
    ) {
      try {
        fs.unlinkSync(`${this.activePath}.${index}`);
      } catch {
        // Nothing to remove.
      }
    }
    const now = this.clock().getTime();
    let files = listFilesRecursive(this.logsRoot);
    for (const file of files) {
      if (file.path === this.activePath) continue;
      if (now - file.mtimeMs > this.thresholds.retentionMs) {
        try {
          fs.unlinkSync(file.path);
        } catch {
          // Ignore race with another process.
        }
      }
    }
    files = listFilesRecursive(this.logsRoot);
    let total = files.reduce((sum, file) => sum + file.size, 0);
    if (total <= this.thresholds.dirMaxBytes) return;
    const evictionOrder = [...files].sort(
      (a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path),
    );
    for (const file of evictionOrder) {
      if (total <= this.thresholds.dirMaxBytes) break;
      if (file.path === this.activePath) continue;
      try {
        fs.unlinkSync(file.path);
        total -= file.size;
      } catch {
        // Ignore race with another process.
      }
    }
  }

  private totalBytes(): number {
    return listFilesRecursive(this.logsRoot).reduce((sum, file) => sum + file.size, 0);
  }

  private reportOnce(): void {
    if (this.failed) return;
    this.failed = true;
    try {
      this.stderr("dsh-pi: diagnostic log write failed\n");
    } catch {
      // Never let a diagnostic failure propagate.
    }
  }

  get componentName(): LogComponent {
    return this.component;
  }

  get instance(): string {
    return this.instanceId;
  }
}
