import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const hostBundles = [
  ["packages/dsh-plugin/src/index.ts", "packages/dsh-plugin/dist/index.js"],
  ["packages/pi-bridge/src/index.ts", "packages/pi-bridge/dist/index.js"],
];

for (const [entry, outfile] of hostBundles) {
  await build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    sourcemap: true,
    sourcesContent: false,
    packages: "bundle",
    external: ["node:*"],
    banner: {
      js: 'import { createRequire as __dshCreateRequire } from "node:module"; const require = __dshCreateRequire(import.meta.url);',
    },
  });
}
