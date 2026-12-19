import { rmSync } from "node:fs";
import { defineConfig } from "tsup";

export default defineConfig(() => {
  rmSync(new URL("./dist", import.meta.url), { recursive: true, force: true });

  return [
    {
      entry: ["src/index.ts"],
      format: ["esm"],
      target: "node20",
      platform: "node",
      outDir: "dist",
      clean: false,
      sourcemap: true,
      splitting: false,
      banner: {
        js: "#!/usr/bin/env node",
      },
    },
    {
      entry: ["src/mcp-extension.ts"],
      format: ["esm"],
      target: "node20",
      platform: "node",
      outDir: "dist",
      clean: false,
      sourcemap: true,
      splitting: false,
      external: ["@earendil-works/pi-coding-agent"],
    },
  ];
});
