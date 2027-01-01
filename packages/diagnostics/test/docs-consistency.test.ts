import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_HUB_READY_TIMEOUT_MS,
  DEFAULT_REPORT_ACK_TIMEOUT_MS,
  DEFAULT_REPORT_RETRY_BASE_MS,
  DEFAULT_REPORT_RETRY_MAX_MS,
  DEFAULT_TASK_ACK_FALLBACK_MS,
  DEFAULT_WORKER_REGISTER_TIMEOUT_MS,
  FAILURE_CATEGORIES,
  FAILURE_CODES,
  FAILURE_REGISTRY,
  PI_TASK_CONFIRM_TIMEOUT_MS,
  REPORT_ACK_TIMEOUT_ENV,
  REPORT_DIAGNOSTICS,
  REPORT_RETRY_BASE_ENV,
  REPORT_RETRY_MAX_ENV,
  WORKER_REGISTER_TIMEOUT_ENV,
} from "@dsh-pi-employee/contracts";

import { DIAGNOSTIC_EVENT_PREFIXES, LOG_COMPONENTS } from "../src/index.js";

const docPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../docs/engineering/diagnostics-and-errors.md",
);

describe("diagnostics and errors documentation", () => {
  const doc = fs.readFileSync(docPath, "utf8");

  it("lists every failure code, category, retryable value and summary template", () => {
    for (const code of FAILURE_CODES) {
      expect(doc).toContain(`\`${code}\``);
      const definition = FAILURE_REGISTRY[code];
      expect(doc).toContain(`\`${definition.summary}\``);
      expect(doc).toContain(`\`${definition.category}\``);
      expect(doc).toContain(definition.retryable ? "`true`" : "`false`");
    }
    for (const category of FAILURE_CATEGORIES) {
      expect(doc).toContain(`\`${category}\``);
    }
  });

  it("lists every report diagnostic and fixed summary", () => {
    for (const [code, definition] of Object.entries(REPORT_DIAGNOSTICS)) {
      expect(doc).toContain(`\`${code}\``);
      expect(doc).toContain(`\`${definition.summary}\``);
    }
  });

  it("lists exported timeout defaults, env names, log limits, components and event prefixes", () => {
    for (const value of [
      PI_TASK_CONFIRM_TIMEOUT_MS,
      DEFAULT_TASK_ACK_FALLBACK_MS,
      DEFAULT_REPORT_ACK_TIMEOUT_MS,
      DEFAULT_REPORT_RETRY_BASE_MS,
      DEFAULT_REPORT_RETRY_MAX_MS,
      DEFAULT_WORKER_REGISTER_TIMEOUT_MS,
      DEFAULT_HUB_READY_TIMEOUT_MS,
    ]) {
      expect(doc).toContain(`\`${value}\``);
    }
    for (const envName of [
      REPORT_ACK_TIMEOUT_ENV,
      REPORT_RETRY_BASE_ENV,
      REPORT_RETRY_MAX_ENV,
      WORKER_REGISTER_TIMEOUT_ENV,
      "DSH_PI_DEBUG",
    ]) {
      expect(doc).toContain(`\`${envName}\``);
    }
    for (const component of LOG_COMPONENTS) {
      expect(doc).toContain(`\`${component}\``);
    }
    for (const prefix of DIAGNOSTIC_EVENT_PREFIXES) {
      expect(doc).toContain(`\`${prefix}\``);
    }
    for (const limit of [
      "5 MiB",
      "3 个",
      "7 天",
      "200 MiB",
      "LOG_ROTATE_BYTES = 5 * 1024 * 1024",
      "LOG_RETENTION_DAYS = 7",
      "LOG_DIR_MAX_BYTES = 200 * 1024 * 1024",
      "DSH_PI_DEBUG",
      "hub start --debug",
      "attach --debug",
      "dsh-pi: diagnostic log write failed",
    ]) {
      expect(doc).toContain(limit);
    }
  });
});
