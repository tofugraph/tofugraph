// Builds dist/ once before any test file runs. Test files start the built
// Worker in parallel, so none of them may rebuild it.
import { execFileSync } from "node:child_process";

export default function setup(): void {
  execFileSync(process.execPath, ["scripts/build.mjs"], { stdio: "inherit" });
}
