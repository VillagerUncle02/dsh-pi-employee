import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const pkg = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@dsh-pi-employee/contracts": pkg("./packages/contracts/src/index.ts"),
      "@dsh-pi-employee/diagnostics": pkg("./packages/diagnostics/src/index.ts"),
      "@dsh-pi-employee/hub": pkg("./packages/hub/src/index.ts"),
      "@dsh-pi-employee/cli": pkg("./packages/cli/src/index.ts"),
      "dsh-pi-employee": pkg("./packages/dsh-plugin/src/index.ts"),
      "@dsh-pi-employee/pi-bridge": pkg("./packages/pi-bridge/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["packages/*/test/**/*.test.ts", "tests/{unit,contract,integration}/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "tests/e2e/**"],
  },
});
