import {
  DEFAULT_REPORT_ACK_TIMEOUT_MS,
  DEFAULT_REPORT_RETRY_BASE_MS,
  DEFAULT_REPORT_RETRY_MAX_MS,
  DEFAULT_WORKER_REGISTER_TIMEOUT_MS,
  REPORT_ACK_TIMEOUT_ENV,
  REPORT_RETRY_BASE_ENV,
  REPORT_RETRY_MAX_ENV,
  WORKER_REGISTER_TIMEOUT_ENV,
} from "@dsh-pi-employee/contracts";
import { describe, expect, it } from "vitest";

import { DEFAULT_HUB_CONFIG, parseHubConfig, validateHubConfig } from "../src/index.js";

describe("parseHubConfig", () => {
  it("defaults exactly to the shared 2.1 constants", () => {
    expect(parseHubConfig({})).toEqual({
      reportAckTimeoutMs: DEFAULT_REPORT_ACK_TIMEOUT_MS,
      reportRetryBaseMs: DEFAULT_REPORT_RETRY_BASE_MS,
      reportRetryMaxMs: DEFAULT_REPORT_RETRY_MAX_MS,
      workerRegisterTimeoutMs: DEFAULT_WORKER_REGISTER_TIMEOUT_MS,
    });
    expect(DEFAULT_HUB_CONFIG).toEqual(parseHubConfig({}));
  });

  it("parses custom public env values into exact integers", () => {
    expect(
      parseHubConfig({
        [REPORT_ACK_TIMEOUT_ENV]: "1234",
        [REPORT_RETRY_BASE_ENV]: "50",
        [REPORT_RETRY_MAX_ENV]: "9999",
        [WORKER_REGISTER_TIMEOUT_ENV]: "4321",
      }),
    ).toEqual({
      reportAckTimeoutMs: 1234,
      reportRetryBaseMs: 50,
      reportRetryMaxMs: 9999,
      workerRegisterTimeoutMs: 4321,
    });
  });

  it.each([
    [{ [REPORT_ACK_TIMEOUT_ENV]: "1" }, { reportAckTimeoutMs: 1 }],
    [{ [REPORT_ACK_TIMEOUT_ENV]: "300000" }, { reportAckTimeoutMs: 300000 }],
    [
      {
        [REPORT_RETRY_BASE_ENV]: "1",
        [REPORT_RETRY_MAX_ENV]: "1",
      },
      { reportRetryBaseMs: 1, reportRetryMaxMs: 1 },
    ],
    [
      {
        [REPORT_RETRY_BASE_ENV]: "60000",
        [REPORT_RETRY_MAX_ENV]: "60000",
      },
      { reportRetryBaseMs: 60000, reportRetryMaxMs: 60000 },
    ],
    [
      {
        [REPORT_RETRY_BASE_ENV]: "1",
        [REPORT_RETRY_MAX_ENV]: "3600000",
      },
      { reportRetryBaseMs: 1, reportRetryMaxMs: 3600000 },
    ],
    [{ [WORKER_REGISTER_TIMEOUT_ENV]: "1000" }, { workerRegisterTimeoutMs: 1000 }],
    [{ [WORKER_REGISTER_TIMEOUT_ENV]: "120000" }, { workerRegisterTimeoutMs: 120000 }],
  ])("accepts boundary env %j", (env, expected) => {
    expect(parseHubConfig(env)).toMatchObject(expected);
  });

  it.each([
    ["max below base", { [REPORT_RETRY_BASE_ENV]: "60000", [REPORT_RETRY_MAX_ENV]: "59999" }],
    ["ack zero", { [REPORT_ACK_TIMEOUT_ENV]: "0" }],
    ["ack negative", { [REPORT_ACK_TIMEOUT_ENV]: "-1" }],
    ["ack above max", { [REPORT_ACK_TIMEOUT_ENV]: "300001" }],
    ["base zero", { [REPORT_RETRY_BASE_ENV]: "0" }],
    ["base above max", { [REPORT_RETRY_BASE_ENV]: "60001", [REPORT_RETRY_MAX_ENV]: "3600000" }],
    ["max zero", { [REPORT_RETRY_BASE_ENV]: "1", [REPORT_RETRY_MAX_ENV]: "0" }],
    ["max above max", { [REPORT_RETRY_MAX_ENV]: "3600001" }],
    ["register below min", { [WORKER_REGISTER_TIMEOUT_ENV]: "999" }],
    ["register above max", { [WORKER_REGISTER_TIMEOUT_ENV]: "120001" }],
    ["decimal", { [REPORT_ACK_TIMEOUT_ENV]: "1.5" }],
    ["non number", { [REPORT_RETRY_BASE_ENV]: "abc" }],
    ["empty", { [WORKER_REGISTER_TIMEOUT_ENV]: "" }],
    ["whitespace", { [REPORT_ACK_TIMEOUT_ENV]: " 100 " }],
    ["plus sign", { [REPORT_ACK_TIMEOUT_ENV]: "+100" }],
    ["exponent", { [REPORT_ACK_TIMEOUT_ENV]: "1e3" }],
    ["overflow", { [REPORT_RETRY_MAX_ENV]: "999999999999999999999999999999999999" }],
  ])("rejects invalid env: %s", (_name, env) => {
    expect(() => parseHubConfig(env)).toThrow(RangeError);
  });

  it("validates direct config objects with the same contract", () => {
    expect(() =>
      validateHubConfig({
        reportAckTimeoutMs: 300001,
        reportRetryBaseMs: 1,
        reportRetryMaxMs: 1,
        workerRegisterTimeoutMs: 1000,
      }),
    ).toThrow(RangeError);
    expect(() =>
      validateHubConfig({
        reportAckTimeoutMs: 1,
        reportRetryBaseMs: 2,
        reportRetryMaxMs: 1,
        workerRegisterTimeoutMs: 1000,
      }),
    ).toThrow(RangeError);
    expect(() =>
      validateHubConfig({
        reportAckTimeoutMs: 1.5,
        reportRetryBaseMs: 1,
        reportRetryMaxMs: 1,
        workerRegisterTimeoutMs: 1000,
      }),
    ).toThrow(RangeError);
  });
});
