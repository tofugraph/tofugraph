// Builds dist/runner.js (the runner that pull request jobs download from the
// server), dist/worker.js (the Worker, which serves the runner) and
// dist/cli.js (the command line tool).
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { chmod, readFile, rm } from "node:fs/promises";

const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const define = { __VERSION__: JSON.stringify(version) };

// Nothing from an earlier build is left to be packed or deployed.
await rm("dist", { recursive: true, force: true });

// The runner has its dependencies bundled, so a job needs only node.
await build({
  entryPoints: ["src/cli/runner-bin.ts"],
  outfile: "dist/runner.js",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  minify: true,
  legalComments: "none",
  define,
});
const runner = await readFile("dist/runner.js", "utf8");
const runnerSha256 = createHash("sha256").update(runner).digest("hex");

await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/worker.js",
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2024",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["module", "main"],
  external: ["cloudflare:*", "node:*"],
  minify: true,
  sourcemap: false,
  legalComments: "none",
  define: { ...define, __RUNNER_JS__: JSON.stringify(runner), __RUNNER_SHA256__: JSON.stringify(runnerSha256) },
});

await build({
  entryPoints: ["src/cli/main.ts"],
  outfile: "dist/cli.js",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  packages: "external",
  define,
  banner: { js: "#!/usr/bin/env node" },
});
await chmod("dist/cli.js", 0o755);
