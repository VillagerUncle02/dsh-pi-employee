import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";

import {
  CREATE_NEW,
  GENERIC_WRITE,
  MOVEFILE_REPLACE_EXISTING,
  MOVEFILE_WRITE_THROUGH,
  closeHandle,
  createFileW,
  currentUserProtectedSddl,
  deleteFileW,
  flushFileBuffers,
  isWindows,
  lastError,
  moveFileEx,
  writeFileSync,
} from "./win32.js";

export const runtimeInfoSchema = z.strictObject({
  protocolVersion: z.literal(1),
  pipeName: z.string().min(1).max(512),
  token: z.string().min(1).max(1024),
  hubInstanceId: z.string().min(1).max(200),
  pid: z.number().int().positive(),
});

export type HubRuntimeInfo = z.infer<typeof runtimeInfoSchema>;

export function generateLocalToken(): string {
  return randomBytes(32).toString("base64url");
}

export function createHubRuntimeInfo(pipeName: string): HubRuntimeInfo {
  return {
    protocolVersion: 1,
    pipeName,
    token: generateLocalToken(),
    hubInstanceId: randomUUID(),
    pid: process.pid,
  };
}

export function serializeRuntimeInfo(info: HubRuntimeInfo): string {
  const parsed = runtimeInfoSchema.parse(info);
  return `${JSON.stringify(parsed)}\n`;
}

export function writeRuntimeFileAtomically(filePath: string, info: HubRuntimeInfo): void {
  if (!isWindows()) throw new Error("runtime file ACL requires Windows");
  const content = Buffer.from(serializeRuntimeInfo(info), "utf8");
  const sddl = currentUserProtectedSddl();
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const handle = createFileW({
    filePath: tempPath,
    access: GENERIC_WRITE,
    sddl,
    creationDisposition: CREATE_NEW,
  });
  if (handle === null) {
    throw new Error(`create runtime temp file failed (${lastError()})`);
  }
  try {
    const written = writeFileSync(handle, content);
    if (written !== content.length) throw new Error("short runtime file write");
    if (!flushFileBuffers(handle)) throw new Error(`FlushFileBuffers failed (${lastError()})`);
  } catch (error) {
    closeHandle(handle);
    deleteFileW(tempPath);
    throw error;
  }
  closeHandle(handle);
  if (!moveFileEx(tempPath, filePath, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
    const code = lastError();
    deleteFileW(tempPath);
    throw new Error(`install runtime file failed (${code})`);
  }
}

export function readRuntimeFile(filePath: string): HubRuntimeInfo | undefined {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const result = runtimeInfoSchema.safeParse(parsed);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

export function removeRuntimeFile(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup; stale runtime files are validated by real connections.
  }
}
