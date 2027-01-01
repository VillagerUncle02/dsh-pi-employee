import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { fail } from "@dsh-pi-employee/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { PiTrustResolver } from "../src/index.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-trust-"));
  roots.push(root);
  return root;
}

function canonical(value: string): string {
  return fs.realpathSync(value);
}

function trustKey(value: string): string {
  const canonicalValue = canonical(value);
  return process.platform === "win32" ? canonicalValue.toUpperCase() : canonicalValue;
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeText(filePath: string, value = ""): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, value, "utf8");
}

function setupProtectedWorkdir(): {
  root: string;
  workdir: string;
  agentDir: string;
} {
  const root = makeRoot();
  const workdir = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(workdir, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  writeText(path.join(workdir, ".pi", "settings.json"), "{}\n");
  return { root, workdir, agentDir };
}

interface TreeEntry {
  readonly relativePath: string;
  readonly kind: "file" | "directory";
  readonly contents?: string;
  readonly mtimeMs: number;
  readonly mode: number;
}

function snapshotTree(root: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const absolute = path.join(current, name);
      const relativePath = path.relative(root, absolute);
      const stat = fs.statSync(absolute);
      if (stat.isDirectory()) {
        entries.push({ relativePath, kind: "directory", mtimeMs: stat.mtimeMs, mode: stat.mode });
        walk(absolute);
      } else {
        entries.push({
          relativePath,
          kind: "file",
          contents: fs.readFileSync(absolute).toString("base64"),
          mtimeMs: stat.mtimeMs,
          mode: stat.mode,
        });
      }
    }
  };
  walk(root);
  return entries.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
}

describe("PiTrustResolver", () => {
  it("allows workdirs without protected resources, including a bare .pi directory", () => {
    const root = makeRoot();
    const workdir = path.join(root, "workspace");
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(workdir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    const resolver = new PiTrustResolver({ agentDir });

    expect(resolver.resolve(workdir)).toMatchObject({
      ok: true,
      value: {
        trusted: true,
        source: "no-protected-resources",
        protectedResources: [],
      },
    });

    fs.mkdirSync(path.join(workdir, ".pi"));
    writeText(path.join(workdir, ".pi", "local-notes.txt"), "not protected\n");
    expect(resolver.resolve(workdir)).toMatchObject({
      ok: true,
      value: {
        trusted: true,
        source: "no-protected-resources",
        protectedResources: [],
      },
    });
    expect(fs.existsSync(path.join(agentDir, "trust.json"))).toBe(false);
    expect(fs.existsSync(path.join(agentDir, "settings.json"))).toBe(false);
  });

  it("uses saved allow and saved deny decisions ahead of defaultProjectTrust, including nearest ancestor and Windows case-insensitive keys", () => {
    const { root, workdir, agentDir } = setupProtectedWorkdir();
    const settingsPath = path.join(agentDir, "settings.json");
    const trustPath = path.join(agentDir, "trust.json");
    const resolver = new PiTrustResolver({ agentDir });

    writeJson(settingsPath, { defaultProjectTrust: "never" });
    writeJson(trustPath, { [trustKey(workdir)]: true });
    expect(resolver.resolve(workdir)).toMatchObject({
      ok: true,
      value: { trusted: true, source: "saved-allow" },
    });

    writeJson(settingsPath, { defaultProjectTrust: "always" });
    writeJson(trustPath, { [trustKey(workdir)]: false });
    expect(resolver.resolve(workdir)).toMatchObject({
      ok: true,
      value: { trusted: false, source: "saved-deny" },
    });

    const parent = path.join(root, "parent");
    const child = path.join(parent, "child");
    const childAgentDir = path.join(root, "agent-child");
    fs.mkdirSync(path.join(child, ".pi", "extensions"), { recursive: true });
    fs.mkdirSync(childAgentDir, { recursive: true });
    writeJson(path.join(childAgentDir, "settings.json"), { defaultProjectTrust: "ask" });
    writeJson(path.join(childAgentDir, "trust.json"), { [trustKey(parent)]: true });
    const childResolver = new PiTrustResolver({ agentDir: childAgentDir });
    expect(childResolver.resolve(child)).toMatchObject({
      ok: true,
      value: { trusted: true, source: "saved-allow" },
    });

    writeJson(path.join(childAgentDir, "trust.json"), {
      [trustKey(parent)]: true,
      [trustKey(child)]: false,
    });
    expect(childResolver.resolve(child)).toMatchObject({
      ok: true,
      value: { trusted: false, source: "saved-deny" },
    });

    writeJson(path.join(childAgentDir, "trust.json"), {
      [trustKey(parent)]: true,
      [trustKey(child)]: null,
    });
    expect(childResolver.resolve(child)).toMatchObject({
      ok: true,
      value: { trusted: true, source: "saved-allow" },
    });
  });

  it.each([
    "settings.json",
    "mcp.json",
    "extensions",
    "skills",
    "prompts",
    "themes",
    "SYSTEM.md",
    "APPEND_SYSTEM.md",
  ])("treats .pi/%s as a trust-requiring protected resource", (entry) => {
    const root = makeRoot();
    const workdir = path.join(root, "workspace");
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(workdir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    const target = path.join(workdir, ".pi", entry);
    if (entry === "extensions" || entry === "skills" || entry === "prompts" || entry === "themes") {
      fs.mkdirSync(target, { recursive: true });
    } else {
      writeText(target, "{}\n");
    }
    const resolver = new PiTrustResolver({ agentDir });
    expect(resolver.resolve(workdir)).toEqual(fail("HUMAN_ATTENTION_REQUIRED"));
  });

  it("treats ancestor .agents/skills as protected but ignores the user's global .agents/skills directory", () => {
    const root = makeRoot();
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const workdir = path.join(root, "project", "nested");
    fs.mkdirSync(workdir, { recursive: true });
    const resolver = new PiTrustResolver({ agentDir });

    // The real user home in this environment has ~/.agents/skills; PI excludes
    // that one path, so a temp workdir below it must remain unprotected.
    expect(resolver.resolve(workdir)).toMatchObject({
      ok: true,
      value: { trusted: true, source: "no-protected-resources" },
    });

    fs.mkdirSync(path.join(workdir, ".agents", "skills"), { recursive: true });
    expect(resolver.resolve(workdir)).toEqual(fail("HUMAN_ATTENTION_REQUIRED"));
    fs.rmSync(path.join(workdir, ".agents"), { recursive: true, force: true });

    fs.mkdirSync(path.join(root, "project", "above", ".agents", "skills"), {
      recursive: true,
    });
    const underAncestor = path.join(root, "project", "above", "leaf");
    fs.mkdirSync(underAncestor, { recursive: true });
    expect(resolver.resolve(underAncestor)).toEqual(fail("HUMAN_ATTENTION_REQUIRED"));
  });

  it("applies defaultProjectTrust ask/always/never and fails closed on unknown or malformed policy formats", () => {
    const { workdir, agentDir } = setupProtectedWorkdir();
    const settingsPath = path.join(agentDir, "settings.json");
    const trustPath = path.join(agentDir, "trust.json");
    const resolver = new PiTrustResolver({ agentDir });

    expect(resolver.resolve(workdir)).toEqual(fail("HUMAN_ATTENTION_REQUIRED"));
    writeJson(settingsPath, { defaultProjectTrust: "ask" });
    expect(resolver.resolve(workdir)).toEqual(fail("HUMAN_ATTENTION_REQUIRED"));
    writeJson(settingsPath, { defaultProjectTrust: "always" });
    expect(resolver.resolve(workdir)).toMatchObject({
      ok: true,
      value: { trusted: true, source: "default-always" },
    });
    writeJson(settingsPath, { defaultProjectTrust: "never" });
    expect(resolver.resolve(workdir)).toMatchObject({
      ok: true,
      value: { trusted: false, source: "default-never" },
    });

    writeJson(settingsPath, { defaultProjectTrust: "always" });
    for (const invalidTrust of [
      "{bad json",
      "[]",
      JSON.stringify({ [trustKey(workdir)]: "yes" }),
      JSON.stringify({ [trustKey(workdir)]: 1 }),
      JSON.stringify({ [trustKey(workdir)]: {} }),
    ]) {
      writeText(trustPath, invalidTrust);
      expect(resolver.resolve(workdir)).toEqual(fail("HUMAN_ATTENTION_REQUIRED"));
    }

    writeJson(trustPath, { [trustKey(workdir)]: true });
    for (const invalidSettings of [
      "{bad json",
      "[]",
      '"always"',
      JSON.stringify({ defaultProjectTrust: "sometimes" }),
      JSON.stringify({ defaultProjectTrust: true }),
      JSON.stringify({ defaultProjectTrust: null }),
    ]) {
      writeText(settingsPath, invalidSettings);
      expect(resolver.resolve(workdir)).toEqual(fail("HUMAN_ATTENTION_REQUIRED"));
    }
  });

  it("only reads the two policy files and never writes them or creates lock files", () => {
    const { root, workdir, agentDir } = setupProtectedWorkdir();
    const settingsPath = path.join(agentDir, "settings.json");
    const trustPath = path.join(agentDir, "trust.json");
    writeJson(settingsPath, { defaultProjectTrust: "always" });
    writeJson(trustPath, { [trustKey(workdir)]: true });
    const resolver = new PiTrustResolver({ agentDir });

    const agentBefore = snapshotTree(agentDir);
    const workdirBefore = snapshotTree(workdir);
    expect(resolver.resolve(workdir)).toMatchObject({
      ok: true,
      value: { trusted: true, source: "saved-allow" },
    });
    expect(snapshotTree(agentDir)).toEqual(agentBefore);
    expect(snapshotTree(workdir)).toEqual(workdirBefore);
    expect(fs.existsSync(`${trustPath}.lock`)).toBe(false);
    expect(fs.existsSync(path.join(root, ".lock"))).toBe(false);

    const emptyAgentDir = path.join(root, "empty-agent");
    fs.mkdirSync(emptyAgentDir, { recursive: true });
    const emptyBefore = snapshotTree(emptyAgentDir);
    const missingResolver = new PiTrustResolver({ agentDir: emptyAgentDir });
    expect(missingResolver.resolve(workdir)).toEqual(fail("HUMAN_ATTENTION_REQUIRED"));
    expect(snapshotTree(emptyAgentDir)).toEqual(emptyBefore);
    expect(fs.existsSync(path.join(emptyAgentDir, "trust.json"))).toBe(false);
    expect(fs.existsSync(path.join(emptyAgentDir, "settings.json"))).toBe(false);
  });

  it("rejects a non-directory workdir without touching policy files", () => {
    const root = makeRoot();
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const filePath = path.join(root, "file.txt");
    writeText(filePath, "not a directory\n");
    const resolver = new PiTrustResolver(agentDir);
    expect(resolver.resolve(filePath)).toEqual(fail("INVALID_WORKDIR"));
    expect(resolver.resolve(path.join(root, "missing"))).toEqual(fail("INVALID_WORKDIR"));
  });
});
