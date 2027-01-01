import fs from "node:fs";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_HUB_READY_TIMEOUT_MS,
  REPORT_ACK_TIMEOUT_BOUNDS,
  REPORT_ACK_TIMEOUT_ENV,
  REPORT_RETRY_BASE_BOUNDS,
  REPORT_RETRY_BASE_ENV,
  REPORT_RETRY_MAX_BOUNDS,
  REPORT_RETRY_MAX_ENV,
} from "@dsh-pi-employee/contracts";
import { describe, expect, it } from "vitest";

import { CLI_HELP, HUB_HELP } from "../src/index.js";

const docsPath = fileURLToPath(new URL("../../../docs/operations/hub.md", import.meta.url));

function expectHelpCommandsInDocs(help: string, docs: string): void {
  const commandLines = help
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("dsh-pi hub "));
  expect(commandLines.length).toBeGreaterThanOrEqual(3);
  for (const line of commandLines) {
    const command = line.split(/\s{2,}/)[0];
    expect(docs).toContain(command);
  }
}

describe("hub operations documentation", () => {
  it("matches CLI help commands and the public timeout constants/environment names", () => {
    const docs = fs.readFileSync(docsPath, "utf8");
    expectHelpCommandsInDocs(CLI_HELP, docs);
    expectHelpCommandsInDocs(HUB_HELP, docs);
    expect(docs).toContain(`${DEFAULT_HUB_READY_TIMEOUT_MS}`);

    const rows = [
      { env: REPORT_ACK_TIMEOUT_ENV, bounds: REPORT_ACK_TIMEOUT_BOUNDS },
      { env: REPORT_RETRY_BASE_ENV, bounds: REPORT_RETRY_BASE_BOUNDS },
      { env: REPORT_RETRY_MAX_ENV, bounds: REPORT_RETRY_MAX_BOUNDS },
    ];
    for (const row of rows) {
      const expectedRow = `| \`${row.env}\` | \`${row.bounds.default}\` | \`${row.bounds.min}\`–\`${row.bounds.max}\` |`;
      expect(docs).toContain(expectedRow);
    }
    expect(docs).toContain("DSH_PI_EMPLOYEE_HOME");
    expect(docs).toContain("%LOCALAPPDATA%\\dsh-pi-employee");
    expect(docs).toContain("HUB_BUSY");
    expect(docs).toContain("HUB_INTERRUPTED");
    expect(docs).toContain("PIPE_REJECT_REMOTE_CLIENTS");
    expect(docs).toContain("FILE_FLAG_FIRST_PIPE_INSTANCE");
  });
});
