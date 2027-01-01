import {
  DEFAULT_REPORT_ACK_TIMEOUT_MS,
  DEFAULT_REPORT_RETRY_BASE_MS,
  DEFAULT_REPORT_RETRY_MAX_MS,
  DEFAULT_WORKER_REGISTER_TIMEOUT_MS,
  REPORT_ACK_TIMEOUT_BOUNDS,
  REPORT_ACK_TIMEOUT_ENV,
  REPORT_RETRY_BASE_BOUNDS,
  REPORT_RETRY_BASE_ENV,
  REPORT_RETRY_MAX_BOUNDS,
  REPORT_RETRY_MAX_ENV,
  WORKER_REGISTER_TIMEOUT_BOUNDS,
  WORKER_REGISTER_TIMEOUT_ENV,
} from "@dsh-pi-employee/contracts";

export interface HubConfig {
  readonly reportAckTimeoutMs: number;
  readonly reportRetryBaseMs: number;
  readonly reportRetryMaxMs: number;
  readonly workerRegisterTimeoutMs: number;
}

export const DEFAULT_HUB_CONFIG: HubConfig = {
  reportAckTimeoutMs: DEFAULT_REPORT_ACK_TIMEOUT_MS,
  reportRetryBaseMs: DEFAULT_REPORT_RETRY_BASE_MS,
  reportRetryMaxMs: DEFAULT_REPORT_RETRY_MAX_MS,
  workerRegisterTimeoutMs: DEFAULT_WORKER_REGISTER_TIMEOUT_MS,
};

function parseIntegerEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  bounds: { readonly min: number; readonly max: number; readonly default: number },
): number {
  const raw = env[name];
  if (raw === undefined) return bounds.default;
  if (!/^\d+$/.test(raw)) {
    throw new RangeError(`${name} must be an integer in [${bounds.min}, ${bounds.max}]`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < bounds.min || value > bounds.max) {
    throw new RangeError(`${name} must be an integer in [${bounds.min}, ${bounds.max}]`);
  }
  return value;
}

export function validateHubConfig(config: HubConfig): void {
  const checks: Array<{
    name: string;
    value: number;
    bounds: { readonly min: number; readonly max: number };
  }> = [
    {
      name: "reportAckTimeoutMs",
      value: config.reportAckTimeoutMs,
      bounds: REPORT_ACK_TIMEOUT_BOUNDS,
    },
    {
      name: "reportRetryBaseMs",
      value: config.reportRetryBaseMs,
      bounds: REPORT_RETRY_BASE_BOUNDS,
    },
    { name: "reportRetryMaxMs", value: config.reportRetryMaxMs, bounds: REPORT_RETRY_MAX_BOUNDS },
    {
      name: "workerRegisterTimeoutMs",
      value: config.workerRegisterTimeoutMs,
      bounds: WORKER_REGISTER_TIMEOUT_BOUNDS,
    },
  ];
  for (const check of checks) {
    if (
      !Number.isInteger(check.value) ||
      check.value < check.bounds.min ||
      check.value > check.bounds.max
    ) {
      throw new RangeError(
        `${check.name} must be an integer in [${check.bounds.min}, ${check.bounds.max}]`,
      );
    }
  }
  if (config.reportRetryMaxMs < config.reportRetryBaseMs) {
    throw new RangeError("reportRetryMaxMs must be greater than or equal to reportRetryBaseMs");
  }
}

export function parseHubConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): HubConfig {
  const config: HubConfig = {
    reportAckTimeoutMs: parseIntegerEnv(env, REPORT_ACK_TIMEOUT_ENV, REPORT_ACK_TIMEOUT_BOUNDS),
    reportRetryBaseMs: parseIntegerEnv(env, REPORT_RETRY_BASE_ENV, REPORT_RETRY_BASE_BOUNDS),
    reportRetryMaxMs: parseIntegerEnv(env, REPORT_RETRY_MAX_ENV, REPORT_RETRY_MAX_BOUNDS),
    workerRegisterTimeoutMs: parseIntegerEnv(
      env,
      WORKER_REGISTER_TIMEOUT_ENV,
      WORKER_REGISTER_TIMEOUT_BOUNDS,
    ),
  };
  validateHubConfig(config);
  return config;
}
