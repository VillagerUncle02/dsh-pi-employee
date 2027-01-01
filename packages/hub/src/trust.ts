import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { fail, ok, type Result } from "@dsh-pi-employee/contracts";

const TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES = [
  "settings.json",
  "mcp.json",
  "extensions",
  "skills",
  "prompts",
  "themes",
  "SYSTEM.md",
  "APPEND_SYSTEM.md",
] as const;

export interface PiTrustResolverOptions {
  readonly agentDir: string;
  readonly homeDir?: string;
}

export type PiTrustDecisionSource =
  "no-protected-resources" | "saved-allow" | "saved-deny" | "default-always" | "default-never";

export interface PiTrustDecision {
  readonly trusted: boolean;
  readonly source: PiTrustDecisionSource;
  readonly cwd: string;
  readonly agentDir: string;
  readonly protectedResources: readonly string[];
}

type DefaultProjectTrust = "ask" | "always" | "never";

type PolicyRead =
  | { readonly status: "missing" }
  | { readonly status: "ok"; readonly value: Record<string, unknown> }
  | { readonly status: "invalid" };

function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function canonicalizePath(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return value;
  }
}

function pathComparisonKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function pathsEqual(left: string, right: string): boolean {
  return pathComparisonKey(left) === pathComparisonKey(right);
}

function readPolicyObject(filePath: string): PolicyRead {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "invalid" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(content));
  } catch {
    return { status: "invalid" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { status: "invalid" };
  }
  return { status: "ok", value: parsed as Record<string, unknown> };
}

function parseTrustFile(read: PolicyRead): Record<string, boolean | null> | undefined {
  if (read.status === "invalid") return undefined;
  if (read.status === "missing") return {};
  const data: Record<string, boolean | null> = {};
  for (const [key, value] of Object.entries(read.value)) {
    if (value !== true && value !== false && value !== null) return undefined;
    data[key] = value;
  }
  return data;
}

function parseDefaultProjectTrust(read: PolicyRead): DefaultProjectTrust | undefined {
  if (read.status === "invalid") return undefined;
  if (read.status === "missing") return "ask";
  const value = read.value.defaultProjectTrust;
  if (value === undefined) return "ask";
  if (value === "ask" || value === "always" || value === "never") return value;
  return undefined;
}

interface SavedTrustDecision {
  readonly key: string;
  readonly decision: boolean;
}

function findNearestTrustEntry(
  data: Readonly<Record<string, boolean | null>>,
  cwd: string,
): SavedTrustDecision | undefined {
  let currentDir = canonicalizePath(cwd);
  for (;;) {
    for (const [key, value] of Object.entries(data)) {
      if (value !== true && value !== false) continue;
      if (!pathsEqual(key, currentDir)) continue;
      return { key, decision: value };
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) return undefined;
    currentDir = parentDir;
  }
}

function findProtectedResources(cwd: string, homeDir: string): string[] {
  const resources: string[] = [];
  const configDir = path.join(cwd, ".pi");
  for (const entry of TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES) {
    const candidate = path.join(configDir, entry);
    if (fs.existsSync(candidate)) resources.push(candidate);
  }
  const userAgentsSkillsDir = path.join(homeDir, ".agents", "skills");
  let currentDir = cwd;
  for (;;) {
    const agentsSkillsDir = path.join(currentDir, ".agents", "skills");
    if (!pathsEqual(agentsSkillsDir, userAgentsSkillsDir) && fs.existsSync(agentsSkillsDir)) {
      resources.push(agentsSkillsDir);
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }
  return resources;
}

export function defaultPiAgentDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const configured = env.PI_CODING_AGENT_DIR;
  if (configured !== undefined && configured.trim().length > 0) {
    const trimmed = configured.trim();
    if (trimmed === "~") return os.homedir();
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return path.resolve(os.homedir(), trimmed.slice(2));
    }
    return path.resolve(trimmed);
  }
  return path.join(os.homedir(), ".pi", "agent");
}

export class PiTrustResolver {
  readonly agentDir: string;
  readonly homeDir: string;

  constructor(options: PiTrustResolverOptions | string) {
    this.agentDir = path.resolve(typeof options === "string" ? options : options.agentDir);
    const configuredHome = typeof options === "string" ? undefined : options.homeDir;
    const rawHome = configuredHome ?? (process.env.HOME || os.homedir());
    this.homeDir = canonicalizePath(path.resolve(rawHome));
  }

  resolve(cwd: string): Result<PiTrustDecision> {
    const resolvedCwd = path.resolve(cwd);
    try {
      if (!fs.statSync(resolvedCwd).isDirectory()) return fail("INVALID_WORKDIR");
    } catch {
      return fail("INVALID_WORKDIR");
    }
    const canonicalCwd = canonicalizePath(resolvedCwd);
    const trustPath = path.join(this.agentDir, "trust.json");
    const settingsPath = path.join(this.agentDir, "settings.json");

    const trustData = parseTrustFile(readPolicyObject(trustPath));
    if (!trustData) return fail("HUMAN_ATTENTION_REQUIRED");
    const defaultProjectTrust = parseDefaultProjectTrust(readPolicyObject(settingsPath));
    if (!defaultProjectTrust) return fail("HUMAN_ATTENTION_REQUIRED");

    const protectedResources = findProtectedResources(canonicalCwd, this.homeDir);
    const saved = findNearestTrustEntry(trustData, canonicalCwd);
    if (protectedResources.length === 0) {
      if (saved) {
        return ok({
          trusted: saved.decision,
          source: saved.decision ? "saved-allow" : "saved-deny",
          cwd: canonicalCwd,
          agentDir: this.agentDir,
          protectedResources,
        });
      }
      return ok({
        trusted: true,
        source: "no-protected-resources",
        cwd: canonicalCwd,
        agentDir: this.agentDir,
        protectedResources,
      });
    }
    if (saved) {
      return ok({
        trusted: saved.decision,
        source: saved.decision ? "saved-allow" : "saved-deny",
        cwd: canonicalCwd,
        agentDir: this.agentDir,
        protectedResources,
      });
    }
    switch (defaultProjectTrust) {
      case "always":
        return ok({
          trusted: true,
          source: "default-always",
          cwd: canonicalCwd,
          agentDir: this.agentDir,
          protectedResources,
        });
      case "never":
        return ok({
          trusted: false,
          source: "default-never",
          cwd: canonicalCwd,
          agentDir: this.agentDir,
          protectedResources,
        });
      case "ask":
        return fail("HUMAN_ATTENTION_REQUIRED");
    }
  }
}
