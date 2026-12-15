// The runner the GitHub Actions workflow downloads from the server and runs
// with node: `tofugraph runner` alone, with its dependencies bundled, so a
// job needs nothing from a package registry.

import { UsageError } from "./client";
import { KEEP_DIR_EXIT, UnsavedStateError } from "./run";
import { runRunner } from "./runner";

const err = (s: string): void => void process.stderr.write(s + "\n");

try {
  const url = process.env.TOFUGRAPH_URL;
  if (!url) throw new UsageError("set TOFUGRAPH_URL to the server's URL");
  const run = process.env.TOFUGRAPH_RUN;
  if (!run) throw new UsageError("set TOFUGRAPH_RUN");
  await runRunner({ url, run, log: err });
} catch (e) {
  err(`tofugraph runner: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(e instanceof UnsavedStateError ? KEEP_DIR_EXIT : 1);
}
