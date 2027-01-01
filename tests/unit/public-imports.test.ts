import { describe, expect, it } from "vitest";

import { CONTRACTS_PACKAGE } from "../../packages/contracts/src/index.js";
import { DIAGNOSTICS_PACKAGE } from "../../packages/diagnostics/src/index.js";
import { HUB_PACKAGE } from "../../packages/hub/src/index.js";
import { CLI_PACKAGE } from "../../packages/cli/src/index.js";
import { DSH_PLUGIN_PACKAGE } from "../../packages/dsh-plugin/src/index.js";
import { PI_BRIDGE_PACKAGE } from "../../packages/pi-bridge/src/index.js";

describe("workspace public entry smoke", () => {
  it("exposes the six package identities", () => {
    expect([
      CONTRACTS_PACKAGE,
      DIAGNOSTICS_PACKAGE,
      HUB_PACKAGE,
      CLI_PACKAGE,
      DSH_PLUGIN_PACKAGE,
      PI_BRIDGE_PACKAGE,
    ]).toEqual([
      "@dsh-pi-employee/contracts",
      "@dsh-pi-employee/diagnostics",
      "@dsh-pi-employee/hub",
      "@dsh-pi-employee/cli",
      "dsh-pi-employee",
      "@dsh-pi-employee/pi-bridge",
    ]);
  });
});
